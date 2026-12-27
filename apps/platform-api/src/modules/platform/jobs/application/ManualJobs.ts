import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import type { PrismaClient } from ".prisma/platform-client";
import { DomainError } from "../../../../../../../libs/kernel/src/domain/DomainError";
import { fail, ok, type Result } from "../../../../../../../libs/kernel/src/domain/Result";
import { redactSecrets } from "../../../../../../../libs/kernel/src/infrastructure/safe-errors";
import { isManualJob, JOB_GROUPS, MANUAL_JOBS, type ManualJob } from "../domain/catalog";
import type { GithubActions, WorkflowRun } from "../infrastructure/github-actions";
import type { SchoolApiJobsClient } from "../infrastructure/school-api-jobs";

export type JobsErrorCode = "NOT_FOUND" | "FORBIDDEN" | "NOT_AVAILABLE" | "ALREADY_RUNNING";
const err = (code: JobsErrorCode, message: string) => new DomainError(code, message);

type Staff = { id: string; fullName: string; permissions: readonly string[] };
interface RunRow {
  id: string;
  job: string;
  status: string;
  requested_by_name: string;
  summary: string | null;
  error: string | null;
  started_at: Date;
  finished_at: Date | null;
}

/** As tarefas da própria plataforma (corre-as cá dentro). */
export interface PlatformJobs {
  subscriptions(): Promise<string>;
  securityAlerts(): Promise<string>;
}

/** uma execução sem resposta há mais do que isto conta como interrompida (ex.: a instância reiniciou) */
const STALE_MINUTES = 30;

/**
 * N3 · CORRER À MÃO as tarefas automáticas. Cada execução fica registada (quem, quando, resultado) e só
 * pode haver uma de cada tarefa de cada vez. O pedido responde logo; a tarefa continua em segundo plano
 * e o painel acompanha o estado.
 */
export class ManualJobs {
  private readonly logger = new Logger("ManualJobs");

  constructor(
    private readonly db: PrismaClient,
    private readonly platform: PlatformJobs,
    private readonly school: SchoolApiJobsClient,
    private readonly github: GithubActions,
  ) {}

  private availability(job: ManualJob): string | null {
    const r = MANUAL_JOBS[job].runner;
    if (r === "SCHOOL_API" && !this.school.configured) return "Falta o endereço do school-api no platform-api (SCHOOL_API_URL).";
    if (r === "GITHUB" && !this.github.configured) return "Sem token do GitHub: corra à mão (instruções ao lado) ou configure o token para usar o botão.";
    if (r === "PROVISIONER") return "O provisioner não se liga à internet: corre num computador da equipa (instruções ao lado).";
    return null;
  }

  async list(staff: Staff) {
    const jobs = (Object.keys(MANUAL_JOBS) as ManualJob[]).filter((j) => staff.permissions.includes(MANUAL_JOBS[j].view));
    await this.expireStale();
    const runs = jobs.length
      ? await this.db.$queryRaw<RunRow[]>`
          SELECT id, job, status, requested_by_name, summary, error, started_at, finished_at FROM (
            SELECT *, row_number() OVER (PARTITION BY job ORDER BY started_at DESC) AS n FROM manual_job_runs WHERE job = ANY(${jobs}::text[])
          ) r WHERE n <= 5 ORDER BY started_at DESC`
      : [];
    const out = [];
    for (const key of jobs) {
      const info = MANUAL_JOBS[key];
      const unavailable = this.availability(key);
      out.push({
        key,
        group: info.group,
        groupLabel: JOB_GROUPS[info.group],
        runner: info.runner,
        label: info.label,
        description: info.description,
        automatic: info.automatic,
        available: !unavailable,
        unavailableReason: unavailable,
        canRun: !!info.run && staff.permissions.includes(info.run),
        runs: runs.filter((r) => r.job === key).map(view),
        ...(key === "BACKUPS" ? { backups: await this.backupsState() } : {}),
        ...(key === "PROVISIONER" ? { provisioner: await this.provisionerState() } : {}),
      });
    }
    return { jobs: out };
  }

