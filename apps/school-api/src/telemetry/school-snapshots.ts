import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import type { PrismaClient as TenantClient } from ".prisma/tenant-client";
import { TenantConnections } from "../tenancy/tenant-connections";
import { TenantDirectory } from "../tenancy/tenant-directory";
import { SchoolTelemetry } from "./school-telemetry";

/** de quanto em quanto tempo se vê se falta o retrato de hoje (cada colégio: um por dia) */
const SNAPSHOT_EVERY_MS = Number(process.env.TELEMETRY_SNAPSHOT_MS ?? 15 * 60_000);

type Counts = {
  staff_total: number; staff_active: number; staff_invited: number; staff_never_logged: number; staff_seen_7d: number; staff_seen_30d: number;
  family_total: number; family_active: number; family_pending: number; family_never_logged: number; family_seen_7d: number; family_seen_30d: number;
  students_total: number; students_enrolled: number; employees_total: number;
};

/** dia de Luanda (AAAA-MM-DD) */
const luandaDay = (d = new Date()) => new Date(d.getTime() + 60 * 60_000).toISOString().slice(0, 10);

/**
 * O2 · RETRATO DIÁRIO de cada colégio para a telemetria: contas da equipa e das famílias (ativas, por ativar,
 * que nunca entraram, vistas nos últimos 7/30 dias), alunos e funcionários. Só números — nada pessoal.
 * Conta-se na BD de cada colégio (só leitura) e insere-se com o utilizador de telemetria que só insere.
 * Corre em todas as instâncias sem coordenação: se houver dois retratos no mesmo dia, o painel usa o último.
 */
@Injectable()
export class SchoolSnapshots implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger("Telemetry");
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  /** colégio → dia do último retrato enviado por esta instância */
  private readonly done = new Map<string, string>();
  private warned = false;

  constructor(
    private readonly telemetry: SchoolTelemetry,
    private readonly directory: TenantDirectory,
    private readonly connections: TenantConnections,
  ) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => void this.tick(), SNAPSHOT_EVERY_MS);
    this.timer.unref();
    // o primeiro pouco depois de arrancar (o de hoje pode já existir: o painel usa o último do dia)
    setTimeout(() => void this.tick(), Math.min(SNAPSHOT_EVERY_MS, 30_000)).unref();
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Uma volta: os colégios ativos que ainda não têm o retrato de hoje. À mão (painel, N3) com force:
   * tira um retrato novo de todos (o painel usa o último do dia).
   */
  async tick(force = false): Promise<{ ran: boolean; configured: boolean; schools: number; sent: number; failed: number }> {
    const r = { ran: false, configured: true, schools: 0, sent: 0, failed: 0 };
    if (this.busy) return r;
    this.busy = true;
    r.ran = true;
    try {
      const out = await this.telemetry.executor();
      if (!out) {
        r.configured = false;
        return r; // telemetria por configurar
      }
      const day = luandaDay();
      const slugs = await this.directory.activeSlugs();
      r.schools = slugs.length;
      for (const slug of slugs) {
        if (!force && this.done.get(slug) === day) continue;
        try {
          const entry = await this.directory.findBySlug(slug);
          if (!entry) continue;
          const c = await this.count(this.connections.get(entry));
          await out.$executeRawUnsafe(
            `INSERT INTO school_snapshots (at, day, tenant, staff_total, staff_active, staff_invited, staff_never_logged, staff_seen_7d, staff_seen_30d,
               family_total, family_active, family_pending, family_never_logged, family_seen_7d, family_seen_30d, students_total, students_enrolled, employees_total)
             VALUES (now(), $1::date, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
            day, slug, c.staff_total, c.staff_active, c.staff_invited, c.staff_never_logged, c.staff_seen_7d, c.staff_seen_30d,
            c.family_total, c.family_active, c.family_pending, c.family_never_logged, c.family_seen_7d, c.family_seen_30d, c.students_total, c.students_enrolled, c.employees_total,
          );
          this.done.set(slug, day);
          r.sent++;
        } catch (e) {
          r.failed++;
          const code = (e as { meta?: { code?: string }; code?: string }).meta?.code;
          if (code === "42P01") {
            // BD de telemetria ainda no esquema v1 (o provisioner atualiza-a) ou colégio sem as tabelas: avisa uma vez
            if (!this.warned) this.logger.warn(`retratos dos colégios ainda não disponíveis (${(e as Error).message.split("\n").pop()})`);
            this.warned = true;
            return r;
          }
          this.logger.warn(`retrato de ${slug} falhou: ${(e as Error).message}`);
        }
      }
    } catch (e) {
      r.failed++;
      this.logger.warn(`retratos dos colégios: ${(e as Error).message}`);
    } finally {
      this.busy = false;
    }
    return r;
  }

  private async count(db: TenantClient): Promise<Counts> {
    const [r] = await db.$queryRawUnsafe<Counts[]>(`
      SELECT
        (SELECT count(*) FROM school_users)::int AS staff_total,
        (SELECT count(*) FROM school_users WHERE status = 'ACTIVE')::int AS staff_active,
        (SELECT count(*) FROM school_users WHERE status = 'INVITED')::int AS staff_invited,
        (SELECT count(*) FROM school_users WHERE status = 'ACTIVE' AND last_login_at IS NULL)::int AS staff_never_logged,
        (SELECT count(*) FROM school_users WHERE last_login_at >= now() - interval '7 days')::int AS staff_seen_7d,
        (SELECT count(*) FROM school_users WHERE last_login_at >= now() - interval '30 days')::int AS staff_seen_30d,
        (SELECT count(*) FROM family_accounts)::int AS family_total,
        (SELECT count(*) FROM family_accounts WHERE status = 'ACTIVE')::int AS family_active,
        (SELECT count(*) FROM family_accounts WHERE status = 'PENDING')::int AS family_pending,
        (SELECT count(*) FROM family_accounts WHERE status = 'ACTIVE' AND last_login_at IS NULL)::int AS family_never_logged,
        (SELECT count(*) FROM family_accounts WHERE last_login_at >= now() - interval '7 days')::int AS family_seen_7d,
        (SELECT count(*) FROM family_accounts WHERE last_login_at >= now() - interval '30 days')::int AS family_seen_30d,
        (SELECT count(*) FROM students)::int AS students_total,
        (SELECT count(*) FROM students WHERE status = 'ENROLLED')::int AS students_enrolled,
        (SELECT count(*) FROM employees)::int AS employees_total`);
    return r;
  }
}
