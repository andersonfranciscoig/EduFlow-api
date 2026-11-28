import type { PrismaClient } from ".prisma/platform-client";
import { parsePostgresUrl } from "../../../../../../../libs/kernel/src/domain/postgres-url";
import { DomainError } from "../../../../../../../libs/kernel/src/domain/DomainError";
import { fail, ok, type Result } from "../../../../../../../libs/kernel/src/domain/Result";
import type { PlatformTelemetry } from "../infrastructure/platform-telemetry";

export type MonitoringErrorCode = "INVALID_INPUT" | "NOT_AVAILABLE" | "INVALID_STATE";
export type MonitoringError = DomainError<MonitoringErrorCode>;
const err = (code: MonitoringErrorCode, message: string): MonitoringError => new DomainError(code, message);

export const STORE_STATUS_LABELS: Record<string, string> = {
  NONE: "Por configurar",
  PENDING: "À espera do provisioner",
  PROVISIONING: "A preparar",
  READY: "Pronta",
  FAILED: "Falhou",
};
/** As mesmas do provisioner (apps/provisioner/src/telemetry.ts). */
export const RETENTION = { minutesDays: 30, dailyDays: 400, usersDays: 90, heartbeatsDays: 7 };

/**
 * A BD de TELEMETRIA no painel: registar o URL do dono (selado para o provisioner; nunca devolvido),
 * acompanhar a preparação e ver o estado (ligação, versão, espaço, volume, retenção, escritas).
 */
export class TelemetryStoreService {
  constructor(
    private readonly db: PrismaClient,
    private readonly telemetry: PlatformTelemetry,
    private readonly seal: (url: string) => string,
  ) {}

  async configure(raw: string, staff: { id: string; name: string }): Promise<Result<{ status: string }, MonitoringError>> {
    const parsed = parsePostgresUrl(raw, { requireDatabase: true });
    if (!parsed.ok) return fail(err("INVALID_INPUT", parsed.error));
    if (!this.telemetry.keyReady) return fail(err("NOT_AVAILABLE", "Falta a chave telemetry-panel no platform-api (TELEMETRY_PANEL_PRIVATE_KEY_FILE): fale com quem gere os servidores."));
    const sealed = this.seal(raw.trim());
    await this.db.$transaction([
      this.db.$executeRaw`INSERT INTO telemetry_store_secret (id, owner_url_ciphertext, updated_at) VALUES (1, ${sealed}, now())
                          ON CONFLICT (id) DO UPDATE SET owner_url_ciphertext = ${sealed}, updated_at = now()`, // sem EXCLUDED: lê-lo exigiria SELECT na coluna
      this.db.$executeRaw`UPDATE telemetry_store SET status = 'PENDING', host = ${parsed.value.host}, database = ${parsed.value.database}, last_error = NULL,
                          configured_by_id = ${staff.id}::uuid, configured_by_name = ${staff.name}, requested_at = now(), updated_at = now() WHERE id = 1`,
    ]);
    return ok({ status: "PENDING" });
  }

  /** Voltar a preparar (ex.: falhou, ou senhas novas). */
  async retry(): Promise<Result<{ status: string }, MonitoringError>> {
    const n = await this.db.$executeRaw`UPDATE telemetry_store SET status = 'PENDING', last_error = NULL, requested_at = now(), updated_at = now() WHERE id = 1 AND status IN ('FAILED', 'READY')`;
    if (!n) return fail(err("INVALID_STATE", "Registe primeiro o URL da base de dados de telemetria."));
    return ok({ status: "PENDING" });
  }

  /** O que o painel mostra: o estado guardado e, se estiver pronta, a BD ao vivo. */
  async view(withLive = true) {
    const [s] = await this.db.$queryRaw<
      { status: string; host: string | null; database: string | null; schema_version: number; last_error: string | null; configured_by_name: string | null; requested_at: Date | null; ready_at: Date | null; waiting_s: number }[]
    >`SELECT status, host, database, schema_version, last_error, configured_by_name, requested_at, ready_at,
             extract(epoch FROM now() - updated_at)::int AS waiting_s FROM telemetry_store WHERE id = 1`;
    const store = {
      configured: !!s && s.status !== "NONE",
      status: s?.status ?? "NONE",
      statusLabel: STORE_STATUS_LABELS[s?.status ?? "NONE"],
      host: s?.host ?? null,
      database: s?.database ?? null,
      schemaVersion: s?.schema_version ?? 0,
      lastError: s?.last_error ?? null,
      configuredBy: s?.configured_by_name ?? null,
      requestedAt: s?.requested_at?.toISOString() ?? null,
      readyAt: s?.ready_at?.toISOString() ?? null,
      /** segundos no estado atual, só enquanto o provisioner não responde (PENDING/PROVISIONING) */
      waitingSeconds: s && (s.status === "PENDING" || s.status === "PROVISIONING") ? Math.max(0, s.waiting_s) : null,
      keyReady: this.telemetry.keyReady,
      retention: RETENTION,
    };
    if (store.status !== "READY" || !withLive) return { store, live: null };
    return { store, live: await this.live() };
  }

  private async live() {
    const t0 = Date.now();
    try {
      const tdb = await this.telemetry.client(true);
      if (!tdb) return { ok: false as const, error: "Sem ligação (a chave ou o URL do painel ainda não estão disponíveis)." };
      const [info] = await tdb.$queryRaw<{ version: string; size: bigint }[]>`SELECT current_setting('server_version') AS version, pg_database_size(current_database()) AS size`;
      const latencyMs = Date.now() - t0;
      const tables = await tdb.$queryRaw<{ name: string; rows: bigint; bytes: bigint }[]>`
        SELECT s.relname AS name, s.n_live_tup AS rows, pg_total_relation_size(s.relid) AS bytes FROM pg_stat_user_tables s
         WHERE s.schemaname = 'public' ORDER BY pg_total_relation_size(s.relid) DESC`; // n_live_tup: conta cada inserção (reltuples só depois de um ANALYZE)
      const [range] = await tdb.$queryRaw<{ first: Date | null; last: Date | null; daily_first: Date | null }[]>`
        SELECT (SELECT min(minute) FROM request_buckets) AS first, (SELECT max(minute) FROM request_buckets) AS last, (SELECT min(day)::timestamptz FROM request_daily) AS daily_first`;
      const writers = await tdb.$queryRaw<{ service: string; instance: string; at: Date; version: string | null; started_at: Date; rss_mb: number | null }[]>`
        SELECT DISTINCT ON (service, instance) service, instance, at, version, started_at, rss_mb FROM heartbeats WHERE at > now() - interval '2 days' ORDER BY service, instance, at DESC`;
      return {
        ok: true as const,
        latencyMs,
        serverVersion: info.version,
        sizeBytes: Number(info.size),
        tables: tables.map((t) => ({ name: t.name, rows: Math.max(0, Number(t.rows)), bytes: Number(t.bytes) })),
        firstRecordAt: (range.daily_first ?? range.first)?.toISOString() ?? null,
        lastRecordAt: range.last?.toISOString() ?? null,
        writers: writers.map((w) => ({ service: w.service, instance: w.instance, lastWriteAt: w.at.toISOString(), alive: Date.now() - w.at.getTime() < 3 * 60_000, version: w.version, startedAt: w.started_at.toISOString(), rssMb: w.rss_mb })),
        platformApi: this.telemetry.recorder.status(),
      };
    } catch (e) {
      return { ok: false as const, error: String((e as Error).message ?? e).replace(/postgres(ql)?:\/\/\S+/g, "postgresql://…").slice(0, 300), latencyMs: Date.now() - t0 };
    }
  }
}
