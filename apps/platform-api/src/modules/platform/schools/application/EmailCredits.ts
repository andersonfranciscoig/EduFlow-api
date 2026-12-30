import { randomInt, randomUUID } from "node:crypto";
import type { PrismaClient } from ".prisma/platform-client";
import type { FileStorage } from "../../../../../../../libs/kernel/src/application/ports";
import { checkProof } from "../domain/proof-file";
import { fail, ok, type Result } from "../../../../../../../libs/kernel/src/domain/Result";
import type { Mailer } from "../../../../../../../libs/kernel/src/infrastructure/mail";
import { platformEmailHtml } from "../../verification/infrastructure/platform-mail";
import { VALIDATION_HOURS } from "../domain/School";
import type { BillingTeam } from "./ports";

export type EmailCreditsErrorCode = "INVALID_INPUT" | "NOT_FOUND" | "INVALID_STATE" | "INVALID_PROOF" | "STORAGE_UNAVAILABLE";
export interface EmailCreditsError {
  code: EmailCreditsErrorCode;
  message: string;
}
const err = (code: EmailCreditsErrorCode, message: string) => fail<EmailCreditsError>({ code, message });

const ALLOWED_PROOF_TYPES = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp"]);
export const MAX_CREDIT_PROOF_BYTES = 5 * 1024 * 1024;
const luandaDay = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Africa/Luanda" });
const money = (kz: number) => `${new Intl.NumberFormat("pt-PT").format(kz)} Kz`;
const STATUS_LABELS: Record<string, string> = { AWAITING_PAYMENT: "À espera do pagamento", PROOF_SUBMITTED: "Comprovativo por validar", PAID: "Pago — créditos disponíveis", CANCELLED: "Cancelado" };

export interface PackageInput {
  name: string;
  emails: number;
  price: number;
  active: boolean;
  sortOrder: number;
}
export interface UsageSource {
  /** do mês (Luanda) e de sempre, pela telemetria: enviados que contam, bloqueados e créditos gastos (null = sem telemetria) */
  usage(slug: string): Promise<{ otherSent: number; blocked: number; creditsUsed: number } | null>;
}
type OrderRow = Awaited<ReturnType<PrismaClient["emailCreditOrder"]["findMany"]>>[number];

/**
 * O3 · CRÉDITOS DE EMAIL. A equipa define pacotes; o responsável do colégio escolhe um, transfere e envia o
 * comprovativo; a equipa valida (≤ 48 h) e os créditos ficam disponíveis (não expiram; o school-api lê-os
 * da plataforma e gasta-os depois do limite do mês do plano).
 */
export class EmailCredits {
  constructor(
    private readonly db: PrismaClient,
    private readonly storage: FileStorage,
    private readonly mailer: Mailer,
    private readonly team: BillingTeam,
    private readonly siteUrl: string,
    private readonly usageSource: UsageSource,
  ) {}

  // ================================================================ pacotes (equipa)

  listPackages(onlyActive = false) {
    return this.db.emailPackage.findMany({
      where: onlyActive ? { active: true } : undefined,
      orderBy: [{ sortOrder: "asc" }, { emails: "asc" }],
      select: { id: true, name: true, emails: true, price: true, active: true, sortOrder: true },
    });
  }

  async savePackage(id: string | null, input: PackageInput): Promise<Result<{ id: string }, EmailCreditsError>> {
    const name = input.name.trim();
    if (name.length < 2) return err("INVALID_INPUT", "O pacote precisa de um nome.");
    if (!Number.isInteger(input.emails) || input.emails < 1 || input.emails > 10_000_000) return err("INVALID_INPUT", "Indique quantos emails tem o pacote.");
    if (!Number.isInteger(input.price) || input.price < 1) return err("INVALID_INPUT", "O preço tem de ser um valor positivo.");
    const data = { name, emails: input.emails, price: input.price, active: input.active, sortOrder: input.sortOrder, updatedAt: new Date() };
    if (id) {
      if (!(await this.db.emailPackage.findUnique({ where: { id } }))) return err("NOT_FOUND", "Pacote não encontrado.");
      await this.db.emailPackage.update({ where: { id }, data });
      return ok({ id });
    }
    const created = await this.db.emailPackage.create({ data: { id: randomUUID(), ...data } });
    return ok({ id: created.id });
  }

  /** Apaga um pacote nunca usado; um pacote com pedidos só se desativa (o histórico guarda o nome e o preço). */
  async deletePackage(id: string): Promise<Result<{ deleted: boolean }, EmailCreditsError>> {
    const pkg = await this.db.emailPackage.findUnique({ where: { id }, select: { _count: { select: { orders: true } } } });
    if (!pkg) return err("NOT_FOUND", "Pacote não encontrado.");
    if (pkg._count.orders) {
      await this.db.emailPackage.update({ where: { id }, data: { active: false, updatedAt: new Date() } });
      return ok({ deleted: false });
    }
    await this.db.emailPackage.delete({ where: { id } });
    return ok({ deleted: true });
  }

