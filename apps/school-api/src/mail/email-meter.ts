import { Injectable, Logger } from "@nestjs/common";
import type { PrismaClient as TenantClient } from ".prisma/tenant-client";
import { EmailBlockedError, escapeHtml, type Mailer, type MailMessage } from "../../../../libs/kernel/src/infrastructure/mail";
import { TenantConnections } from "../tenancy/tenant-connections";
import { TenantDirectory } from "../tenancy/tenant-directory";
import { SchoolTelemetry } from "../telemetry/school-telemetry";

/**
 * Emails ESSENCIAIS: seguem sempre, mesmo com o limite atingido, e não contam para ele (segurança e acesso).
 * Tudo o resto (avisos, notificações, RH, inscrições…) conta para o limite mensal do plano.
 */
export const ESSENTIAL_TAGS = new Set([
  "activation",
  "password-reset",
  "user-invite",
  "support-access",
  "family-activation",
  "family-login",
  "family-recovery",
  "family-use-staff",
  "email-quota",
]);

/** de quanto em quanto tempo se relê o limite do plano e os créditos pagos (a equipa valida → entra em ≤ 1 min) */
const ALLOWANCE_TTL_MS = Number(process.env.EMAIL_ALLOWANCE_TTL_MS ?? 60_000);
/** mês de Luanda (AAAA-MM): o limite renova-se no dia 1 */
const luandaMonth = (d = new Date()) => new Date(d.getTime() + 60 * 60_000).toISOString().slice(0, 7);

export interface Allowance {
  /** emails não essenciais por mês incluídos no plano (null = sem limite) */
  quota: number | null;
  /** créditos comprados e pagos (total de sempre; não expiram) */
  granted: number;
}

/**
 * O3 · LIMITE DE EMAILS de cada colégio. Envolve o envio: os essenciais seguem sempre; os outros seguem
 * dentro do limite do mês, depois gastam créditos comprados e, sem créditos, não seguem (a notificação no
 * portal continua). Avisa o responsável aos 80 % e aos 100 % (uma vez por mês cada). Conta tudo na
 * telemetria (por hora, colégio, tipo e resultado — nunca o destinatário).
 * A contagem vive na BD do colégio; o limite e os créditos vêm da plataforma (só leitura, só números).
 */
@Injectable()
export class EmailMeter {
  private readonly logger = new Logger("EmailMeter");
  private readonly cache = new Map<string, { at: number; value: Allowance }>();

  constructor(
    private readonly directory: TenantDirectory,
    private readonly connections: TenantConnections,
    private readonly telemetry: SchoolTelemetry,
    private readonly siteUrl: string,
  ) {}

  /** O mailer de um módulo, com o limite aplicado. */
  wrap(inner: Mailer): Mailer {
    return { send: (m) => this.send(inner, m) };
  }

  /** Limite do plano pago mais recente e créditos pagos (cache curta). */
  async allowance(schoolId: string): Promise<Allowance> {
    const hit = this.cache.get(schoolId);
    if (hit && Date.now() - hit.at < ALLOWANCE_TTL_MS) return hit.value;
    const [plan] = await this.directory.platform.$queryRaw<{ quota: number | null }[]>`
      SELECT p.email_quota_monthly AS quota FROM subscription_orders o JOIN plans p ON p.id = o.plan_id
       WHERE o.school_id = ${schoolId}::uuid AND o.status = 'PAID' ORDER BY o.created_at DESC LIMIT 1`;
    const [credits] = await this.directory.platform.$queryRaw<{ granted: number }[]>`
      SELECT coalesce(sum(emails), 0)::int AS granted FROM email_credit_orders WHERE school_id = ${schoolId}::uuid AND status = 'PAID'`;
    const value = { quota: plan?.quota ?? null, granted: credits?.granted ?? 0 };
    this.cache.set(schoolId, { at: Date.now(), value });
    return value;
  }

