import { All, Controller, Get, HttpStatus, ServiceUnavailableException, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import { FISCAL_EMISSION, INTERNAL_RECEIPT_LABEL } from "../../../../../../libs/kernel/src/domain/fiscal-emission";
import { TenantGuard } from "../../../tenancy/tenant-context";
import { SchoolAuthGuard } from "../../identity/presentation/http/school-auth";

const unavailable = () =>
  new ServiceUnavailableException({ code: FISCAL_EMISSION.code, message: FISCAL_EMISSION.message.join("\n\n"), meta: { title: FISCAL_EMISSION.title, paragraphs: FISCAL_EMISSION.message } });

/**
 * Emissão de documentos fiscais: BLOQUEADA para todos os colégios (ver FISCAL_EMISSION).
 * Qualquer pedido para emitir, anular, numerar, assinar ou comunicar um documento fiscal recebe 503 com a
 * explicação. Nenhuma permissão nem definição do colégio o desbloqueia.
 */
@ApiTags("Portal · Finanças · Emissão fiscal (indisponível)")
@ApiHeader({ name: "X-Tenant", required: false })
@ApiBearerAuth()
@Controller("v1/finance/fiscal")
@UseGuards(TenantGuard, SchoolAuthGuard)
export class FiscalEmissionController {
  @Get("emission")
  @ApiOperation({ summary: "Estado da emissão fiscal: indisponível (com a mensagem a mostrar) e o rótulo dos comprovativos internos" })
  status() {
    return { available: FISCAL_EMISSION.available, code: FISCAL_EMISSION.code, title: FISCAL_EMISSION.title, paragraphs: FISCAL_EMISSION.message, internalReceiptLabel: INTERNAL_RECEIPT_LABEL };
  }

  @All(["documents", "documents/*path", "series", "series/*path", "agt", "agt/*path"])
  @ApiOperation({ summary: `Documentos fiscais, séries e comunicação à AGT: sempre ${HttpStatus.SERVICE_UNAVAILABLE} (${FISCAL_EMISSION.code})` })
  blocked(): never {
    throw unavailable();
  }
}