  // ================================================================ área do colégio (responsável)

  async ownerView(schoolId: string) {
    const school = await this.db.school.findUnique({ where: { id: schoolId }, select: { slug: true, status: true } });
    if (!school) return err("NOT_FOUND", "Colégio não encontrado.");
    const [packages, orders, accounts, quota, granted] = await Promise.all([
      this.listPackages(true),
      this.db.emailCreditOrder.findMany({ where: { schoolId }, orderBy: { createdAt: "desc" }, take: 20 }),
      this.db.bankAccount.findMany({ where: { active: true }, orderBy: { bankName: "asc" }, select: { id: true, bankName: true, holder: true, iban: true } }),
      this.quota(schoolId),
      this.granted(schoolId),
    ]);
    const usage = school.slug ? await this.usageSource.usage(school.slug).catch(() => null) : null;
    return ok({
      canBuy: school.status === "ACTIVE",
      quota,
      creditsGranted: granted,
      usage: usage ? { ...usage, creditsAvailable: Math.max(0, granted - usage.creditsUsed) } : null,
      packages: packages.map(({ id, name, emails, price }) => ({ id, name, emails, price })),
      bankAccounts: accounts,
      validationHours: VALIDATION_HOURS,
      openOrder: orders.find((o) => o.status === "AWAITING_PAYMENT" || o.status === "PROOF_SUBMITTED") ? this.order(orders.find((o) => o.status === "AWAITING_PAYMENT" || o.status === "PROOF_SUBMITTED")!) : null,
      orders: orders.map((o) => this.order(o)),
    });
  }

  async createOrder(schoolId: string, packageId: string) {
    const school = await this.db.school.findUnique({ where: { id: schoolId }, select: { status: true } });
    if (!school) return err("NOT_FOUND", "Colégio não encontrado.");
    if (school.status !== "ACTIVE") return err("INVALID_STATE", "Só um colégio ativo pode comprar créditos de email.");
    const pkg = await this.db.emailPackage.findFirst({ where: { id: packageId, active: true } });
    if (!pkg) return err("NOT_FOUND", "Escolha um dos pacotes disponíveis.");
    const open = await this.db.emailCreditOrder.findFirst({ where: { schoolId, status: { in: ["AWAITING_PAYMENT", "PROOF_SUBMITTED"] } } });
    if (open) return err("INVALID_STATE", `Já tem um pedido de créditos em aberto (${open.number}). Termine-o ou cancele-o primeiro.`);
    for (let i = 0; i < 5; i++) {
      const number = `EM-${luandaDay(new Date()).slice(2, 7).replace("-", "")}-${String(randomInt(0, 100_000)).padStart(5, "0")}`;
      try {
        await this.db.emailCreditOrder.create({ data: { id: randomUUID(), number, schoolId, packageId: pkg.id, packageName: pkg.name, emails: pkg.emails, price: pkg.price } });
        return this.ownerView(schoolId);
      } catch (e) {
        if ((e as { code?: string }).code !== "P2002") throw e;
        // número repetido: tenta outro; o pedido em aberto (índice parcial) também cai aqui
        if (await this.db.emailCreditOrder.findFirst({ where: { schoolId, status: { in: ["AWAITING_PAYMENT", "PROOF_SUBMITTED"] } } })) return err("INVALID_STATE", "Já tem um pedido de créditos em aberto.");
      }
    }
    return err("INVALID_STATE", "Não foi possível criar o pedido agora. Tente de novo.");
  }

  async cancelOrder(schoolId: string, orderId: string) {
    const o = await this.db.emailCreditOrder.findFirst({ where: { id: orderId, schoolId } });
    if (!o) return err("NOT_FOUND", "Pedido não encontrado.");
    if (o.status !== "AWAITING_PAYMENT") return err("INVALID_STATE", o.status === "PROOF_SUBMITTED" ? "O comprovativo já foi enviado: aguarde a validação." : "Este pedido já não pode ser cancelado.");
    await this.db.emailCreditOrder.update({ where: { id: o.id }, data: { status: "CANCELLED", updatedAt: new Date() } });
    return this.ownerView(schoolId);
  }

