import type { PrismaClient } from ".prisma/platform-client";
import { VALIDATION_HOURS } from "../domain/School";

/** início do mês corrente em Luanda */
const MONTH_START = `date_trunc('month', now() AT TIME ZONE 'Africa/Luanda') AT TIME ZONE 'Africa/Luanda'`;
/** a origem de um pedido de subscrição */
const SOURCE = `CASE WHEN o.partner_contract_id IS NOT NULL THEN 'PARTNER' WHEN o.kind = 'RENEWAL' THEN 'RENEWAL' ELSE 'INITIAL' END`;

type Source = "INITIAL" | "RENEWAL" | "PARTNER" | "CREDITS";

/**
 * P3 · ÁREA DE PAGAMENTOS (equipa): o que entrou, o que está em análise (com o prazo de 48 h), o que está
 * por pagar, os colégios fora do prazo e os que estão a terminar — das três origens: subscrições (adesão e
 * renovação), faturas de parceiros e créditos de email.
 */
export class PaymentsOverview {
  constructor(private readonly db: PrismaClient) {}

  async view() {
    const q = <T>(sql: string) => this.db.$queryRawUnsafe<T[]>(sql);
    const [received, receivedByMonth, review, awaiting, overdue, ending, recent, partners] = await Promise.all([
      q<{ source: Source; n: number; amount: number }>(`
        SELECT ${SOURCE} AS source, count(*)::int AS n, coalesce(sum(o.total), 0)::int AS amount FROM subscription_orders o WHERE o.status = 'PAID' AND o.paid_at >= ${MONTH_START} GROUP BY 1
        UNION ALL
        SELECT 'CREDITS', count(*)::int, coalesce(sum(price), 0)::int FROM email_credit_orders WHERE status = 'PAID' AND paid_at >= ${MONTH_START}`),
      q<{ month: Date; source: Source; amount: number }>(`
        SELECT date_trunc('month', o.paid_at AT TIME ZONE 'Africa/Luanda') AS month, ${SOURCE} AS source, sum(o.total)::int AS amount
          FROM subscription_orders o WHERE o.status = 'PAID' AND o.paid_at >= date_trunc('month', now() AT TIME ZONE 'Africa/Luanda') - interval '11 months' GROUP BY 1, 2
        UNION ALL
        SELECT date_trunc('month', paid_at AT TIME ZONE 'Africa/Luanda'), 'CREDITS', sum(price)::int FROM email_credit_orders
         WHERE status = 'PAID' AND paid_at >= date_trunc('month', now() AT TIME ZONE 'Africa/Luanda') - interval '11 months' GROUP BY 1
        ORDER BY 1`),
      q<{ id: string; school_id: string; school: string; number: string; source: Source; total: number; at: Date; transaction: string | null; bank: string | null }>(`
        SELECT o.id, s.id AS school_id, s.name AS school, o.number, ${SOURCE} AS source, o.total, o.proof_submitted_at AS at, o.transaction_number AS transaction, o.bank_name AS bank
          FROM subscription_orders o JOIN schools s ON s.id = o.school_id WHERE o.status = 'PROOF_SUBMITTED'
        UNION ALL
        SELECT c.id, s.id, s.name, c.number, 'CREDITS', c.price, c.proof_submitted_at, c.transaction_number, c.bank_name
          FROM email_credit_orders c JOIN schools s ON s.id = c.school_id WHERE c.status = 'PROOF_SUBMITTED'
        ORDER BY at ASC NULLS LAST`),
      q<{ id: string; school_id: string; school: string; number: string; source: Source; total: number; at: Date; rejected: string | null }>(`
        SELECT o.id, s.id AS school_id, s.name AS school, o.number, ${SOURCE} AS source, o.total, o.created_at AS at, o.proof_rejection_reason AS rejected
          FROM subscription_orders o JOIN schools s ON s.id = o.school_id WHERE o.status = 'AWAITING_PAYMENT' AND s.status <> 'REJECTED'
        UNION ALL
        SELECT c.id, s.id, s.name, c.number, 'CREDITS', c.price, c.created_at, c.rejection_reason
          FROM email_credit_orders c JOIN schools s ON s.id = c.school_id WHERE c.status = 'AWAITING_PAYMENT'
        ORDER BY at ASC`),
      q<{ id: string; name: string; status: string; ends: Date; open: string | null; partner: boolean }>(`
        SELECT s.id, s.name, s.status::text AS status, s.subscription_ends_at AS ends,
               (SELECT o.status::text FROM subscription_orders o WHERE o.school_id = s.id AND o.kind = 'RENEWAL' AND o.status IN ('AWAITING_PAYMENT', 'PROOF_SUBMITTED') LIMIT 1) AS open,
               EXISTS (SELECT 1 FROM partner_contracts p WHERE p.school_id = s.id AND p.status = 'ACTIVE') AS partner
          FROM schools s
         WHERE s.subscription_ends_at < now() AND (s.status = 'ACTIVE' OR (s.status = 'SUSPENDED' AND s.suspension_cause = 'EXPIRED'))
         ORDER BY s.subscription_ends_at ASC`),
      q<{ id: string; name: string; ends: Date; open: string | null; partner: boolean }>(`
        SELECT s.id, s.name, s.subscription_ends_at AS ends,
               (SELECT o.status::text FROM subscription_orders o WHERE o.school_id = s.id AND o.kind = 'RENEWAL' AND o.status IN ('AWAITING_PAYMENT', 'PROOF_SUBMITTED') LIMIT 1) AS open,
               EXISTS (SELECT 1 FROM partner_contracts p WHERE p.school_id = s.id AND p.status = 'ACTIVE') AS partner
          FROM schools s WHERE s.status = 'ACTIVE' AND s.subscription_ends_at >= now() AND s.subscription_ends_at < now() + interval '30 days'
         ORDER BY s.subscription_ends_at ASC`),
      q<{ id: string; school_id: string; school: string; number: string; source: Source; total: number; at: Date }>(`
        SELECT o.id, s.id AS school_id, s.name AS school, o.number, ${SOURCE} AS source, o.total, o.paid_at AS at
          FROM subscription_orders o JOIN schools s ON s.id = o.school_id WHERE o.status = 'PAID'
        UNION ALL
        SELECT c.id, s.id, s.name, c.number, 'CREDITS', c.price, c.paid_at FROM email_credit_orders c JOIN schools s ON s.id = c.school_id WHERE c.status = 'PAID'
        ORDER BY at DESC NULLS LAST LIMIT 20`),
      q<{ n: number }>(`SELECT count(*)::int AS n FROM partner_contracts WHERE status = 'ACTIVE'`),
    ]);
    const now = Date.now();
    const days = (d: Date) => Math.floor((now - d.getTime()) / 86_400_000);
    const sum = (rows: { total: number }[]) => rows.reduce((n, r) => n + r.total, 0);
    const reviewRows = review.map((r) => {
      const due = r.at ? new Date(r.at.getTime() + VALIDATION_HOURS * 3_600_000) : null;
      return { id: r.id, schoolId: r.school_id, school: r.school, number: r.number, source: r.source, total: r.total, submittedAt: r.at?.toISOString() ?? null, dueAt: due?.toISOString() ?? null, late: !!due && due.getTime() < now, transaction: r.transaction, bank: r.bank };
    });
    const months = new Map<string, Record<Source, number>>();
    for (const r of receivedByMonth) {
      const k = r.month.toISOString().slice(0, 7);
      const m = months.get(k) ?? { INITIAL: 0, RENEWAL: 0, PARTNER: 0, CREDITS: 0 };
      m[r.source] += r.amount;
      months.set(k, m);
    }
    return {
      validationHours: VALIDATION_HOURS,
      totals: {
        receivedThisMonth: received.reduce((n, r) => n + r.amount, 0),
        receivedBySource: Object.fromEntries(received.map((r) => [r.source, { count: r.n, amount: r.amount }])),
        underReview: { count: reviewRows.length, amount: sum(review), late: reviewRows.filter((r) => r.late).length },
        awaitingPayment: { count: awaiting.length, amount: sum(awaiting) },
        overdue: overdue.length,
        endingSoon: ending.length,
        partners: partners[0]?.n ?? 0,
      },
      byMonth: [...months.entries()].sort().map(([month, v]) => ({ month, ...v })),
      underReview: reviewRows,
      awaiting: awaiting.map((r) => ({ id: r.id, schoolId: r.school_id, school: r.school, number: r.number, source: r.source, total: r.total, createdAt: r.at.toISOString(), waitingDays: days(r.at), rejected: r.rejected })),
      overdue: overdue.map((s) => ({ id: s.id, name: s.name, status: s.status, endedAt: s.ends.toISOString(), daysOverdue: days(s.ends), openRenewal: s.open, partner: s.partner })),
      endingSoon: ending.map((s) => ({ id: s.id, name: s.name, endsAt: s.ends.toISOString(), daysLeft: Math.ceil((s.ends.getTime() - now) / 86_400_000), openRenewal: s.open, partner: s.partner })),
      recentPaid: recent.map((r) => ({ id: r.id, schoolId: r.school_id, school: r.school, number: r.number, source: r.source, total: r.total, paidAt: r.at?.toISOString() ?? null })),
    };
  }
}
