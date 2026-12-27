import { Module } from "@nestjs/common";
import { SchoolSnapshots } from "./school-snapshots";
import { SchoolTelemetry } from "./school-telemetry";

/** Telemetria do school-api: pedidos (middleware) e o retrato diário de cada colégio (O2). */
@Module({ providers: [SchoolTelemetry, SchoolSnapshots], exports: [SchoolTelemetry, SchoolSnapshots] })
export class SchoolTelemetryModule {}