  async submitProof(
    schoolId: string,
    orderId: string,
    input: { transactionNumber: string; kind: "TRANSFERENCIA" | "DEPOSITO" | null; paidOn: string | null; bankAccountId: string; file: { fileName: string; mimeType: string; content: Buffer } },
  ) {
    const o = await this.db.emailCreditOrder.findFirst({ where: { id: orderId, schoolId }, include: { school: { select: { name: true } } } });
    if (!o) return err("NOT_FOUND", "Pedido não encontrado.");
    if (o.status !== "AWAITING_PAYMENT") return err("INVALID_STATE", "Este pedido não está à espera de pagamento.");
    if (!ALLOWED_PROOF_TYPES.has(input.file.mimeType)) return err("INVALID_PROOF", "O comprovativo tem de ser PDF ou imagem (JPG, PNG).");
    if (!input.file.content.length || input.file.content.length > MAX_CREDIT_PROOF_BYTES) return err("INVALID_PROOF", "O comprovativo tem de ter no máximo 5 MB.");
    // o conteúdo tem de ser mesmo um PDF ou uma imagem (o tipo indicado pelo browser não chega)
    const checked = checkProof(input.file);
    if (!checked.ok) return err("INVALID_PROOF", "O ficheiro não é um PDF ou uma imagem (JPG, PNG) válidos.");
    const tx = input.transactionNumber.trim();
    if (tx.length < 4) return err("INVALID_PROOF", "Indique o número da transação.");
    if (input.paidOn && input.paidOn > luandaDay(new Date())) return err("INVALID_PROOF", "A data do pagamento não pode ser no futuro.");
    const account = await this.db.bankAccount.findUnique({ where: { id: input.bankAccountId } });
    if (!account?.active) return err("INVALID_PROOF", "Escolha uma das contas bancárias da EduFlow.");
    const reused =
      (await this.db.emailCreditOrder.count({ where: { bankIban: account.iban, transactionNumber: tx, status: { not: "CANCELLED" }, NOT: { id: o.id } } })) +
      (await this.db.subscriptionOrder.count({ where: { bankIban: account.iban, transactionNumber: tx } }));
    if (reused) return err("INVALID_PROOF", "Este número de transação já foi usado noutro pagamento. Confirme-o no comprovativo.");
    const stored = await this.storage.save(`email-credits/${schoolId}`, checked.file).catch(() => null);
    if (!stored) return err("STORAGE_UNAVAILABLE", "Não foi possível guardar o comprovativo agora. Tente de novo dentro de instantes.");
    await this.db.emailCreditOrder.update({
      where: { id: o.id },
      data: {
        status: "PROOF_SUBMITTED",
        bankName: account.bankName,
        bankIban: account.iban,
        transactionNumber: tx,
        proofKind: input.kind,
        proofPaidOn: input.paidOn ? new Date(`${input.paidOn}T00:00:00Z`) : null,
        proofKey: stored.key,
        proofFileName: stored.fileName,
        proofMimeType: stored.mimeType,
        proofSubmittedAt: new Date(),
        rejectionReason: null,
        updatedAt: new Date(),
      },
    });
    void this.toTeam(`Créditos de email por validar: ${o.school.name}`, [
      `${o.school.name} pediu ${o.packageName} (${new Intl.NumberFormat("pt-PT").format(o.emails)} emails) por ${money(o.price)} — pedido ${o.number}.`,
      `${input.kind === "DEPOSITO" ? "Depósito" : "Transferência"} para ${account.bankName}, transação ${tx}. Prazo da validação: ${VALIDATION_HOURS} horas.`,
    ]);
    return this.ownerView(schoolId);
  }

  // ================================================================ validação (equipa)

  async listOrders(status?: string) {
    const rows = await this.db.emailCreditOrder.findMany({
      where: status ? { status } : { status: { not: "CANCELLED" } },
      orderBy: [{ proofSubmittedAt: { sort: "asc", nulls: "last" } }, { createdAt: "desc" }],
      take: 200,
      include: { school: { select: { id: true, name: true, slug: true } } },
    });
    const counts = await this.db.emailCreditOrder.groupBy({ by: ["status"], _count: true });
    return {
      orders: rows.map((o) => ({ ...this.order(o), school: o.school, reviewedBy: o.reviewedByName })),
      counts: Object.fromEntries(counts.map((c) => [c.status, c._count])),
    };
  }

  async confirm(orderId: string, staff: { id: string; name: string }) {
    const o = await this.db.emailCreditOrder.findUnique({ where: { id: orderId }, include: { school: { select: { name: true, ownerEmail: true, ownerName: true } } } });
    if (!o) return err("NOT_FOUND", "Pedido não encontrado.");
    if (o.status !== "PROOF_SUBMITTED") return err("INVALID_STATE", "Só se confirma um pedido com comprovativo por validar.");
    await this.db.emailCreditOrder.update({ where: { id: o.id }, data: { status: "PAID", paidAt: new Date(), reviewedById: staff.id, reviewedByName: staff.name, updatedAt: new Date() } });
    void this.toOwner(o.school, "Créditos de email disponíveis", [
      `O pagamento do pedido ${o.number} foi confirmado: ${new Intl.NumberFormat("pt-PT").format(o.emails)} emails estão disponíveis para o ${o.school.name}.`,
      "Os créditos não expiram e só se gastam depois do limite do mês incluído no plano.",
    ]);
    return ok({ id: o.id, status: "PAID" });
  }

