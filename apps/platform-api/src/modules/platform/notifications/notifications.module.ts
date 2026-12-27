import { Module } from "@nestjs/common";
import { IdentityModule } from "../identity/identity.module";
import { PlatformDatabaseModule } from "../infrastructure/platform-database.module";
import { PlatformPrismaService } from "../infrastructure/platform-prisma.service";
import { TeamNotifications } from "./application/TeamNotifications";
import { TeamNotificationsController } from "./presentation/notifications.controller";

/** Contexto "Notificações da equipa" (N2): a caixa do painel, gerada a partir do estado da plataforma. */
@Module({
  imports: [PlatformDatabaseModule, IdentityModule],
  controllers: [TeamNotificationsController],
  providers: [{ provide: TeamNotifications, inject: [PlatformPrismaService], useFactory: (prisma: PlatformPrismaService) => new TeamNotifications(prisma) }],
  exports: [TeamNotifications],
})
export class TeamNotificationsModule {}
