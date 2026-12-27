import { Controller, Get, Header, HttpCode, HttpStatus, Param, Post } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { unwrap } from "../../../../../../../libs/kernel/src/presentation/domain-http";
import type { StaffAccess } from "../../identity/application/ports";
import { CurrentStaff, RequireRecentMfa, StaffAuth } from "../../identity/presentation/http/staff-auth";
import { type JobsErrorCode, ManualJobs } from "../application/ManualJobs";

const JOBS_HTTP: Partial<Record<JobsErrorCode, HttpStatus>> = {
  NOT_FOUND: HttpStatus.NOT_FOUND,
  FORBIDDEN: HttpStatus.FORBIDDEN,
  NOT_AVAILABLE: HttpStatus.CONFLICT,
  ALREADY_RUNNING: HttpStatus.CONFLICT,
};

/**
 * TAREFAS (N3): as tarefas automáticas, o estado e o histórico — e correr agora (plano gratuito). Cada
 * pessoa vê as das suas áreas; correr exige a permissão de gestão da área e 2FA recente.
 */
@ApiTags("Plataforma · Tarefas")
@ApiBearerAuth()
@Controller("v1/platform/jobs")
export class JobsController {
  constructor(private readonly jobs: ManualJobs) {}

  @Get()
  @StaffAuth()
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "As tarefas automáticas visíveis para esta pessoa: quando correm, últimas execuções, estado das cópias e da fila do provisioner, instruções" })
  list(@CurrentStaff() staff: StaffAccess) {
    return this.jobs.list(staff);
  }

  @Post(":job/run")
  @HttpCode(HttpStatus.ACCEPTED)
  @StaffAuth()
  @RequireRecentMfa()
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @ApiOperation({ summary: "Correr agora (responde logo; a tarefa continua em segundo plano). Uma de cada tarefa de cada vez." })
  async run(@Param("job") job: string, @CurrentStaff() staff: StaffAccess) {
    return unwrap(await this.jobs.run(job, staff), JOBS_HTTP);
  }
}
