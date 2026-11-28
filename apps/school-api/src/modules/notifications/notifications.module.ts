import { Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Mailer } from "../../../../../libs/kernel/src/infrastructure/mail";
import { SCHOOL_MAILER } from "../../mail/mail.module";
import { systemClock } from "../../../../../libs/kernel/src/infrastructure/system";
import type { Env } from "../../config/env";
import { IdentityModule } from "../identity/identity.module";
import { NotificationsCenter } from "./application/NotificationsCenter";
import { Notifier } from "./infrastructure/notifier";
import { NotificationsController } from "./presentation/notifications.controller";

/**
 * Notificações da equipa (caixa, preferências), tipos do colégio e histórico de envios.
 * Exporta o Notifier: os outros módulos (assiduidade…) avisam por aqui.
 */
@Module({
  imports: [IdentityModule],
  controllers: [NotificationsController],
  providers: [
    { provide: NotificationsCenter, useFactory: () => new NotificationsCenter(systemClock) },
    {
      provide: Notifier,
      inject: [ConfigService, SCHOOL_MAILER],
      useFactory: (config: ConfigService<Env, true>, mailer: Mailer) => {
        return new Notifier(mailer, config.get("PORTAL_URL_TEMPLATE", { infer: true }));
      },
    },
  ],
  exports: [Notifier],
})
export class NotificationsModule {}
