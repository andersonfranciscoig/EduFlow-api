import { Body, Controller, Get, Header, HttpCode, HttpStatus, Post, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiOperation, ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { openApi } from "../../../../../../../libs/kernel/src/presentation/openapi";
import { ZodValidationPipe } from "../../../../../../../libs/kernel/src/presentation/zod-validation.pipe";
import type { StaffAccess } from "../../identity/application/ports";
import { CurrentStaff, StaffAuth } from "../../identity/presentation/http/staff-auth";
import { TeamNotifications } from "../application/TeamNotifications";

/** ?categoria=FATURACAO · ?tipo=SUBSCRIPTION_PROOF · ?porLer=1 (valores desconhecidos são ignorados) */
export const teamInboxSchema = z.object({
  categoria: z.string().max(40).optional(),
  tipo: z.string().max(40).optional(),
  porLer: z.enum(["0", "1"]).optional().transform((v) => v === "1"),
});
const readBody = z
  .object({ ids: z.array(z.uuid()).min(1).max(200).optional() })
  .meta({ title: "TeamNotificationsRead", description: "As notificações a marcar como lidas; sem ids, todas." });

/**
 * NOTIFICAÇÕES DA EQUIPA (painel): cada pessoa vê só os tipos das suas permissões. Abrir a caixa (ou o
 * menu, que pede o n.º por ler) faz também o varrimento que as gera — não há tarefas periódicas.
 */
@ApiTags("Plataforma · Notificações")
@ApiBearerAuth()
@Controller("v1/platform/notifications")
export class TeamNotificationsController {
  constructor(private readonly notifications: TeamNotifications) {}

  @Get()
  @StaffAuth()
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "A caixa (últimas 100), com filtros por categoria, tipo e só por ler" })
  inbox(@Query(new ZodValidationPipe(teamInboxSchema)) q: z.infer<typeof teamInboxSchema>, @CurrentStaff() staff: StaffAccess) {
    return this.notifications.inbox(staff, { category: q.categoria, kind: q.tipo, unread: q.porLer });
  }

  @Get("unread")
  @StaffAuth()
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "O n.º de notificações por ler (para o menu)" })
  unread(@CurrentStaff() staff: StaffAccess) {
    return this.notifications.unread(staff);
  }

  @Post("read")
  @HttpCode(HttpStatus.OK)
  @StaffAuth()
  @ApiOperation({ summary: "Marcar como lidas (as indicadas, ou todas)" })
  @ApiBody({ schema: openApi(readBody) })
  read(@Body(new ZodValidationPipe(readBody)) body: z.infer<typeof readBody>, @CurrentStaff() staff: StaffAccess) {
    return this.notifications.markRead(staff, body.ids ?? null);
  }
}