  async run(job: string, staff: Staff): Promise<Result<ReturnType<typeof view>, DomainError<JobsErrorCode>>> {
    if (!isManualJob(job)) return fail(err("NOT_FOUND", "Tarefa desconhecida."));
    const info = MANUAL_JOBS[job];
    if (!staff.permissions.includes(info.view) || !info.run || !staff.permissions.includes(info.run)) return fail(err("FORBIDDEN", "Não tem permissão para correr esta tarefa."));
    const unavailable = this.availability(job);
    if (unavailable) return fail(err("NOT_AVAILABLE", unavailable));
    await this.expireStale();
    const [row] = await this.db.$queryRaw<RunRow[]>`
      INSERT INTO manual_job_runs (id, job, status, requested_by_id, requested_by_name) VALUES (${randomUUID()}::uuid, ${job}, 'RUNNING', ${staff.id}::uuid, ${staff.fullName.slice(0, 120)})
      ON CONFLICT (job) WHERE status = 'RUNNING' DO NOTHING
      RETURNING id, job, status, requested_by_name, summary, error, started_at, finished_at`;
    if (!row) return fail(err("ALREADY_RUNNING", "Esta tarefa já está a correr. Aguarde que termine."));
    this.logger.log(`${job} corrida à mão por ${staff.fullName}`);
    void this.execute(row.id, job, { id: staff.id, name: staff.fullName });
    return ok(view(row));
  }

