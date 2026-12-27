import { Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { readKeyFile, sealSecret } from "../../../../../../libs/kernel/src/infrastructure/keys";
import type { Env } from "../../../config/env";
import { IdentityModule } from "../identity/identity.module";
import { PlatformDatabaseModule } from "../infrastructure/platform-database.module";
import { PlatformPrismaService } from "../infrastructure/platform-prisma.service";
import type { Mailer } from "../../../../../../libs/kernel/src/infrastructure/mail";
import { PLATFORM_MAILER, VerificationModule } from "../verification/verification.module";
import { EmailInsights } from "./application/EmailInsights";
import { SecurityAlerts } from "./application/SecurityAlerts";
import { Observability } from "./application/Observability";
import { TelemetryStoreService } from "./application/TelemetryStoreService";
import { PlatformTelemetry } from "./infrastructure/platform-telemetry";
import { MonitoringController } from "./presentation/monitoring.controller";

/**
 * Contexto "Monitorização": a BD de telemetria (registada no painel; preparada pelo provisioner), a saúde
 * e o tráfego da plataforma e de cada colégio. Só agregados; nunca dados dos colégios.
 */
@Module({
  imports: [PlatformDatabaseModule, IdentityModule, VerificationModule],
  controllers: [MonitoringController],
  providers: [
    PlatformTelemetry,
    {
      provide: TelemetryStoreService,
      inject: [PlatformPrismaService, PlatformTelemetry, ConfigService],
      useFactory: (prisma: PlatformPrismaService, telemetry: PlatformTelemetry, config: ConfigService<Env, true>) => {
        // a mesma chave pública dos servidores de BD: só o provisioner abre o URL do dono
        const publicKey = readKeyFile(config.get("SERVER_CREDENTIALS_PUBLIC_KEY_FILE", { infer: true }));
        return new TelemetryStoreService(prisma, telemetry, (url) => sealSecret(publicKey, url));
      },
    },
    { provide: Observability, inject: [PlatformPrismaService, PlatformTelemetry], useFactory: (prisma: PlatformPrismaService, telemetry: PlatformTelemetry) => new Observability(prisma, telemetry) },
    { provide: EmailInsights, inject: [PlatformPrismaService, PlatformTelemetry], useFactory: (prisma: PlatformPrismaService, telemetry: PlatformTelemetry) => new EmailInsights(prisma, telemetry) },
    {
      // O4 · alertas de segurança e de saúde (de minuto a minuto; email a quem tem security.alerts)
      provide: SecurityAlerts,
      inject: [PlatformPrismaService, PlatformTelemetry, PLATFORM_MAILER, ConfigService],
      useFactory: (prisma: PlatformPrismaService, telemetry: PlatformTelemetry, mailer: Mailer, config: ConfigService<Env, true>) =>
        new SecurityAlerts(prisma, telemetry, mailer, config.get("FRONTEND_URL", { infer: true })),
    },
  ],
  exports: [PlatformTelemetry, EmailInsights, SecurityAlerts],
})
export class MonitoringModule {}