  async reject(orderId: string, staff: { id: string; name: string }, reason: string) {
    const o = await this.db.emailCreditOrder.findUnique({ where: { id: orderId }, include: { school: { select: { name: true, ownerEmail: true, ownerName: true } } } });
    if (!o) return err("NOT_FOUND", "Pedido não encontrado.");
    if (o.status !== "PROOF_SUBMITTED") return err("INVALID_STATE", "Só se recusa um comprovativo por validar.");
    const why = reason.trim();
    if (why.length < 5) return err("INVALID_INPUT", "Explique ao colégio porque recusa o comprovativo.");
    await this.db.emailCreditOrder.update({ where: { id: o.id }, data: { status: "AWAITING_PAYMENT", rejectionReason: why.slice(0, 500), reviewedById: staff.id, reviewedByName: staff.name, updatedAt: new Date() } });
    void this.toOwner(o.school, "Comprovativo dos créditos de email recusado", [`O comprovativo do pedido ${o.number} foi recusado: ${why}`, "Pode enviar outro comprovativo na área do colégio."]);
    return ok({ id: o.id, status: "AWAITING_PAYMENT" });
  }

  async proofFile(orderId: string) {
    const o = await this.db.emailCreditOrder.findUnique({ where: { id: orderId } });
    if (!o?.proofKey) return err("NOT_FOUND", "Este pedido não tem comprovativo.");
    return ok({ content: await this.storage.read(o.proofKey), fileName: o.proofFileName ?? "comprovativo", mimeType: o.proofMimeType ?? "application/octet-stream" });
  }

  // ================================================================ apoio

  /** Limite mensal do plano pago mais recente (null = sem limite). */
  async quota(schoolId: string) {
    const last = await this.db.subscriptionOrder.findFirst({ where: { schoolId, status: "PAID" }, orderBy: { createdAt: "desc" }, select: { planId: true } });
    if (!last) return null;
    return (await this.db.plan.findUnique({ where: { id: last.planId }, select: { emailQuotaMonthly: true } }))?.emailQuotaMonthly ?? null;
  }

  async granted(schoolId: string) {
    return (await this.db.emailCreditOrder.aggregate({ where: { schoolId, status: "PAID" }, _sum: { emails: true } }))._sum.emails ?? 0;
  }

  private order(o: OrderRow) {
    return {
      id: o.id,
      number: o.number,
      packageName: o.packageName,
      emails: o.emails,
      price: o.price,
      status: o.status,
      statusLabel: STATUS_LABELS[o.status] ?? o.status,
      bankName: o.bankName,
      transactionNumber: o.transactionNumber,
      proofKind: o.proofKind,
      proofPaidOn: o.proofPaidOn?.toISOString().slice(0, 10) ?? null,
      hasProof: !!o.proofKey,
      proofSubmittedAt: o.proofSubmittedAt?.toISOString() ?? null,
      rejectionReason: o.rejectionReason,
      paidAt: o.paidAt?.toISOString() ?? null,
      createdAt: o.createdAt.toISOString(),
    };
  }

  private async toOwner(school: { name: string; ownerEmail: string; ownerName: string }, subject: string, paragraphs: string[]) {
    const heading = `Olá, ${school.ownerName.split(" ")[0]}.`;
    const button = { label: "Abrir a área do colégio", url: `${this.siteUrl}/colegio` };
    await this.mailer
      .send({
        to: { email: school.ownerEmail, name: school.ownerName },
        subject: `${subject} · EduFlow`,
        text: [heading, "", ...paragraphs.flatMap((p) => [p, ""]), `${button.label}: ${button.url}`].join("\n"),
        html: platformEmailHtml({ heading, paragraphs, button, footnote: "Recebe este email porque é o responsável do colégio na EduFlow." }),
        tags: ["eduflow-platform", "email-credits"],
      })
      .catch(() => undefined);
  }

  private async toTeam(subject: string, paragraphs: string[]) {
    const button = { label: "Validar no painel", url: `${this.siteUrl}/painel/faturacao?passo=creditos-email` };
    for (const to of await this.team.emails().catch(() => [])) {
      const heading = `Olá, ${to.name.split(" ")[0]}.`;
      await this.mailer
        .send({
          to,
          subject: `${subject} · EduFlow`,
          text: [heading, "", ...paragraphs.flatMap((p) => [p, ""]), `${button.label}: ${button.url}`].join("\n"),
          html: platformEmailHtml({ heading, paragraphs, button, footnote: "Recebe este email porque gere a faturação da EduFlow." }),
          tags: ["eduflow-platform", "team-email-credits"],
        })
        .catch(() => undefined);
    }
  }
}