  /** O uso do mês de um colégio (para o portal). */
  async usage(db: TenantClient, schoolId: string) {
    const month = luandaMonth();
    const [allowance, [row], [total]] = await Promise.all([
      this.allowance(schoolId),
      db.$queryRaw<{ essential_sent: number; other_sent: number; credits_used: number; blocked: number }[]>`SELECT essential_sent, other_sent, credits_used, blocked FROM email_usage WHERE month = ${month}`,
      db.$queryRaw<{ used: number }[]>`SELECT coalesce(sum(credits_used), 0)::int AS used FROM email_usage`,
    ]);
    const history = await db.$queryRaw<{ month: string; essential_sent: number; other_sent: number; credits_used: number; blocked: number }[]>`
      SELECT month, essential_sent, other_sent, credits_used, blocked FROM email_usage ORDER BY month DESC LIMIT 12`;
    return {
      month,
      quota: allowance.quota,
      essentialSent: row?.essential_sent ?? 0,
      otherSent: row?.other_sent ?? 0,
      creditsUsedThisMonth: row?.credits_used ?? 0,
      blocked: row?.blocked ?? 0,
      creditsGranted: allowance.granted,
      creditsAvailable: Math.max(0, allowance.granted - (total?.used ?? 0)),
      history: history.map((h) => ({ month: h.month, essentialSent: h.essential_sent, otherSent: h.other_sent, creditsUsed: h.credits_used, blocked: h.blocked })),
      buyUrl: `${this.siteUrl}/colegio`,
    };
  }

  private async send(inner: Mailer, m: MailMessage) {
    const tag = m.tags?.find((t) => !t.startsWith("eduflow-")) ?? "outro";
    const category = ESSENTIAL_TAGS.has(tag) ? ("ESSENTIAL" as const) : ("OTHER" as const);
    const tenant = m.tenant ?? null;
    const record = (outcome: "SENT" | "BLOCKED" | "FAILED", credit = false) => this.telemetry.recorder.recordEmail({ tenant, category, tag, outcome, credit });
    const entry = tenant ? await this.directory.findBySlug(tenant).catch(() => null) : null;
    // sem colégio (ou um colégio que não se encontra): envia sem contar no limite
    if (!entry) return this.deliver(inner, m, record);
    const db = this.connections.get(entry);
    const month = luandaMonth();
    // a BD do colégio ainda sem a tabela (migrações por aplicar): nunca impede um envio
    const ready = await db.$executeRaw`INSERT INTO email_usage (month) VALUES (${month}) ON CONFLICT (month) DO NOTHING`.then(
      () => true,
      () => false,
    );
    if (!ready) return this.deliver(inner, m, record);

    if (category === "ESSENTIAL") {
      await this.deliver(inner, m, record);
      await db.$executeRaw`UPDATE email_usage SET essential_sent = essential_sent + 1, updated_at = now() WHERE month = ${month}`.catch(() => undefined);
      return;
    }

    const allowance = await this.allowance(entry.schoolId).catch(() => ({ quota: null, granted: 0 }) as Allowance);
    const quota = allowance.quota;
    // reserva o envio: dentro do limite, ou com créditos por gastar (os créditos de todos os meses contam)
    const [slot] =
      quota === null
        ? await db.$queryRaw<{ other_sent: number; credit: boolean }[]>`
            UPDATE email_usage SET other_sent = other_sent + 1, updated_at = now() WHERE month = ${month} RETURNING other_sent, false AS credit`
        : await db.$queryRaw<{ other_sent: number; credit: boolean }[]>`
            UPDATE email_usage SET other_sent = other_sent + 1, credits_used = credits_used + CASE WHEN other_sent >= ${quota} THEN 1 ELSE 0 END, updated_at = now()
             WHERE month = ${month} AND (other_sent < ${quota} OR (SELECT coalesce(sum(credits_used), 0) FROM email_usage) < ${allowance.granted})
            RETURNING other_sent, other_sent > ${quota} AS credit`;
    if (!slot) {
      await db.$executeRaw`UPDATE email_usage SET blocked = blocked + 1, updated_at = now() WHERE month = ${month}`.catch(() => undefined);
      record("BLOCKED");
      this.logger.log(`${tenant}: email "${tag}" não enviado — limite do mês atingido e sem créditos`);
      await this.notice(inner, db, entry, month, quota ?? 0, 100, allowance);
      if (m.reportBlocked) throw new EmailBlockedError();
      return;
    }
    try {
      await this.deliver(inner, m, (o) => record(o, slot.credit));
    } catch (e) {
      // não saiu: devolve a reserva
      await db.$executeRaw`UPDATE email_usage SET other_sent = other_sent - 1, credits_used = credits_used - ${slot.credit ? 1 : 0} WHERE month = ${month}`.catch(() => undefined);
      throw e;
    }
    if (quota !== null && quota > 0) {
      if (slot.other_sent >= quota) await this.notice(inner, db, entry, month, quota, 100, allowance);
      else if (slot.other_sent >= Math.ceil(quota * 0.8)) await this.notice(inner, db, entry, month, quota, 80, allowance);
    }
  }