  private async execute(id: string, job: ManualJob, staff: { id: string; name: string }) {
    let status = "DONE";
    let summary: string | null = null;
    let error: string | null = null;
    try {
      switch (job) {
        case "SUBSCRIPTIONS":
          summary = await this.platform.subscriptions();
          break;
        case "SECURITY_ALERTS":
          summary = await this.platform.securityAlerts();
          break;
        case "SCHOOL_DAILY":
        case "SCHOOL_SNAPSHOTS": {
          const r = await this.school.run(job, staff);
          summary = r.summary;
          if (r.failed > 0) status = "PARTIAL";
          break;
        }
        case "BACKUPS":
          await this.github.dispatch();
          summary = "Pedido enviado ao GitHub Actions: a execução aparece na lista dentro de alguns segundos (demora alguns minutos).";
          break;
        case "PROVISIONER":
          throw new Error("O provisioner não se corre pelo painel.");
      }
    } catch (e) {
      status = "FAILED";
      error = redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 500);
      this.logger.warn(`${job} (à mão) falhou: ${error}`);
    }
    await this.db.$executeRaw`
      UPDATE manual_job_runs SET status = ${status}, summary = ${summary?.slice(0, 500) ?? null}, error = ${error}, finished_at = now() WHERE id = ${id}::uuid AND status = 'RUNNING'`.catch((e: Error) =>
      this.logger.warn(`não foi possível registar o fim de ${job}: ${e.message}`),
    );
  }

  private expireStale() {
    const message = `Interrompida: sem resposta durante ${STALE_MINUTES} min (o serviço pode ter reiniciado).`;
    return this.db.$executeRaw`
      UPDATE manual_job_runs SET status = 'FAILED', error = ${message}, finished_at = now()
       WHERE status = 'RUNNING' AND started_at < now() - make_interval(mins => ${STALE_MINUTES}::int)`;
  }

  // ---------------------------------------------------------------- estado (sem dados dos colégios)

  private async backupsState() {
    const [s] = await this.db.$queryRaw<{ schools: number; fresh: number; failed: number; pending: number; last: Date | null }[]>`
      SELECT (SELECT count(td.school_id) FROM tenant_databases td)::int AS schools,
             (SELECT count(td.school_id) FROM tenant_databases td WHERE EXISTS (
                SELECT 1 FROM database_backups b WHERE b.school_id = td.school_id AND b.status = 'DONE' AND b.completed_at > now() - interval '26 hours'))::int AS fresh,
             (SELECT count(*) FROM database_backups WHERE status = 'FAILED' AND created_at > now() - interval '24 hours')::int AS failed,
             (SELECT count(*) FROM database_backups WHERE status IN ('PENDING', 'RUNNING'))::int AS pending,
             (SELECT max(completed_at) FROM database_backups WHERE status = 'DONE') AS last`;
    let runs: WorkflowRun[] | null = null;
    let runsError: string | null = null;
    if (this.github.configured) {
      try {
        runs = await this.github.runs();
      } catch (e) {
        runsError = (e as Error).message;
      }
    }
    return {
      schools: s?.schools ?? 0,
      withRecentBackup: s?.fresh ?? 0,
      failedLast24h: s?.failed ?? 0,
      pending: s?.pending ?? 0,
      lastBackupAt: s?.last?.toISOString() ?? null,
      github: { configured: this.github.configured, repo: this.github.repo, workflow: this.github.workflow, pageUrl: this.github.pageUrl, runs, runsError },
      manual: [
        { title: "No site do GitHub", steps: ["Abra Actions → «Cópias de segurança».", "Carregue em «Run workflow», escolha o ramo main e confirme."], link: this.github.pageUrl, command: null },
        {
          title: "Neste computador (provisioner)",
          steps: ["No checkout do EduFlow-api, no ramo main e atualizado.", "Faz as cópias em falta e as pedidas no painel; pare com Ctrl+C quando a fila estiver vazia."],
          link: null,
          command: "bash scripts/prod/provisioner-local.sh",
        },
      ],
      tokenSetup: [
        "No GitHub: Settings → Developer settings → Fine-grained tokens → Generate new token.",
        `Só o repositório ${this.github.repo}, com a permissão «Actions: Read and write» (nada mais) e uma data de validade.`,
        "No Render (eduflow-platform-api): Secret Files → github-actions.token com o token, e a variável GITHUB_ACTIONS_TOKEN_FILE=/etc/secrets/github-actions.token.",
        "Depois do novo deploy, o botão fica disponível. Para voltar ao modo manual, basta apagar o ficheiro.",
      ],
    };
  }

  private async provisionerState() {
    const [q] = await this.db.$queryRaw<{ provisioning: number; failed: number; checks: number; backups: number; restores: number }[]>`
      SELECT (SELECT count(*) FROM tenant_provisioning_jobs WHERE status IN ('PENDING', 'RUNNING'))::int AS provisioning,
             (SELECT count(*) FROM tenant_provisioning_jobs WHERE status = 'FAILED')::int AS failed,
             (SELECT count(*) FROM database_server_checks WHERE status = 'PENDING')::int AS checks,
             (SELECT count(*) FROM database_backups WHERE status = 'PENDING')::int AS backups,
             (SELECT count(*) FROM database_restores WHERE status = 'PENDING')::int AS restores`;
    return {
      queue: q ?? { provisioning: 0, failed: 0, checks: 0, backups: 0, restores: 0 },
      manual: [
        {
          title: "Correr o provisioner de produção",
          steps: [
            "Num computador da equipa com o checkout do EduFlow-api e os segredos em secrets-prod/.",
            "O script só corre o main do GitHub (atualiza-o sozinho se estiver atrasado).",
            "Deixe-o a correr até a fila ficar vazia e pare com Ctrl+C.",
          ],
          link: null,
          command: "bash scripts/prod/provisioner-local.sh",
        },
      ],
    };
  }
}

function view(r: RunRow) {
  return {
    id: r.id,
    status: r.status,
    requestedBy: r.requested_by_name,
    summary: r.summary,
    error: r.error,
    startedAt: r.started_at.toISOString(),
    finishedAt: r.finished_at?.toISOString() ?? null,
  };
}
