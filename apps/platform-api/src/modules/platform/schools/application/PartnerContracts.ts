import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PrismaClient } from ".prisma/platform-client";
import { fail, ok, type Result } from "../../../../../../../libs/kernel/src/domain/Result";
import type { Mailer } from "../../../../../../../libs/kernel/src/infrastructure/mail";
import { platformEmailHtml } from "../../verification/infrastructure/platform-mail";
import type { SchoolData } from "../domain/school-data";
import type { BillingTeam } from "./ports";
import type { SchoolOnboarding } from "./SchoolOnboarding";
import type { SchoolPayments } from "./SchoolPayments";

/** validade do link de convite */
const INVITE_DAYS = 7;
const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
const luandaToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Luanda" });

export type PartnerErrorCode = "INVALID_INPUT" | "NOT_FOUND" | "INVALID_STATE";
export interface PartnerError {
  code: PartnerErrorCode;
  message: string;
}
const err = (code: PartnerErrorCode, message: string) => fail<PartnerError>({ code, message });

export interface ContractInput {
  cycleMonths: number;
  startsOn: string;
  endsOn: string | null;
  notes: string | null;
  services: { serviceId: string; usdMonthly: number }[];
}

/** Câmbio por omissão da validação: um valor tão fora disto é quase de certeza um engano (ex.: um zero a mais). */
const RATE_LIMITS = { min: 100, max: 100_000 };

/**
 * PARCEIROS (P1). Colégios com contrato próprio: pagam só os serviços de infraestrutura (base de dados,
 * armazenamento, email, servidor), com um preço mensal em USD por serviço, cobrado em Kz ao câmbio que a
 * equipa define. A fatura é um pedido de renovação da subscrição (mesmo pagamento, comprovativo e validação).
 */
export class PartnerContracts {
  constructor(
    private readonly db: PrismaClient,
    private readonly payments: SchoolPayments,
    private readonly onboarding: SchoolOnboarding,
    private readonly mailer: Mailer,
    private readonly team: BillingTeam,
    /** o site da EduFlow (área do colégio e painel) */
    private readonly siteUrl: string,
  ) {}

  // ================================================================ câmbio

  async currentRate() {
    const r = await this.db.exchangeRate.findFirst({ where: { currency: "USD" }, orderBy: { createdAt: "desc" } });
    return r ? { rate: r.rate, setBy: r.setByName, at: r.createdAt.toISOString() } : null;
  }

  async rateHistory() {
    const rows = await this.db.exchangeRate.findMany({ where: { currency: "USD" }, orderBy: { createdAt: "desc" }, take: 20 });
    return rows.map((r) => ({ rate: r.rate, setBy: r.setByName, at: r.createdAt.toISOString() }));
  }

  async setRate(rate: number, staff: { name: string }): Promise<Result<{ rate: number }, PartnerError>> {
    if (!Number.isFinite(rate) || rate < RATE_LIMITS.min || rate > RATE_LIMITS.max) return err("INVALID_INPUT", `O câmbio tem de estar entre ${RATE_LIMITS.min} e ${RATE_LIMITS.max} Kz por 1 USD.`);
    await this.db.exchangeRate.create({ data: { id: randomUUID(), currency: "USD", rate: Math.round(rate * 100) / 100, setByName: staff.name } });
    return ok({ rate });
  }

  // ================================================================ serviços (catálogo)

  listServices(onlyActive = false) {
    return this.db.partnerService.findMany({
      where: onlyActive ? { active: true } : undefined,
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      select: { id: true, code: true, name: true, description: true, active: true, sortOrder: true },
    });
  }

  async saveService(id: string | null, input: { name: string; description: string; active: boolean }): Promise<Result<{ id: string }, PartnerError>> {
    const name = input.name.trim();
    if (name.length < 2) return err("INVALID_INPUT", "Dê um nome ao serviço.");
    const data = { name, description: input.description.trim().slice(0, 240), active: input.active, updatedAt: new Date() };
    if (id) {
      if (!(await this.db.partnerService.findUnique({ where: { id } }))) return err("NOT_FOUND", "Serviço não encontrado.");
      await this.db.partnerService.update({ where: { id }, data });
      return ok({ id });
    }
    const code = name.toUpperCase().normalize("NFD").replace(/[^\w]+/g, "_").replace(/^_|_$/g, "").slice(0, 30) || "SERVICO";
    const taken = await this.db.partnerService.count({ where: { code: { startsWith: code } } });
    const created = await this.db.partnerService.create({ data: { id: randomUUID(), code: taken ? `${code}_${taken + 1}` : code, sortOrder: 100, ...data } });
    return ok({ id: created.id });
  }