  private async deliver(inner: Mailer, m: MailMessage, record: (o: "SENT" | "FAILED") => void) {
    try {
      await inner.send(m);
      record("SENT");
    } catch (e) {
      record("FAILED");
      throw e;
    }
  }

  /** Avisa o responsável do colégio (uma vez por mês por patamar; é essencial: segue sempre). */
  private async notice(inner: Mailer, db: TenantClient, entry: { slug: string; schoolName: string; schoolId: string }, month: string, quota: number, stage: 80 | 100, allowance: Allowance) {
    try {
      const claimed =
        stage === 80
          ? await db.$executeRaw`UPDATE email_usage SET notice80_at = now() WHERE month = ${month} AND notice80_at IS NULL AND notice100_at IS NULL`
          : await db.$executeRaw`UPDATE email_usage SET notice100_at = now(), notice80_at = coalesce(notice80_at, now()) WHERE month = ${month} AND notice100_at IS NULL`;
      if (!claimed) return;
      const [owner] = await db.$queryRaw<{ full_name: string; email: string | null }[]>`SELECT full_name, email FROM school_users WHERE is_owner AND email IS NOT NULL LIMIT 1`;
      if (!owner?.email) return;
      const [{ used }] = await db.$queryRaw<{ used: number }[]>`SELECT coalesce(sum(credits_used), 0)::int AS used FROM email_usage`;
      const left = Math.max(0, allowance.granted - used);
      const url = `${this.siteUrl}/colegio`;
      const first = owner.full_name.split(" ")[0];
      const subject = stage === 80 ? `Usou 80% dos emails do mês · ${entry.schoolName}` : `Atingiu o limite de emails do mês · ${entry.schoolName}`;
      const lines =
        stage === 80
          ? [`O ${entry.schoolName} já enviou 80% dos ${quota} emails do mês incluídos no plano.`, left ? `Depois do limite gastam-se os créditos comprados (restam ${left}).` : "Ao atingir o limite, os avisos e notificações deixam de seguir por email (continuam no portal) até ao próximo mês — a menos que compre créditos."]
          : [`O ${entry.schoolName} atingiu os ${quota} emails do mês incluídos no plano.`, left ? `A partir de agora gastam-se os créditos comprados (restam ${left}).` : "Os avisos e notificações deixam de seguir por email até ao dia 1 do próximo mês (continuam no portal). Os códigos de acesso, ativações e recuperações de senha seguem sempre."];
      lines.push("Pode comprar créditos na área do colégio, no site da EduFlow: escolha um pacote e envie o comprovativo; os créditos não expiram.");
      await this.deliver(
        inner,
        {
          to: { email: owner.email, name: owner.full_name },
          subject,
          text: [`Olá, ${first}.`, "", ...lines.flatMap((l) => [l, ""]), `Comprar créditos: ${url}`].join("\n"),
          html: `<p>Olá, ${escapeHtml(first)}.</p>${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("")}<p><a href="${escapeHtml(url)}">Comprar créditos de email</a></p>`,
          tags: ["eduflow-portal", "email-quota"],
          tenant: entry.slug,
        },
        (o) => this.telemetry.recorder.recordEmail({ tenant: entry.slug, category: "ESSENTIAL", tag: "email-quota", outcome: o }),
      );
      await db.$executeRaw`UPDATE email_usage SET essential_sent = essential_sent + 1 WHERE month = ${month}`.catch(() => undefined);
    } catch (e) {
      this.logger.warn(`${entry.slug}: aviso do limite de emails falhou: ${(e as Error).message}`);
    }
  }
}
