import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";

/**
 * Bases de dados descartáveis para os testes de integração.
 *
 * Cada teste cria a SUA base (nome aleatório), aplica as migrações reais e apaga-a no fim.
 * Só aceita um PostgreSQL LOCAL: nunca o Neon, nunca uma base de desenvolvimento ou de produção.
 * Por omissão usa o contentor do docker-compose.yml (porta 5435).
 */
const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgresql://eduflow:eduflow@localhost:5435/postgres";
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
const PREFIX = "eduflow_test_";

const admin = new URL(ADMIN_URL);
if (!LOCAL_HOSTS.includes(admin.hostname)) throw new Error(`Os testes só correm numa base de dados local (recusado: ${admin.hostname}).`);

export const dbServer = {
  host: admin.hostname,
  port: Number(admin.port || 5432),
  user: decodeURIComponent(admin.username),
  password: decodeURIComponent(admin.password),
};

const urlOf = (database: string) => {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${database}`;
  return u.toString();
};

async function withAdmin<T>(work: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: ADMIN_URL });
  await c.connect();
  try {
    return await work(c);
  } finally {
    await c.end();
  }
}

export interface TestDatabase {
  name: string;
  url: string;
  client: Client;
  drop(): Promise<void>;
}

/** As migrações, por ordem, tal como o Prisma as aplica (uma transação por ficheiro). */
export function migrationFiles(kind: "platform" | "tenant") {
  const dir = path.resolve("prisma", kind, "migrations");
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .map((name) => ({ name, sql: readFileSync(path.join(dir, name, "migration.sql"), "utf8") }));
}

/** Aplica as migrações em falta: `from` (inclusive) e/ou só até `before` (exclusive). */
export async function applyMigrations(db: { client: Client }, kind: "platform" | "tenant", range: { from?: string; before?: string } = {}) {
  for (const m of migrationFiles(kind)) {
    if ((range.from && m.name < range.from) || (range.before && m.name >= range.before)) continue;
    try {
      await db.client.query(m.sql);
    } catch (e) {
      throw new Error(`Migração ${kind}/${m.name}: ${(e as Error).message}`);
    }
  }
}

export async function createDatabase(kind: "platform" | "tenant", range: { before?: string } = {}): Promise<TestDatabase> {
  const name = `${PREFIX}${kind}_${randomBytes(5).toString("hex")}`;
  await withAdmin((c) => c.query(`CREATE DATABASE "${name}"`));
  // as colunas são TIMESTAMP sem fuso e a aplicação (Prisma) grava em UTC: aqui também
  const client = new Client({ connectionString: urlOf(name), options: "-c timezone=UTC" });
  const drop = async () => {
    await client.end().catch(() => undefined);
    // o nome vem sempre daqui; o prefixo impede apagar outra coisa por engano
    if (name.startsWith(PREFIX)) await withAdmin((c) => c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
  };
  try {
    await client.connect();
    await applyMigrations({ client }, kind, range);
  } catch (e) {
    await drop();
    throw e;
  }
  return { name, url: urlOf(name), client, drop };
}

/** Os utilizadores de privilégios mínimos (já existem em desenvolvimento; em CI criam-se sem senha). */
export async function applyPlatformGrants(db: TestDatabase) {
  for (const role of ["eduflow_platform_app", "eduflow_provisioner", "eduflow_school_directory"]) {
    const { rowCount } = await db.client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
    if (!rowCount) await db.client.query(`CREATE ROLE "${role}" NOLOGIN`);
    await db.client.query(`GRANT USAGE ON SCHEMA public TO "${role}"`);
  }
  // a tabela de controlo do Prisma, a que as permissões se referem
  await db.client.query(`CREATE TABLE IF NOT EXISTS public._prisma_migrations (id text PRIMARY KEY)`);
  await db.client.query(readFileSync(path.resolve("infra/db/grants.sql"), "utf8"));
}