  // ================================================================ contratos

  private async validate(input: ContractInput): Promise<Result<ContractInput, PartnerError>> {
    if (!Number.isInteger(input.cycleMonths) || input.cycleMonths < 1 || input.cycleMonths > 36) return err("INVALID_INPUT", "A periodicidade tem de ser de 1 a 36 meses.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.startsOn)) return err("INVALID_INPUT", "Indique a data de início do contrato.");
    if (input.endsOn && (!/^\d{4}-\d{2}-\d{2}$/.test(input.endsOn) || input.endsOn <= input.startsOn)) return err("INVALID_INPUT", "O fim do contrato tem de ser depois do início.");
    if (!input.services.length) return err("INVALID_INPUT", "Escolha pelo menos um serviço.");
    const ids = new Set(input.services.map((s) => s.serviceId));
    if (ids.size !== input.services.length) return err("INVALID_INPUT", "Cada serviço só pode aparecer uma vez.");
    if (input.services.some((s) => !Number.isFinite(s.usdMonthly) || s.usdMonthly < 0 || s.usdMonthly > 100_000)) return err("INVALID_INPUT", "O preço mensal (USD) de cada serviço tem de ser 0 ou mais.");
    if (!input.services.some((s) => s.usdMonthly > 0)) return err("INVALID_INPUT", "Pelo menos um serviço tem de ter preço.");
    const known = await this.db.partnerService.count({ where: { id: { in: [...ids] } } });
    if (known !== ids.size) return err("INVALID_INPUT", "Um dos serviços não existe.");
    return ok({ ...input, notes: input.notes?.trim().slice(0, 1000) || null, services: input.services.map((s) => ({ ...s, usdMonthly: Math.round(s.usdMonthly * 100) / 100 })) });
  }

  /** Os parceiros: contratos ativos (e os terminados, para o histórico). */
  async list() {
    const [rows, rate] = await Promise.all([
      this.db.partnerContract.findMany({
        orderBy: [{ status: "asc" }, { createdAt: "desc" }],
        include: { school: { select: { id: true, name: true, slug: true, status: true, subscriptionEndsAt: true } }, services: { include: { service: { select: { name: true } } } } },
      }),
      this.currentRate(),
    ]);
    return {
      rate,
      contracts: rows.map((c) => {
        const usdMonthly = Math.round(c.services.reduce((n, s) => n + s.usdMonthly, 0) * 100) / 100;
        return {
          id: c.id,
          status: c.status,
          school: { ...c.school, subscriptionEndsAt: c.school.subscriptionEndsAt?.toISOString() ?? null },
          cycleMonths: c.cycleMonths,
          startsOn: c.startsOn.toISOString().slice(0, 10),
          endsOn: c.endsOn?.toISOString().slice(0, 10) ?? null,
          usdMonthly,
          kzMonthly: rate ? Math.round(usdMonthly * rate.rate) : null,
          services: c.services.map((s) => ({ serviceId: s.serviceId, name: s.service.name, usdMonthly: s.usdMonthly })),
          notes: c.notes,
          createdBy: c.createdByName,
          endedAt: c.endedAt?.toISOString() ?? null,
          endedBy: c.endedByName ?? (c.endedByKind === "SCHOOL" ? "o colégio" : null),
          endReason: c.endReason,
          renewalRequestedAt: c.renewalRequestedAt?.toISOString() ?? null,
          expired: c.status === "ACTIVE" && !!c.endsOn && c.endsOn.toISOString().slice(0, 10) < luandaToday(),
        };
      }),
    };
  }

  /** Os colégios que podem passar a parceiros (ativos ou à espera de pagamento, sem contrato ativo). */
  async candidates() {
    return this.db.school.findMany({
      where: { status: { in: ["ACTIVE", "AWAITING_PAYMENT", "SUSPENDED"] }, partnerContracts: { none: { status: "ACTIVE" } } },
      orderBy: { name: "asc" },
      select: { id: true, name: true, status: true },
      take: 500,
    });
  }

  /** Torna parceiro um colégio que já existe (o contrato passa a valer nas próximas faturas). */
  async create(schoolId: string, input: ContractInput, staff: { name: string }): Promise<Result<{ id: string }, PartnerError>> {
    const school = await this.db.school.findUnique({ where: { id: schoolId }, select: { status: true } });
    if (!school) return err("NOT_FOUND", "Colégio não encontrado.");
    if (school.status === "REJECTED" || school.status === "PENDING_REVIEW") return err("INVALID_STATE", "Este colégio ainda não está validado.");
    const v = await this.validate(input);
    if (!v.ok) return v;
    if (await this.db.partnerContract.findFirst({ where: { schoolId, status: "ACTIVE" } })) return err("INVALID_STATE", "Este colégio já é parceiro.");
    const id = randomUUID();
    await this.db.partnerContract.create({
      data: {
        id,
        schoolId,
        cycleMonths: v.value.cycleMonths,
        startsOn: new Date(`${v.value.startsOn}T00:00:00Z`),
        endsOn: v.value.endsOn ? new Date(`${v.value.endsOn}T00:00:00Z`) : null,
        notes: v.value.notes,
        createdByName: staff.name,
        services: { create: v.value.services.map((s) => ({ serviceId: s.serviceId, usdMonthly: s.usdMonthly })) },
      },
    });
    await this.activity(schoolId, "PARTNER_CONTRACT_STARTED", { cycleMonths: v.value.cycleMonths, services: v.value.services.length });
    return ok({ id });
  }

  /** Muda os serviços, os preços ou a periodicidade (vale para as faturas seguintes; as emitidas ficam como estão). */
  async update(contractId: string, input: ContractInput): Promise<Result<{ id: string }, PartnerError>> {
    const c = await this.db.partnerContract.findUnique({ where: { id: contractId } });
    if (!c) return err("NOT_FOUND", "Contrato não encontrado.");
    if (c.status !== "ACTIVE") return err("INVALID_STATE", "Este contrato já terminou.");
    const v = await this.validate(input);
    if (!v.ok) return v;
    await this.db.$transaction([
      this.db.partnerContractService.deleteMany({ where: { contractId } }),
      this.db.partnerContract.update({
        where: { id: contractId },
        data: {
          cycleMonths: v.value.cycleMonths,
          startsOn: new Date(`${v.value.startsOn}T00:00:00Z`),
          endsOn: v.value.endsOn ? new Date(`${v.value.endsOn}T00:00:00Z`) : null,
          notes: v.value.notes,
          updatedAt: new Date(),
          services: { create: v.value.services.map((s) => ({ serviceId: s.serviceId, usdMonthly: s.usdMonthly })) },
        },
      }),
    ]);
    return ok({ id: contractId });
  }

  /** Emite a fatura do próximo período (serviços × meses, em Kz ao câmbio atual). */
  async issueInvoice(contractId: string) {
    const c = await this.db.partnerContract.findUnique({ where: { id: contractId }, include: { services: { include: { service: { select: { name: true } } } } } });
    if (!c) return err("NOT_FOUND", "Contrato não encontrado.");
    if (c.status !== "ACTIVE") return err("INVALID_STATE", "Este contrato já terminou.");
    if (c.endsOn && c.endsOn.toISOString().slice(0, 10) < luandaToday()) {
      return err("INVALID_STATE", `O contrato terminou a ${c.endsOn.toISOString().slice(0, 10)}: o colégio escolhe se pede a renovação ou se passa a cliente normal.`);
    }
    const rate = await this.currentRate();
    if (!rate) return err("INVALID_STATE", "Defina primeiro o câmbio USD → Kz.");
    const r = await this.payments.issuePartnerInvoice(c.schoolId, {
      contractId: c.id,
      months: c.cycleMonths,
      rate: rate.rate,
      services: c.services.filter((s) => s.usdMonthly > 0).map((s) => ({ serviceId: s.serviceId, name: s.service.name, usdMonthly: s.usdMonthly })),
    });
    if (!r.ok) return err("INVALID_STATE", r.error.message);
    return ok(r.value);
  }

  /**
   * O contrato do colégio (área do colégio): o ativo ou, se não houver, o último terminado (para avisar que
   * passou a cliente normal). `expired` = chegou à data de fim e o colégio tem de escolher.
   */
  async forSchool(schoolId: string) {
    const c =
      (await this.db.partnerContract.findFirst({ where: { schoolId, status: "ACTIVE" }, include: { services: { include: { service: { select: { name: true } } } } } })) ??
      (await this.db.partnerContract.findFirst({ where: { schoolId, status: "ENDED" }, orderBy: { endedAt: "desc" }, include: { services: { include: { service: { select: { name: true } } } } } }));
    if (!c) return null;
    const rate = await this.currentRate();
    const usdMonthly = Math.round(c.services.reduce((n, s) => n + s.usdMonthly, 0) * 100) / 100;
    const endsOn = c.endsOn?.toISOString().slice(0, 10) ?? null;
    return {
      id: c.id,
      status: c.status as "ACTIVE" | "ENDED",
      cycleMonths: c.cycleMonths,
      startsOn: c.startsOn.toISOString().slice(0, 10),
      endsOn,
      expired: c.status === "ACTIVE" && !!endsOn && endsOn < luandaToday(),
      renewalRequestedAt: c.renewalRequestedAt?.toISOString() ?? null,
      endedAt: c.endedAt?.toISOString() ?? null,
      endedByKind: c.endedByKind,
      endReason: c.status === "ENDED" ? c.endReason : null,
      services: c.services.map((s) => ({ name: s.service.name, usdMonthly: s.usdMonthly })),
      usdMonthly,
      rate: rate?.rate ?? null,
      kzMonthly: rate ? Math.round(usdMonthly * rate.rate) : null,
    };
  }

  // ================================================================ fim do contrato (P2)

  /** A equipa encerra o contrato: o colégio passa a cliente normal (na renovação escolhe um plano). */
  async end(contractId: string, reason: string, staff: { name: string }): Promise<Result<{ id: string }, PartnerError>> {
    const c = await this.db.partnerContract.findUnique({ where: { id: contractId }, include: { school: { select: { id: true, name: true, ownerEmail: true, ownerName: true } } } });
    if (!c) return err("NOT_FOUND", "Contrato não encontrado.");
    if (c.status !== "ACTIVE") return err("INVALID_STATE", "Este contrato já terminou.");
    const why = reason.trim();
    if (why.length < 5) return err("INVALID_INPUT", "Explique ao colégio porque termina o contrato.");
    await this.db.partnerContract.update({ where: { id: contractId }, data: { status: "ENDED", endedAt: new Date(), endedByName: staff.name, endedByKind: "TEAM", endReason: why.slice(0, 500), renewalRequestedAt: null, updatedAt: new Date() } });
    await this.activity(c.schoolId, "PARTNER_CONTRACT_ENDED", { by: "TEAM", reason: why });
    void this.toOwner(c.school, "O contrato de parceiro terminou", [
      `O contrato de parceiro do ${c.school.name} com a EduFlow terminou: ${why}`,
      "O portal continua a funcionar até ao fim do período já pago. Depois disso, a renovação é a de cliente normal: escolha um plano na área do colégio.",
    ]);
    return ok({ id: contractId });
  }

  /** O colégio, com o contrato no fim, pede a renovação (a equipa revê os serviços e os preços e aprova). */
  async requestRenewal(schoolId: string): Promise<Result<{ ok: true }, PartnerError>> {
    const c = await this.db.partnerContract.findFirst({ where: { schoolId, status: "ACTIVE" }, include: { school: { select: { name: true } } } });
    if (!c) return err("NOT_FOUND", "Este colégio não tem contrato de parceiro ativo.");
    if (c.renewalRequestedAt) return err("INVALID_STATE", "A renovação já foi pedida: a equipa EduFlow vai rever o contrato.");
    await this.db.partnerContract.update({ where: { id: c.id }, data: { renewalRequestedAt: new Date(), updatedAt: new Date() } });
    await this.activity(schoolId, "PARTNER_RENEWAL_REQUESTED", {});
    void this.toTeam(`Renovação de contrato de parceiro: ${c.school.name}`, [`${c.school.name} pediu a renovação do contrato de parceiro.`, "Reveja os serviços e os preços e aprove a renovação (o pedido de pagamento sai logo a seguir)."]);
    return ok({ ok: true });
  }

  /** O colégio passa a cliente normal (termina o contrato; na renovação escolhe um plano). */
  async leave(schoolId: string): Promise<Result<{ ok: true }, PartnerError>> {
    const c = await this.db.partnerContract.findFirst({ where: { schoolId, status: "ACTIVE" }, include: { school: { select: { name: true } } } });
    if (!c) return err("NOT_FOUND", "Este colégio não tem contrato de parceiro ativo.");
    const open = await this.db.subscriptionOrder.findFirst({ where: { schoolId, partnerContractId: c.id, status: { in: ["AWAITING_PAYMENT", "PROOF_SUBMITTED"] } } });
    if (open) return err("INVALID_STATE", "Há um pedido de pagamento do contrato por pagar ou em validação: fale com a equipa EduFlow.");
    await this.db.partnerContract.update({ where: { id: c.id }, data: { status: "ENDED", endedAt: new Date(), endedByKind: "SCHOOL", endReason: "O colégio passou a cliente normal.", renewalRequestedAt: null, updatedAt: new Date() } });
    await this.activity(schoolId, "PARTNER_CONTRACT_ENDED", { by: "SCHOOL" });
    void this.toTeam(`Parceiro passou a cliente normal: ${c.school.name}`, [`${c.school.name} terminou o contrato de parceiro e passa a cliente normal (escolhe um plano na renovação).`]);
    return ok({ ok: true });
  }

  /** A equipa aprova a renovação pedida: nova data de fim (opcional) e a fatura do próximo período. */
  async approveRenewal(contractId: string, endsOn: string | null) {
    const c = await this.db.partnerContract.findUnique({ where: { id: contractId } });
    if (!c) return err("NOT_FOUND", "Contrato não encontrado.");
    if (c.status !== "ACTIVE") return err("INVALID_STATE", "Este contrato já terminou.");
    if (!c.renewalRequestedAt) return err("INVALID_STATE", "O colégio ainda não pediu a renovação.");
    if (endsOn && (!/^\d{4}-\d{2}-\d{2}$/.test(endsOn) || endsOn <= luandaToday())) return err("INVALID_INPUT", "A nova data de fim tem de ser no futuro.");
    await this.db.partnerContract.update({ where: { id: contractId }, data: { endsOn: endsOn ? new Date(`${endsOn}T00:00:00Z`) : null, renewalRequestedAt: null, updatedAt: new Date() } });
    await this.activity(c.schoolId, "PARTNER_CONTRACT_RENEWED", { endsOn });
    return this.issueInvoice(contractId);
  }

  // ================================================================ convites (P2)

  async listInvites() {
    const rows = await this.db.partnerInvite.findMany({ where: { status: { in: ["PENDING", "ACCEPTED"] } }, orderBy: { createdAt: "desc" }, take: 50 });
    const now = Date.now();
    return rows.map((i) => ({
      id: i.id,
      email: i.email,
      schoolName: i.schoolName,
      status: i.status === "PENDING" && i.expiresAt.getTime() < now ? "EXPIRED" : i.status,
      cycleMonths: i.cycleMonths,
      services: i.services as { serviceId: string; usdMonthly: number }[],
      expiresAt: i.expiresAt.toISOString(),
      createdBy: i.createdByName,
      acceptedAt: i.acceptedAt?.toISOString() ?? null,
      createdAt: i.createdAt.toISOString(),
    }));
  }

  /** Convida um colégio novo: email com o link (7 dias) e o contrato proposto. Um convite pendente por email. */
  async invite(input: { email: string; schoolName: string | null } & Omit<ContractInput, "startsOn">, staff: { name: string }): Promise<Result<{ id: string }, PartnerError>> {
    const email = input.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return err("INVALID_INPUT", "Indique um email válido.");
    if (await this.db.school.count({ where: { ownerEmail: email } })) return err("INVALID_STATE", "Já existe um colégio com este email: torne-o parceiro a partir da lista.");
    const v = await this.validate({ ...input, startsOn: luandaToday() });
    if (!v.ok) return v;
    // um convite pendente por email: o antigo (pendente ou expirado) é substituído
    await this.db.partnerInvite.updateMany({ where: { email, status: "PENDING" }, data: { status: "REVOKED" } });
    const token = randomBytes(32).toString("base64url");
    const id = randomUUID();
    await this.db.partnerInvite.create({
      data: {
        id,
        email,
        schoolName: input.schoolName?.trim() || null,
        tokenHash: hashToken(token),
        cycleMonths: v.value.cycleMonths,
        endsOn: v.value.endsOn ? new Date(`${v.value.endsOn}T00:00:00Z`) : null,
        notes: v.value.notes,
        services: v.value.services,
        expiresAt: new Date(Date.now() + INVITE_DAYS * 86_400_000),
        createdByName: staff.name,
      },
    });
    const url = `${this.siteUrl}/colegio/convite/${token}`;
    await this.mailer
      .send({
        to: { email, name: input.schoolName?.trim() || email },
        subject: "Convite para ser parceiro da EduFlow",
        text: [`Olá.`, "", `A EduFlow convida ${input.schoolName?.trim() || "o seu colégio"} para ser parceiro, com um contrato próprio.`, "", `Crie a conta do colégio (o link vale ${INVITE_DAYS} dias): ${url}`].join("\n"),
        html: platformEmailHtml({
          heading: "Olá.",
          paragraphs: [`A EduFlow convida ${input.schoolName?.trim() || "o seu colégio"} para ser parceiro, com um contrato próprio: paga só os serviços de infraestrutura que usa.`, `O link vale ${INVITE_DAYS} dias e só pode ser usado uma vez.`],
          button: { label: "Criar a conta do colégio", url },
          footnote: "Se não esperava este convite, ignore este email.",
        }),
        tags: ["eduflow-platform", "partner-invite"],
      })
      .catch(() => undefined);
    return ok({ id });
  }

  async revokeInvite(id: string): Promise<Result<{ ok: true }, PartnerError>> {
    const n = await this.db.partnerInvite.updateMany({ where: { id, status: "PENDING" }, data: { status: "REVOKED" } });
    return n.count ? ok({ ok: true }) : err("NOT_FOUND", "Convite não encontrado (ou já usado).");
  }

  private async pendingInvite(token: string) {
    const inv = await this.db.partnerInvite.findUnique({ where: { tokenHash: hashToken(token) } });
    if (!inv || inv.status !== "PENDING") return null;
    if (inv.expiresAt.getTime() < Date.now()) return null;
    return inv;
  }

  /** Página pública do convite: o email, o colégio e o contrato proposto (sem nada da equipa). */
  async inviteView(token: string) {
    const inv = await this.pendingInvite(token);
    if (!inv) return err("NOT_FOUND", "Este convite não existe, já foi usado ou expirou. Peça um novo à equipa EduFlow.");
    const services = inv.services as { serviceId: string; usdMonthly: number }[];
    const names = new Map((await this.db.partnerService.findMany({ where: { id: { in: services.map((s) => s.serviceId) } }, select: { id: true, name: true } })).map((s) => [s.id, s.name]));
    const rate = await this.currentRate();
    const usdMonthly = Math.round(services.reduce((n, s) => n + s.usdMonthly, 0) * 100) / 100;
    return ok({
      email: inv.email,
      schoolName: inv.schoolName,
      cycleMonths: inv.cycleMonths,
      endsOn: inv.endsOn?.toISOString().slice(0, 10) ?? null,
      services: services.map((s) => ({ name: names.get(s.serviceId) ?? "Serviço", usdMonthly: s.usdMonthly })),
      usdMonthly,
      rate: rate?.rate ?? null,
      kzMonthly: rate ? Math.round(usdMonthly * rate.rate) : null,
      expiresAt: inv.expiresAt.toISOString(),
    });
  }

  /** Aceitar o convite: regista o colégio (já validado), cria o contrato e a 1.ª fatura por pagar. */
  async acceptInvite(token: string, input: { owner: { name: string; password: string }; school: SchoolData }) {
    const inv = await this.pendingInvite(token);
    if (!inv) return err("NOT_FOUND", "Este convite não existe, já foi usado ou expirou. Peça um novo à equipa EduFlow.");
    const rate = await this.currentRate();
    if (!rate) return err("INVALID_STATE", "A EduFlow ainda não definiu o câmbio. Tente mais tarde ou fale com a equipa.");
    const services = inv.services as { serviceId: string; usdMonthly: number }[];
    const names = new Map((await this.db.partnerService.findMany({ where: { id: { in: services.map((s) => s.serviceId) } }, select: { id: true, name: true } })).map((s) => [s.id, s.name]));
    const contractId = randomUUID();
    const order = this.payments.partnerOrder({
      contractId,
      months: inv.cycleMonths,
      rate: rate.rate,
      services: services.filter((s) => s.usdMonthly > 0).map((s) => ({ serviceId: s.serviceId, name: names.get(s.serviceId) ?? "Serviço", usdMonthly: s.usdMonthly })),
    });
    if (!order.ok) return err("INVALID_STATE", order.error.message);
    const ins = await this.payments.transferInstructions();
    if (!ins.ok) return err("INVALID_STATE", ins.error.message);
    // o convite só se usa uma vez (marca-se antes de criar; se o registo falhar, volta a pendente)
    const claimed = await this.db.partnerInvite.updateMany({ where: { id: inv.id, status: "PENDING" }, data: { status: "ACCEPTED", acceptedAt: new Date() } });
    if (!claimed.count) return err("NOT_FOUND", "Este convite já foi usado.");
    const r = await this.onboarding.registerInvited({ owner: { ...input.owner, email: inv.email }, school: input.school, order: order.value, instructions: ins.value });
    if (!r.ok) {
      await this.db.partnerInvite.update({ where: { id: inv.id }, data: { status: "PENDING", acceptedAt: null } });
      return err(r.error.code === "EMAIL_TAKEN" || r.error.code === "NIF_TAKEN" ? "INVALID_STATE" : "INVALID_INPUT", r.error.message);
    }
    await this.db.partnerContract.create({
      data: {
        id: contractId,
        schoolId: r.value.schoolId,
        cycleMonths: inv.cycleMonths,
        startsOn: new Date(`${luandaToday()}T00:00:00Z`),
        endsOn: inv.endsOn,
        notes: inv.notes,
        createdByName: inv.createdByName,
        services: { create: services.map((s) => ({ serviceId: s.serviceId, usdMonthly: s.usdMonthly })) },
      },
    });
    await this.db.partnerInvite.update({ where: { id: inv.id }, data: { acceptedSchoolId: r.value.schoolId } });
    await this.activity(r.value.schoolId, "PARTNER_CONTRACT_STARTED", { invite: true, cycleMonths: inv.cycleMonths });
    return ok(r.value);
  }

  // ================================================================ emails

  private async toOwner(school: { name: string; ownerEmail: string; ownerName: string }, subject: string, paragraphs: string[]) {
    const heading = `Olá, ${school.ownerName.split(" ")[0]}.`;
    const button = { label: "Abrir a área do colégio", url: `${this.siteUrl}/colegio` };
    await this.mailer
      .send({
        to: { email: school.ownerEmail, name: school.ownerName },
        subject: `${subject} · EduFlow`,
        text: [heading, "", ...paragraphs.flatMap((p) => [p, ""]), `${button.label}: ${button.url}`].join("\n"),
        html: platformEmailHtml({ heading, paragraphs, button, footnote: "Recebe este email porque é o responsável do colégio na EduFlow." }),
        tags: ["eduflow-platform", "partner-contract"],
      })
      .catch(() => undefined);
  }

  private async toTeam(subject: string, paragraphs: string[]) {
    const button = { label: "Abrir no painel", url: `${this.siteUrl}/painel/parceiros` };
    for (const to of await this.team.emails().catch(() => [])) {
      const heading = `Olá, ${to.name.split(" ")[0]}.`;
      await this.mailer
        .send({
          to,
          subject: `${subject} · EduFlow`,
          text: [heading, "", ...paragraphs.flatMap((p) => [p, ""]), `${button.label}: ${button.url}`].join("\n"),
          html: platformEmailHtml({ heading, paragraphs, button, footnote: "Recebe este email porque gere a faturação da EduFlow." }),
          tags: ["eduflow-platform", "team-partner"],
        })
        .catch(() => undefined);
    }
  }

  private async activity(schoolId: string, type: string, details: Record<string, unknown>) {
    await this.db.schoolActivity.create({ data: { id: randomUUID(), schoolId, type, details: details as object, occurredAt: new Date() } }).catch(() => undefined);
  }
}
