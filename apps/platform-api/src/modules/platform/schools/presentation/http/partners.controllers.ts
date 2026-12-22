import { Body, Controller, Delete, Get, Header, HttpCode, HttpStatus, NotFoundException, Param, ParseUUIDPipe, Post, Put } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { z } from "zod";
import { unwrap } from "../../../../../../../../libs/kernel/src/presentation/domain-http";
import { openApi } from "../../../../../../../../libs/kernel/src/presentation/openapi";
import { ZodValidationPipe } from "../../../../../../../../libs/kernel/src/presentation/zod-validation.pipe";
import type { StaffAccess } from "../../../identity/application/ports";
import { CurrentStaff, StaffAuth } from "../../../identity/presentation/http/staff-auth";
import { type ContractInput, PartnerContracts, type PartnerErrorCode } from "../../application/PartnerContracts";
import { PaymentsOverview } from "../../application/PaymentsOverview";
import { CurrentSchoolId, SchoolOwnerAuth } from "./school-auth";

const HTTP: Partial<Record<PartnerErrorCode, HttpStatus>> = { INVALID_INPUT: HttpStatus.UNPROCESSABLE_ENTITY, NOT_FOUND: HttpStatus.NOT_FOUND, INVALID_STATE: HttpStatus.CONFLICT };
const uuid = new ParseUUIDPipe({ version: "4", errorHttpStatusCode: HttpStatus.NOT_FOUND });
const rateBody = z.object({ rate: z.coerce.number() }).meta({ title: "ExchangeRate", description: "Kz por 1 USD" });
const serviceBody = z.object({ name: z.string().trim().min(1).max(80), description: z.string().max(240).default(""), active: z.boolean().default(true) }).meta({ title: "PartnerService" });
const contractBody = z
  .object({
    cycleMonths: z.coerce.number().int(),
    startsOn: z.iso.date(),
    endsOn: z.iso.date().nullable().default(null),
    notes: z.string().max(1000).nullable().default(null),
    services: z.array(z.object({ serviceId: z.uuid(), usdMonthly: z.coerce.number() })).max(30),
  })
  .meta({ title: "PartnerContract" });
const newContractBody = contractBody.extend({ schoolId: z.uuid() }).meta({ title: "NewPartnerContract" });
const inviteBody = contractBody.omit({ startsOn: true }).extend({ email: z.string().trim().max(200), schoolName: z.string().trim().max(160).nullable().default(null) }).meta({ title: "PartnerInvite" });
const reasonBody = z.object({ reason: z.string().trim().min(1).max(500) });
const renewBody = z.object({ endsOn: z.iso.date().nullable().default(null) });
const acceptBody = z
  .object({
    owner: z.object({ name: z.string().max(120), password: z.string().max(128) }),
    school: z.object({ name: z.string().max(160), nif: z.string().max(30), phone: z.string().max(30), province: z.string().max(60), municipality: z.string().max(80), address: z.string().max(240) }),
  })
  .meta({ title: "AcceptPartnerInvite" });
/** token do convite: base64url de 32 bytes */
const inviteToken = new ZodValidationPipe(z.string().regex(/^[A-Za-z0-9_-]{40,60}$/, "Convite inválido."));

/** PARCEIROS (equipa): câmbio, serviços, contratos e faturas dos colégios parceiros. */
@ApiTags("Plataforma · Parceiros")
@ApiBearerAuth()
@Controller("v1/platform/partners")
export class PartnersAdminController {
  constructor(private readonly partners: PartnerContracts) {}

  @Get()
  @StaffAuth("billing.view")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Parceiros: contratos, colégios que podem passar a parceiros, serviços e câmbio (atual e histórico)" })
  async overview() {
    const [list, candidates, services, rates, invites] = await Promise.all([this.partners.list(), this.partners.candidates(), this.partners.listServices(), this.partners.rateHistory(), this.partners.listInvites()]);
    return { ...list, candidates, services, rates, invites };
  }

