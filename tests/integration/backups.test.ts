import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { PrismaClient as PlatformClient } from ".prisma/platform-client";
import { CombinedBackupStore, LocalBackupStore } from "../../apps/provisioner/src/backup-store";
import { applyRetention, claimBackup, type MaintenanceContext, runBackup, scheduleAutomaticBackups } from "../../apps/provisioner/src/backups";
import { runRestore } from "../../apps/provisioner/src/restores";
import { latestBackups, verifyBackup } from "../../apps/provisioner/src/verify";
import { parsePostgresUrl, type PostgresUrl } from "../../libs/kernel/src/domain/postgres-url";
import { createDatabase, dbServer, type TestDatabase } from "../support/db";

/**
 * Cópias de segurança de ponta a ponta, só com BDs locais de teste: copiar (cifrada), testar a reposição
 * numa BD temporária, detetar uma cópia estragada, guardar sempre uma cópia boa e recuperar dados
 * perdidos com um restauro. pg_dump/pg_restore 18 correm em Docker (como em produção).
 */
const IMAGE = process.env.PG_TOOLS_IMAGE ?? "postgres:18-alpine";
let platformDb: TestDatabase;
let tenant: TestDatabase;
let platform: PlatformClient;
let dir: string;
let ctx: MaintenanceContext;
let scratch: PostgresUrl;
const school = randomUUID();
const staff = randomUUID();
const logs: string[] = [];
/** as BDs temporárias deste ficheiro (os testes correm em paralelo) */
const P = "eduflow_verify_t_";

const url = (database: string) => {
  const p = parsePostgresUrl(`postgresql://${encodeURIComponent(dbServer.user)}:${encodeURIComponent(dbServer.password)}@${dbServer.host}:${dbServer.port}/${database}`);
  if (!p.ok) throw new Error(p.error);
  return p.value;
};

