import { ConflictException, Controller, Headers, HttpCode, Logger, Module, NotFoundException, Param, Post, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ApiExcludeController } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { readKeyFile } from "../../../../libs/kernel/src/infrastructure/keys";
import type { Env } from "../config/env";
import { AttendanceModule } from "../modules/attendance/attendance.module";
import { AttendanceScheduler } from "../modules/attendance/infrastructure/attendance-scheduler";
import { SchoolSnapshots } from "../telemetry/school-snapshots";
import { SchoolTelemetryModule } from "../telemetry/school-telemetry.module";
import { isSchoolJob, JobTokenVerifier } from "./internal-jobs";

/**
 * POST /v1/internal/jobs/{tarefa} — só para o platform-api (pedido assinado). Corre a volta e devolve o
 * resumo; não está na documentação pública da API.
 */
@ApiExcludeController()
@Controller("v1/internal/jobs")
export class InternalJobsController {
  private readonly logger = new Logger("InternalJobs");

  constructor(
    private readonly verifier: JobTokenVerifier,
    private readonly scheduler: AttendanceScheduler,
    private readonly snapshots: SchoolSnapshots,
  ) {}

  @Post(":job")
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  async run(@Param("job") job: string, @Headers("authorization") auth?: string) {
    if (!isSchoolJob(job)) throw new NotFoundException({ code: "NOT_FOUND", message: "Tarefa desconhecida." });
    const who = await this.verifier.verify(auth?.replace(/^Bearer\s+/i, "").trim() ?? "", job);
    if (!who) throw new UnauthorizedException({ code: "INVALID_JOB_TOKEN", message: "Pedido inválido ou expirado." });
    this.logger.log(`${job} corrida à mão por ${who.staffName}`);

    if (job === "SCHOOL_DAILY") {
      const r = await this.scheduler.tick();
      if (!r.ran) throw new ConflictException({ code: "ALREADY_RUNNING", message: "As tarefas dos colégios já estão a correr." });
      return { failed: r.failed, summary: `${r.schools} colégio(s) percorrido(s)${r.failed ? ` · ${r.failed} tarefa(s) falhada(s) (ver os registos do school-api)` : " · sem falhas"}` };
    }
    const r = await this.snapshots.tick(true);
    if (!r.ran) throw new ConflictException({ code: "ALREADY_RUNNING", message: "Os retratos já estão a ser tirados." });
    if (!r.configured) return { failed: 0, summary: "A base de telemetria ainda não está configurada: nada a fazer." };
    return { failed: r.failed, summary: `${r.sent} de ${r.schools} colégio(s) com retrato novo${r.failed ? ` · ${r.failed} falhado(s)` : ""}` };
  }
}

@Module({
  imports: [AttendanceModule, SchoolTelemetryModule],
  controllers: [InternalJobsController],
  providers: [
    {
      provide: JobTokenVerifier,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => new JobTokenVerifier(readKeyFile(config.get("SUPPORT_TICKET_PUBLIC_KEY_FILE", { infer: true }))),
    },
  ],
})
export class InternalJobsModule {}
