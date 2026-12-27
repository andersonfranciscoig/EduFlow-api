import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { INestApplication } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { encryptSecret } from "../../libs/kernel/src/infrastructure/keys";
import { SecretBox } from "../../libs/kernel/src/infrastructure/secret-box";
import { totp } from "../../libs/kernel/src/infrastructure/totp";
import { applyPlatformGrants, createDatabase, dbServer, type TestDatabase } from "./db";
import { pemPair } from "./keys";

export interface TestSchool {
  id: string;
  slug: string;
  nif: string;
  db: TestDatabase;
}
export interface TestUser {
  id: string;
  token: string;
  /** segredo da app de 2FA (para gerar códigos) */
  mfaSecret: string;
}
export interface Reply {
  status: number;
  // corpo livre: cada teste confirma o que lhe interessa
  body: any;
}

/**
 * O school-api verdadeiro (módulos, guards e SQL), com uma BD da plataforma e duas de colégios criadas
 * para o teste. As chaves são geradas na hora e o diretório lê-se com as permissões reais
 * (eduflow_school_directory), para um GRANT em falta fazer falhar o teste.
 */
export class SchoolApiHarness {
  private constructor(
    private readonly app: INestApplication,
    /** .../api/v1 */
    readonly base: string,
    private readonly dir: string,
    private readonly jwt: JwtService,
    private readonly supportJwt: JwtService,
    private readonly mfa: SecretBox,
    readonly platform: TestDatabase,
    readonly schools: [TestSchool, TestSchool],
  ) {}

