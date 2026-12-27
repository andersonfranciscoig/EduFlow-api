import { Controller, Get, Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { APP_GUARD } from "@nestjs/core";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import { SkipThrottle, ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import { validateEnv } from "./config/env";
import { AdmissionsModule } from "./modules/admissions/admissions.module";
import { AttendanceModule } from "./modules/attendance/attendance.module";
import { CommunicationModule } from "./modules/communication/communication.module";
import { ExamsModule } from "./modules/exams/exams.module";
import { DocumentsModule } from "./modules/documents/documents.module";
import { FamilyModule } from "./modules/family/family.module";
import { FiscalModule } from "./modules/fiscal/fiscal.module";
import { FinanceModule } from "./modules/finance/finance.module";
import { GradingModule } from "./modules/grading/grading.module";
import { ActivitiesModule } from "./modules/activities/activities.module";
import { InternalJobsModule } from "./internal/internal-jobs.module";
import { HrModule } from "./modules/hr/hr.module";
import { IdentityModule } from "./modules/identity/identity.module";
import { NotificationsModule } from "./modules/notifications/notifications.module";
import { PedagogyModule } from "./modules/pedagogy/pedagogy.module";
import { EmailUsageModule } from "./mail/email-usage.controller";
import { MailModule } from "./mail/mail.module";
import { SchoolTelemetryModule } from "./telemetry/school-telemetry.module";
import { TenancyModule } from "./tenancy/tenancy.module";

@ApiTags("Sistema")
@Controller("health")
class HealthController {
  @Get()
  @SkipThrottle()
  @ApiOperation({ summary: "Estado do serviço" })
  check() {
    return { status: "ok", service: "school-api", time: new Date().toISOString() };
  }
}

/**
 * MÓDULO 2 — Portal de cada colégio.
 * Serviço isolado: lê só o diretório de colégios e liga-se a cada BD de colégio
 * com o utilizador desse colégio. Não tem acesso à plataforma.
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      envFilePath: "apps/school-api/.env",
      ignoreEnvFile: process.env.NODE_ENV === "production",
      validate: validateEnv,
    }),
    ThrottlerModule.forRoot([{ name: "default", ttl: 60_000, limit: 300 }]),
    TenancyModule,
    SchoolTelemetryModule,
    // o mailer de todos os módulos, com o limite de emails de cada colégio (O3)
    MailModule,
    EmailUsageModule,
    IdentityModule,
    PedagogyModule,
    FinanceModule,
    FiscalModule,
    HrModule,
    AdmissionsModule,
    FamilyModule,
    AttendanceModule,
    ExamsModule,
    GradingModule,
    ActivitiesModule,
    DocumentsModule,
    CommunicationModule,
    NotificationsModule,
    // N3 · as tarefas automáticas corridas à mão pelo painel (pedido assinado do platform-api)
    InternalJobsModule,
  ],
  controllers: [HealthController],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule {}
