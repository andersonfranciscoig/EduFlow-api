import { randomBytes } from "node:crypto";
import type { PrismaClient as PlatformClient } from ".prisma/platform-client";
import { parsePostgresUrl, type PostgresUrl } from "../../../libs/kernel/src/domain/postgres-url";
import { openSealed, sealSecret } from "../../../libs/kernel/src/infrastructure/keys";
import { TELEMETRY_MIGRATIONS, TELEMETRY_SCHEMA_VERSION, telemetryGrants, telemetryRoles } from "../../../libs/kernel/src/infrastructure/telemetry-schema";
import { friendlyError, pgClient } from "./pg-target";

/**
 * TELEMETRIA — a BD registada no painel da equipa. O provisioner é o único que abre o URL do DONO:
 * cria (ou atualiza) os dois utilizadores, aplica o esquema e publica um URL selado para cada serviço
 * (o school-api só insere; o painel lê). Uma vez por hora: junta os minutos antigos por dia e apaga
 * o que passou da retenção.
 */
export interface TelemetryContext {
  platform: PlatformClient;
  serverPrivateKey: string;
  tenantPublicKey: string;
  panelPublicKey: string | null;
  log: (msg: string) => void;
}

/** dias de minutos guardados (depois ficam os totais por dia, ~13 meses) */
export const MINUTES_RETENTION_DAYS = 30;
export const DAILY_RETENTION_DAYS = 400;
export const USERS_RETENTION_DAYS = 90;
export const HEARTBEATS_RETENTION_DAYS = 7;

const urlFor = (u: PostgresUrl, user: string, password: string) =>
  `postgresql://${encodeURIComponent(user)}:${password}@${u.host.includes(":") ? `[${u.host}]` : u.host}:${u.port}/${encodeURIComponent(u.database)}?sslmode=${u.sslMode}${u.channelBinding && u.channelBinding !== "prefer" ? `&channel_binding=${u.channelBinding}` : ""}`;

