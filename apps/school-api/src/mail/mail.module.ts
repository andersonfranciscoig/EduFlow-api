import { Global, Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { readKeyFile } from "../../../../libs/kernel/src/infrastructure/keys";
import { BrevoMailer, ConsoleMailer, type Mailer } from "../../../../libs/kernel/src/infrastructure/mail";
import type { Env } from "../config/env";
import { TenantConnections } from "../tenancy/tenant-connections";
import { TenantDirectory } from "../tenancy/tenant-directory";
import { SchoolTelemetry } from "../telemetry/school-telemetry";
import { SchoolTelemetryModule } from "../telemetry/school-telemetry.module";
import { EmailMeter } from "./email-meter";

/** O mailer do school-api (Brevo ou consola), já com o limite de emails de cada colégio (O3). */
export const SCHOOL_MAILER = Symbol("SCHOOL_MAILER");

@Global()
@Module({
  imports: [SchoolTelemetryModule],
  providers: [
    {
      provide: EmailMeter,
      inject: [TenantDirectory, TenantConnections, SchoolTelemetry, ConfigService],
      useFactory: (directory: TenantDirectory, connections: TenantConnections, telemetry: SchoolTelemetry, config: ConfigService<Env, true>) =>
        new EmailMeter(directory, connections, telemetry, config.get("EDUFLOW_SITE_URL", { infer: true })),
    },
    {
      provide: SCHOOL_MAILER,
      inject: [ConfigService, EmailMeter],
      useFactory: (config: ConfigService<Env, true>, meter: EmailMeter): Mailer => {
        const keyFile = config.get("EMAIL_API_KEY_FILE", { infer: true });
        const settings = { from: config.get("EMAIL_FROM", { infer: true }), fromName: config.get("EMAIL_FROM_NAME", { infer: true }), replyTo: config.get("EMAIL_REPLY_TO", { infer: true }) };
        const base = config.get("EMAIL_PROVIDER", { infer: true }) === "brevo" && keyFile ? new BrevoMailer(readKeyFile(keyFile), settings) : new ConsoleMailer();
        return meter.wrap(base);
      },
    },
  ],
  exports: [SCHOOL_MAILER, EmailMeter],
})
export class MailModule {}