  static async start(extraEnv: (dir: string) => Record<string, string> = () => ({})) {
    const dir = mkdtempSync(path.join(tmpdir(), "eduflow-test-"));
    const opened: TestDatabase[] = [];
    try {
      const file = (name: string, content: string) => {
        const p = path.join(dir, name);
        writeFileSync(p, content, { mode: 0o600 });
        return p;
      };
      const credentials = pemPair("rsa");
      const jwtKeys = pemPair("ec");
      const support = pemPair("ec");
      const mfaKey = randomBytes(32).toString("base64");

      const [platform, dbA, dbB] = await Promise.all([createDatabase("platform"), createDatabase("tenant"), createDatabase("tenant")]);
      opened.push(platform, dbA, dbB);
      await applyPlatformGrants(platform);
      const schools: [TestSchool, TestSchool] = [
        { id: randomUUID(), slug: "colegio-a", nif: "5000000001", db: dbA },
        { id: randomUUID(), slug: "colegio-b", nif: "5000000002", db: dbB },
      ];
      for (const s of schools) {
        await platform.client.query(
          `INSERT INTO schools (id, slug, name, nif, phone, province, municipality, address, owner_name, owner_email, owner_password_hash, status, updated_at)
           VALUES ($1, $2, $3, $4, '+244923000000', 'Luanda', 'Talatona', 'Rua de Teste, 1', 'Responsável', $5, 'x', 'ACTIVE', now())`,
          [s.id, s.slug, `Colégio ${s.slug}`, s.nif, `${s.slug}@exemplo.ao`],
        );
        await platform.client.query(
          `INSERT INTO tenant_databases (school_id, slug, school_name, db_host, db_port, db_name, db_user, password_ciphertext, ssl_mode) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'disable')`,
          [s.id, s.slug, `Colégio ${s.slug}`, dbServer.host, dbServer.port, s.db.name, dbServer.user, encryptSecret(credentials.publicKey, dbServer.password)],
        );
      }

      const directory = new URL(platform.url);
      directory.searchParams.set("schema", "public");
      directory.searchParams.set("options", "-c role=eduflow_school_directory");
      // tudo explícito: o que estiver no .env de desenvolvimento não pode entrar nos testes
      Object.assign(process.env, {
        NODE_ENV: "test",
        DIRECTORY_DATABASE_URL: directory.toString().replace(/\+/g, "%20"),
        TENANT_CREDENTIALS_PRIVATE_KEY_FILE: file("tenant.key", credentials.privateKey),
        SCHOOL_JWT_PRIVATE_KEY_FILE: file("jwt.key", jwtKeys.privateKey),
        SCHOOL_JWT_PUBLIC_KEY_FILE: file("jwt.pub", jwtKeys.publicKey),
        SCHOOL_MFA_KEY_FILE: file("mfa.key", mfaKey),
        SUPPORT_TICKET_PUBLIC_KEY_FILE: file("support.pub", support.publicKey),
        EMAIL_PROVIDER: "console",
        HR_FILE_STORAGE: "local",
        HR_STORAGE_DIR: path.join(dir, "hr"),
        JOBS_ENABLED: "false",
        ...extraEnv(dir),
      });

      const { NestFactory } = await import("@nestjs/core");
      const { AppModule } = await import("../../apps/school-api/src/app.module");
      const app = await NestFactory.create(AppModule, { logger: ["error"] });
      app.setGlobalPrefix("api");
      await app.listen(0, "127.0.0.1");
      const { port } = app.getHttpServer().address() as { port: number };
      const jwt = new JwtService({ privateKey: jwtKeys.privateKey, signOptions: { algorithm: "ES256" } });
      return new SchoolApiHarness(app, `http://127.0.0.1:${port}/api/v1`, dir, jwt, new JwtService({ privateKey: support.privateKey, signOptions: { algorithm: "ES256" } }), new SecretBox(mfaKey), platform, schools);
    } catch (e) {
      await Promise.all(opened.map((d) => d.drop()));
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
  }

  /** Uma pessoa da equipa com sessão aberta (a 2FA conta como feita agora, ou há `mfaMinutesAgo`). */
  async signIn(school: TestSchool, o: { role?: string; owner?: boolean; permissions?: string[]; mfaMinutesAgo?: number } = {}): Promise<TestUser> {
    const id = randomUUID();
    const sid = randomUUID();
    const mfaSecret = totp.generateSecret();
    const role = o.role ?? "DIRETOR";
    const c = school.db.client;
    await c.query(
      `INSERT INTO school_users (id, full_name, email, password_hash, role, status, is_owner, mfa_secret_ciphertext, mfa_enabled_at, updated_at)
       VALUES ($1, 'Pessoa de Teste', $2, 'x', $3::"SchoolRole", 'ACTIVE', $4, $5, now(), now())`,
      [id, `${id}@exemplo.ao`, role, o.owner ?? false, this.mfa.encrypt(mfaSecret)],
    );
    for (const p of o.permissions ?? []) await c.query(`INSERT INTO school_user_permissions (user_id, permission, granted_at) VALUES ($1, $2, now())`, [id, p]);
    const mfa = new Date(Date.now() - (o.mfaMinutesAgo ?? 0) * 60_000).toISOString();
    await c.query(`INSERT INTO school_sessions (id, user_id, created_at, last_seen_at, expires_at, mfa_verified_at) VALUES ($1, $2, $3, now(), now() + interval '8 hours', $3)`, [sid, id, mfa]);
    const token = await this.jwt.signAsync({ sub: id, sid, tid: school.id, name: "Pessoa de Teste", role }, { issuer: "eduflow:school", audience: "eduflow:school-user", expiresIn: 3600 });
    return { id, token, mfaSecret };
  }

  /** Uma sessão para uma conta que já existe (ex.: a do professor criada pelo RH), com a 2FA feita agora. */
  async sessionFor(school: TestSchool, userId: string): Promise<TestUser> {
    const c = school.db.client;
    const mfaSecret = totp.generateSecret();
    const { rows } = await c.query(`UPDATE school_users SET status = 'ACTIVE', password_hash = 'x', mfa_secret_ciphertext = $2, mfa_enabled_at = now() WHERE id = $1 RETURNING role, full_name`, [userId, this.mfa.encrypt(mfaSecret)]);
    if (!rows[0]) throw new Error(`conta ${userId} não existe`);
    const sid = randomUUID();
    await c.query(`INSERT INTO school_sessions (id, user_id, created_at, last_seen_at, expires_at, mfa_verified_at) VALUES ($1, $2, now(), now(), now() + interval '8 hours', now())`, [sid, userId]);
    const token = await this.jwt.signAsync({ sub: userId, sid, tid: school.id, name: rows[0].full_name, role: rows[0].role }, { issuer: "eduflow:school", audience: "eduflow:school-user", expiresIn: 3600 });
    return { id: userId, token, mfaSecret };
  }

  /** Uma sessão de suporte EduFlow, aberta com um bilhete de emergência assinado pela "plataforma". */
  async supportSession(school: TestSchool, mode: "READ" | "WRITE"): Promise<string> {
    const ticket = await this.supportJwt.signAsync(
      { jti: randomUUID(), sub: randomUUID(), tid: school.id, name: "Suporte de Teste", email: null, mode, emergency: true, reason: "teste automatizado" },
      { issuer: "eduflow:platform", audience: "eduflow:school-support-ticket", expiresIn: 60 },
    );
    return (await this.call("POST", "/auth/support/exchange", { school, body: { ticket } })).body.accessToken;
  }

  /** N3 · um pedido de tarefa assinado pela "plataforma" (a mesma chave dos bilhetes, outra audiência). */
  jobToken(job: string, o: { audience?: string; expiresIn?: number } = {}) {
    return this.supportJwt.signAsync({ job, name: "Equipa de Teste" }, { subject: randomUUID(), issuer: "eduflow:platform", audience: o.audience ?? "eduflow:school-jobs", expiresIn: o.expiresIn ?? 60 });
  }

  async call(method: string, url: string, o: { school: TestSchool; token?: string; body?: unknown; form?: FormData }): Promise<Reply> {
    const r = await fetch(`${this.base}${url}`, {
      method,
      headers: { "X-Tenant": o.school.slug, ...(o.form ? {} : { "Content-Type": "application/json" }), ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}) },
      body: o.form ?? (o.body === undefined ? undefined : JSON.stringify(o.body)),
    });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  }

  async stop() {
    await this.app.close();
    await Promise.all([this.platform, ...this.schools.map((s) => s.db)].map((d) => d.drop()));
    rmSync(this.dir, { recursive: true, force: true });
  }
}
