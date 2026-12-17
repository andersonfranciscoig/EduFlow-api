import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Put, Query, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { z } from "zod";
import { fail } from "../../../../../../libs/kernel/src/domain/Result";
import { unwrap } from "../../../../../../libs/kernel/src/presentation/domain-http";
import { openApi } from "../../../../../../libs/kernel/src/presentation/openapi";
import { ZodValidationPipe } from "../../../../../../libs/kernel/src/presentation/zod-validation.pipe";
import { CurrentTenant, type TenantContext, TenantGuard } from "../../../tenancy/tenant-context";
import { TenantDirectory } from "../../../tenancy/tenant-directory";
import type { SchoolAccess } from "../../identity/application/ports";
import { NoTeachersGuard, RequirePermission } from "../../identity/presentation/http/permissions";
import { CurrentUser, NoSupport, SchoolAuthGuard } from "../../identity/presentation/http/school-auth";
import { type FiscalActor, FiscalContext, type PlatformIdentity } from "../application/FiscalContext";
import { type FiscalErrorCode, fiscalError } from "../domain/fiscal";
import { PrismaFiscalRepository } from "../infrastructure/prisma-fiscal";

const FISCAL_HTTP: Partial<Record<FiscalErrorCode, HttpStatus>> = {
  INVALID_INPUT: HttpStatus.UNPROCESSABLE_ENTITY,
  NOT_FOUND: HttpStatus.NOT_FOUND,
  INVALID_STATE: HttpStatus.CONFLICT,
  ALREADY_EXISTS: HttpStatus.CONFLICT,
  MFA_STEP_UP_REQUIRED: HttpStatus.FORBIDDEN,
  VAULT_UNAVAILABLE: HttpStatus.SERVICE_UNAVAILABLE,
  PLATFORM_UNAVAILABLE: HttpStatus.SERVICE_UNAVAILABLE,
};

const id = new ZodValidationPipe(z.uuid({ error: "Identificador inválido." }));
const place = { province: z.string().max(60), municipality: z.string().max(120), address: z.string().max(300) };
// estrito: um "nif" no pedido é recusado (o do emitente vem da plataforma)
const entityBody = z
  .strictObject({ legalName: z.string().max(260), tradeName: z.string().max(260).nullish(), ...place })
  .meta({ title: "FiscalEntity", description: "Dados fiscais do colégio. O NIF não se envia: é o do registo na EduFlow." });
const confirmBody = z.strictObject({ updatedAt: z.iso.datetime() }).meta({ title: "FiscalEntityConfirm", description: "updatedAt: a versão que a pessoa está a confirmar." });
const establishmentBody = z.strictObject({ number: z.string().max(40), name: z.string().max(160), main: z.boolean(), active: z.boolean(), ...place }).meta({ title: "FiscalEstablishment" });
const payerBody = z.strictObject({ nif: z.string().max(40).nullish(), name: z.string().max(260), country: z.string().max(2).nullish(), address: z.string().max(300).nullish() }).meta({ title: "FiscalPayer" });
const environment = z.enum(["HOMOLOGACAO", "PRODUCAO"], { error: "Ambiente inválido." });
const keyBody = z.strictObject({ environment, privateKey: z.string().min(1).max(20_000) }).meta({ title: "FiscalSigningKey", description: "Chave privada RSA do contribuinte (PEM, sem senha). Fica selada; nunca é devolvida." });
const loginBody = z.strictObject({ environment, username: z.string().max(200), password: z.string().min(1).max(500) }).meta({ title: "FiscalApiLogin", description: "Acesso do contribuinte aos serviços. Fica selado; nunca é devolvido." });
const reasonBody = z.strictObject({ reason: z.string().max(400) }).meta({ title: "FiscalReason" });
const page = z.coerce.number().int().min(1).max(5000).optional();
const payersQuery = new ZodValidationPipe(z.object({ q: z.string().max(80).optional(), pagina: page }));
const pageQuery = new ZodValidationPipe(z.object({ pagina: page }));

