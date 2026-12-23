import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, HttpStatus, Logger, NotFoundException, Param, Post, Put, Query, Res, StreamableFile, UnprocessableEntityException, UploadedFile, UploadedFiles, UseGuards, UseInterceptors } from "@nestjs/common";
import { AnyFilesInterceptor, FileInterceptor } from "@nestjs/platform-express";
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { z } from "zod";
import { unwrap } from "../../../../../../libs/kernel/src/presentation/domain-http";
import { openApi } from "../../../../../../libs/kernel/src/presentation/openapi";
import { ZodValidationPipe } from "../../../../../../libs/kernel/src/presentation/zod-validation.pipe";
import { CurrentTenant, type TenantContext, TenantGuard } from "../../../tenancy/tenant-context";
import { notifyFamily } from "../../family/infrastructure/family-notify";
import type { HrFileStore } from "../../hr/application/employee-ports";
import { HrFileStores } from "../../hr/infrastructure/hr-file-store";
import { systemClock } from "../../../../../../libs/kernel/src/infrastructure/system";
import type { SchoolAccess } from "../../identity/application/ports";
import { HrMay, NoTeachersGuard, permissionsOf, TeacherMay } from "../../identity/presentation/http/permissions";
import { CurrentUser, SchoolAuthGuard } from "../../identity/presentation/http/school-auth";
import { Notifier } from "../../notifications/infrastructure/notifier";
import { type FileOut, DocumentIssuing, type School } from "../application/DocumentIssuing";
import { DocumentRequests, type Notices, type Uploads } from "../application/DocumentRequests";
import { audiencesFor, DocumentTypes, type DocumentsViewer } from "../application/DocumentTypes";
import type { DocumentsErrorCode, RequestStatus, StaffAction } from "../domain/documents";
import { DocumentHeaders } from "../application/DocumentHeaders";
import { DocumentReports } from "../application/DocumentReports";
import { sniff } from "../domain/issuing";
import { PrismaDocumentReports } from "../infrastructure/prisma-document-reports";
import { type HeaderImage, PrismaDocumentsRepository } from "../infrastructure/prisma-documents";

export const DOCUMENTS_HTTP: Partial<Record<DocumentsErrorCode, HttpStatus>> = {
  INVALID_INPUT: HttpStatus.UNPROCESSABLE_ENTITY,
  FORBIDDEN: HttpStatus.FORBIDDEN,
  NOT_FOUND: HttpStatus.NOT_FOUND,
  INVALID_STATE: HttpStatus.CONFLICT,
  NAME_TAKEN: HttpStatus.CONFLICT,
  CHANGED: HttpStatus.CONFLICT,
  NOT_AVAILABLE: HttpStatus.CONFLICT,
  INCOMPLETE: HttpStatus.UNPROCESSABLE_ENTITY,
};

/** Os avisos (equipa e família) para os documentos — também os usa o fluxo das Finanças. */
export const documentNotices = (notifier: Notifier, t: TenantContext): Notices => ({
  staff: notifier.for(t.db, { slug: t.entry.slug, name: t.entry.schoolName }),
  family: { notify: (accountId, n) => notifyFamily(t.db, { accountId, ...n, now: new Date() }) },
});
/** Depois de as Finanças validarem um pagamento ou isentarem uma cobrança: os pedidos à espera avançam. */
export async function syncDocumentFees(t: TenantContext, notifier: Notifier) {
  try {
    await new DocumentRequests(systemClock).syncPayments(PrismaDocumentsRepository.for(t.db), documentNotices(notifier, t));
  } catch (e) {
    new Logger("DocumentFees").warn(`${t.entry.slug}: pedidos à espera do pagamento não avançaram (${(e as Error).message})`);
  }
}

