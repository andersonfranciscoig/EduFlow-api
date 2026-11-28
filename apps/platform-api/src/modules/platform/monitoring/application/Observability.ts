import { Prisma, type PrismaClient } from ".prisma/platform-client";
import { LATENCY_BOUNDS } from "../../../../../../../libs/kernel/src/infrastructure/telemetry-schema";
import type { PlatformTelemetry } from "../infrastructure/platform-telemetry";

export type Period = "24h" | "7d" | "30d";
const PERIODS: Record<Period, { interval: string; step: string; label: string }> = {
  "24h": { interval: "24 hours", step: "hour", label: "Últimas 24 horas" },
  "7d": { interval: "7 days", step: "day", label: "Últimos 7 dias" },
  "30d": { interval: "30 days", step: "day", label: "Últimos 30 dias" },
};
interface Agg {
  count: number;
  c2: number;
  c3: number;
  c4: number;
  c5: number;
  sum_ms: number;
  max_ms: number;
  h100: number;
  h250: number;
  h500: number;
  h1000: number;
  h2500: number;
  hinf: number;
}
const AGG = Prisma.sql`
  coalesce(sum(count), 0)::float AS count,
  coalesce(sum(count) FILTER (WHERE status_class = 2), 0)::float AS c2, coalesce(sum(count) FILTER (WHERE status_class = 3), 0)::float AS c3,
  coalesce(sum(count) FILTER (WHERE status_class = 4), 0)::float AS c4, coalesce(sum(count) FILTER (WHERE status_class = 5), 0)::float AS c5,
  coalesce(sum(sum_ms), 0)::float AS sum_ms, coalesce(max(max_ms), 0)::float AS max_ms,
  coalesce(sum(h100), 0)::float AS h100, coalesce(sum(h250), 0)::float AS h250, coalesce(sum(h500), 0)::float AS h500,
  coalesce(sum(h1000), 0)::float AS h1000, coalesce(sum(h2500), 0)::float AS h2500, coalesce(sum(hinf), 0)::float AS hinf`;

/** Percentil estimado pelo histograma (o limite superior do intervalo onde cai). */
function percentile(a: Agg, p: number) {
  const h = [a.h100, a.h250, a.h500, a.h1000, a.h2500, a.hinf];
  const total = h.reduce((x, y) => x + y, 0);
  if (!total) return null;
  let acc = 0;
  for (let i = 0; i < h.length; i++) {
    acc += h[i];
    if (acc / total >= p) return i < LATENCY_BOUNDS.length ? LATENCY_BOUNDS[i] : Math.max(a.max_ms, 2500);
  }
  return null;
}
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null);
function summary(a: Agg) {
  return {
    requests: a.count,
    success: a.c2 + a.c3,
    clientErrors: a.c4,
    serverErrors: a.c5,
    successRate: pct(a.c2 + a.c3, a.count),
    /** disponibilidade: o que não foi erro do servidor */
    availability: pct(a.count - a.c5, a.count),
    avgMs: a.count ? Math.round(a.sum_ms / a.count) : null,
    p50Ms: percentile(a, 0.5),
    p95Ms: percentile(a, 0.95),
    maxMs: a.max_ms || null,
  };
}

/** Os limites dos alertas "requer atenção" (por colégio, no período). */
export const ATTENTION = { minRequests: 50, serverErrorRate: 2, clientErrorRate: 25, p95Ms: 2000, idleDays: 7, renewalDays: 7 };

/**
 * MONITORIZAÇÃO — o que a telemetria diz: pedidos, sucesso e erros, tempos de resposta, as APIs vivas, os
 * colégios (com os que requerem atenção) e os utilizadores de cada um. A BD da plataforma só dá os nomes
 * e o estado dos colégios.
 */
export class Observability {
  constructor(
    private readonly platform: PrismaClient,
    private readonly telemetry: PlatformTelemetry,
  ) {}

  private async tdb() {
    return this.telemetry.client();
  }