const repo = (t: TenantContext) => new PrismaFiscalRepository(t.db);
const actorOf = (u: SchoolAccess): FiscalActor => ({ id: u.id, name: u.fullName, mfaFresh: u.mfaFresh });
const SENSITIVE = { default: { limit: 10, ttl: 60_000 } };

/**
 * Finanças · contexto fiscal (preparação; não emite documentos nem contacta a AGT).
 * Ver: finance.fiscal.view · emitente e estabelecimentos: finance.fiscal.manage · quem paga:
 * finance.fiscal.payers · credenciais: finance.fiscal.credentials (e 2FA recente). O suporte EduFlow não entra.
 */
@ApiTags("Portal · Finanças · Contexto fiscal")
@ApiHeader({ name: "X-Tenant", required: false })
@ApiBearerAuth()
@Controller("v1/finance/fiscal")
@NoSupport()
@UseGuards(TenantGuard, SchoolAuthGuard, NoTeachersGuard)
export class FiscalController {
  constructor(
    private readonly fiscal: FiscalContext,
    private readonly directory: TenantDirectory,
  ) {}

  /** O emitente é sempre o colégio do token (o TenantGuard e o SchoolAuthGuard já o confirmaram). */
  private async platform(t: TenantContext): Promise<PlatformIdentity> {
    const s = await this.directory.fiscalIdentity(t.entry.schoolId);
    if (!s) return unwrap(fail(fiscalError("PLATFORM_UNAVAILABLE", "Não foi possível ler o registo do colégio agora. Tente mais tarde.")), FISCAL_HTTP);
    return { schoolId: t.entry.schoolId, schoolName: t.entry.schoolName, ...s };
  }

  @Get()
  @RequirePermission("finance.fiscal.view")
  @ApiOperation({ summary: "Emitente, estabelecimentos e o que falta" })
  async view(@CurrentTenant() t: TenantContext) {
    return this.fiscal.view(repo(t), await this.platform(t));
  }

  @Put("entity")
  @RequirePermission("finance.fiscal.view", "finance.fiscal.manage")
  @ApiOperation({ summary: "Gravar os dados fiscais do colégio (ficam por confirmar)" })
  @ApiBody({ schema: openApi(entityBody) })
  async saveEntity(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Body(new ZodValidationPipe(entityBody)) body: z.infer<typeof entityBody>) {
    return unwrap(await this.fiscal.saveEntity(repo(t), await this.platform(t), actorOf(u), body), FISCAL_HTTP);
  }

  @Post("entity/confirm")
  @HttpCode(HttpStatus.OK)
  @RequirePermission("finance.fiscal.view", "finance.fiscal.manage")
  @ApiOperation({ summary: "Confirmar os dados fiscais" })
  @ApiBody({ schema: openApi(confirmBody) })
  async confirm(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Body(new ZodValidationPipe(confirmBody)) body: z.infer<typeof confirmBody>) {
    return unwrap(await this.fiscal.confirmEntity(repo(t), await this.platform(t), actorOf(u), body.updatedAt), FISCAL_HTTP);
  }

  @Post("establishments")
  @RequirePermission("finance.fiscal.view", "finance.fiscal.manage")
  @ApiOperation({ summary: "Juntar um estabelecimento" })
  @ApiBody({ schema: openApi(establishmentBody) })
  async addEstablishment(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Body(new ZodValidationPipe(establishmentBody)) body: z.infer<typeof establishmentBody>) {
    return unwrap(await this.fiscal.saveEstablishment(repo(t), actorOf(u), null, body), FISCAL_HTTP);
  }