/** O logótipo público do colégio na plataforma (se se conseguir ler; pode ser WEBP). */
const logos = new Map<string, { at: number; logo: Buffer | null }>();
export async function platformLogoOf(t: TenantContext): Promise<Buffer | null> {
  const url = t.entry.logoUrl;
  if (!url || !/^https?:\/\//.test(url)) return null;
  const hit = logos.get(url);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.logo;
  let logo: Buffer | null = null;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const b = r.ok ? Buffer.from(await r.arrayBuffer()) : null;
    logo = b && b.length < 2 * 1024 * 1024 ? b : null;
  } catch {
    logo = null;
  }
  logos.set(url, { at: Date.now(), logo });
  return logo;
}
/** O colégio para os PDFs: nome, logótipo que se imprime e cabeçalho oficial (ver DocumentHeaders). */
export async function schoolOf(t: TenantContext, store: HrFileStore): Promise<School> {
  return new DocumentHeaders(systemClock).school(PrismaDocumentsRepository.for(t.db), store, { name: t.entry.schoolName, slug: t.entry.slug, platformLogo: await platformLogoOf(t) });
}
/** Entrega um ficheiro: PDF e imagens abrem no navegador; nunca há URL pública. */
export function sendDocument(res: Response, f: FileOut, attachment = false) {
  const ascii = f.fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "");
  res.set({
    "Content-Type": f.mimeType,
    "Content-Length": String(f.content.length),
    "Content-Disposition": `${attachment ? "attachment" : "inline"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.fileName)}`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
  });
  return new StreamableFile(f.content);
}
type Upload = { originalname: string; mimetype: string; buffer: Buffer } | undefined;
export type MultiFile = { fieldname: string; originalname: string; mimetype: string; buffer: Buffer };
/** Pedido com documentos juntos: multipart com `payload` (o JSON do pedido) e um ficheiro `anexo.<documento>` por documento. */
export const CREATE_FILES = AnyFilesInterceptor({ limits: { fileSize: 10 * 1024 * 1024 + 1, files: 5, fields: 2 } });
export function createInput<T>(schema: z.ZodType<T>, raw: unknown, files: MultiFile[] | undefined, store: HrFileStore): { body: T; uploads: Uploads | null } {
  const payload = raw && typeof (raw as { payload?: unknown }).payload === "string" ? (raw as { payload: string }).payload : null;
  let parsed: unknown = raw;
  if (payload !== null) {
    try {
      parsed = JSON.parse(payload);
    } catch {
      throw new UnprocessableEntityException({ code: "INVALID_INPUT", message: "Pedido inválido." });
    }
  }
  const body = new ZodValidationPipe(schema).transform(parsed) as T;
  const list = (files ?? []).filter((f) => f.fieldname.startsWith("anexo.")).map((f) => ({ itemKey: f.fieldname.slice("anexo.".length), file: f }));
  if ((files ?? []).length !== list.length) throw new UnprocessableEntityException({ code: "INVALID_INPUT", message: "Ficheiro inesperado no pedido." });
  return { body, uploads: list.length ? { store, files: list } : null };
}
export const attachBody = z.object({ itemKey: z.string().min(1).max(60) });
const templateBody = z
  .object({ title: z.string().max(400), body: z.string().max(12000), signerName: z.string().max(240).nullish(), signerRole: z.string().max(240).nullish(), showLogo: z.boolean() })
  .meta({ title: "DocumentTemplate", description: "O modelo: título, texto (parágrafos separados por linha em branco) com campos {{...}}, quem assina e se leva o logótipo." });
const headerBody = z
  .object({ enabled: z.boolean(), lines: z.array(z.string().max(300)).max(20), showEmblem: z.boolean() })
  .meta({ title: "DocumentHeader", description: "O cabeçalho oficial: ligado (ou retirado), as linhas por cima do nome do colégio (1 a 6, por ordem: “República de Angola”, “Ministério da Educação”, …; as vazias saem) e se leva a insígnia." });
/** na rota: insignia | logotipo */
const imageParam = new ZodValidationPipe(z.enum(["insignia", "logotipo"], { error: "Imagem inválida." }).transform((x): HeaderImage => (x === "insignia" ? "EMBLEM" : "LOGO")));
const reasonBody = z.object({ reason: z.string().max(600).nullish() }).meta({ title: "DocumentIssueReason", description: "Ao substituir o ficheiro (ou segunda via), o motivo." });
const fileQuery = new ZodValidationPipe(z.object({ versao: z.uuid().optional() }));

const id = new ZodValidationPipe(z.uuid({ error: "Identificador inválido." }));
const statusEnum = z.enum(["PENDING", "IN_REVIEW", "AWAITING_PAYMENT", "PROCESSING", "READY_PICKUP", "READY_DOWNLOAD", "COMPLETED", "REJECTED", "CANCELLED", "OPEN"]);
const field = z.object({ key: z.string().max(40).nullish(), label: z.string().max(200), kind: z.enum(["TEXT", "LONG_TEXT", "DATE", "NUMBER", "CHOICE"]), required: z.boolean(), options: z.array(z.string().max(200)).max(30).nullish(), hint: z.string().max(400).nullish() });
export const typeBody = z
  .object({
    audience: z.enum(["STUDENT", "EMPLOYEE"]),
    department: z.enum(["SECRETARIA", "PEDAGOGIA", "RH"]),
    category: z.string().max(200),
    name: z.string().max(300),
    description: z.string().max(2000).nullish(),
    requirements: z.string().max(2000).nullish(),
    method: z.enum(["AUTO", "EXTERNAL"]),
    pickup: z.boolean(),
    download: z.boolean(),
    fee: z.number().int().nullish(),
    feePolicy: z.enum(["BEFORE", "ON_DELIVERY"]).nullish(),
    slaDays: z.number().int(),
    requiresApproval: z.boolean(),
    fields: z.array(field).max(20),
    attachments: z.array(z.object({ key: z.string().max(40).nullish(), label: z.string().max(200), required: z.boolean(), hint: z.string().max(400).nullish() })).max(10).nullish(),
    active: z.boolean(),
  })
  .meta({ title: "DocumentType", description: "Um documento que se pode pedir: público, departamento, categoria, método de emissão, levantamento/download, prazo (dias), aprovação e campos extra." });
