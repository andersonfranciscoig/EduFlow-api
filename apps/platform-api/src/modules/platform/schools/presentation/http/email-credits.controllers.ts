import { BadRequestException, Body, Controller, Delete, Get, Header, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Put, Query, Res, UploadedFile, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import type { Response } from "express";
import { z } from "zod";
import { unwrap } from "../../../../../../../../libs/kernel/src/presentation/domain-http";
import { openApi } from "../../../../../../../../libs/kernel/src/presentation/openapi";
import { ZodValidationPipe } from "../../../../../../../../libs/kernel/src/presentation/zod-validation.pipe";
import type { StaffAccess } from "../../../identity/application/ports";
import { CurrentStaff, StaffAuth } from "../../../identity/presentation/http/staff-auth";
import { type EmailCreditsErrorCode, EmailCredits, MAX_CREDIT_PROOF_BYTES } from "../../application/EmailCredits";
import { CurrentSchoolId, SchoolOwnerAuth } from "./school-auth";

const HTTP: Partial<Record<EmailCreditsErrorCode, HttpStatus>> = {
  INVALID_INPUT: HttpStatus.UNPROCESSABLE_ENTITY,
  INVALID_PROOF: HttpStatus.UNPROCESSABLE_ENTITY,
  NOT_FOUND: HttpStatus.NOT_FOUND,
  INVALID_STATE: HttpStatus.CONFLICT,
  STORAGE_UNAVAILABLE: HttpStatus.SERVICE_UNAVAILABLE,
};
const MINUTE = 60_000;
const uuid = new ParseUUIDPipe({ version: "4", errorHttpStatusCode: HttpStatus.NOT_FOUND });
const orderBody = z.object({ packageId: z.uuid() }).meta({ title: "EmailCreditOrder" });
const proofBody = z.object({
  transactionNumber: z.string().trim().min(1).max(60),
  kind: z.enum(["TRANSFERENCIA", "DEPOSITO"]).optional(),
  paidOn: z.iso.date().optional(),
  bankAccountId: z.uuid(),
});
const packageBody = z
  .object({
    name: z.string().trim().min(1).max(80),
    emails: z.coerce.number().int(),
    price: z.coerce.number().int(),
    active: z.boolean().default(true),
    sortOrder: z.coerce.number().int().min(0).max(999).default(0),
  })
  .meta({ title: "EmailPackage" });
const reasonBody = z.object({ reason: z.string().trim().min(1).max(500) });
const statusQuery = new ZodValidationPipe(z.object({ status: z.enum(["AWAITING_PAYMENT", "PROOF_SUBMITTED", "PAID", "CANCELLED"]).optional() }));

/** O3 · Área do colégio (responsável): créditos de email — pacotes, pedido, comprovativo e histórico. */
@ApiTags("Portal do colégio")
@Controller("v1/schools/me/email-credits")
@SchoolOwnerAuth()
export class EmailCreditsOwnerController {
  constructor(private readonly credits: EmailCredits) {}

  @Get()
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Emails do colégio: limite do plano, uso do mês, créditos, pacotes à venda, contas da EduFlow e pedidos" })
  async view(@CurrentSchoolId() schoolId: string) {
    return unwrap(await this.credits.ownerView(schoolId), HTTP);
  }

  @Post("orders")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 15 * MINUTE } })
  @ApiOperation({ summary: "Pedir um pacote de créditos (fica à espera da transferência ou do depósito)" })
  @ApiBody({ schema: openApi(orderBody) })
  async order(@CurrentSchoolId() schoolId: string, @Body(new ZodValidationPipe(orderBody)) body: { packageId: string }) {
    return unwrap(await this.credits.createOrder(schoolId, body.packageId), HTTP);
  }

  @Delete("orders/:id")
  @ApiOperation({ summary: "Cancelar um pedido ainda sem comprovativo" })
  async cancel(@CurrentSchoolId() schoolId: string, @Param("id", uuid) id: string) {
    return unwrap(await this.credits.cancelOrder(schoolId, id), HTTP);
  }

  @Post("orders/:id/proof")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 15 * MINUTE } })
  @UseInterceptors(FileInterceptor("proof", { limits: { fileSize: MAX_CREDIT_PROOF_BYTES, files: 1 } }))
  @ApiConsumes("multipart/form-data")
  @ApiOperation({ summary: "Enviar o pagamento: conta, n.º da transação, data e comprovativo (PDF ou imagem até 5 MB)", description: "A equipa valida em 48 horas ou menos." })
  async proof(
    @CurrentSchoolId() schoolId: string,
    @Param("id", uuid) id: string,
    @Body(new ZodValidationPipe(proofBody)) body: z.infer<typeof proofBody>,
    @UploadedFile() file?: { originalname: string; mimetype: string; buffer: Buffer },
  ) {
    if (!file) throw new BadRequestException({ code: "INVALID_PROOF", message: "Anexe o comprovativo." });
    return unwrap(
      await this.credits.submitProof(schoolId, id, {
        transactionNumber: body.transactionNumber,
        kind: body.kind ?? null,
        paidOn: body.paidOn ?? null,
        bankAccountId: body.bankAccountId,
        file: { fileName: file.originalname.slice(0, 120), mimeType: file.mimetype, content: file.buffer },
      }),
      HTTP,
    );
  }
}