  @Put("establishments/:id")
  @RequirePermission("finance.fiscal.view", "finance.fiscal.manage")
  @ApiOperation({ summary: "Alterar ou desativar um estabelecimento (não se apagam)" })
  @ApiBody({ schema: openApi(establishmentBody) })
  async changeEstablishment(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) target: string, @Body(new ZodValidationPipe(establishmentBody)) body: z.infer<typeof establishmentBody>) {
    return unwrap(await this.fiscal.saveEstablishment(repo(t), actorOf(u), target, body), FISCAL_HTTP);
  }

  @Get("payers")
  @RequirePermission("finance.fiscal.view", "finance.fiscal.payers")
  @ApiOperation({ summary: "Contas da família e os seus dados fiscais" })
  payers(@CurrentTenant() t: TenantContext, @Query(payersQuery) q: { q?: string; pagina?: number }) {
    return this.fiscal.payers(repo(t), { q: q.q, page: q.pagina });
  }

  @Put("payers/:id")
  @RequirePermission("finance.fiscal.view", "finance.fiscal.payers")
  @ApiOperation({ summary: "Gravar os dados fiscais de quem paga" })
  @ApiBody({ schema: openApi(payerBody) })
  async savePayer(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) accountId: string, @Body(new ZodValidationPipe(payerBody)) body: z.infer<typeof payerBody>) {
    return unwrap(await this.fiscal.savePayer(repo(t), actorOf(u), accountId, body), FISCAL_HTTP);
  }

  @Get("credentials")
  @RequirePermission("finance.fiscal.view", "finance.fiscal.credentials")
  @ApiOperation({ summary: "Credenciais registadas (nunca os segredos)" })
  credentials(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess) {
    return this.fiscal.credentials(repo(t), actorOf(u));
  }

  @Post("credentials/signing-key")
  @RequirePermission("finance.fiscal.view", "finance.fiscal.credentials")
  @Throttle(SENSITIVE)
  @ApiOperation({ summary: "Guardar a chave de assinatura do contribuinte (2FA recente)" })
  @ApiBody({ schema: openApi(keyBody) })
  async addKey(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Body(new ZodValidationPipe(keyBody)) body: z.infer<typeof keyBody>) {
    return unwrap(await this.fiscal.addSigningKey(repo(t), t.entry.schoolId, actorOf(u), body.environment, body.privateKey), FISCAL_HTTP);
  }

  @Post("credentials/api-login")
  @RequirePermission("finance.fiscal.view", "finance.fiscal.credentials")
  @Throttle(SENSITIVE)
  @ApiOperation({ summary: "Guardar o acesso do contribuinte aos serviços (2FA recente)" })
  @ApiBody({ schema: openApi(loginBody) })
  async addLogin(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Body(new ZodValidationPipe(loginBody)) body: z.infer<typeof loginBody>) {
    return unwrap(await this.fiscal.addApiLogin(repo(t), t.entry.schoolId, actorOf(u), body.environment, body), FISCAL_HTTP);
  }

  @Post("credentials/:id/retire")
  @HttpCode(HttpStatus.OK)
  @RequirePermission("finance.fiscal.view", "finance.fiscal.credentials")
  @Throttle(SENSITIVE)
  @ApiOperation({ summary: "Retirar uma credencial, com motivo (o segredo apaga-se; 2FA recente)" })
  @ApiBody({ schema: openApi(reasonBody) })
  async retire(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Param("id", id) credentialId: string, @Body(new ZodValidationPipe(reasonBody)) body: z.infer<typeof reasonBody>) {
    return unwrap(await this.fiscal.retireCredential(repo(t), actorOf(u), credentialId, body.reason), FISCAL_HTTP);
  }

  @Get("audit")
  @RequirePermission("finance.fiscal.view", "finance.fiscal.manage")
  @ApiOperation({ summary: "Histórico fiscal (só de acrescentar)" })
  audit(@CurrentTenant() t: TenantContext, @Query(pageQuery) q: { pagina?: number }) {
    return this.fiscal.audit(repo(t), q.pagina);
  }
}