  async overview(period: Period) {
    const tdb = await this.tdb();
    if (!tdb) return { configured: false as const };
    const p = PERIODS[period];
    const since = Prisma.raw(`now() - interval '${p.interval}'`);
    const step = Prisma.raw(`'${p.step}'`);
    const [total, series, services, areas, bySchool, platformSchools] = await Promise.all([
      tdb.$queryRaw<Agg[]>`SELECT ${AGG} FROM request_buckets WHERE minute >= ${since}`,
      tdb.$queryRaw<(Agg & { at: Date })[]>`SELECT date_trunc(${step}, minute AT TIME ZONE 'Africa/Luanda') AS at, ${AGG} FROM request_buckets WHERE minute >= ${since} GROUP BY 1 ORDER BY 1`,
      tdb.$queryRaw<{ service: string; instance: string; at: Date; started_at: Date; version: string | null; rss_mb: number | null }[]>`
        SELECT DISTINCT ON (service, instance) service, instance, at, started_at, version, rss_mb FROM heartbeats WHERE at > now() - interval '1 day' ORDER BY service, instance, at DESC`,
      tdb.$queryRaw<(Agg & { service: string; area: string })[]>`SELECT service, area, ${AGG} FROM request_buckets WHERE minute >= ${since} GROUP BY 1, 2 ORDER BY sum(count) DESC LIMIT 15`,
      tdb.$queryRaw<(Agg & { tenant: string; last_at: Date; users: number })[]>`
        SELECT b.tenant, max(b.minute) AS last_at, (SELECT count(DISTINCT (u.user_kind, u.user_id))::int FROM user_buckets u WHERE u.tenant = b.tenant AND u.hour >= ${since}) AS users, ${AGG}
          FROM request_buckets b WHERE b.tenant IS NOT NULL AND b.minute >= ${since} GROUP BY b.tenant`,
      this.platform.$queryRaw<{ id: string; slug: string; name: string; status: string; subscription_ends_at: Date | null }[]>`
        SELECT id, slug, name, status::text AS status, subscription_ends_at FROM schools WHERE slug IS NOT NULL AND status IN ('ACTIVE', 'SUSPENDED')`,
    ]);
    // a última atividade de cada colégio (para os que ficaram parados, além do período)
    const lastSeen = new Map(
      (await tdb.$queryRaw<{ tenant: string; last_at: Date }[]>`SELECT tenant, max(minute) AS last_at FROM request_buckets WHERE tenant IS NOT NULL GROUP BY tenant`).map((r) => [r.tenant, r.last_at]),
    );
    const now = Date.now();
    const schools = platformSchools.map((s) => {
      const t = bySchool.find((b) => b.tenant === s.slug);
      const sum = t ? summary(t) : summary({ count: 0, c2: 0, c3: 0, c4: 0, c5: 0, sum_ms: 0, max_ms: 0, h100: 0, h250: 0, h500: 0, h1000: 0, h2500: 0, hinf: 0 });
      const reasons: string[] = [];
      const last = lastSeen.get(s.slug) ?? null;
      if (s.status === "ACTIVE") {
        if (sum.requests >= ATTENTION.minRequests && (pct(sum.serverErrors, sum.requests) ?? 0) >= ATTENTION.serverErrorRate) reasons.push(`Erros do servidor: ${pct(sum.serverErrors, sum.requests)}%`);
        if (sum.requests >= ATTENTION.minRequests && (pct(sum.clientErrors, sum.requests) ?? 0) >= ATTENTION.clientErrorRate) reasons.push(`Pedidos recusados: ${pct(sum.clientErrors, sum.requests)}% (acessos sem permissão ou dados inválidos)`);
        if (sum.requests >= ATTENTION.minRequests && (sum.p95Ms ?? 0) > ATTENTION.p95Ms) reasons.push(`Lento: 95% dos pedidos até ${sum.p95Ms} ms`);
        if (!last || now - last.getTime() > ATTENTION.idleDays * 86_400_000) reasons.push(last ? `Sem uso há ${Math.floor((now - last.getTime()) / 86_400_000)} dias` : "Ainda sem uso registado");
        if (s.subscription_ends_at && s.subscription_ends_at.getTime() - now < ATTENTION.renewalDays * 86_400_000) reasons.push(s.subscription_ends_at.getTime() < now ? "Subscrição terminada" : "Subscrição a terminar");
      } else reasons.push("Suspenso");
      return { id: s.id, slug: s.slug, name: s.name, status: s.status, users: t?.users ?? 0, lastActivityAt: last?.toISOString() ?? null, ...sum, attention: reasons };
    });
    return {
      configured: true as const,
      period,
      periodLabel: p.label,
      totals: summary(total[0]),
      series: series.map((r) => ({ at: r.at.toISOString(), ...summary(r) })),
      services: ["school-api", "platform-api"].map((name) => {
        const list = services.filter((s) => s.service === name);
        const alive = list.filter((s) => now - s.at.getTime() < 3 * 60_000);
        return {
          name,
          status: alive.length ? "UP" : list.length ? "DOWN" : "UNKNOWN",
          instances: list.map((s) => ({ instance: s.instance, alive: now - s.at.getTime() < 3 * 60_000, lastSeenAt: s.at.toISOString(), startedAt: s.started_at.toISOString(), version: s.version, rssMb: s.rss_mb })),
        };
      }),
      areas: areas.map((a) => ({ service: a.service, area: a.area, ...summary(a) })),
      schools: schools.sort((a, b) => b.attention.length - a.attention.length || b.requests - a.requests),
      attentionRules: ATTENTION,
    };
  }

