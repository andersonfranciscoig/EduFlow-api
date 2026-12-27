import { Logger } from "@nestjs/common";
import { Prisma, type PrismaClient } from ".prisma/platform-client";
import { isTeamCategory, isTeamKind, kindsFor, TEAM_KINDS, type TeamKind, teamInboxFilters, teamKindsOf } from "../domain/catalog";

/** Um aviso encontrado no estado da plataforma (o mesmo assunto = a mesma chave). */
interface Finding {
  kind: TeamKind;
  key: string;
  title: string;
  body: string | null;
  link: string;
  at: Date;
  /** nunca a esta pessoa (ex.: quem entrou na equipa não é avisado da própria entrada) */
  except?: string;
}

const money = (n: number) => `${new Intl.NumberFormat("pt-PT").format(n).replace(/\u00a0/g, " ")} Kz`;
const day = (d: Date) => d.toLocaleDateString("pt-PT", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Africa/Luanda" });
const ymd = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Africa/Luanda" });
const ts = (d: Date | null | undefined) => String((d ?? new Date(0)).getTime());
const METHODS: Record<string, string> = { REFERENCIA: "pagamento por referência", EXPRESS: "Multicaixa Express" };
const TRIGGERS: Record<string, string> = { MANUAL: "Pedida pela equipa", AUTOMATIC: "Automática", PRE_RESTORE: "Antes de um restauro" };

/**
 * N2 · NOTIFICAÇÕES DA EQUIPA. Não há tarefas periódicas (plano gratuito): quando alguém da equipa usa o
 * painel, o platform-api percorre o estado da plataforma (pedidos, comprovativos, alertas, a fila e as
 * cópias do provisioner…) e entrega a cada pessoa, pelas suas permissões, o que ainda não recebeu. A chave
 * de cada assunto garante que nada chega duas vezes (também com várias instâncias).
 * Os emails que já existiam continuam iguais; isto é a caixa no painel.
 */
export class TeamNotifications {
  private readonly logger = new Logger("TeamNotifications");
  private last = 0;
  private running: Promise<void> | null = null;

  constructor(
    private readonly db: PrismaClient,
    /** intervalo mínimo entre varrimentos automáticos (o da caixa é sempre feito) */
    private readonly minIntervalMs = 30_000,
  ) {}

  // ================================================================ caixa

  async inbox(staff: { id: string; permissions: readonly string[] }, f: { category?: string; kind?: string; unread?: boolean } = {}) {
    await this.sweep(true);
    const mine = kindsFor(staff.permissions);
    const kind = f.kind && isTeamKind(f.kind) && mine.includes(f.kind) ? f.kind : null;
    const category = !kind && f.category && isTeamCategory(f.category) ? f.category : null;
    const kinds = kind ? [kind] : category ? teamKindsOf(category).filter((k) => mine.includes(k)) : mine;
    const unreadOnly = f.unread ? Prisma.sql`AND read_at IS NULL` : Prisma.empty;
    const [items, counts] = await Promise.all([
      this.db.$queryRaw<{ id: string; kind: string; title: string; body: string | null; link: string | null; read_at: Date | null; created_at: Date }[]>`
        SELECT id, kind, title, body, link, read_at, created_at FROM team_notifications
         WHERE staff_id = ${staff.id}::uuid AND kind = ANY(${kinds}::text[]) ${unreadOnly} ORDER BY created_at DESC LIMIT 100`,
      this.counts(staff.id, mine),
    ]);
    return {
      unread: counts.reduce((n, c) => n + c.unread, 0),
      filter: { category: kind ? TEAM_KINDS[kind].category : category, kind, unread: !!f.unread },
      filters: teamInboxFilters(counts),
      items: items.map((n) => ({
        id: n.id,
        kind: n.kind,
        kindLabel: isTeamKind(n.kind) ? TEAM_KINDS[n.kind].label : n.kind,
        category: isTeamKind(n.kind) ? TEAM_KINDS[n.kind].category : null,
        title: n.title,
        body: n.body,
        link: n.link,
        read: !!n.read_at,
        createdAt: n.created_at.toISOString(),
      })),
    };
  }

  /** O n.º por ler (o menu do painel pede-o em cada página: varre no máximo a cada 30 s). */
  async unread(staff: { id: string; permissions: readonly string[] }) {
    await this.sweep(false);
    const counts = await this.counts(staff.id, kindsFor(staff.permissions));
    return { unread: counts.reduce((n, c) => n + c.unread, 0) };
  }

  async markRead(staff: { id: string; permissions: readonly string[] }, ids: string[] | null) {
    const marked = ids
      ? await this.db.$executeRaw`UPDATE team_notifications SET read_at = now() WHERE staff_id = ${staff.id}::uuid AND read_at IS NULL AND id = ANY(${ids}::uuid[])`
      : await this.db.$executeRaw`UPDATE team_notifications SET read_at = now() WHERE staff_id = ${staff.id}::uuid AND read_at IS NULL`;
    return { marked, ...(await this.unreadNoSweep(staff)) };
  }

  private async unreadNoSweep(staff: { id: string; permissions: readonly string[] }) {
    const counts = await this.counts(staff.id, kindsFor(staff.permissions));
    return { unread: counts.reduce((n, c) => n + c.unread, 0) };
  }

  /** Só os tipos que a pessoa ainda pode receber (quem perdeu uma permissão deixa de os ver). */
  private counts(staffId: string, kinds: TeamKind[]) {
    return this.db.$queryRaw<{ kind: string; total: number; unread: number }[]>`
      SELECT kind, count(*)::int AS total, count(*) FILTER (WHERE read_at IS NULL)::int AS unread FROM team_notifications
       WHERE staff_id = ${staffId}::uuid AND kind = ANY(${kinds}::text[]) GROUP BY kind`;
  }

  // ================================================================ varrimento

  /** Percorre o estado da plataforma e entrega o que falta (um varrimento de cada vez por instância). */
  async sweep(force: boolean) {
    if (this.running) return this.running;
    if (!force && Date.now() - this.last < this.minIntervalMs) return;
    this.running = (async () => {
      try {
        const findings = await this.findings();
        const recipients = new Map<TeamKind, string[]>();
        for (const f of findings) {
          if (!recipients.has(f.kind)) recipients.set(f.kind, await this.recipients(f.kind));
          const ids = recipients.get(f.kind)!.filter((id) => id !== f.except);
          if (!ids.length) continue;
          await this.db.$executeRaw`
            INSERT INTO team_notifications (id, staff_id, kind, title, body, link, dedupe_key, created_at)
            SELECT gen_random_uuid(), s.id, ${f.kind}, ${f.title.slice(0, 200)}, ${f.body?.slice(0, 600) ?? null}, ${f.link}, ${f.key}, LEAST(${f.at}::timestamptz, now())
              FROM unnest(${ids}::uuid[]) AS s(id)
            ON CONFLICT (staff_id, dedupe_key) DO NOTHING`;
        }
        this.last = Date.now();
      } catch (e) {
        this.logger.warn(`varrimento das notificações da equipa falhou: ${(e as Error).message}`);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  /** Quem recebe um tipo: contas ativas, administradores ou gestores com uma das permissões. */
  private async recipients(kind: TeamKind) {
    const perms = [...TEAM_KINDS[kind].permissions];
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      SELECT id FROM staff_members WHERE status = 'ACTIVE' AND (role = 'ADMIN' OR extra_permissions && ${perms}::text[])`;
    return rows.map((r) => r.id);
  }

  private async findings(): Promise<Finding[]> {
    const q = <T>(sql: Prisma.Sql) => this.db.$queryRaw<T[]>(sql);
    const [requests, proofs, ending, suspended, credits, renewals, partnersEnded, methods, failedJobs, waitingJobs, backups, restores, servers, alerts, staff] = await Promise.all([
      q<{ id: string; name: string; province: string; owner_name: string; created_at: Date }>(Prisma.sql`
        SELECT id, name, province, owner_name, created_at FROM schools WHERE status = 'PENDING_REVIEW' ORDER BY created_at DESC LIMIT 50`),
      q<{ id: string; number: string; total: number; kind: string; at: Date | null; school_id: string; name: string }>(Prisma.sql`
        SELECT o.id, o.number, o.total, o.kind, o.proof_submitted_at AS at, s.id AS school_id, s.name FROM subscription_orders o JOIN schools s ON s.id = o.school_id
         WHERE o.status = 'PROOF_SUBMITTED' ORDER BY o.proof_submitted_at DESC NULLS LAST LIMIT 50`),
      q<{ id: string; name: string; ends: Date }>(Prisma.sql`
        SELECT id, name, subscription_ends_at AS ends FROM schools
         WHERE status = 'ACTIVE' AND subscription_ends_at > now() AND subscription_ends_at <= now() + interval '7 days' LIMIT 50`),
      q<{ id: string; name: string; at: Date }>(Prisma.sql`
        SELECT id, name, suspended_at AS at FROM schools WHERE status = 'SUSPENDED' AND suspension_cause = 'EXPIRED' AND suspended_at > now() - interval '30 days' LIMIT 50`),
      q<{ id: string; number: string; package_name: string; emails: number; price: number; at: Date | null; name: string }>(Prisma.sql`
        SELECT o.id, o.number, o.package_name, o.emails, o.price, o.proof_submitted_at AS at, s.name FROM email_credit_orders o JOIN schools s ON s.id = o.school_id
         WHERE o.status = 'PROOF_SUBMITTED' LIMIT 50`),
      q<{ id: string; at: Date; name: string }>(Prisma.sql`
        SELECT c.id, c.renewal_requested_at AS at, s.name FROM partner_contracts c JOIN schools s ON s.id = c.school_id
         WHERE c.status = 'ACTIVE' AND c.renewal_requested_at IS NOT NULL LIMIT 50`),
      q<{ id: string; at: Date; name: string }>(Prisma.sql`
        SELECT c.id, c.ended_at AS at, s.name FROM partner_contracts c JOIN schools s ON s.id = c.school_id
         WHERE c.status = 'ENDED' AND c.ended_by_kind = 'SCHOOL' AND c.ended_at > now() - interval '30 days' LIMIT 50`),
      q<{ id: string; method: string; at: Date; name: string; by: string | null }>(Prisma.sql`
        SELECT r.id, r.method, r.requested_at AS at, s.name, r.requested_by_name AS by FROM payment_integration_requests r JOIN schools s ON s.id = r.school_id
         WHERE r.status = 'WAITING' LIMIT 50`),
      q<{ id: string; school_id: string; school_name: string; attempts: number; at: Date }>(Prisma.sql`
        SELECT id, school_id, school_name, attempts, updated_at AS at FROM tenant_provisioning_jobs WHERE status = 'FAILED' LIMIT 50`),
      q<{ id: string; school_id: string; school_name: string; server: boolean; at: Date }>(Prisma.sql`
        SELECT id, school_id, school_name, server_id IS NOT NULL AS server, updated_at AS at FROM tenant_provisioning_jobs
         WHERE status = 'PENDING' AND updated_at < now() - interval '15 minutes' LIMIT 50`),
      q<{ id: string; trigger: string; at: Date; school_id: string; name: string }>(Prisma.sql`
        SELECT b.id, b.trigger::text AS trigger, coalesce(b.completed_at, b.created_at) AS at, s.id AS school_id, s.name FROM database_backups b JOIN schools s ON s.id = b.school_id
         WHERE b.status = 'FAILED' AND b.created_at > now() - interval '14 days' LIMIT 50`),
      q<{ id: string; rolled_back: boolean; at: Date; school_id: string; name: string }>(Prisma.sql`
        SELECT r.id, r.rolled_back, coalesce(r.completed_at, r.created_at) AS at, s.id AS school_id, s.name FROM database_restores r JOIN schools s ON s.id = r.school_id
         WHERE r.status = 'FAILED' AND r.created_at > now() - interval '14 days' LIMIT 50`),
      q<{ id: string; name: string; failures: number; at: Date | null }>(Prisma.sql`
        SELECT id, name, consecutive_failures AS failures, last_checked_at AS at FROM database_servers WHERE status = 'ACTIVE' AND health = 'UNREACHABLE' LIMIT 50`),
      q<{ id: string; severity: string; title: string; at: Date }>(Prisma.sql`
        SELECT id, severity, title, first_at AS at FROM security_alerts WHERE status = 'OPEN' ORDER BY first_at DESC LIMIT 50`),
      q<{ id: string; full_name: string; role: string; status: string; at: Date }>(Prisma.sql`
        SELECT id, full_name, role::text AS role, status::text AS status, created_at AS at FROM staff_members
         WHERE (status = 'PENDING_APPROVAL' OR (status = 'ACTIVE' AND created_at > now() - interval '14 days'))
           AND (SELECT count(*) FROM staff_members) > 1 LIMIT 50`),
    ]);
    const now = new Date();
    const out: Finding[] = [];
    for (const r of requests)
      out.push({ kind: "SCHOOL_REQUEST", key: `school-request:${r.id}`, title: `Novo pedido de adesão: ${r.name}`, body: `${r.province} · responsável ${r.owner_name}`, link: `/painel/colegios/${r.id}`, at: r.created_at });
    for (const r of proofs)
      out.push({ kind: "SUBSCRIPTION_PROOF", key: `order-proof:${r.id}:${ts(r.at)}`, title: `Comprovativo por validar: ${r.name}`, body: `${money(r.total)} · pedido ${r.number}${r.kind === "RENEWAL" ? " (renovação)" : ""}. Validar em 48 horas.`, link: `/painel/colegios/${r.school_id}`, at: r.at ?? now });
    for (const r of ending)
      out.push({ kind: "SUBSCRIPTION_ENDING", key: `sub-ending:${r.id}:${ymd(r.ends)}`, title: `Subscrição a terminar: ${r.name}`, body: `Termina a ${day(r.ends)}.`, link: `/painel/colegios/${r.id}`, at: now });
    for (const r of suspended)
      out.push({ kind: "SUBSCRIPTION_ENDING", key: `sub-suspended:${r.id}:${ts(r.at)}`, title: `Portal desativado: ${r.name}`, body: "A subscrição terminou e não foi renovada. Os dados continuam guardados.", link: `/painel/colegios/${r.id}`, at: r.at });
    for (const r of credits)
      out.push({ kind: "EMAIL_CREDITS", key: `credits-proof:${r.id}:${ts(r.at)}`, title: `Créditos de email por validar: ${r.name}`, body: `${r.package_name} (${new Intl.NumberFormat("pt-PT").format(r.emails)} emails) · ${money(r.price)} · pedido ${r.number}.`, link: "/painel/faturacao?passo=creditos-email", at: r.at ?? now });
    for (const r of renewals)
      out.push({ kind: "PARTNERS", key: `partner-renewal:${r.id}:${ts(r.at)}`, title: `Renovação de contrato de parceiro: ${r.name}`, body: "Reveja os serviços e os preços e aprove a renovação.", link: "/painel/parceiros", at: r.at });
    for (const r of partnersEnded)
      out.push({ kind: "PARTNERS", key: `partner-ended:${r.id}`, title: `Parceiro passou a cliente normal: ${r.name}`, body: "Terminou o contrato de parceiro: escolhe um plano na renovação.", link: "/painel/parceiros", at: r.at });
    for (const r of methods)
      out.push({ kind: "PAYMENT_METHODS", key: `payment-method:${r.id}:${ts(r.at)}`, title: `Pedido de ${METHODS[r.method] ?? r.method}: ${r.name}`, body: r.by ? `Pedido por ${r.by}.` : null, link: "/painel/faturacao?passo=lista-de-espera", at: r.at });
    // o erro não vai na notificação (pode ter detalhes da ligação): vê-se na ficha do colégio
    for (const r of failedJobs)
      out.push({ kind: "PROVISIONING", key: `provisioning-failed:${r.id}:${ts(r.at)}`, title: `Falhou a base de dados: ${r.school_name}`, body: `Tentativa ${r.attempts}. Veja o erro na ficha do colégio e volte a correr o provisioner.`, link: `/painel/colegios/${r.school_id}`, at: r.at });
    for (const r of waitingJobs)
      out.push({
        kind: "PROVISIONING",
        key: `provisioning-waiting:${r.id}:${ts(r.at)}`,
        title: `À espera do provisioner: ${r.school_name}`,
        body: r.server ? "A base de dados ainda não foi criada: no plano gratuito, o provisioner corre à mão." : "O colégio ainda não tem servidor de base de dados atribuído.",
        link: `/painel/colegios/${r.school_id}`,
        at: r.at,
      });
    for (const r of backups)
      out.push({ kind: "BACKUPS", key: `backup-failed:${r.id}`, title: `Falhou uma cópia de segurança: ${r.name}`, body: `${TRIGGERS[r.trigger] ?? r.trigger}. Veja o erro nas cópias do colégio.`, link: `/painel/colegios/${r.school_id}`, at: r.at });
    for (const r of restores)
      out.push({ kind: "BACKUPS", key: `restore-failed:${r.id}`, title: `Falhou um restauro: ${r.name}`, body: r.rolled_back ? "A base de dados voltou ao estado anterior." : "Confirme o estado da base de dados do colégio.", link: `/painel/colegios/${r.school_id}`, at: r.at });
    for (const r of servers)
      out.push({ kind: "DATABASE_SERVERS", key: `server-unreachable:${r.id}:${ymd(r.at ?? now)}`, title: `Servidor sem resposta: ${r.name}`, body: `${r.failures} teste${r.failures === 1 ? "" : "s"} de ligação falhado${r.failures === 1 ? "" : "s"} seguidos.`, link: `/painel/bases-de-dados/${r.id}`, at: r.at ?? now });
    for (const r of alerts)
      out.push({ kind: "SECURITY_ALERTS", key: `security-alert:${r.id}`, title: `${r.severity === "CRITICAL" ? "Alerta crítico" : "Aviso"}: ${r.title}`, body: "Veja o alerta e o que fazer na monitorização.", link: "/painel/monitorizacao/seguranca", at: r.at });
    for (const r of staff)
      out.push(
        r.status === "PENDING_APPROVAL"
          ? { kind: "STAFF", key: `staff-pending:${r.id}`, title: `Conta à espera de aprovação: ${r.full_name}`, body: null, link: `/painel/equipa/${r.id}`, at: r.at, except: r.id }
          : { kind: "STAFF", key: `staff-joined:${r.id}`, title: `${r.full_name} entrou na equipa`, body: `Papel: ${r.role === "ADMIN" ? "Administrador" : "Gestor"}.`, link: `/painel/equipa/${r.id}`, at: r.at, except: r.id },
      );
    return out;
  }
}