/** O3 · Equipa EduFlow: pacotes de créditos e validação dos pedidos dos colégios. */
@ApiTags("Plataforma · Faturação")
@ApiBearerAuth()
@Controller("v1/platform/email-credits")
export class EmailCreditsAdminController {
  constructor(private readonly credits: EmailCredits) {}

  @Get("packages")
  @StaffAuth("billing.view")
  @ApiOperation({ summary: "Pacotes de créditos de email (todos)" })
  packages() {
    return this.credits.listPackages();
  }

  @Post("packages")
  @StaffAuth("billing.manage")
  @ApiOperation({ summary: "Criar um pacote" })
  @ApiBody({ schema: openApi(packageBody) })
  async createPackage(@Body(new ZodValidationPipe(packageBody)) body: z.infer<typeof packageBody>) {
    return unwrap(await this.credits.savePackage(null, body), HTTP);
  }

  @Put("packages/:id")
  @StaffAuth("billing.manage")
  @ApiOperation({ summary: "Alterar um pacote (os pedidos já feitos guardam o nome e o preço da altura)" })
  @ApiBody({ schema: openApi(packageBody) })
  async updatePackage(@Param("id", uuid) id: string, @Body(new ZodValidationPipe(packageBody)) body: z.infer<typeof packageBody>) {
    return unwrap(await this.credits.savePackage(id, body), HTTP);
  }

  @Delete("packages/:id")
  @StaffAuth("billing.manage")
  @ApiOperation({ summary: "Apagar um pacote nunca usado (com pedidos, fica só desativado)" })
  async deletePackage(@Param("id", uuid) id: string) {
    return unwrap(await this.credits.deletePackage(id), HTTP);
  }

  @Get("orders")
  @StaffAuth("billing.view")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Pedidos de créditos dos colégios (?status=PROOF_SUBMITTED para os por validar)" })
  orders(@Query(statusQuery) q: { status?: string }) {
    return this.credits.listOrders(q.status);
  }

  @Post("orders/:id/confirm")
  @HttpCode(HttpStatus.OK)
  @StaffAuth("billing.manage")
  @ApiOperation({ summary: "Confirmar o pagamento (após verificar com o banco): os créditos ficam disponíveis" })
  async confirm(@Param("id", uuid) id: string, @CurrentStaff() staff: StaffAccess) {
    return unwrap(await this.credits.confirm(id, { id: staff.id, name: staff.fullName }), HTTP);
  }

  @Post("orders/:id/reject")
  @HttpCode(HttpStatus.OK)
  @StaffAuth("billing.manage")
  @ApiOperation({ summary: "Recusar o comprovativo (o colégio pode enviar outro)" })
  @ApiBody({ schema: openApi(reasonBody) })
  async reject(@Param("id", uuid) id: string, @Body(new ZodValidationPipe(reasonBody)) body: { reason: string }, @CurrentStaff() staff: StaffAccess) {
    return unwrap(await this.credits.reject(id, { id: staff.id, name: staff.fullName }, body.reason), HTTP);
  }

  @Get("orders/:id/proof")
  @StaffAuth("billing.view")
  @ApiOperation({ summary: "Descarregar o comprovativo" })
  async proof(@Param("id", uuid) id: string, @Res() res: Response) {
    const file = unwrap(await this.credits.proofFile(id), HTTP);
    res.setHeader("Content-Type", file.mimeType);
    res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(file.fileName)}"`);
    res.setHeader("Cache-Control", "private, no-store");
    res.send(file.content);
  }
}