  /** Um colégio: pedidos, áreas, série e os utilizadores (pedidos, erros, taxa de sucesso, última vez). */
  async school(slug: string, period: Period) {
    const tdb = await this.tdb();
    if (!tdb) return { configured: false as const };
    const [school] = await this.platform.$queryRaw<{ id: string; name: string; status: string }[]>`SELECT id, name, status::text AS status FROM schools WHERE slug = ${slug}`;
    if (!school) return null;
    const p = PERIODS[period];
    const since = Prisma.raw(`now() - interval '${p.interval}'`);
    const step = Prisma.raw(`'${p.step}'`);
    const [total, series, areas, users] = await Promise.all([
      tdb.$queryRaw<Agg[]>`SELECT ${AGG} FROM request_buckets WHERE tenant = ${slug} AND minute >= ${since}`,
      tdb.$queryRaw<(Agg & { at: Date })[]>`SELECT date_trunc(${step}, minute AT TIME ZONE 'Africa/Luanda') AS at, ${AGG} FROM request_buckets WHERE tenant = ${slug} AND minute >= ${since} GROUP BY 1 ORDER BY 1`,
      tdb.$queryRaw<(Agg & { area: string })[]>`SELECT area, ${AGG} FROM request_buckets WHERE tenant = ${slug} AND minute >= ${since} GROUP BY 1 ORDER BY sum(count) DESC`,
      tdb.$queryRaw<{ kind: string; id: string; name: string | null; role: string | null; requests: number; client_errors: number; server_errors: number; last_at: Date }[]>`
        SELECT user_kind AS kind, user_id::text AS id, max(user_name) AS name, max(user_role) AS role, sum(count)::int AS requests, sum(client_errors)::int AS client_errors,
               sum(server_errors)::int AS server_errors, max(last_at) AS last_at
          FROM user_buckets WHERE tenant = ${slug} AND hour >= ${since} GROUP BY 1, 2 ORDER BY sum(count) DESC LIMIT 300`,
    ]);
    return {
      configured: true as const,
      school: { ...school, slug },
      period,
      periodLabel: p.label,
      totals: summary(total[0]),
      series: series.map((r) => ({ at: r.at.toISOString(), ...summary(r) })),
      areas: areas.map((a) => ({ area: a.area, ...summary(a) })),
      users: users.map((u) => ({
        kind: u.kind,
        id: u.id,
        name: u.name,
        role: u.role,
        requests: u.requests,
        clientErrors: u.client_errors,
        serverErrors: u.server_errors,
        successRate: pct(u.requests - u.client_errors - u.server_errors, u.requests),
        lastAt: u.last_at.toISOString(),
      })),
    };
  }
}
