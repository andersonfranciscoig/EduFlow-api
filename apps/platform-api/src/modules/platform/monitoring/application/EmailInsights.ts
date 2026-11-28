import type { PrismaClient } from ".prisma/platform-client";
import type { PlatformTelemetry } from "../infrastructure/platform-telemetry";

/** início do mês corrente em Luanda (o limite dos emails renova-se no dia 1) */
const MONTH_START = `date_trunc('month', now() AT TIME ZONE 'Africa/Luanda') AT TIME ZONE 'Africa/Luanda'`;

/**
 * O3 · EMAILS na telemetria: quantos por dia/mês/ano, que colégio envia mais, de que tipo, os não enviados
 * (limite atingido) e os que falharam; e, por colégio, o uso do mês face ao limite do plano e aos créditos.
 */
export class EmailInsights {
  constructor(
    private readonly platform: PrismaClient,
    private readonly telemetry: PlatformTelemetry,
  ) {}

  private async tdb() {
    const db = await this.telemetry.client();
    if (!db) return null;
    const [{ ok }] = await db.$queryRaw<{ ok: boolean }[]>`SELECT to_regclass('email_buckets') IS NOT NULL AS ok`;
    return ok ? db : null;
  }

  /** O uso de um colégio (para a área do colégio): enviados que contam e bloqueados no mês; créditos gastos de sempre. */
  async usage(slug: string) {
    const db = await this.tdb();
    if (!db) return null;
    const [r] = await db.$queryRawUnsafe<{ other_sent: number; blocked: number; credits_used: number }[]>(
      `SELECT coalesce(sum(count) FILTER (WHERE category = 'OTHER' AND outcome = 'SENT' AND hour >= ${MONTH_START}), 0)::int AS other_sent,
              coalesce(sum(count) FILTER (WHERE outcome = 'BLOCKED' AND hour >= ${MONTH_START}), 0)::int AS blocked,
              coalesce(sum(credits), 0)::int AS credits_used
         FROM email_buckets WHERE tenant = $1`,
      slug,
    );
    return { otherSent: r?.other_sent ?? 0, blocked: r?.blocked ?? 0, creditsUsed: r?.credits_used ?? 0 };
  }