const suggestedBody = z.object({ audience: z.enum(["STUDENT", "EMPLOYEE"]), names: z.array(z.string().max(200)).min(1).max(30) }).meta({ title: "DocumentTypesSuggested" });
export const requestBody = z
  .object({ typeId: z.uuid(), answers: z.record(z.string().max(40), z.string().max(2000)).nullish(), notes: z.string().max(1200).nullish() })
  .meta({ title: "DocumentRequestCreate", description: "O documento pedido, as respostas aos campos extra do tipo e uma observação." });
const staffRequestBody = requestBody.extend({ studentId: z.uuid().nullish(), employeeId: z.uuid().nullish() }).meta({ title: "DocumentRequestStaffCreate", description: "Ao balcão: em nome de um aluno (secretaria) ou de um funcionário (RH)." });
const moveBody = z.object({ revision: z.number().int().min(1), reason: z.string().max(600).nullish(), note: z.string().max(1200).nullish(), notify: z.boolean().nullish() }).meta({ title: "DocumentRequestMove", description: "revision = a do pedido que se está a ver; motivo obrigatório ao rejeitar e ao cancelar." });
const answersBody = z
  .object({ revision: z.number().int().min(1), answers: z.record(z.string().max(40), z.string().max(2000)), reason: z.string().max(600) })
  .meta({ title: "DocumentRequestAnswers", description: "Os campos do pedido corrigidos (só os que mudam), a revisão do pedido que se está a ver e o motivo." });
const noteBody = z.object({ note: z.string().max(1200), internal: z.boolean() }).meta({ title: "DocumentRequestNote" });
const deliveryBody = z
  .object({ revision: z.number().int().min(1), receivedBy: z.string().max(240).nullish(), receivedByDocument: z.string().max(80).nullish(), relationship: z.enum(["SELF", "GUARDIAN", "AUTHORIZED"]), notes: z.string().max(600).nullish() })
  .meta({ title: "DocumentDelivery", description: "Quem recebeu (obrigatório), a relação com o beneficiário e, se for uma pessoa autorizada, o n.º do documento de identificação." });
export const cancelBody = z.object({ reason: z.string().max(600).nullish() }).meta({ title: "DocumentRequestCancel" });
const listQuery = new ZodValidationPipe(
  z.object({
    publico: z.enum(["STUDENT", "EMPLOYEE"]).optional(),
    estado: statusEnum.optional(),
    q: z.string().max(120).optional(),
    tipo: z.uuid().optional(),
    departamento: z.enum(["SECRETARIA", "PEDAGOGIA", "RH"]).optional(),
    classe: z.uuid().optional(),
    turma: z.uuid().optional(),
    de: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    ate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    pagina: z.coerce.number().int().min(1).max(1000).optional(),
  }),
);
const mineQuery = new ZodValidationPipe(z.object({ estado: statusEnum.optional(), q: z.string().max(120).optional(), pagina: z.coerce.number().int().min(1).max(1000).optional() }));
const actionPipe = new ZodValidationPipe(z.enum(["review", "process", "ready-pickup", "ready-download", "reject", "cancel"], { error: "Ação inválida." }));
const reportQuery = new ZodValidationPipe(z.object({ publico: z.enum(["STUDENT", "EMPLOYEE"]).optional(), de: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), ate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }));
const beneficiaryQuery =new ZodValidationPipe(z.object({ publico: z.enum(["STUDENT", "EMPLOYEE"]), q: z.string().min(2).max(80) }));

/**
 * DOCUMENTOS — equipa e funcionários.
 *  Secretaria/pedagogia (documents.*) e RH (hr.doc_*): tipos de documento, pedidos, passos, notas e entregas.
 *  Funcionário (`me/…`): os documentos profissionais que pode pedir e os seus pedidos.
 * As permissões de cada pedido dependem do seu público: decide-as o serviço.
 */
@ApiTags("Portal · Documentos")
@ApiHeader({ name: "X-Tenant", required: false })
@ApiBearerAuth()
@Controller("v1/documents")
@UseGuards(TenantGuard, SchoolAuthGuard, NoTeachersGuard)
@HrMay()
export class DocumentsController {
  constructor(
    private readonly types: DocumentTypes,
    private readonly requests: DocumentRequests,
    private readonly issuing: DocumentIssuing,
    private readonly stores: HrFileStores,
    private readonly notifier: Notifier,
    private readonly reports: DocumentReports,
    private readonly headers: DocumentHeaders,
  ) {}