  @Post("invites")
  @StaffAuth("billing.manage")
  @Throttle({ default: { limit: 20, ttl: 15 * 60_000 } })
  @ApiOperation({ summary: "Convidar um colégio novo para parceiro: email com o link (7 dias) e o contrato proposto" })
  @ApiBody({ schema: openApi(inviteBody) })
  async invite(@Body(new ZodValidationPipe(inviteBody)) body: z.infer<typeof inviteBody>, @CurrentStaff() staff: StaffAccess) {
    return unwrap(await this.partners.invite(body, { name: staff.fullName }), HTTP);
  }

  @Delete("invites/:id")
  @StaffAuth("billing.manage")
  @ApiOperation({ summary: "Anular um convite ainda por usar" })
  async revoke(@Param("id", uuid) id: string) {
    return unwrap(await this.partners.revokeInvite(id), HTTP);
  }

  @Post("contracts/:id/end")
  @HttpCode(HttpStatus.OK)
  @StaffAuth("billing.manage")
  @ApiOperation({ summary: "Encerrar o contrato: o colégio passa a cliente normal (na renovação escolhe um plano)" })
  @ApiBody({ schema: openApi(reasonBody) })
  async end(@Param("id", uuid) id: string, @Body(new ZodValidationPipe(reasonBody)) body: { reason: string }, @CurrentStaff() staff: StaffAccess) {
    return unwrap(await this.partners.end(id, body.reason, { name: staff.fullName }), HTTP);
  }

  @Post("contracts/:id/approve-renewal")
  @HttpCode(HttpStatus.OK)
  @StaffAuth("billing.manage")
  @ApiOperation({ summary: "Aprovar a renovação pedida pelo colégio (nova data de fim opcional); emite o pedido de pagamento do próximo período" })
  @ApiBody({ schema: openApi(renewBody) })
  async approveRenewal(@Param("id", uuid) id: string, @Body(new ZodValidationPipe(renewBody)) body: { endsOn: string | null }) {
    return unwrap(await this.partners.approveRenewal(id, body.endsOn), HTTP);
  }

  @Put("exchange-rate")
  @StaffAuth("billing.manage")
  @ApiOperation({ summary: "Definir o câmbio USD → Kz (vale para os pedidos de pagamento novos; os emitidos guardam a sua taxa)" })
  @ApiBody({ schema: openApi(rateBody) })
  async rate(@Body(new ZodValidationPipe(rateBody)) body: { rate: number }, @CurrentStaff() staff: StaffAccess) {
    return unwrap(await this.partners.setRate(body.rate, { name: staff.fullName }), HTTP);
  }

  @Post("services")
  @StaffAuth("billing.manage")
  @ApiOperation({ summary: "Novo serviço de infraestrutura" })
  @ApiBody({ schema: openApi(serviceBody) })
  async createService(@Body(new ZodValidationPipe(serviceBody)) body: z.infer<typeof serviceBody>) {
    return unwrap(await this.partners.saveService(null, body), HTTP);
  }

  @Put("services/:id")
  @StaffAuth("billing.manage")
  @ApiOperation({ summary: "Alterar / desativar um serviço" })
  @ApiBody({ schema: openApi(serviceBody) })
  async updateService(@Param("id", uuid) id: string, @Body(new ZodValidationPipe(serviceBody)) body: z.infer<typeof serviceBody>) {
    return unwrap(await this.partners.saveService(id, body), HTTP);
  }

  @Post("contracts")
  @StaffAuth("billing.manage")
  @ApiOperation({ summary: "Tornar parceiro um colégio que já existe: serviços (preço mensal em USD), periodicidade e datas" })
  @ApiBody({ schema: openApi(newContractBody) })
  async create(@Body(new ZodValidationPipe(newContractBody)) body: ContractInput & { schoolId: string }, @CurrentStaff() staff: StaffAccess) {
    return unwrap(await this.partners.create(body.schoolId, body, { name: staff.fullName }), HTTP);
  }

