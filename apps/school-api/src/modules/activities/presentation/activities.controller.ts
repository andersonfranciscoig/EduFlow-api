import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, Res, UnprocessableEntityException, UploadedFile, UseGuards, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { z } from "zod";
import { unwrap } from "../../../../../../libs/kernel/src/presentation/domain-http";
import { openApi } from "../../../../../../libs/kernel/src/presentation/openapi";
import { ZodValidationPipe } from "../../../../../../libs/kernel/src/presentation/zod-validation.pipe";
import { CurrentTenant, type TenantContext, TenantGuard } from "../../../tenancy/tenant-context";
import { sendDocument } from "../../documents/presentation/documents.controller";
import { CurrentFamily, FamilyAuthGuard, type FamilyPrincipal } from "../../family/presentation/family-auth";
import { Gradebook } from "../../grading/application/Gradebook";
import { PrismaGradebookRepository } from "../../grading/infrastructure/prisma-gradebook";
import { PrismaGradingSettingsRepository } from "../../grading/infrastructure/prisma-grading-settings";
import { HrFileStores } from "../../hr/infrastructure/hr-file-store";
import type { SchoolAccess } from "../../identity/application/ports";
import { NoTeachersGuard, permissionsOf, TeacherMay } from "../../identity/presentation/http/permissions";
import { CurrentUser, SchoolAuthGuard } from "../../identity/presentation/http/school-auth";
import { Activities, type ActivityViewer } from "../application/Activities";
import type { ActivitiesErrorCode } from "../domain/activities";
import { PrismaActivitiesRepository } from "../infrastructure/prisma-activities";

export const ACTIVITIES_HTTP: Partial<Record<ActivitiesErrorCode, HttpStatus>> = {
  INVALID_INPUT: HttpStatus.UNPROCESSABLE_ENTITY,
  FORBIDDEN: HttpStatus.FORBIDDEN,
  NOT_FOUND: HttpStatus.NOT_FOUND,
  INVALID_STATE: HttpStatus.CONFLICT,
  NOT_AVAILABLE: HttpStatus.SERVICE_UNAVAILABLE,
  YEAR_CLOSED: HttpStatus.CONFLICT,
};
const id = new ZodValidationPipe(z.uuid({ error: "Identificador inválido." }));
const createBody = z
  .object({
    groupId: z.uuid(),
    subjectId: z.uuid(),
    kind: z.string().max(20),
    title: z.string().max(400),
    instructions: z.string().max(8000).nullish(),
    dueOn: z.string().max(10),
    countsForGrade: z.boolean().optional(),
    componentKey: z.string().max(40).nullish(),
  })
  .meta({ title: "TeacherActivity", description: "A turma e a disciplina, o tipo (TAREFA, FERIAS, TRABALHO), o título, as instruções, a entrega e se conta para a avaliação contínua." });
const cancelBody = z.object({ reason: z.string().max(600) }).meta({ title: "TeacherActivityCancel" });
/** multipart: `payload` (o JSON da atividade) e, opcional, `file` (o enunciado: PDF, JPG ou PNG até 10 MB) */
const UPLOAD = FileInterceptor("file", { limits: { fileSize: 10 * 1024 * 1024 + 1, files: 1, fields: 1 } });
type Upload = { originalname: string; mimetype: string; buffer: Buffer } | undefined;

function payloadOf(raw: unknown) {
  const p = raw && typeof (raw as { payload?: unknown }).payload === "string" ? (raw as { payload: string }).payload : null;
  let parsed: unknown = raw;
  if (p !== null) {
    try {
      parsed = JSON.parse(p);
    } catch {
      throw new UnprocessableEntityException({ code: "INVALID_INPUT", message: "Pedido inválido." });
    }
  }
  return new ZodValidationPipe(createBody).transform(parsed) as z.infer<typeof createBody>;
}

/**
 * ATIVIDADES — o professor (conta ligada ao funcionário, `@TeacherMay`) lança tarefas, atividades de férias e
 * trabalhos para as turmas onde dá a disciplina, e cancela-as; descarrega os enunciados que lançou.
 */
@ApiTags("Portal · Atividades (professor)")
@ApiHeader({ name: "X-Tenant", required: false })
@ApiBearerAuth()
@Controller("v1/activities")
@UseGuards(TenantGuard, SchoolAuthGuard, NoTeachersGuard)
export class ActivitiesController {
  constructor(
    private readonly activities: Activities,
    private readonly gradebook: Gradebook,
    private readonly stores: HrFileStores,
  ) {}