before(async () => {
  [platformDb, tenant] = await Promise.all([createDatabase("platform"), createDatabase("tenant")]);
  dir = mkdtempSync(path.join(tmpdir(), "eduflow-backups-"));
  platform = new PlatformClient({ datasources: { db: { url: platformDb.url } }, log: ["error"] });
  await platformDb.client.query(
    `INSERT INTO schools (id, slug, name, nif, phone, province, municipality, address, owner_name, owner_email, owner_password_hash, status, updated_at)
     VALUES ($1, 'colegio-copias', 'Colégio Cópias', '5000000099', '+244923000000', 'Luanda', 'Talatona', 'Rua 1', 'Responsável', 'copias@exemplo.ao', 'x', 'ACTIVE', now())`,
    [school],
  );
  await platformDb.client.query(
    `INSERT INTO tenant_databases (school_id, slug, school_name, db_host, db_port, db_name, db_user, password_ciphertext, ssl_mode) VALUES ($1, 'colegio-copias', 'Colégio Cópias', 'localhost', 5435, $2, 'x', 'x', 'disable')`,
    [school, tenant.name],
  );
  await tenant.client.query("INSERT INTO tenant_info (id, school_id, slug, name) VALUES (1, $1, 'colegio-copias', 'Colégio Cópias')", [school]);
  // como o provisioner deixa uma BD de colégio: as migrações aplicadas ficam registadas
  await tenant.client.query(`CREATE TABLE "_tenant_migrations" ("name" TEXT PRIMARY KEY, "applied_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  const names = readdirSync(path.resolve("prisma/tenant/migrations"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  await tenant.client.query(`INSERT INTO "_tenant_migrations" ("name") SELECT unnest($1::text[])`, [names]);
  await tenant.client.query("INSERT INTO family_accounts (id, email, full_name, password_hash, status, created_at, updated_at) VALUES ($1, 'antes@exemplo.ao', 'Antes da Cópia', 'x', 'ACTIVE', now(), now())", [randomUUID()]);
  ctx = {
    platform,
    store: new LocalBackupStore(dir),
    backupKey: randomBytes(32),
    dockerImage: IMAGE,
    log: (m) => logs.push(m),
    // BD "dedicada": liga-se diretamente à BD de teste do colégio
    resolve: async () => ({ kind: "DEDICATED_DATABASE", url: url(tenant.name) }),
  };
  scratch = url("postgres");
});
after(async () => {
  await platform?.$disconnect();
  await Promise.all([platformDb?.drop(), tenant?.drop()]);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const backups = async () => (await platformDb.client.query("SELECT id, status, storage_key, sha256, verified_at, verify_error, trigger FROM database_backups WHERE school_id = $1 ORDER BY created_at", [school])).rows;
const leftovers = async () => (await platformDb.client.query("SELECT datname FROM pg_database WHERE datname LIKE 'eduflow_verify_t_%'")).rows.length;

test("cópia automática: fica feita, cifrada e com o sha256 certo", async () => {
  await scheduleAutomaticBackups(ctx, 20);
  const job = await claimBackup(platform);
  assert.ok(job, "agendada");
  await runBackup(ctx, job);
  const [b] = await backups();
  assert.equal(b.status, "DONE", logs.join("\n"));
  const file = readFileSync(path.join(dir, b.storage_key));
  assert.ok(!file.includes(Buffer.from("antes@exemplo.ao")), "o ficheiro não tem dados legíveis");
  await scheduleAutomaticBackups(ctx, 20);
  assert.equal(await claimBackup(platform), null, "não se agenda outra no mesmo dia");
});

test("teste de reposição: repõe numa BD temporária, confirma o colégio e apaga-a", async () => {
  const [b] = await latestBackups(ctx);
  const r = await verifyBackup(ctx, scratch, b, P);
  assert.equal(r.ok, true, r.error ?? "");
  assert.ok(r.tables > 50 && r.migrations >= 60, `${r.tables} tabelas, ${r.migrations} migrações`);
  const [row] = await backups();
  assert.ok(row.verified_at);
  assert.equal(row.verify_error, null);
  assert.equal(await leftovers(), 0, "a BD temporária foi apagada");
});

test("cópia estragada: o teste de reposição falha e fica registado", async () => {
  const [b] = await latestBackups(ctx);
  const copy = { ...b, storage_key: `eduflow-backup_estragada_${Date.now()}.dump.enc` };
  const bytes = readFileSync(path.join(dir, b.storage_key));
  bytes[bytes.length - 5] ^= 0xff;
  writeFileSync(path.join(dir, copy.storage_key), bytes);
  const r = await verifyBackup(ctx, scratch, copy, P);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /sha256/);
  // e com o sha256 "certo" mas o conteúdo adulterado, a decifração (GCM) recusa
  const { createHash } = await import("node:crypto");
  const r2 = await verifyBackup(ctx, scratch, { ...copy, sha256: createHash("sha256").update(bytes).digest("hex") }, P);
  assert.equal(r2.ok, false);
  assert.equal(await leftovers(), 0);
});

test("uma cópia de outro colégio não passa no teste", async () => {
  const [b] = await latestBackups(ctx);
  const other = randomUUID();
  const r = await verifyBackup(ctx, scratch, { ...b, school_id: other }, P);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /não pertence/);
});

test("recuperar dados perdidos: o restauro repõe o que havia e guarda o estado de antes", async () => {
  const c = tenant.client;
  await c.query("DELETE FROM family_accounts WHERE email = 'antes@exemplo.ao'");
  await c.query("INSERT INTO family_accounts (id, email, full_name, password_hash, status, created_at, updated_at) VALUES ($1, 'depois@exemplo.ao', 'Depois da Cópia', 'x', 'ACTIVE', now(), now())", [randomUUID()]);
  const [b] = await latestBackups(ctx);
  const id = randomUUID();
  await platformDb.client.query("INSERT INTO database_restores (id, school_id, backup_id, status, requested_by_id, reason, started_at) VALUES ($1, $2, $3, 'RUNNING', $4, 'teste de recuperação', now())", [id, school, b.id, staff]);
  // o restauro termina as outras ligações à BD (incluindo a do teste): liga-se de novo a seguir
  c.on("error", () => undefined);
  await runRestore(ctx, { id, school_id: school, backup_id: b.id });
  const { rows } = await platformDb.client.query("SELECT status, error, safety_backup_id FROM database_restores WHERE id = $1", [id]);
  assert.equal(rows[0].status, "DONE", rows[0].error ?? logs.join("\n"));
  assert.ok(rows[0].safety_backup_id, "cópia do estado de antes");

  const { Client } = await import("pg");
  const fresh = new Client({ connectionString: tenant.url });
  await fresh.connect();
  try {
    const emails = (await fresh.query("SELECT email FROM family_accounts ORDER BY email")).rows.map((r) => r.email);
    assert.deepEqual(emails, ["antes@exemplo.ao"], "voltou ao que estava na cópia");
    const migrations = Number((await fresh.query(`SELECT count(*) FROM "_tenant_migrations"`)).rows[0].count);
    assert.ok(migrations >= 60);
  } finally {
    await fresh.end();
  }
  const safety = (await backups()).find((x) => x.trigger === "PRE_RESTORE");
  assert.equal(safety?.status, "DONE");
});

test("retenção: as antigas apagam-se, mas a mais recente e a última reposta ficam sempre", async () => {
  // tudo com mais de 30 dias: nenhuma cópia nova entretanto (ex.: semanas de falhas)
  await platformDb.client.query("UPDATE database_backups SET completed_at = now() - interval '40 days', created_at = now() - interval '40 days' WHERE school_id = $1", [school]);
  // e uma ainda mais antiga, que tem de desaparecer (ficheiro incluído)
  const oldKey = "eduflow-backup_colegio-copias_antiga.dump.enc";
  writeFileSync(path.join(dir, oldKey), "antiga");
  await platformDb.client.query(
    "INSERT INTO database_backups (id, school_id, trigger, status, storage_key, sha256, created_at, completed_at) VALUES ($1, $2, 'AUTOMATIC', 'DONE', $3, 'x', now() - interval '60 days', now() - interval '60 days')",
    [randomUUID(), school, oldKey],
  );
  await applyRetention(ctx);
  const all = await backups();
  assert.equal(all.find((b) => b.storage_key === oldKey)?.status, "DELETED");
  assert.ok(!readdirSync(dir).includes(oldKey), "o ficheiro da antiga foi apagado");
  const done = all.filter((b) => b.status === "DONE");
  assert.equal(done.length, 2, "ficam a mais recente (antes do restauro) e a última reposta");
  assert.ok(done.some((b) => b.verified_at), "a última reposta com sucesso ficou");
  const files = readdirSync(dir);
  for (const b of done) assert.ok(files.includes(b.storage_key), "o ficheiro das que ficam existe");
});

test("armazenamento combinado: cada chave vai a quem a tem", async () => {
  const local = new LocalBackupStore(dir);
  const remote = { name: "remoto", keys: [] as string[], upload: async () => ({ key: "abcDEF123xyz", size: 1 }), download: async () => Buffer.from("r"), delete: async (k: string[]) => void remote.keys.push(...k), owns: (k: string) => !/^eduflow-backup_/.test(k) };
  const s = new CombinedBackupStore(remote, [local]);
  assert.equal((await s.upload("eduflow-backup_x.dump.enc", Buffer.from("x"))).key, "abcDEF123xyz", "escreve no principal");
  assert.equal((await s.download("abcDEF123xyz")).toString(), "r");
  writeFileSync(path.join(dir, "eduflow-backup_antiga.dump.enc"), "antiga");
  assert.equal((await s.download("eduflow-backup_antiga.dump.enc")).toString(), "antiga", "as antigas da pasta local continuam a abrir");
  await s.delete(["abcDEF123xyz", "eduflow-backup_antiga.dump.enc"]);
  assert.deepEqual(remote.keys, ["abcDEF123xyz"]);
  assert.ok(!readdirSync(dir).includes("eduflow-backup_antiga.dump.enc"));
});
