import { Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { readKeyFile } from "../../../../../../libs/kernel/src/infrastructure/keys";
import type { Env } from "../../../config/env";
import { IdentityModule } from "../identity/identity.module";
import { PlatformDatabaseModule } from "../infrastructure/platform-database.module";
import { PlatformPrismaService } from "../infrastructure/platform-prisma.service";
import { SecurityAlerts } from "../monitoring/application/SecurityAlerts";
import { MonitoringModule } from "../monitoring/monitoring.module";
import { SchoolPayments } from "../schools/application/SchoolPayments";
import { SchoolsModule } from "../schools/schools.module";
import { ManualJobs } from "./application/ManualJobs";
import { GithubActions } from "./infrastructure/github-actions";
import { SchoolApiJobsClient } from "./infrastructure/school-api-jobs";
import { JobsController } from "./presentation/jobs.controller";

/** Contexto "Tarefas" (N3): correr à mão, a partir do painel, as tarefas automáticas (plano gratuito). */
@Module({
  imports: [PlatformDatabaseModule, IdentityModule, SchoolsModule, MonitoringModule],
  controllers: [JobsController],
  providers: [
    {
      provide: ManualJobs,
      inject: [PlatformPrismaService, SchoolPayments, SecurityAlerts, ConfigService],
      useFactory: (prisma: PlatformPrismaService, payments: SchoolPayments, alerts: SecurityAlerts, config: ConfigService<Env, true>) =>
        new ManualJobs(
          prisma,
          {
            async subscriptions() {
              const emails = await payments.sweepEmailDeadlines();
              const s = await payments.sweepSubscriptions();
              return `${emails} colégio(s) desativado(s) sem email corporativo · ${s.notices} aviso(s) de subscrição · ${s.suspended} desativado(s) por fim da subscrição`;
            },
            async securityAlerts() {
              await alerts.tick();
              const [r] = await prisma.$queryRaw<{ open: number; critical: number }[]>`
                SELECT count(*)::int AS open, count(*) FILTER (WHERE severity = 'CRITICAL')::int AS critical FROM security_alerts WHERE status <> 'RESOLVED'`;
              return `${r?.open ?? 0} alerta(s) por resolver${r?.critical ? ` (${r.critical} crítico(s))` : ""}`;
            },
          },
          // a mesma chave PRIVADA dos bilhetes de suporte, com uma audiência só para as tarefas
          new SchoolApiJobsClient(readKeyFile(config.get("SUPPORT_TICKET_PRIVATE_KEY_FILE", { infer: true })), config.get("SCHOOL_API_URL", { infer: true }) ?? null),
          new GithubActions({
            tokenFile: config.get("GITHUB_ACTIONS_TOKEN_FILE", { infer: true }),
            repo: config.get("GITHUB_ACTIONS_REPO", { infer: true }),
            workflow: config.get("GITHUB_BACKUP_WORKFLOW", { infer: true }),
            apiUrl: config.get("GITHUB_API_URL", { infer: true }),
          }),
        ),
    },
  ],
})
export class JobsModule {}