  private repo(t: TenantContext) {
    return PrismaActivitiesRepository.for(t.db);
  }
  private async viewer(t: TenantContext, u: SchoolAccess): Promise<ActivityViewer> {
    return { userId: u.id, support: !!u.support, canView: (await permissionsOf(t.db, u)).includes("grading.access") };
  }

  @Get("me")
  @TeacherMay()
  @ApiOperation({ summary: "As turmas e disciplinas que dou e as minhas atividades (com as canceladas)" })
  async mine(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess) {
    return unwrap(await this.activities.mine(this.repo(t), await this.viewer(t, u)), ACTIVITIES_HTTP);
  }

  @Post()
  @TeacherMay()
  @UseInterceptors(UPLOAD)
  @ApiConsumes("multipart/form-data", "application/json")
  @ApiOperation({ summary: "Lançar uma atividade (avisa as famílias); com countsForGrade, cria a avaliação contínua na caderneta. multipart: payload + file (opcional)" })
  @ApiBody({ schema: openApi(createBody) })
  async create(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Body() raw: unknown, @UploadedFile() file: Upload) {
    const body = payloadOf(raw);
    const grading = { gradebook: this.gradebook, books: PrismaGradebookRepository.for(t.db), settings: PrismaGradingSettingsRepository.for(t.db) };
    return unwrap(await this.activities.create(this.repo(t), this.stores.for(t.entry), grading, t.db, await this.viewer(t, u), body, file), ACTIVITIES_HTTP);
  }

  @Post(":id/cancel")
  @HttpCode(HttpStatus.OK)
  @TeacherMay()
  @ApiOperation({ summary: "Cancelar uma atividade (com o motivo; a família é avisada)" })
  @ApiBody({ schema: openApi(cancelBody) })
  async cancel(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) activityId: string, @Body(new ZodValidationPipe(cancelBody)) body: z.infer<typeof cancelBody>) {
    return unwrap(await this.activities.cancel(this.repo(t), t.db, await this.viewer(t, u), activityId, body.reason), ACTIVITIES_HTTP);
  }

  @Get(":id/file")
  @TeacherMay()
  @ApiOperation({ summary: "O enunciado (decifrado pela API): o professor que a lançou ou a gestão" })
  async file(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) activityId: string, @Res({ passthrough: true }) res: Response) {
    return sendDocument(res, unwrap(await this.activities.file(this.repo(t), this.stores.for(t.entry), { kind: "STAFF", viewer: await this.viewer(t, u) }, activityId), ACTIVITIES_HTTP));
  }
}

/** Área da família: as atividades das turmas dos alunos que a conta vê, e os enunciados. */
@ApiTags("Área da família · Atividades")
@ApiHeader({ name: "X-Tenant", required: false })
@ApiBearerAuth()
@Controller("v1/family/activities")
@UseGuards(TenantGuard, FamilyAuthGuard)
export class FamilyActivitiesController {
  constructor(
    private readonly activities: Activities,
    private readonly stores: HrFileStores,
  ) {}

  @Get()
  @ApiOperation({ summary: "As atividades (?aluno=): tarefas, atividades de férias e trabalhos, com a entrega e o enunciado" })
  async list(@CurrentTenant() t: TenantContext, @CurrentFamily() f: FamilyPrincipal, @Query("aluno", new ZodValidationPipe(z.uuid().optional())) studentId?: string) {
    return unwrap(await this.activities.familyList(PrismaActivitiesRepository.for(t.db), f.account.id, studentId), ACTIVITIES_HTTP);
  }

  @Get(":id/file")
  @ApiOperation({ summary: "Descarregar ou imprimir o enunciado (só de uma turma de um aluno da conta)" })
  async file(@CurrentTenant() t: TenantContext, @CurrentFamily() f: FamilyPrincipal, @Param("id", id) activityId: string, @Res({ passthrough: true }) res: Response) {
    return sendDocument(res, unwrap(await this.activities.file(PrismaActivitiesRepository.for(t.db), this.stores.for(t.entry), { kind: "FAMILY", accountId: f.account.id }, activityId), ACTIVITIES_HTTP));
  }
}
