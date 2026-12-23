import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { unwrap } from "../../../../../../libs/kernel/src/presentation/domain-http";
import { openApi } from "../../../../../../libs/kernel/src/presentation/openapi";
import { ZodValidationPipe } from "../../../../../../libs/kernel/src/presentation/zod-validation.pipe";
import { CurrentTenant, type TenantContext, TenantGuard } from "../../../tenancy/tenant-context";
import type { SchoolAccess } from "../../identity/application/ports";
import { NoTeachersGuard, permissionsOf, RequirePermission, TeacherMay } from "../../identity/presentation/http/permissions";
import { CurrentUser, SchoolAuthGuard } from "../../identity/presentation/http/school-auth";
import { Notifier } from "../../notifications/infrastructure/notifier";
import type { GradebookViewer } from "../application/Gradebook";
import { MarksDeadlines } from "../application/MarksDeadlines";
import { PrismaMarksDeadlinesRepository } from "../infrastructure/prisma-marks-deadlines";
import { GRADING_HTTP } from "./grading-settings.controller";

const id = new ZodValidationPipe(z.uuid({ error: "Identificador inválido." }));
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Data no formato AAAA-MM-DD.");
const requestBody = z
  .object({ seasonId: z.uuid(), groupId: z.uuid(), subjectId: z.uuid(), reason: z.string().max(1200) })
  .meta({ title: "MarksLateRequest", description: "Pedir um novo prazo para lançar as notas das provas de uma época (depois do prazo), com a justificação." });
const decideBody = z
  .object({ approve: z.boolean(), dueOn: day.nullish(), note: z.string().max(600).nullish() })
  .meta({ title: "MarksLateDecision", description: "Aprovar (com o novo prazo, de hoje até 30 dias) ou recusar (com o motivo)." });
const yearQuery = new ZodValidationPipe(z.object({ ano: z.uuid().optional() }));

/**
 * PRAZO DE LANÇAMENTO DAS NOTAS. O professor vê as suas provas com prazo e pede um novo prazo depois de
 * passar (`@TeacherMay`); a gestão (grading.access) vê as notas em falta; quem valida decide os pedidos.
 */
@ApiTags("Portal · Avaliação · Prazo das notas")
@ApiHeader({ name: "X-Tenant", required: false })
@ApiBearerAuth()
@Controller("v1/grading/marks-deadlines")
@UseGuards(TenantGuard, SchoolAuthGuard, NoTeachersGuard)
export class MarksDeadlinesController {
  constructor(
    private readonly deadlines: MarksDeadlines,
    private readonly notifier: Notifier,
  ) {}

  private repo(t: TenantContext) {
    return PrismaMarksDeadlinesRepository.for(t.db);
  }
  private notify(t: TenantContext) {
    return this.notifier.for(t.db, { slug: t.entry.slug, name: t.entry.schoolName });
  }
  private async viewer(t: TenantContext, u: SchoolAccess): Promise<GradebookViewer> {
    const p = await permissionsOf(t.db, u);
    return { userId: u.id, support: !!u.support, canView: p.includes("grading.access"), canValidate: p.includes("grading.results.validate") };
  }

  @Get()
  @RequirePermission("grading.access")
  @ApiOperation({ summary: "Notas em falta (?ano=): por época com prazo, as turmas e disciplinas com notas por lançar (em dia, a terminar, fora do prazo) e os pedidos" })
  async overview(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Query(yearQuery) q: { ano?: string }) {
    return unwrap(await this.deadlines.overview(this.repo(t), await this.viewer(t, u), q.ano), GRADING_HTTP);
  }

  @Get("me")
  @TeacherMay()
  @ApiOperation({ summary: "Professor: as suas provas com prazo de lançamento (o estado de cada uma) e os seus pedidos" })
  async mine(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess) {
    return unwrap(await this.deadlines.mine(this.repo(t), await this.viewer(t, u)), GRADING_HTTP);
  }

  @Post("requests")
  @TeacherMay()
  @ApiOperation({ summary: "Professor: pedir um novo prazo para lançar as notas de uma época (depois do prazo; justificação de 10 a 600 caracteres)" })
  @ApiBody({ schema: openApi(requestBody) })
  async request(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Body(new ZodValidationPipe(requestBody)) body: z.infer<typeof requestBody>) {
    return unwrap(await this.deadlines.request(this.repo(t), this.notify(t), await this.viewer(t, u), body), GRADING_HTTP);
  }

  @Post("requests/:id/decision")
  @HttpCode(HttpStatus.OK)
  @RequirePermission("grading.access", "grading.results.validate")
  @ApiOperation({ summary: "Direção pedagógica: aprovar (novo prazo) ou recusar (motivo) um pedido; o professor é avisado" })
  @ApiBody({ schema: openApi(decideBody) })
  async decide(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string, @Body(new ZodValidationPipe(decideBody)) body: z.infer<typeof decideBody>) {
    return unwrap(await this.deadlines.decide(this.repo(t), this.notify(t), await this.viewer(t, u), requestId, body), GRADING_HTTP);
  }
}
