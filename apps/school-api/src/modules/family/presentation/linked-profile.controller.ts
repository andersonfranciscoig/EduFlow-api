import { Body, Controller, Get, HttpCode, HttpStatus, Post, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { z } from "zod";
import { unwrap } from "../../../../../../libs/kernel/src/presentation/domain-http";
import { openApi } from "../../../../../../libs/kernel/src/presentation/openapi";
import { ZodValidationPipe } from "../../../../../../libs/kernel/src/presentation/zod-validation.pipe";
import { CurrentTenant, type TenantContext, TenantGuard } from "../../../tenancy/tenant-context";
import type { ClientInfo, SchoolAccess } from "../../identity/application/ports";
import { Client } from "../../identity/presentation/http/http-support";
import { CurrentUser, SchoolAuthGuard } from "../../identity/presentation/http/school-auth";
import { LinkedProfiles, type StaffPerson } from "../application/LinkedProfiles";
import { PrismaFamilyRepository } from "../infrastructure/prisma-family";
import { FAMILY_HTTP } from "./family.controller";

const createBody = z
  .object({
    kind: z.string().max(20).default("").meta({ description: "GUARDIAN = encarregado de educação · STUDENT = aluno maior de idade" }),
    birthDate: z.string().max(10).nullish().meta({ description: "AAAA-MM-DD — só para STUDENT sem ficha no RH (a da ficha prevalece)" }),
  })
  .meta({ title: "LinkedFamilyProfile" });

const MINUTE = 60_000;
const repo = (t: TenantContext) => new PrismaFamilyRepository(t.db);
const school = (t: TenantContext) => ({ id: t.entry.schoolId, name: t.entry.schoolName, slug: t.entry.slug });
const staff = async (t: TenantContext, u: SchoolAccess): Promise<StaffPerson> => ({
  id: u.id,
  fullName: u.fullName,
  email: u.support ? null : await repo(t).staffEmail(u.id),
  support: !!u.support,
});

/**
 * Conta única · na área da equipa, o perfil de família da mesma pessoa (encarregado ou aluno maior):
 * ver, criar (ou ligar o que já existe) e mudar para ele sem outra senha.
 */
@ApiTags("Conta única · perfis")
@ApiHeader({ name: "X-Tenant", required: false })
@ApiBearerAuth()
@Controller("v1/me/family-profile")
@UseGuards(TenantGuard, SchoolAuthGuard)
export class LinkedProfileController {
  constructor(private readonly profiles: LinkedProfiles) {}

  @Get()
  @ApiOperation({ summary: "O perfil de família ligado a esta conta (ou se se pode criar)" })
  async view(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess) {
    return unwrap(await this.profiles.view(repo(t), await staff(t, u)), FAMILY_HTTP);
  }

  @Post()
  @Throttle({ default: { limit: 10, ttl: 10 * MINUTE } })
  @ApiOperation({ summary: "Criar o perfil de família", description: "Se a mesma pessoa já tem conta de família (mesmo email ou mesmo n.º do BI), liga essa em vez de criar outra." })
  @ApiBody({ schema: openApi(createBody) })
  async create(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Body(new ZodValidationPipe(createBody)) body: z.infer<typeof createBody>) {
    return unwrap(await this.profiles.create(repo(t), await staff(t, u), body), FAMILY_HTTP);
  }

  @Post("open")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 30, ttl: 10 * MINUTE } })
  @ApiOperation({ summary: "Mudar para o perfil de família", description: "Abre a sessão da área da família (token de acesso da família)." })
  async open(@CurrentTenant() t: TenantContext, @CurrentUser() u: SchoolAccess, @Client() client: ClientInfo) {
    return unwrap(await this.profiles.open(repo(t), school(t), await staff(t, u), client), FAMILY_HTTP);
  }
}
