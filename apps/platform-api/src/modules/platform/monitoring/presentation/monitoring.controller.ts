import { Body, Controller, Get, Header, HttpCode, HttpStatus, NotFoundException, Param, Post, Put, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { z } from "zod";
import { unwrap } from "../../../../../../../libs/kernel/src/presentation/domain-http";
import { openApi } from "../../../../../../../libs/kernel/src/presentation/openapi";
import { ZodValidationPipe } from "../../../../../../../libs/kernel/src/presentation/zod-validation.pipe";
import type { StaffAccess } from "../../identity/application/ports";
import { CurrentStaff, RequireRecentMfa, StaffAuth } from "../../identity/presentation/http/staff-auth";
import { EmailInsights } from "../application/EmailInsights";
import { Observability, type Period } from "../application/Observability";
import { type MonitoringErrorCode, TelemetryStoreService } from "../application/TelemetryStoreService";

const MONITORING_HTTP: Partial<Record<MonitoringErrorCode, HttpStatus>> = { INVALID_INPUT: HttpStatus.UNPROCESSABLE_ENTITY, NOT_AVAILABLE: HttpStatus.CONFLICT, INVALID_STATE: HttpStatus.CONFLICT };
const storeBody = z.object({ url: z.string().min(1).max(2048) }).meta({ title: "TelemetryStore", description: "O URL do DONO da BD de telemetria (postgresql://…). Selado para o provisioner e nunca devolvido." });
const periodQuery = new ZodValidationPipe(z.object({ periodo: z.enum(["24h", "7d", "30d"]).default("24h") }));
/** ?so_estado=1 — só o estado guardado, sem ir à BD de telemetria (o aviso que aparece em todo o painel). */
const statusQuery = new ZodValidationPipe(z.object({ so_estado: z.enum(["0", "1"]).default("0").transform((v) => v === "1") }));
const slug =new ZodValidationPipe(z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, "Colégio inválido."));

/**
 * MONITORIZAÇÃO (painel da equipa EduFlow): a BD de telemetria (registo e estado), a saúde e o tráfego da
 * plataforma, os colégios que requerem atenção e o detalhe de cada colégio.
 */
@ApiTags("Plataforma · Monitorização")
@ApiBearerAuth()
@Controller("v1/platform/monitoring")
export class MonitoringController {
  constructor(
    private readonly store: TelemetryStoreService,
    private readonly observability: Observability,
    private readonly emailInsights: EmailInsights,
  ) {}

  @Get("telemetry")
  @StaffAuth("monitoring.view")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "A BD de telemetria: configurada?, estado da preparação e, pronta, a ligação, versão, espaço por tabela, volume, retenção e quem escreve" })
  telemetry(@Query(statusQuery) q: { so_estado: boolean }) {
    return this.store.view(!q.so_estado);
  }

  @Put("telemetry")
  @StaffAuth("monitoring.manage")
  @RequireRecentMfa()
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @ApiOperation({ summary: "Registar (ou trocar) o URL do dono da BD de telemetria (2FA recente); o provisioner prepara-a" })
  @ApiBody({ schema: openApi(storeBody) })
  async configure(@Body(new ZodValidationPipe(storeBody)) body: { url: string }, @CurrentStaff() staff: StaffAccess) {
    return unwrap(await this.store.configure(body.url, { id: staff.id, name: staff.fullName }), MONITORING_HTTP);
  }

  @Post("telemetry/retry")
  @HttpCode(HttpStatus.OK)
  @StaffAuth("monitoring.manage")
  @RequireRecentMfa()
  @ApiOperation({ summary: "Voltar a preparar a BD de telemetria (senhas novas; esquema em dia)" })
  async retry() {
    return unwrap(await this.store.retry(), MONITORING_HTTP);
  }

  @Get("overview")
  @StaffAuth("monitoring.view")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Pedidos, sucesso e erros, tempos (p50/p95), APIs vivas, áreas e colégios (com os que requerem atenção) — ?periodo=24h|7d|30d" })
  overview(@Query(periodQuery) q: { periodo: Period }) {
    return this.observability.overview(q.periodo);
  }

  @Get("emails")
  @StaffAuth("monitoring.view")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Emails: hoje/mês/ano, por dia e por mês, por tipo, por colégio (limite do plano, créditos, não enviados) e créditos vendidos" })
  emails() {
    return this.emailInsights.overview();
  }

  @Get("users")
  @StaffAuth("monitoring.view")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Utilizadores e crescimento: contas por colégio (ativas, por ativar, nunca entraram), utilizadores ativos (1/7/30 dias), alunos vs limite do plano, colégios por mês" })
  users() {
    return this.observability.users();
  }

  @Get("schools/:slug")
  @StaffAuth("monitoring.view")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Um colégio: pedidos, áreas, série e os utilizadores (pedidos, erros, taxa de sucesso)" })
  async school(@Param("slug", slug) s: string, @Query(periodQuery) q: { periodo: Period }) {
    const r = await this.observability.school(s, q.periodo);
    if (!r) throw new NotFoundException({ code: "NOT_FOUND", message: "Colégio não encontrado." });
    return r;
  }
}