  private repo(t: TenantContext) {
    return PrismaDocumentsRepository.for(t.db);
  }
  private notices(t: TenantContext): Notices {
    return documentNotices(this.notifier, t);
  }
  private async viewer(t: TenantContext, u: SchoolAccess): Promise<DocumentsViewer> {
    return { userId: u.id, support: !!u.support, name: u.fullName ?? "Equipa do colégio", permissions: await permissionsOf(t.db, u) };
  }
  /** As rotas de gestão: só quem tem alguma permissão dos documentos (alunos ou funcionários). */
  private async staff(t: TenantContext, u: SchoolAccess, what: "settings" | "view" = "view") {
    const v = await this.viewer(t, u);
    if (!audiencesFor(v, what).length && !(what === "view" && audiencesFor(v, "settings").length)) throw new ForbiddenException({ code: "FORBIDDEN", message: "Não tem permissão para os pedidos de documentos. Peça acesso ao responsável do colégio." });
    return v;
  }

  // ---------------------------------------------------------------- tipos de documento

  @Get("types")
  @ApiOperation({ summary: "Os documentos que se podem pedir (alunos e/ou funcionários, conforme as permissões) e as sugestões" })
  async listTypes(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess) {
    return this.types.overview(this.repo(t), await this.staff(t, u));
  }

  @Post("types")
  @ApiOperation({ summary: "Criar um documento (documents.settings.manage para alunos, hr.doc_types.manage para funcionários)" })
  @ApiBody({ schema: openApi(typeBody) })
  async createType(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Body(new ZodValidationPipe(typeBody)) body: z.infer<typeof typeBody>) {
    return unwrap(await this.types.create(this.repo(t), await this.staff(t, u, "settings"), body), DOCUMENTS_HTTP);
  }

  @Post("types/suggested")
  @ApiOperation({ summary: "Juntar documentos sugeridos (preparados pelo colégio, para levantar)" })
  @ApiBody({ schema: openApi(suggestedBody) })
  async suggested(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Body(new ZodValidationPipe(suggestedBody)) body: z.infer<typeof suggestedBody>) {
    return unwrap(await this.types.addSuggested(this.repo(t), await this.staff(t, u, "settings"), body.audience, body.names), DOCUMENTS_HTTP);
  }