  @Put("contracts/:id")
  @StaffAuth("billing.manage")
  @ApiOperation({ summary: "Alterar os serviços, os preços ou a periodicidade (vale para os próximos pedidos de pagamento)" })
  @ApiBody({ schema: openApi(contractBody) })
  async update(@Param("id", uuid) id: string, @Body(new ZodValidationPipe(contractBody)) body: ContractInput) {
    return unwrap(await this.partners.update(id, body), HTTP);
  }

  @Post("contracts/:id/invoice")
  @HttpCode(HttpStatus.OK)
  @StaffAuth("billing.manage")
  @ApiOperation({ summary: "Emitir o pedido de pagamento do próximo período (serviços × meses, em Kz ao câmbio atual); o colégio paga como a subscrição" })
  async invoice(@Param("id", uuid) id: string) {
    return unwrap(await this.partners.issueInvoice(id), HTTP);
  }
}

/** Área do colégio: o contrato de parceiro (se o colégio for parceiro). */
@ApiTags("Portal do colégio")
@Controller("v1/schools/me/partner")
@SchoolOwnerAuth()
export class PartnerOwnerController {
  constructor(private readonly partners: PartnerContracts) {}

  @Get()
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "O contrato de parceiro do colégio: serviços (USD/mês), câmbio atual e valor estimado em Kz" })
  async mine(@CurrentSchoolId() schoolId: string) {
    const c = await this.partners.forSchool(schoolId);
    if (!c) throw new NotFoundException({ code: "NOT_FOUND", message: "Este colégio não é parceiro." });
    return c;
  }

  @Post("renewal")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Pedir a renovação do contrato (a equipa revê os serviços e os preços e aprova)" })
  async renewal(@CurrentSchoolId() schoolId: string) {
    unwrap(await this.partners.requestRenewal(schoolId), HTTP);
    return this.partners.forSchool(schoolId);
  }

  @Post("leave")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Passar a cliente normal (termina o contrato; na renovação escolhe um plano)" })
  async leave(@CurrentSchoolId() schoolId: string) {
    unwrap(await this.partners.leave(schoolId), HTTP);
    return this.partners.forSchool(schoolId);
  }
}

/** P3 · Área de pagamentos da equipa. */
@ApiTags("Plataforma · Faturação")
@ApiBearerAuth()
@Controller("v1/platform/payments")
export class PaymentsOverviewController {
  constructor(private readonly payments: PaymentsOverview) {}

  @Get()
  @StaffAuth("billing.view")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Pagamentos: recebido este mês (por origem), em análise (prazo de 48 h), por pagar, colégios fora do prazo e a terminar, receita por mês e os últimos pagos" })
  view() {
    return this.payments.view();
  }
}

/** Convite público (link do email): ver e aceitar. */
@ApiTags("Registo de colégios")
@Controller("v1/public/partner-invites")
export class PartnerInvitePublicController {
  constructor(private readonly partners: PartnerContracts) {}

  @Get(":token")
  @Throttle({ default: { limit: 30, ttl: 15 * 60_000 } })
  @ApiOperation({ summary: "O convite: email, colégio e o contrato proposto (serviços em USD, câmbio atual)" })
  async view(@Param("token", inviteToken) token: string) {
    return unwrap(await this.partners.inviteView(token), HTTP);
  }

  @Post(":token/accept")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 15 * 60_000 } })
  @ApiOperation({ summary: "Aceitar: regista o colégio (já validado) com o email do convite; fica o 1.º pedido de pagamento do contrato por pagar" })
  @ApiBody({ schema: openApi(acceptBody) })
  async accept(@Param("token", inviteToken) token: string, @Body(new ZodValidationPipe(acceptBody)) body: z.infer<typeof acceptBody>) {
    return unwrap(await this.partners.acceptInvite(token, body), HTTP);
  }
}