  /** A página dos emails no painel da equipa. */
  async overview() {
    const db = await this.telemetry.client();
    if (!db) return { configured: false as const };
    if (!(await this.tdb())) return { configured: true as const, upgrading: true as const };
    const outcomeCols = `coalesce(sum(count) FILTER (WHERE outcome = 'SENT'), 0)::int AS sent,
                         coalesce(sum(count) FILTER (WHERE outcome = 'BLOCKED'), 0)::int AS blocked,
                         coalesce(sum(count) FILTER (WHERE outcome = 'FAILED'), 0)::int AS failed`;
    const [byDay, byMonth, [year], [month], [today], bySchool, byTag, schools, packagesSold] = await Promise.all([
      db.$queryRawUnsafe<{ day: Date; essential: number; other: number; blocked: number; failed: number }[]>(
        `SELECT (hour AT TIME ZONE 'Africa/Luanda')::date AS day,
                coalesce(sum(count) FILTER (WHERE outcome = 'SENT' AND category = 'ESSENTIAL'), 0)::int AS essential,
                coalesce(sum(count) FILTER (WHERE outcome = 'SENT' AND category = 'OTHER'), 0)::int AS other,
                coalesce(sum(count) FILTER (WHERE outcome = 'BLOCKED'), 0)::int AS blocked,
                coalesce(sum(count) FILTER (WHERE outcome = 'FAILED'), 0)::int AS failed
           FROM email_buckets WHERE hour >= now() - interval '30 days' GROUP BY 1 ORDER BY 1`,
      ),
      db.$queryRawUnsafe<{ month: Date; sent: number; blocked: number; failed: number }[]>(
        `SELECT date_trunc('month', hour AT TIME ZONE 'Africa/Luanda') AS month, ${outcomeCols}
           FROM email_buckets WHERE hour >= date_trunc('month', now() AT TIME ZONE 'Africa/Luanda') - interval '11 months' GROUP BY 1 ORDER BY 1`,
      ),
      db.$queryRawUnsafe<{ sent: number; blocked: number; failed: number }[]>(`SELECT ${outcomeCols} FROM email_buckets WHERE hour >= date_trunc('year', now() AT TIME ZONE 'Africa/Luanda') AT TIME ZONE 'Africa/Luanda'`),
      db.$queryRawUnsafe<{ sent: number; blocked: number; failed: number }[]>(`SELECT ${outcomeCols} FROM email_buckets WHERE hour >= ${MONTH_START}`),
      db.$queryRawUnsafe<{ sent: number; blocked: number; failed: number }[]>(`SELECT ${outcomeCols} FROM email_buckets WHERE hour >= date_trunc('day', now() AT TIME ZONE 'Africa/Luanda') AT TIME ZONE 'Africa/Luanda'`),
      db.$queryRawUnsafe<{ tenant: string; essential: number; other: number; blocked: number; failed: number; credits: number }[]>(
        `SELECT tenant,
                coalesce(sum(count) FILTER (WHERE outcome = 'SENT' AND category = 'ESSENTIAL'), 0)::int AS essential,
                coalesce(sum(count) FILTER (WHERE outcome = 'SENT' AND category = 'OTHER'), 0)::int AS other,
                coalesce(sum(count) FILTER (WHERE outcome = 'BLOCKED'), 0)::int AS blocked,
                coalesce(sum(count) FILTER (WHERE outcome = 'FAILED'), 0)::int AS failed,
                coalesce(sum(credits), 0)::int AS credits
           FROM email_buckets WHERE tenant IS NOT NULL AND hour >= ${MONTH_START} GROUP BY tenant`,
      ),
      db.$queryRawUnsafe<{ tag: string; category: string; sent: number; blocked: number; failed: number }[]>(
        `SELECT tag, category, ${outcomeCols} FROM email_buckets WHERE hour >= ${MONTH_START} GROUP BY 1, 2 ORDER BY sum(count) DESC LIMIT 20`,
      ),
      this.platform.$queryRaw<{ id: string; slug: string; name: string; status: string; quota: number | null; plan: string | null; granted: number }[]>`
        SELECT s.id, s.slug, s.name, s.status::text AS status, p.email_quota_monthly AS quota, p.name AS plan,
               (SELECT coalesce(sum(c.emails), 0)::int FROM email_credit_orders c WHERE c.school_id = s.id AND c.status = 'PAID') AS granted
          FROM schools s
          LEFT JOIN LATERAL (SELECT plan_id FROM subscription_orders o WHERE o.school_id = s.id AND o.status = 'PAID' ORDER BY o.created_at DESC LIMIT 1) o ON true
          LEFT JOIN plans p ON p.id = o.plan_id
         WHERE s.slug IS NOT NULL AND s.status IN ('ACTIVE', 'SUSPENDED')`,
      this.platform.$queryRaw<{ month: Date; orders: number; emails: number; revenue: number }[]>`
        SELECT date_trunc('month', paid_at AT TIME ZONE 'Africa/Luanda') AS month, count(*)::int AS orders, sum(emails)::int AS emails, sum(price)::int AS revenue
          FROM email_credit_orders WHERE status = 'PAID' AND paid_at >= now() - interval '12 months' GROUP BY 1 ORDER BY 1`,
    ]);
    // créditos gastos de sempre (para os disponíveis)
    const spent = new Map(
      (await db.$queryRawUnsafe<{ tenant: string; credits: number }[]>(`SELECT tenant, coalesce(sum(credits), 0)::int AS credits FROM email_buckets WHERE tenant IS NOT NULL GROUP BY tenant`)).map((r) => [r.tenant, r.credits]),
    );
    const usage = new Map(bySchool.map((r) => [r.tenant, r]));
    const rows = schools
      .map((s) => {
        const u = usage.get(s.slug);
        const other = u?.other ?? 0;
        const pctOfQuota = s.quota ? Math.round((other / s.quota) * 1000) / 10 : null;
        return {
          id: s.id,
          slug: s.slug,
          name: s.name,
          status: s.status,
          plan: s.plan,
          quota: s.quota,
          essential: u?.essential ?? 0,
          other,
          blocked: u?.blocked ?? 0,
          failed: u?.failed ?? 0,
          creditsUsedThisMonth: u?.credits ?? 0,
          creditsAvailable: Math.max(0, s.granted - (spent.get(s.slug) ?? 0)),
          quotaPct: pctOfQuota,
          stage: pctOfQuota === null ? null : pctOfQuota >= 100 ? ((u?.blocked ?? 0) > 0 ? "BLOCKED" : "OVER") : pctOfQuota >= 80 ? "NEAR" : "OK",
        };
      })
      .sort((a, b) => b.essential + b.other - (a.essential + a.other));
    const day = (d: Date) => d.toISOString().slice(0, 10);
    return {
      configured: true as const,
      totals: { today, month, year },
      byDay: byDay.map((r) => ({ day: day(r.day), essential: r.essential, other: r.other, blocked: r.blocked, failed: r.failed })),
      byMonth: byMonth.map((r) => ({ month: r.month.toISOString().slice(0, 7), sent: r.sent, blocked: r.blocked, failed: r.failed })),
      byTag: byTag.map((r) => ({ tag: r.tag, category: r.category, sent: r.sent, blocked: r.blocked, failed: r.failed })),
      schools: rows,
      credits: packagesSold.map((r) => ({ month: r.month.toISOString().slice(0, 7), orders: r.orders, emails: r.emails, revenue: r.revenue })),
    };
  }
}
