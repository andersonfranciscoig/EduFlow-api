import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { sealSecret } from "../../libs/kernel/src/infrastructure/keys";
import { createDatabase, dbServer, type TestDatabase } from "../support/db";
import { pemPair } from "../support/keys";

/**
 * O comando diário (o que o GitHub Actions corre), tal como em produção mas com BDs locais de teste:
 * copia, testa a reposição, sai com 0 e não escreve nomes de colégios nem endereços nos logs.
 * Com o servidor do colégio em baixo, sai com erro (é assim que o GitHub avisa por email).
 */
const IMAGE = process.env.PG_TOOLS_IMAGE ?? "postgres:18-alpine";
let platform: TestDatabase;
let tenant: TestDatabase;
let dir: string;
let env: Record<string, string>;
const school = randomUUID();
const server = randomUUID();
const SLUG = "colegio-segredo-xyz";
const enc = encodeURIComponent;
const localUrl = (db: string, port = dbServer.port) => `postgresql://${enc(dbServer.user)}:${enc(dbServer.password)}@${dbServer.host}:${port}/${db}`;

before(async () => {
  [platform, tenant] = await Promise.all([createDatabase("platform"), createDatabase("tenant")]);
  dir = mkdtempSync(path.join(tmpdir(), "eduflow-backup-cmd-"));
  const keys = pemPair("rsa");
  const file = (name: string, content: string) => {
    const p = path.join(dir, name);
    writeFileSync(p, content, { mode: 0o600 });
    return p;
  };
  const p = platform.client;
  await p.query(
    `INSERT INTO schools (id, slug, name, nif, phone, province, municipality, address, owner_name, owner_email, owner_password_hash, status, updated_at)
     VALUES ($1, $2, 'Colégio Segredo', '5000000098', '+244923000000', 'Luanda', 'Talatona', 'Rua 1', 'Responsável', 'segredo@exemplo.ao', 'x', 'ACTIVE', now())`,
    [school, SLUG],
  );
  await p.query(
    `INSERT INTO database_servers (id, name, kind, host, port, database, username, ssl_mode, endpoint, capacity, credentials_updated_at, updated_at)
     VALUES ($1, 'Servidor de teste', 'DEDICATED_DATABASE', $2, $3, $4, $5, 'disable', $6, 1, now(), now())`,
    [server, dbServer.host, dbServer.port, tenant.name, dbServer.user, `${dbServer.user}@${dbServer.host}:${dbServer.port}/${tenant.name}`],
  );
  await p.query(`INSERT INTO database_server_secrets (server_id, url_ciphertext) VALUES ($1, $2)`, [server, sealSecret(keys.publicKey, localUrl(tenant.name))]);
  await p.query(
    `INSERT INTO tenant_databases (school_id, slug, school_name, db_host, db_port, db_name, db_user, password_ciphertext, ssl_mode, server_id) VALUES ($1, $2, 'Colégio Segredo', 'localhost', 5435, $3, 'x', 'x', 'disable', $4)`,
    [school, SLUG, tenant.name, server],
  );
  await tenant.client.query("INSERT INTO tenant_info (id, school_id, slug, name) VALUES (1, $1, $2, 'Colégio Segredo')", [school, SLUG]);
  await tenant.client.query(`CREATE TABLE "_tenant_migrations" ("name" TEXT PRIMARY KEY, "applied_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  const names = readdirSync(path.resolve("prisma/tenant/migrations"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  await tenant.client.query(`INSERT INTO "_tenant_migrations" ("name") SELECT unnest($1::text[])`, [names]);

  env = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    NODE_ENV: "production",
    PROVISIONER_DATABASE_URL: platform.url,
    SERVER_CREDENTIALS_PRIVATE_KEY_FILE: file("server.key", keys.privateKey),
    BACKUP_KEY_FILE: file("backup.key", randomBytes(32).toString("base64")),
    BACKUP_STORAGE: "local",
    BACKUP_LOCAL_DIR: path.join(dir, "copias"),
    PG_DUMP_DOCKER_IMAGE: IMAGE,
    VERIFY_DATABASE_URL: localUrl("postgres"),
  };
});
after(async () => {
  await Promise.all([platform?.drop(), tenant?.drop()]);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function run(extra: Record<string, string> = {}) {
  return new Promise<{ code: number; out: string }>((resolve) => {
    const child = spawn(process.execPath, [path.resolve("dist-test/apps/provisioner/src/backup-once.js")], { env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code: code ?? -1, out }));
  });
}

test("o comando diário copia, testa a reposição e sai com 0 — sem nomes nem endereços nos logs", async () => {
  const r = await run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /cópias: 1 feita/);
  assert.match(r.out, /✓ reposição de colégio 1/);
  assert.match(r.out, /tudo em ordem/);
  for (const hidden of [SLUG, school, tenant.name, dbServer.password]) assert.ok(!r.out.includes(hidden), `apareceu nos logs: ${hidden}`);
  const { rows } = await platform.client.query("SELECT status, verified_at FROM database_backups WHERE school_id = $1", [school]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "DONE");
  assert.ok(rows[0].verified_at);

  const again = await run();
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /cópias: 0 feita/, "no mesmo dia não repete a cópia, mas volta a testar a reposição");
});

test("recusa testar a reposição fora de um servidor local", async () => {
  const r = await run({ VERIFY_DATABASE_URL: "postgresql://u:p@exemplo-producao.neon.tech:5432/neondb?sslmode=require" });
  assert.equal(r.code, 1);
  assert.match(r.out, /tem de ser um servidor local/);
  assert.ok(!r.out.includes("exemplo-producao"));
});

test("em produção, cópias públicas só com a confirmação de que vão cifradas", async () => {
  writeFileSync(path.join(dir, "ut.token"), "x");
  const r = await run({ BACKUP_STORAGE: "uploadthing", UPLOADTHING_TOKEN_FILE: path.join(dir, "ut.token"), UPLOADTHING_ACL: "public-read" });
  assert.equal(r.code, 1);
  assert.match(r.out, /BACKUP_PUBLIC_ENCRYPTED/);
});

test("servidor do colégio em baixo: a cópia falha e o comando sai com erro", async () => {
  await platform.client.query("UPDATE database_backups SET created_at = now() - interval '2 days', completed_at = now() - interval '2 days' WHERE school_id = $1", [school]);
  // o URL do servidor passa a apontar para uma porta fechada
  const { readFileSync } = await import("node:fs");
  const priv = readFileSync(env.SERVER_CREDENTIALS_PRIVATE_KEY_FILE, "utf8");
  const { createPublicKey } = await import("node:crypto");
  const pub = createPublicKey(priv).export({ type: "spki", format: "pem" }).toString();
  await platform.client.query("UPDATE database_server_secrets SET url_ciphertext = $2 WHERE server_id = $1", [server, sealSecret(pub, localUrl(tenant.name, 1))]);
  const r = await run({ SKIP_VERIFY: "true" });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /1 falhada/);
  assert.ok(!r.out.includes(SLUG));
});