async function ownerUrl(ctx: TelemetryContext): Promise<PostgresUrl | null> {
  const rows = await ctx.platform.$queryRaw<{ owner_url_ciphertext: string }[]>`SELECT owner_url_ciphertext FROM telemetry_store_secret WHERE id = 1`;
  if (!rows[0]) return null;
  const parsed = parsePostgresUrl(openSealed(ctx.serverPrivateKey, rows[0].owner_url_ciphertext), { requireDatabase: true });
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

/** Uma preparação demora segundos; PROVISIONING há mais do que isto = o provisioner foi reiniciado a meio. */
const STALE_PROVISIONING_MS = 3 * 60_000;

/**
 * Pedido do painel (PENDING), esquema desatualizado ou preparação interrompida → prepara a BD de telemetria.
 * Preparar de novo é seguro: utilizadores, esquema e permissões são idempotentes; as senhas são novas.
 */
export async function telemetryTick(ctx: TelemetryContext) {
  const [row] = await ctx.platform.$queryRaw<{ status: string; schema_version: number; updated_at: Date }[]>`SELECT status, schema_version, updated_at FROM telemetry_store WHERE id = 1`;
  if (!row) return;
  const interrupted = row.status === "PROVISIONING" && Date.now() - row.updated_at.getTime() > STALE_PROVISIONING_MS;
  if (interrupted) ctx.log("telemetria: a preparação anterior foi interrompida — a recomeçar");
  const due = row.status === "PENDING" || interrupted || (row.status === "READY" && row.schema_version < TELEMETRY_SCHEMA_VERSION);
  if (!due) return;
  if (!ctx.panelPublicKey) {
    await ctx.platform.$executeRaw`UPDATE telemetry_store SET status = 'FAILED', last_error = 'Falta a chave pública do painel (TELEMETRY_PANEL_PUBLIC_KEY_FILE) no provisioner.', updated_at = now() WHERE id = 1`;
    return;
  }
  // uma preparação interrompida só se reclama se continuar parada (o tempo conta-se no Postgres)
  const claimed = interrupted
    ? await ctx.platform.$executeRaw`UPDATE telemetry_store SET status = 'PROVISIONING', updated_at = now() WHERE id = 1 AND status = 'PROVISIONING' AND updated_at < now() - interval '3 minutes'` // = STALE_PROVISIONING_MS
    : await ctx.platform.$executeRaw`UPDATE telemetry_store SET status = 'PROVISIONING', updated_at = now() WHERE id = 1 AND status = ${row.status}`;
  if (!claimed) return;
  try {
    const owner = await ownerUrl(ctx);
    if (!owner) throw new Error("Não há URL registado.");
    const client = pgClient(owner);
    await client.connect();
    const ingestPw = randomBytes(24).toString("hex");
    const panelPw = randomBytes(24).toString("hex");
    const roles = telemetryRoles(owner.database);
    try {
      // a senha é hexadecimal (sem aspas) e o nome vem só de [a-z0-9_]
      for (const [role, pw] of [
        [roles.ingest, ingestPw],
        [roles.panel, panelPw],
      ] as const) {
        const exists = (await client.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role])).rowCount;
        await client.query(
          exists
            ? // só a senha: os limites ficaram na criação (e só um superutilizador pode escrever NOSUPERUSER, no PG 16 e no Neon)
              `ALTER ROLE "${role}" WITH LOGIN PASSWORD '${pw}'`
            : `CREATE ROLE "${role}" WITH LOGIN PASSWORD '${pw}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT CONNECTION LIMIT 20`,
        );
      }
      await client.query(`CREATE TABLE IF NOT EXISTS schema_meta (id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1), version integer NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
      const current = Number((await client.query<{ version: number }>(`SELECT version FROM schema_meta WHERE id = 1`)).rows[0]?.version ?? 0);
      for (const m of TELEMETRY_MIGRATIONS.filter((x) => x.version > current)) {
        await client.query("BEGIN");
        try {
          await client.query(m.sql);
          await client.query(`INSERT INTO schema_meta (id, version) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version, applied_at = now()`, [m.version]);
          await client.query("COMMIT");
        } catch (e) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw e;
        }
      }
      await client.query(telemetryGrants(owner.database));
    } finally {
      await client.end().catch(() => undefined);
    }
    const ingest = sealSecret(ctx.tenantPublicKey, urlFor(owner, roles.ingest, ingestPw));
    const panel = sealSecret(ctx.panelPublicKey, urlFor(owner, roles.panel, panelPw));
    await ctx.platform.$executeRaw`
      UPDATE telemetry_store SET status = 'READY', schema_version = ${TELEMETRY_SCHEMA_VERSION}, ingest_url_sealed = ${ingest}, panel_url_sealed = ${panel},
             last_error = NULL, ready_at = now(), updated_at = now() WHERE id = 1`;
    ctx.log(`✓ telemetria pronta em ${owner.host}:${owner.port}/${owner.database} (esquema v${TELEMETRY_SCHEMA_VERSION})`);
  } catch (error) {
    const message = friendlyError(error);
    await ctx.platform.$executeRaw`UPDATE telemetry_store SET status = 'FAILED', last_error = ${message.slice(0, 1000)}, updated_at = now() WHERE id = 1`;
    ctx.log(`✗ telemetria: ${message}`);
  }
}

/** Uma vez por hora: minutos antigos → totais por dia; apaga o que passou da retenção. */
export async function telemetryRetention(ctx: TelemetryContext) {
  const [row] = await ctx.platform.$queryRaw<{ status: string }[]>`SELECT status FROM telemetry_store WHERE id = 1`;
  if (row?.status !== "READY") return;
  const owner = await ownerUrl(ctx);
  if (!owner) return;
  const client = pgClient(owner);
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO request_daily (day, service, tenant, area, status_class, count, sum_ms, max_ms, h100, h250, h500, h1000, h2500, hinf)
       SELECT (minute AT TIME ZONE 'Africa/Luanda')::date, service, tenant, area, status_class, sum(count), sum(sum_ms), max(max_ms), sum(h100), sum(h250), sum(h500), sum(h1000), sum(h2500), sum(hinf)
         FROM request_buckets WHERE minute < date_trunc('day', now() AT TIME ZONE 'Africa/Luanda') AT TIME ZONE 'Africa/Luanda' - make_interval(days => $1)
        GROUP BY 1, 2, 3, 4, 5`,
      [MINUTES_RETENTION_DAYS],
    );
    await client.query(`DELETE FROM request_buckets WHERE minute < date_trunc('day', now() AT TIME ZONE 'Africa/Luanda') AT TIME ZONE 'Africa/Luanda' - make_interval(days => $1)`, [MINUTES_RETENTION_DAYS]);
    await client.query("COMMIT");
    await client.query(`DELETE FROM request_daily WHERE day < current_date - $1::int`, [DAILY_RETENTION_DAYS]);
    await client.query(`DELETE FROM user_buckets WHERE hour < now() - make_interval(days => $1)`, [USERS_RETENTION_DAYS]);
    await client.query(`DELETE FROM heartbeats WHERE at < now() - make_interval(days => $1)`, [HEARTBEATS_RETENTION_DAYS]);
    // retratos dos colégios (O2): tanto tempo como os totais por dia (só a partir do esquema v2)
    if ((await client.query(`SELECT to_regclass('school_snapshots') IS NOT NULL AS ok`)).rows[0]?.ok) {
      await client.query(`DELETE FROM school_snapshots WHERE day < current_date - $1::int`, [DAILY_RETENTION_DAYS]);
    }
    // segurança (O4): por minuto e prefixo de IP — o mesmo tempo dos minutos dos pedidos
    if ((await client.query(`SELECT to_regclass('security_buckets') IS NOT NULL AS ok`)).rows[0]?.ok) {
      await client.query(`DELETE FROM security_buckets WHERE minute < now() - make_interval(days => $1)`, [MINUTES_RETENTION_DAYS]);
    }
    // emails (O3): por hora, o mesmo tempo (dá o ano inteiro)
    if ((await client.query(`SELECT to_regclass('email_buckets') IS NOT NULL AS ok`)).rows[0]?.ok) {
      await client.query(`DELETE FROM email_buckets WHERE hour < now() - make_interval(days => $1)`, [DAILY_RETENTION_DAYS]);
    }
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    await client.end().catch(() => undefined);
  }
}
