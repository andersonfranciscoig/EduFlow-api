import { Controller, ForbiddenException, Get, Header, Module, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import type { SchoolAccess } from "../modules/identity/application/ports";
import { IdentityModule } from "../modules/identity/identity.module";
import { NoTeachersGuard } from "../modules/identity/presentation/http/permissions";
import { CurrentUser, SchoolAuthGuard } from "../modules/identity/presentation/http/school-auth";
import { CurrentTenant, type TenantContext, TenantGuard } from "../tenancy/tenant-context";
import { EmailMeter } from "./email-meter";

/**
 * O3 · Os emails do colégio no portal (só a direção): o limite do mês do plano, quantos já foram, os
 * créditos comprados que restam, os não enviados e o histórico — e onde comprar créditos.
 */
@ApiTags("Portal · Emails")
@ApiBearerAuth()
@ApiHeader({ name: "X-Tenant", required: true })
@Controller("v1/emails")
@UseGuards(TenantGuard, SchoolAuthGuard, NoTeachersGuard)
export class EmailUsageController {
  constructor(private readonly meter: EmailMeter) {}

  @Get("usage")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Emails do mês: limite do plano, enviados (essenciais e outros), créditos, não enviados e histórico de 12 meses" })
  async usage(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess) {
    if (u.role !== "DIRETOR" && !u.isOwner) throw new ForbiddenException({ code: "FORBIDDEN", message: "Só a direção vê os emails do colégio." });
    return this.meter.usage(t.db, t.entry.schoolId);
  }
}

@Module({ imports: [IdentityModule], controllers: [EmailUsageController] })
export class EmailUsageModule {}
