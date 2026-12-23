import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { applyPlatformGrants, createDatabase, type TestDatabase } from "./db";
import { pemPair } from "./keys";
import type { Reply } from "./school-api";

/** O platform-api verdadeiro, com a sua própria BD e as permissões reais (eduflow_platform_app). */
export class PlatformApiHarness {
  private constructor(
    private readonly app: INestApplication,
    /** .../api/v1 */
    readonly base: string,
    private readonly dir: string,
    private readonly jwt: JwtService,
    readonly db: TestDatabase,
  ) {}

  static async start() {
    const dir = mkdtempSync(path.join(tmpdir(), "eduflow-test-"));
    const db = await createDatabase("platform");
    try {
      const file = (name: string, content: string) => {
        const p = path.join(dir, name);
        writeFileSync(p, content, { mode: 0o600 });
        return p;
      };
      await applyPlatformGrants(db);
      const staff = pemPair("ec");
      const customer = pemPair("ec");
      const url = new URL(db.url);
      url.searchParams.set("schema", "public");
      url.searchParams.set("options", "-c role=eduflow_platform_app");
      // tudo explícito: o que estiver no .env de desenvolvimento não pode entrar nos testes
      Object.assign(process.env, {
        NODE_ENV: "test",
        JOBS_ENABLED: "false",
        PLATFORM_DATABASE_URL: url.toString().replace(/\+/g, "%20"),
        STAFF_JWT_PRIVATE_KEY_FILE: file("staff.key", staff.privateKey),
        STAFF_JWT_PUBLIC_KEY_FILE: file("staff.pub", staff.publicKey),
        CUSTOMER_JWT_PRIVATE_KEY_FILE: file("customer.key", customer.privateKey),
        CUSTOMER_JWT_PUBLIC_KEY_FILE: file("customer.pub", customer.publicKey),
        MFA_ENCRYPTION_KEY_FILE: file("mfa.key", randomBytes(32).toString("base64")),
        SERVER_CREDENTIALS_PUBLIC_KEY_FILE: file("server.pub", pemPair("rsa").publicKey),
        TENANT_CREDENTIALS_PUBLIC_KEY_FILE: file("tenant.pub", pemPair("rsa").publicKey),
        SUPPORT_TICKET_PRIVATE_KEY_FILE: file("support.key", pemPair("ec").privateKey),
        STORAGE_DIR: path.join(dir, "storage"),
        FILE_STORAGE: "local",
        LOGO_STORAGE: "local",
        EMAIL_PROVIDER: "console",
      });
      const { NestFactory } = await import("@nestjs/core");
      const { AppModule } = await import("../../apps/platform-api/src/app.module");
      const app = await NestFactory.create(AppModule, { logger: ["error"] });
      app.setGlobalPrefix("api");
      await app.listen(0, "127.0.0.1");
      const { port } = app.getHttpServer().address() as { port: number };
      return new PlatformApiHarness(app, `http://127.0.0.1:${port}/api/v1`, dir, new JwtService({ privateKey: staff.privateKey, signOptions: { algorithm: "ES256" } }), db);
    } catch (e) {
      await db.drop();
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
  }

  /** Alguém da equipa EduFlow com sessão aberta. */
  async signIn(role: "ADMIN" | "GESTOR", mfaMinutesAgo = 0): Promise<{ id: string; token: string }> {
    const id = randomUUID();
    const sid = randomUUID();
    await this.db.client.query(
      `INSERT INTO staff_members (id, full_name, email, password_hash, role, status, mfa_secret_ciphertext, mfa_enabled_at, updated_at) VALUES ($1, 'Equipa de Teste', $2, 'x', $3::"StaffRole", 'ACTIVE', 'x', now(), now())`,
      [id, `${id}@exemplo.ao`, role],
    );
    const mfa = new Date(Date.now() - mfaMinutesAgo * 60_000).toISOString();
    await this.db.client.query(`INSERT INTO staff_sessions (id, staff_id, created_at, last_seen_at, expires_at, mfa_verified_at) VALUES ($1, $2, $3, now(), now() + interval '8 hours', $3)`, [sid, id, mfa]);
    return { id, token: await this.jwt.signAsync({ sub: id, sid, name: "Equipa de Teste", role }, { issuer: "eduflow:platform", audience: "eduflow:platform-staff", expiresIn: 3600 }) };
  }

  async addSchool(slug: string, nif: string) {
    const id = randomUUID();
    await this.db.client.query(
      `INSERT INTO schools (id, slug, name, nif, phone, province, municipality, address, owner_name, owner_email, owner_password_hash, status, updated_at)
       VALUES ($1, $2, $3, $4, '+244923000000', 'Luanda', 'Talatona', 'Rua de Teste, 1', 'Responsável', $5, 'x', 'ACTIVE', now())`,
      [id, slug, `Colégio ${slug}`, nif, `${slug}@exemplo.ao`],
    );
    return id;
  }

  async call(method: string, url: string, o: { token?: string; body?: unknown; form?: FormData } = {}): Promise<Reply> {
    const r = await fetch(`${this.base}${url}`, {
      method,
      headers: { ...(o.form ? {} : { "Content-Type": "application/json" }), ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}) },
      body: o.form ?? (o.body === undefined ? undefined : JSON.stringify(o.body)),
    });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  }

  async stop() {
    await this.app.close();
    await this.db.drop();
    rmSync(this.dir, { recursive: true, force: true });
  }
}