  @Put("types/:id")
  @ApiOperation({ summary: "Alterar um documento (os pedidos já feitos guardam a cópia de quando foram pedidos)" })
  @ApiBody({ schema: openApi(typeBody) })
  async updateType(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) typeId: string, @Body(new ZodValidationPipe(typeBody)) body: z.infer<typeof typeBody>) {
    return unwrap(await this.types.update(this.repo(t), await this.staff(t, u, "settings"), typeId, body), DOCUMENTS_HTTP);
  }

  @Delete("types/:id")
  @ApiOperation({ summary: "Apagar um documento sem pedidos; com pedidos, desativa-se" })
  async removeType(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) typeId: string) {
    return unwrap(await this.types.remove(this.repo(t), await this.staff(t, u, "settings"), typeId), DOCUMENTS_HTTP);
  }

  // ---------------------------------------------------------------- modelos (emissão automática)

  @Get("types/:id/template")
  @ApiOperation({ summary: "O modelo do documento (versão atual e anteriores) e os campos {{...}} que pode usar" })
  async template(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) typeId: string) {
    return unwrap(await this.issuing.templateView(this.repo(t), await this.staff(t, u), typeId), DOCUMENTS_HTTP);
  }

  @Put("types/:id/template")
  @ApiOperation({ summary: "Guardar o modelo (cria uma versão nova; as anteriores ficam, e os documentos emitidos não mudam)" })
  @ApiBody({ schema: openApi(templateBody) })
  async saveTemplate(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) typeId: string, @Body(new ZodValidationPipe(templateBody)) body: z.infer<typeof templateBody>) {
    const v = await this.staff(t, u, "settings");
    return unwrap(await this.issuing.saveTemplate(this.repo(t), v, this.requests.actor(v), typeId, { title: body.title, body: body.body, signerName: body.signerName ?? null, signerRole: body.signerRole ?? null, showLogo: body.showLogo }), DOCUMENTS_HTTP);
  }

  @Post("types/:id/template/preview")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Pré-visualizar o modelo (mesmo por guardar) com dados de exemplo, em PDF" })
  @ApiBody({ schema: openApi(templateBody) })
  async previewTemplate(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) typeId: string, @Body(new ZodValidationPipe(templateBody)) body: z.infer<typeof templateBody>, @Res({ passthrough: true }) res: Response) {
    const f = unwrap(await this.issuing.previewTemplate(this.repo(t), await this.staff(t, u), typeId, { title: body.title, body: body.body, signerName: body.signerName ?? null, signerRole: body.signerRole ?? null, showLogo: body.showLogo }, await schoolOf(t, this.stores.for(t.entry))), DOCUMENTS_HTTP);
    return sendDocument(res, f);
  }

  // ---------------------------------------------------------------- cabeçalho oficial (documentos e cartões)

  @Get("header")
  @ApiOperation({ summary: "O cabeçalho oficial dos documentos e cartões: insígnia, “República de Angola”, ministério, colégio e logótipo" })
  async header(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess) {
    return this.headers.view(this.repo(t), this.stores.for(t.entry), await this.staff(t, u), await platformLogoOf(t));
  }

  @Put("header")
  @ApiOperation({ summary: "Guardar o cabeçalho (ligado ou retirado, a primeira linha, a linha do ministério e se leva a insígnia)" })
  @ApiBody({ schema: openApi(headerBody) })
  async saveHeader(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Body(new ZodValidationPipe(headerBody)) body: z.infer<typeof headerBody>) {
    const v = await this.staff(t, u, "settings");
    return unwrap(await this.headers.save(this.repo(t), v, this.requests.actor(v), body), DOCUMENTS_HTTP);
  }

  @Get("header/preview")
  @ApiOperation({ summary: "Um documento de exemplo com o cabeçalho guardado (PDF)" })
  async previewHeader(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Res({ passthrough: true }) res: Response) {
    await this.staff(t, u);
    return sendDocument(res, await this.headers.preview(await schoolOf(t, this.stores.for(t.entry))));
  }

  @Get("header/platform-logo")
  @ApiOperation({ summary: "O logótipo do colégio na plataforma (para o converter para PNG no navegador quando é WEBP)" })
  async platformLogo(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Res({ passthrough: true }) res: Response) {
    await this.staff(t, u, "settings");
    const logo = await platformLogoOf(t);
    if (!logo) throw new NotFoundException({ code: "NOT_FOUND", message: "O colégio não tem logótipo na plataforma." });
    const webp = logo.subarray(8, 12).toString("latin1") === "WEBP";
    return sendDocument(res, { fileName: `logotipo.${webp ? "webp" : "png"}`, mimeType: webp ? "image/webp" : (sniff(logo) ?? "application/octet-stream"), content: logo });
  }

  @Get("header/:image")
  @ApiOperation({ summary: "A insígnia (insignia) ou o logótipo (logotipo) carregados" })
  async headerImage(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("image", imageParam) image: HeaderImage, @Res({ passthrough: true }) res: Response) {
    await this.staff(t, u);
    return sendDocument(res, unwrap(await this.headers.image(this.repo(t), this.stores.for(t.entry), image), DOCUMENTS_HTTP));
  }

  @Post("header/:image")
  @ApiOperation({ summary: "Carregar a insígnia (insignia) ou o logótipo (logotipo): PNG ou JPG até 2 MB; o anterior fica guardado" })
  @ApiConsumes("multipart/form-data")
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: 2 * 1024 * 1024 + 1, files: 1, fields: 0 } }))
  async uploadHeaderImage(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("image", imageParam) image: HeaderImage, @UploadedFile() file: Upload) {
    const v = await this.staff(t, u, "settings");
    return unwrap(await this.headers.upload(this.repo(t), this.stores.for(t.entry), v, this.requests.actor(v), image, file), DOCUMENTS_HTTP);
  }

  @Delete("header/:image")
  @ApiOperation({ summary: "Retirar a insígnia ou o logótipo carregados (o ficheiro fica no armazenamento)" })
  async removeHeaderImage(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("image", imageParam) image: HeaderImage) {
    const v = await this.staff(t, u, "settings");
    return unwrap(await this.headers.remove(this.repo(t), v, this.requests.actor(v), image), DOCUMENTS_HTTP);
  }

  // ---------------------------------------------------------------- relatório

  @Get("reports")
  @ApiOperation({ summary: "O relatório dos documentos (?publico=STUDENT|EMPLOYEE&de=&ate=): por estado, tipo e mês, tempo médio, prazos, entregas, taxas e cartões" })
  async reportView(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Query(reportQuery) q: { publico?: "STUDENT" | "EMPLOYEE"; de?: string; ate?: string }) {
    return unwrap(await this.reports.report(PrismaDocumentReports.for(t.db), await this.viewer(t, u), { audience: q.publico ?? null, from: q.de ?? null, to: q.ate ?? null }), DOCUMENTS_HTTP);
  }

  // ---------------------------------------------------------------- pedidos (equipa)

  @Get("requests")
  @ApiOperation({ summary: "Os pedidos (?publico=&estado=&q=&tipo=&departamento=&classe=&turma=&de=&ate=&pagina=): pesquisa por nome, n.º de aluno, turma, classe, tipo ou n.º do pedido" })
  async list(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Query(listQuery) q: { publico?: "STUDENT" | "EMPLOYEE"; estado?: RequestStatus | "OPEN"; q?: string; tipo?: string; departamento?: "SECRETARIA" | "PEDAGOGIA" | "RH"; classe?: string; turma?: string; de?: string; ate?: string; pagina?: number }) {
    return this.requests.staffList(this.repo(t), this.notices(t), await this.staff(t, u), { audience: q.publico ?? null, status: q.estado ?? null, q: q.q?.trim() || null, typeId: q.tipo ?? null, department: q.departamento ?? null, classId: q.classe ?? null, groupId: q.turma ?? null, from: q.de ?? null, to: q.ate ?? null, page: q.pagina ?? 1 });
  }

  @Get("beneficiaries")
  @ApiOperation({ summary: "Procurar um aluno ou funcionário para registar um pedido ao balcão (?publico=&q=)" })
  async beneficiaries(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Query(beneficiaryQuery) q: { publico: "STUDENT" | "EMPLOYEE"; q: string }) {
    const v = await this.staff(t, u);
    if (!audiencesFor(v, "process").includes(q.publico)) throw new ForbiddenException({ code: "FORBIDDEN", message: "Não tem permissão para registar estes pedidos." });
    const like = `%${q.q.trim()}%`;
    const rows =
      q.publico === "STUDENT"
        ? await t.db.$queryRaw<{ id: string; name: string; number: number | null; hint: string | null }[]>`
            SELECT s.id, s.full_name AS name, s.number, (SELECT g.name FROM enrollments e JOIN class_groups g ON g.id = e.group_id WHERE e.student_id = s.id AND e.status = 'ACTIVE' ORDER BY e.enrolled_at DESC LIMIT 1) AS hint
              FROM students s WHERE s.full_name ILIKE ${like} OR lpad(s.number::text, 5, '0') ILIKE ${like} ORDER BY lower(s.full_name) LIMIT 15`
        : await t.db.$queryRaw<{ id: string; name: string; number: number | null; hint: string | null }[]>`
            SELECT e.id, e.full_name AS name, e.number, e.job_title AS hint FROM employees e
             WHERE e.status IN ('APPROVED','ACTIVE','SUSPENDED','TERMINATED') AND (e.full_name ILIKE ${like} OR e.number::text ILIKE ${like}) ORDER BY lower(e.full_name) LIMIT 15`;
    return { items: rows.map((r) => ({ id: r.id, name: r.name, number: r.number === null ? null : String(r.number).padStart(q.publico === "STUDENT" ? 5 : 4, "0"), hint: r.hint })) };
  }

  @Post("requests")
  @UseInterceptors(CREATE_FILES)
  @ApiOperation({ summary: "Registar um pedido ao balcão, em nome de um aluno ou de um funcionário (JSON, ou multipart com payload + anexo.<documento>)" })
  @ApiBody({ schema: openApi(staffRequestBody) })
  async create(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Body() raw: unknown, @UploadedFiles() files: MultiFile[] | undefined) {
    const { body, uploads } = createInput(staffRequestBody, raw, files, this.stores.for(t.entry));
    return unwrap(await this.requests.staffCreate(this.repo(t), this.notices(t), await this.staff(t, u), body, uploads), DOCUMENTS_HTTP);
  }

  @Get("requests/:id")
  @ApiOperation({ summary: "Um pedido: dados, respostas, histórico (com as notas internas), entrega e o que se pode fazer" })
  async detail(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string) {
    return unwrap(await this.requests.staffDetail(this.repo(t), this.notices(t), await this.staff(t, u), requestId), DOCUMENTS_HTTP);
  }

  @Post("requests/:id/notes")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Uma nota no pedido: interna (só a equipa) ou para quem pediu (avisa)" })
  @ApiBody({ schema: openApi(noteBody) })
  async note(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string, @Body(new ZodValidationPipe(noteBody)) body: z.infer<typeof noteBody>) {
    return unwrap(await this.requests.staffNote(this.repo(t), this.notices(t), await this.staff(t, u), requestId, body), DOCUMENTS_HTTP);
  }

  @Post("requests/:id/delivery")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Confirmar a entrega física: quem recebeu (obrigatório), a relação e, se autorizado, o documento de identificação" })
  @ApiBody({ schema: openApi(deliveryBody) })
  async deliver(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string, @Body(new ZodValidationPipe(deliveryBody)) body: z.infer<typeof deliveryBody>) {
    return unwrap(await this.requests.staffDeliver(this.repo(t), this.notices(t), await this.staff(t, u), requestId, body), DOCUMENTS_HTTP);
  }

  @Get("requests/:id/sources")
  @ApiOperation({ summary: "Corrigir na origem: cada dado que o documento usa, o valor atual e de onde vem (aluno, matrícula, funcionário, pedido, colégio, sistema)" })
  async sources(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string) {
    // só o nome do colégio entra nos valores: não é preciso ir buscar o logótipo nem o cabeçalho
    return unwrap(await this.issuing.sources(this.repo(t), await this.staff(t, u), requestId, { name: t.entry.schoolName, logo: null, header: null, slug: t.entry.slug }), DOCUMENTS_HTTP);
  }

  @Put("requests/:id/answers")
  @ApiOperation({ summary: "Corrigir os campos do pedido (com o motivo; fica no histórico interno). O documento só muda ao emitir de novo" })
  @ApiBody({ schema: openApi(answersBody) })
  async correctAnswers(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string, @Body(new ZodValidationPipe(answersBody)) body: z.infer<typeof answersBody>) {
    return unwrap(await this.requests.staffCorrectAnswers(this.repo(t), await this.staff(t, u), requestId, body), DOCUMENTS_HTTP);
  }

  @Get("payments/:id/requests")
  @ApiOperation({ summary: "Os pedidos de documentos pagos com este pagamento (para seguir da validação para a emissão); só os que pode ver" })
  async paymentRequests(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) paymentId: string) {
    return this.requests.forPayment(this.repo(t), await this.viewer(t, u), paymentId);
  }

  @Get("requests/:id/preview")
  @ApiOperation({ summary: "Pré-visualizar o documento do pedido com o modelo e os dados atuais (não fica guardado)" })
  async previewRequest(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string, @Res({ passthrough: true }) res: Response) {
    return sendDocument(res, unwrap(await this.issuing.previewRequest(this.repo(t), this.stores.for(t.entry), await this.staff(t, u), requestId, await schoolOf(t, this.stores.for(t.entry))), DOCUMENTS_HTTP));
  }

  @Post("requests/:id/generate")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Emitir o documento com o modelo (PDF cifrado no armazenamento do colégio; nova versão substitui a anterior, com motivo)" })
  @ApiBody({ schema: openApi(reasonBody) })
  async generate(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string, @Body(new ZodValidationPipe(reasonBody)) body: z.infer<typeof reasonBody>) {
    return unwrap(await this.issuing.generate(this.repo(t), this.stores.for(t.entry), this.notices(t), await this.staff(t, u), requestId, body, await schoolOf(t, this.stores.for(t.entry))), DOCUMENTS_HTTP);
  }

  @Post("requests/:id/upload")
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: 10 * 1024 * 1024 + 1, files: 1, fields: 2 } }))
  @ApiConsumes("multipart/form-data")
  @ApiOperation({ summary: "Juntar o documento preparado fora (campo file: PDF, JPG ou PNG até 10 MB, tipo real verificado; campo reason ao substituir)" })
  async upload(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string, @Body() body: { reason?: string }, @UploadedFile() file: Upload) {
    return unwrap(await this.issuing.upload(this.repo(t), this.stores.for(t.entry), this.notices(t), await this.staff(t, u), requestId, { reason: body?.reason ?? null }, file), DOCUMENTS_HTTP);
  }

  @Get("requests/:id/file")
  @ApiOperation({ summary: "Descarregar o documento emitido (?versao= para uma versão anterior); fica no histórico" })
  async file(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string, @Query(fileQuery) q: { versao?: string }, @Res({ passthrough: true }) res: Response) {
    return sendDocument(res, unwrap(await this.issuing.staffFile(this.repo(t), this.stores.for(t.entry), await this.staff(t, u), requestId, q.versao ?? null), DOCUMENTS_HTTP));
  }

  @Post("requests/:id/attachments")
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: 10 * 1024 * 1024 + 1, files: 1, fields: 1 } }))
  @ApiConsumes("multipart/form-data")
  @ApiOperation({ summary: "O balcão junta um documento que a pessoa trouxe (campos file e itemKey), enquanto o pedido está a ser tratado" })
  async attach(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string, @Body(new ZodValidationPipe(attachBody)) body: z.infer<typeof attachBody>, @UploadedFile() file: Upload) {
    return unwrap(await this.requests.addAttachment(this.repo(t), this.stores.for(t.entry), this.notices(t), { kind: "STAFF", viewer: await this.staff(t, u) }, requestId, body.itemKey, file), DOCUMENTS_HTTP);
  }

  @Get("requests/:id/attachments/:fileId")
  @ApiOperation({ summary: "Abrir um documento junto ao pedido (fica no histórico interno)" })
  async attachment(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string, @Param("fileId", id) fileId: string, @Res({ passthrough: true }) res: Response) {
    return sendDocument(res, unwrap(await this.requests.attachmentFile(this.repo(t), this.stores.for(t.entry), { kind: "STAFF", viewer: await this.staff(t, u) }, requestId, fileId), DOCUMENTS_HTTP));
  }

  @Post("requests/:id/:action")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Um passo do pedido: review (analisar), process (preparar), ready-pickup (pronto a levantar), reject e cancel (com motivo)" })
  @ApiBody({ schema: openApi(moveBody) })
  async move(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string, @Param("action", actionPipe) action: string, @Body(new ZodValidationPipe(moveBody)) body: z.infer<typeof moveBody>) {
    const a = action.replace(/-/g, "_") as StaffAction;
    return unwrap(await this.requests.staffMove(this.repo(t), this.notices(t), await this.staff(t, u), requestId, a, { revision: body.revision, reason: body.reason, note: body.note, notify: !!body.notify }), DOCUMENTS_HTTP);
  }

  // ---------------------------------------------------------------- o funcionário (os seus documentos)

  @Get("me/types")
  @TeacherMay()
  @ApiOperation({ summary: "Os documentos profissionais que posso pedir (funcionário com ficha no RH)" })
  async mineTypes(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess) {
    return unwrap(await this.requests.mineCatalog(this.repo(t), u.id), DOCUMENTS_HTTP);
  }

  @Post("me/requests")
  @TeacherMay()
  @UseInterceptors(CREATE_FILES)
  @ApiOperation({ summary: "Pedir um documento profissional (para mim): JSON, ou multipart com payload + anexo.<documento>" })
  @ApiBody({ schema: openApi(requestBody) })
  async mineCreate(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Body() raw: unknown, @UploadedFiles() files: MultiFile[] | undefined) {
    const { body, uploads } = createInput(requestBody, raw, files, this.stores.for(t.entry));
    return unwrap(await this.requests.mineCreate(this.repo(t), this.notices(t), await this.viewer(t, u), body, uploads), DOCUMENTS_HTTP);
  }

  @Post("me/requests/:id/attachments")
  @HttpCode(HttpStatus.OK)
  @TeacherMay()
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: 10 * 1024 * 1024 + 1, files: 1, fields: 1 } }))
  @ApiConsumes("multipart/form-data")
  @ApiOperation({ summary: "Juntar um documento a um pedido meu (campos file e itemKey)" })
  async mineAttach(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string, @Body(new ZodValidationPipe(attachBody)) body: z.infer<typeof attachBody>, @UploadedFile() file: Upload) {
    const v = await this.viewer(t, u);
    return unwrap(await this.requests.addAttachment(this.repo(t), this.stores.for(t.entry), this.notices(t), { kind: "EMPLOYEE", userId: u.id, name: v.name }, requestId, body.itemKey, file), DOCUMENTS_HTTP);
  }

  @Get("me/requests/:id/attachments/:fileId")
  @TeacherMay()
  @ApiOperation({ summary: "Abrir um documento que juntei a um pedido meu" })
  async mineAttachment(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string, @Param("fileId", id) fileId: string, @Res({ passthrough: true }) res: Response) {
    const v = await this.viewer(t, u);
    return sendDocument(res, unwrap(await this.requests.attachmentFile(this.repo(t), this.stores.for(t.entry), { kind: "EMPLOYEE", userId: u.id, name: v.name }, requestId, fileId), DOCUMENTS_HTTP));
  }

  @Get("me/requests")
  @TeacherMay()
  @ApiOperation({ summary: "Os meus pedidos de documentos (?estado=&q=&pagina=)" })
  async mineList(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Query(mineQuery) q: { estado?: RequestStatus | "OPEN"; q?: string; pagina?: number }) {
    return this.requests.mineList(this.repo(t), u.id, { status: q.estado, q: q.q, page: q.pagina });
  }

  @Get("me/requests/:id")
  @TeacherMay()
  @ApiOperation({ summary: "Um dos meus pedidos, com o histórico" })
  async mineDetail(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string) {
    return unwrap(await this.requests.mineDetail(this.repo(t), u.id, requestId), DOCUMENTS_HTTP);
  }

  @Get("me/requests/:id/file")
  @TeacherMay()
  @ApiOperation({ summary: "Descarregar o meu documento (quando está pronto); o primeiro download conclui um documento só digital" })
  async mineFile(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string, @Res({ passthrough: true }) res: Response) {
    const v = await this.viewer(t, u);
    return sendDocument(res, unwrap(await this.issuing.requesterFile(this.repo(t), this.stores.for(t.entry), this.notices(t), { kind: "EMPLOYEE", userId: u.id, name: v.name }, requestId), DOCUMENTS_HTTP), true);
  }

  @Post("me/requests/:id/cancel")
  @HttpCode(HttpStatus.OK)
  @TeacherMay()
  @ApiOperation({ summary: "Cancelar um pedido meu (enquanto o colégio ainda não o começou a preparar)" })
  @ApiBody({ schema: openApi(cancelBody) })
  async mineCancel(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) requestId: string, @Body(new ZodValidationPipe(cancelBody)) body: z.infer<typeof cancelBody>) {
    return unwrap(await this.requests.mineCancel(this.repo(t), this.notices(t), await this.viewer(t, u), requestId, body.reason ?? null), DOCUMENTS_HTTP);
  }
}
