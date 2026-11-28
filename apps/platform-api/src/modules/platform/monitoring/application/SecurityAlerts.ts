import { randomUUID } from "node:crypto";
import { Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import type { PrismaClient } from ".prisma/platform-client";
import type { Mailer } from "../../../../../../../libs/kernel/src/infrastructure/mail";
import { platformEmailHtml } from "../../verification/infrastructure/platform-mail";
import type { PlatformTelemetry } from "../infrastructure/platform-telemetry";

/** Escala os limites de contagem (testes: SECURITY_ALERT_SCALE=0.01); nunca abaixo de 1. */
const SCALE = Number(process.env.SECURITY_ALERT_SCALE ?? 1);
const scaled = (n: number) => Math.max(1, Math.round(n * SCALE));

/** Os limites dos alertas (janelas de 5 ou 10 minutos). */
export const SECURITY_RULES = {
  /** pedidos em 5 min: pelo menos isto E N vezes a média das últimas 24 h */
  trafficMin: scaled(3000),
  trafficFactor: 5,
  /** pedidos de um só prefixo de IP em 5 min */
  ipFlood: scaled(1500),
  /** 429 (limite de pedidos) de um prefixo em 5 min */
  rateLimited: scaled(100),
  /** entradas falhadas de um prefixo em 10 min */
  bruteForceIp: scaled(20),
  /** entradas falhadas no total em 10 min, de vários prefixos */
  bruteForceGlobal: scaled(100),
  /** recusas (403) de um prefixo em 10 min */
  forbiddenIp: scaled(50),
  /** erros do servidor: % em 5 min, com pelo menos estes pedidos */
  serverErrorPct: 5,
  serverErrorMin: scaled(100),
  /** API sem sinal de vida há estes minutos */
  downMinutes: 3,
  /** um alerta sem novos sinais fecha-se sozinho ao fim de */
  autoResolveMinutes: 30,
};

interface Finding {
  kind: string;
  severity: "WARNING" | "CRITICAL";
  subject: string;
  title: string;
  detail: Record<string, unknown>;
  tenant?: string | null;
}

const KIND_LABELS: Record<string, string> = {
  TRAFFIC_SPIKE: "Pico de tráfego (possível DDoS)",
  IP_FLOOD: "Um endereço a inundar as APIs",
  RATE_LIMITED: "Muitos pedidos travados pelo limite (429)",
  BRUTE_FORCE: "Força bruta nas entradas",
  CREDENTIAL_STUFFING: "Muitas entradas falhadas de vários endereços",
  PROBING: "Muitas recusas de acesso (403)",
  SERVER_ERRORS: "Erros do servidor",
  API_DOWN: "API sem sinal",
};
const ADVICE: Record<string, string> = {
  TRAFFIC_SPIKE: "Confirme se é um evento legítimo (ex.: início das matrículas). Se não for, ative a proteção contra DDoS no proxy/WAF (Cloudflare) e aperte os limites.",
  IP_FLOOD: "Bloqueie o prefixo no proxy/WAF (Cloudflare) se não for um parceiro conhecido.",
  RATE_LIMITED: "O limite de pedidos já está a travar este endereço; se continuar, bloqueie-o no proxy/WAF.",
  BRUTE_FORCE: "As contas visadas ficam bloqueadas temporariamente; bloqueie o prefixo no proxy/WAF e confirme com os colégios.",
  CREDENTIAL_STUFFING: "Tentativas de entrada vindas de muitos endereços: ative o desafio (captcha) no proxy/WAF e avise os colégios.",
  PROBING: "Alguém está a pedir áreas sem permissão: veja de que colégio e se é um utilizador real.",
  SERVER_ERRORS: "Veja os registos da API (Render) e o estado da base de dados.",
  API_DOWN: "Veja o estado do serviço no Render e os registos do último arranque.",
};

/**
 * O4 · ALERTAS. De minuto a minuto, lê a telemetria (prefixos de IP, nunca IPs inteiros) e abre alertas:
 * um por assunto enquanto não estiver resolvido (várias instâncias não os duplicam: índice único parcial).
 * O primeiro sinal de cada alerta vai por email a quem tem "security.alerts". Sem novos sinais durante
 * 30 min, o alerta fecha-se sozinho.
 */
export class SecurityAlerts implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger("SecurityAlerts");
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(
    private readonly db: PrismaClient,
    private readonly telemetry: PlatformTelemetry,
    private readonly mailer: Mailer,
    private readonly siteUrl: string,
  ) {}

  onApplicationBootstrap() {
    if (process.env.SECURITY_ALERTS_ENABLED === "false") return;
    const every = Number(process.env.SECURITY_ALERTS_EVERY_MS ?? 60_000);
    this.timer = setInterval(() => void this.tick(), every);
    this.timer.unref();
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tdb() {
    const db = await this.telemetry.client();
    if (!db) return null;
    const [{ ok }] = await db.$queryRaw<{ ok: boolean }[]>`SELECT to_regclass('security_buckets') IS NOT NULL AS ok`;
    return ok ? db : null;
  }

  /** Uma avaliação: abre/atualiza alertas e fecha os que ficaram calados. */
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const t = await this.tdb();
      if (t) for (const f of await this.evaluate(t)) await this.raise(f);
      await this.db.$executeRaw`
        UPDATE security_alerts SET status = 'RESOLVED', resolved_at = now(), resolved_by_name = 'Automático (sem novos sinais)'
         WHERE status <> 'RESOLVED' AND last_at < now() - make_interval(mins => ${SECURITY_RULES.autoResolveMinutes}::int)`;
    } catch (e) {
      this.logger.warn(`avaliação dos alertas falhou: ${(e as Error).message}`);
    } finally {
      this.busy = false;
    }
  }

  private async evaluate(t: NonNullable<Awaited<ReturnType<SecurityAlerts["tdb"]>>>): Promise<Finding[]> {
    const R = SECURITY_RULES;
    const out: Finding[] = [];
    const sumBy = (kind: string, minutes: number, min: number) =>
      t.$queryRaw<{ ip_prefix: string; n: number; tenants: string[] | null }[]>`
        SELECT ip_prefix, sum(count)::int AS n, array_remove(array_agg(DISTINCT tenant), NULL) AS tenants FROM security_buckets
         WHERE kind = ${kind} AND minute >= now() - make_interval(mins => ${minutes}::int) GROUP BY ip_prefix HAVING sum(count) >= ${min} ORDER BY 2 DESC LIMIT 20`;
    const [[traffic], flood, limited, brute, [authAll], probing, errors, beats] = await Promise.all([
      t.$queryRaw<{ now: number; base: number }[]>`
        SELECT coalesce(sum(count) FILTER (WHERE minute >= now() - interval '5 minutes'), 0)::int AS now,
               (coalesce(sum(count) FILTER (WHERE minute < now() - interval '1 hour'), 0) / 288.0)::float AS base
          FROM security_buckets WHERE kind = 'REQUEST' AND minute >= now() - interval '25 hours'`,
      sumBy("REQUEST", 5, R.ipFlood),
      sumBy("RATE_LIMITED", 5, R.rateLimited),
      sumBy("AUTH_FAILED", 10, R.bruteForceIp),
      t.$queryRaw<{ n: number; prefixes: number }[]>`
        SELECT coalesce(sum(count), 0)::int AS n, count(DISTINCT ip_prefix)::int AS prefixes FROM security_buckets WHERE kind = 'AUTH_FAILED' AND minute >= now() - interval '10 minutes'`,
      sumBy("FORBIDDEN", 10, R.forbiddenIp),
      t.$queryRaw<{ service: string; n: number; c5: number }[]>`
        SELECT service, sum(count)::int AS n, coalesce(sum(count) FILTER (WHERE status_class = 5), 0)::int AS c5 FROM request_buckets
         WHERE minute >= now() - interval '5 minutes' GROUP BY service`,
      t.$queryRaw<{ service: string; last: Date }[]>`
        SELECT service, max(at) AS last FROM heartbeats WHERE at > now() - interval '24 hours' GROUP BY service`,
    ]);
    if (traffic && traffic.now >= Math.max(R.trafficMin, R.trafficFactor * traffic.base)) {
      out.push({ kind: "TRAFFIC_SPIKE", severity: "CRITICAL", subject: "all", title: `${traffic.now} pedidos em 5 minutos (média ${Math.round(traffic.base)})`, detail: { requests: traffic.now, baseline: Math.round(traffic.base) } });
    }
    for (const r of flood) out.push({ kind: "IP_FLOOD", severity: "CRITICAL", subject: r.ip_prefix, title: `${r.n} pedidos em 5 minutos de ${r.ip_prefix}`, detail: { prefix: r.ip_prefix, requests: r.n } });
    for (const r of limited) out.push({ kind: "RATE_LIMITED", severity: "WARNING", subject: r.ip_prefix, title: `${r.n} pedidos travados (429) em 5 minutos de ${r.ip_prefix}`, detail: { prefix: r.ip_prefix, count: r.n, schools: r.tenants ?? [] } });
    for (const r of brute) {
      out.push({ kind: "BRUTE_FORCE", severity: "CRITICAL", subject: r.ip_prefix, title: `${r.n} entradas falhadas em 10 minutos de ${r.ip_prefix}`, detail: { prefix: r.ip_prefix, count: r.n, schools: r.tenants ?? [] }, tenant: r.tenants?.length === 1 ? r.tenants[0] : null });
    }
    if (authAll && authAll.n >= R.bruteForceGlobal && authAll.prefixes >= 3) {
      out.push({ kind: "CREDENTIAL_STUFFING", severity: "CRITICAL", subject: "all", title: `${authAll.n} entradas falhadas em 10 minutos de ${authAll.prefixes} endereços`, detail: { count: authAll.n, prefixes: authAll.prefixes } });
    }
    for (const r of probing) out.push({ kind: "PROBING", severity: "WARNING", subject: r.ip_prefix, title: `${r.n} recusas de acesso (403) em 10 minutos de ${r.ip_prefix}`, detail: { prefix: r.ip_prefix, count: r.n, schools: r.tenants ?? [] } });
    for (const e of errors) {
      if (e.n >= R.serverErrorMin && (e.c5 / e.n) * 100 >= R.serverErrorPct) {
        out.push({ kind: "SERVER_ERRORS", severity: "CRITICAL", subject: e.service, title: `${e.service}: ${Math.round((e.c5 / e.n) * 1000) / 10}% de erros do servidor em 5 minutos`, detail: { service: e.service, requests: e.n, serverErrors: e.c5 } });
      }
    }
    // API sem sinal: só se os sinais deste platform-api (quem avalia) estiverem em dia — se também estiverem
    // atrasados, o problema é a escrita na telemetria (ou a máquina parada), não uma API em baixo
    const own = beats.find((b) => b.service === "platform-api");
    const ownFresh = !!own && (Date.now() - own.last.getTime()) / 60_000 < R.downMinutes;
    for (const b of beats) {
      if (b.service === "platform-api" || !ownFresh) continue;
      const mins = (Date.now() - b.last.getTime()) / 60_000;
      if (mins >= R.downMinutes) out.push({ kind: "API_DOWN", severity: "CRITICAL", subject: b.service, title: `${b.service} sem sinal há ${Math.round(mins)} minutos`, detail: { service: b.service, lastSeenAt: b.last.toISOString() } });
    }
    return out;
  }

  /** Abre o alerta (e avisa por email) ou atualiza o que já está aberto para o mesmo assunto. */
  private async raise(f: Finding) {
    const key = `${f.kind}|${f.subject}`;
    const [row] = await this.db.$queryRaw<{ id: string; inserted: boolean }[]>`
      INSERT INTO security_alerts (id, kind, severity, title, detail, dedupe_key, tenant)
      VALUES (${randomUUID()}::uuid, ${f.kind}, ${f.severity}, ${f.title}, ${JSON.stringify({ ...f.detail, advice: ADVICE[f.kind] })}::jsonb, ${key}, ${f.tenant ?? null})
      ON CONFLICT (dedupe_key) WHERE status <> 'RESOLVED'
      DO UPDATE SET last_at = now(), occurrences = security_alerts.occurrences + 1, title = EXCLUDED.title, detail = EXCLUDED.detail
      RETURNING id, (xmax = 0) AS inserted`;
    if (!row?.inserted) return;
    this.logger.warn(`alerta ${f.severity}: ${KIND_LABELS[f.kind]} — ${f.title}`);
    await this.notify(f).catch((e: unknown) => this.logger.warn(`email do alerta falhou: ${(e as Error).message}`));
    await this.db.$executeRaw`UPDATE security_alerts SET notified_at = now() WHERE id = ${row.id}::uuid`;
  }

  private async notify(f: Finding) {
    const staff = await this.db.staffMember.findMany({
      where: { status: "ACTIVE", email: { not: null }, OR: [{ role: "ADMIN" }, { extraPermissions: { has: "security.alerts" } }] },
      select: { email: true, fullName: true },
      take: 50,
    });
    const button = { label: "Abrir no painel", url: `${this.siteUrl}/painel/monitorizacao/seguranca` };
    for (const s of staff) {
      const heading = `Olá, ${s.fullName.split(" ")[0]}.`;
      const paragraphs = [`${f.severity === "CRITICAL" ? "Alerta crítico" : "Aviso"}: ${KIND_LABELS[f.kind]}.`, f.title, ADVICE[f.kind]];
      await this.mailer
        .send({
          to: { email: s.email!, name: s.fullName },
          subject: `${f.severity === "CRITICAL" ? "Alerta" : "Aviso"}: ${KIND_LABELS[f.kind]} · EduFlow`,
          text: [heading, "", ...paragraphs.flatMap((p) => [p, ""]), `${button.label}: ${button.url}`].join("\n"),
          html: platformEmailHtml({ heading, paragraphs, button, footnote: "Recebe este email porque tem a permissão de receber alertas de segurança." }),
          tags: ["eduflow-platform", "security-alert"],
        })
        .catch(() => undefined);
    }
  }

  // ================================================================ painel

  /** Só os contadores dos alertas abertos (o aviso que aparece em todo o painel; não vai à telemetria). */
  async openCount() {
    const rows = await this.db.$queryRaw<{ severity: string; n: number }[]>`SELECT severity, count(*)::int AS n FROM security_alerts WHERE status = 'OPEN' GROUP BY severity`;
    return { critical: rows.find((r) => r.severity === "CRITICAL")?.n ?? 0, warning: rows.find((r) => r.severity === "WARNING")?.n ?? 0 };
  }

  async view() {
    const alerts = await this.db.securityAlert.findMany({ orderBy: [{ lastAt: "desc" }], take: 100 });
    const list = alerts.map((a) => ({
      id: a.id,
      kind: a.kind,
      kindLabel: KIND_LABELS[a.kind] ?? a.kind,
      severity: a.severity,
      title: a.title,
      detail: a.detail as Record<string, unknown>,
      tenant: a.tenant,
      status: a.status,
      occurrences: a.occurrences,
      firstAt: a.firstAt.toISOString(),
      lastAt: a.lastAt.toISOString(),
      notifiedAt: a.notifiedAt?.toISOString() ?? null,
      acknowledgedBy: a.acknowledgedByName,
      acknowledgedAt: a.acknowledgedAt?.toISOString() ?? null,
      resolvedBy: a.resolvedByName,
      resolvedAt: a.resolvedAt?.toISOString() ?? null,
    }));
    const t = await this.tdb().catch(() => null);
    const [hourly, prefixes] = t
      ? await Promise.all([
          t.$queryRaw<{ at: Date; auth: number; forbidden: number; limited: number; errors: number }[]>`
            SELECT date_trunc('hour', minute AT TIME ZONE 'Africa/Luanda') AS at,
                   coalesce(sum(count) FILTER (WHERE kind = 'AUTH_FAILED'), 0)::int AS auth, coalesce(sum(count) FILTER (WHERE kind = 'FORBIDDEN'), 0)::int AS forbidden,
                   coalesce(sum(count) FILTER (WHERE kind = 'RATE_LIMITED'), 0)::int AS limited, coalesce(sum(count) FILTER (WHERE kind = 'SERVER_ERROR'), 0)::int AS errors
              FROM security_buckets WHERE minute >= now() - interval '24 hours' AND kind <> 'REQUEST' GROUP BY 1 ORDER BY 1`,
          t.$queryRaw<{ ip_prefix: string; requests: number; auth: number; limited: number; forbidden: number }[]>`
            SELECT ip_prefix, coalesce(sum(count) FILTER (WHERE kind = 'REQUEST'), 0)::int AS requests, coalesce(sum(count) FILTER (WHERE kind = 'AUTH_FAILED'), 0)::int AS auth,
                   coalesce(sum(count) FILTER (WHERE kind = 'RATE_LIMITED'), 0)::int AS limited, coalesce(sum(count) FILTER (WHERE kind = 'FORBIDDEN'), 0)::int AS forbidden
              FROM security_buckets WHERE minute >= now() - interval '24 hours' GROUP BY 1 ORDER BY 3 DESC, 2 DESC LIMIT 15`,
        ])
      : [[], []];
    return {
      telemetry: !!t,
      rules: SECURITY_RULES,
      open: list.filter((a) => a.status !== "RESOLVED"),
      recent: list.filter((a) => a.status === "RESOLVED").slice(0, 30),
      hourly: hourly.map((h) => ({ at: h.at.toISOString(), authFailed: h.auth, forbidden: h.forbidden, rateLimited: h.limited, serverErrors: h.errors })),
      prefixes: prefixes.map((p) => ({ prefix: p.ip_prefix, requests: p.requests, authFailed: p.auth, rateLimited: p.limited, forbidden: p.forbidden })),
    };
  }

  /** "OK" | "NOT_FOUND" | "INVALID_STATE" (já não está aberto). */
  async acknowledge(id: string, staff: { name: string }) {
    if (!(await this.db.securityAlert.findUnique({ where: { id }, select: { id: true } }))) return "NOT_FOUND" as const;
    const n = await this.db.$executeRaw`UPDATE security_alerts SET status = 'ACKNOWLEDGED', acknowledged_by_name = ${staff.name}, acknowledged_at = now() WHERE id = ${id}::uuid AND status = 'OPEN'`;
    return n > 0 ? ("OK" as const) : ("INVALID_STATE" as const);
  }

  /** "OK" | "NOT_FOUND" | "INVALID_STATE" (já resolvido). */
  async resolve(id: string, staff: { name: string }) {
    if (!(await this.db.securityAlert.findUnique({ where: { id }, select: { id: true } }))) return "NOT_FOUND" as const;
    const n = await this.db.$executeRaw`UPDATE security_alerts SET status = 'RESOLVED', resolved_by_name = ${staff.name}, resolved_at = now() WHERE id = ${id}::uuid AND status <> 'RESOLVED'`;
    return n > 0 ? ("OK" as const) : ("INVALID_STATE" as const);
  }
}
