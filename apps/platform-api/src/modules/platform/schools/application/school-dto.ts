import { daysTo, type School, type SchoolStatus, type SubscriptionOrder, VALIDATION_HOURS } from "../domain/School";
import type { SchoolActivityEntry } from "../domain/SchoolRepository";

/** DTOs de leitura — nunca expõem a senha nem a chave interna do comprovativo. */

export const SCHOOL_STATUS_LABELS: Record<SchoolStatus, string> = {
  PENDING_REVIEW: "Por validar",
  AWAITING_PAYMENT: "A aguardar pagamento",
  PAYMENT_UNDER_REVIEW: "Pagamento por verificar",
  ACTIVE: "Ativo",
  REJECTED: "Rejeitado",
  SUSPENDED: "Desativado",
};

const CYCLE_LABELS: Record<string, string> = { MONTHLY: "Mensal", QUARTERLY: "Trimestral", ANNUAL: "Anual" };

export function cycleLabel(cycle: string, months: number) {
  if (CYCLE_LABELS[cycle]) return CYCLE_LABELS[cycle];
  return months % 12 === 0 ? `${months / 12} ano${months === 12 ? "" : "s"}` : `${months} ${months === 1 ? "mês" : "meses"}`;
}

function orderDto(o: SubscriptionOrder) {
  const ins = o.instructions;
  return {
    id: o.id,
    number: o.number,
    kind: o.kind,
    plan: { id: o.planId, name: o.planName, monthlyPrice: o.planMonthlyPrice },
    /** fatura de parceiro: serviços em USD, taxa de câmbio e total em USD (o total em Kz é o `total`) */
    partner: o.partner ?? null,
    cycle: o.cycle,
    cycleLabel: cycleLabel(o.cycle, o.months),
    months: o.months,
    subtotal: o.subtotal,
    discountPct: o.discountPct,
    total: o.total,
    status: o.status,
    paymentMethod: ins?.method ?? null,
    reference:
      ins?.method === "REFERENCE"
        ? { entity: ins.entity, reference: ins.reference, expiresAt: ins.expiresAt.toISOString(), expired: ins.expiresAt < new Date() }
        : null,
    transfer: ins?.method === "TRANSFER" ? { bankName: ins.bankName, holder: ins.holder, iban: ins.iban } : null,
    proof: o.proof
      ? {
          transactionNumber: o.proof.transactionNumber,
          fileName: o.proof.fileName,
          mimeType: o.proof.mimeType,
          submittedAt: o.proof.submittedAt.toISOString(),
          kind: o.proof.kind,
          paidOn: o.proof.paidOn,
          /** até quando deve ser validado (48 h) */
          dueAt: new Date(o.proof.submittedAt.getTime() + VALIDATION_HOURS * 3_600_000).toISOString(),
        }
      : null,
    proofRejectionReason: o.proofRejectionReason,
    paidAt: o.paidAt?.toISOString() ?? null,
    createdAt: o.createdAt.toISOString(),
  };
}

export function toSchoolSummary(school: School) {
  const s = school.snapshot;
  // com uma renovação por pagar, o plano que conta é o que está em vigor
  const order = school.paidOrder ?? school.currentOrder;
  const renewal = school.openRenewal;
  const daysLeft = s.subscriptionEndsAt ? daysTo(s.subscriptionEndsAt, new Date()) : null;
  return {
    id: s.id,
    name: s.name,
    nif: s.nif,
    province: s.province,
    municipality: s.municipality,
    ownerName: s.ownerName,
    ownerEmail: s.ownerEmail,
    status: s.status,
    statusLabel: SCHOOL_STATUS_LABELS[s.status],
    plan: order?.planName ?? null,
    total: order?.total ?? null,
    cycleLabel: order ? cycleLabel(order.cycle, order.months) : null,
    subscriptionEndsAt: s.subscriptionEndsAt?.toISOString() ?? null,
    /** dias que faltam (negativo = já terminou) e o estado da subscrição */
    daysLeft,
    subscriptionState: daysLeft === null ? null : daysLeft <= 0 ? ("EXPIRED" as const) : daysLeft <= 30 ? ("ENDING" as const) : ("OK" as const),
    /** renovação por pagar ou em validação */
    renewal: renewal ? { id: renewal.id, number: renewal.number, plan: renewal.planName, cycleLabel: cycleLabel(renewal.cycle, renewal.months), total: renewal.total, status: renewal.status } : null,
    suspensionCause: s.suspensionCause,
    slug: s.slug,
    // logótipo público (a chave interna no armazenamento não sai daqui)
    logoUrl: s.logo?.url ?? null,
    // email pessoal: prazo para passar a corporativo (null = corporativo)
    ownerEmailDeadline: s.ownerEmailDeadline?.toISOString() ?? null,
    suspendedAt: s.suspendedAt?.toISOString() ?? null,
    suspensionReason: s.suspensionReason,
    createdAt: s.createdAt.toISOString(),
  };
}

export function toSchoolDetail(school: School, activity: SchoolActivityEntry[]) {
  const s = school.snapshot;
  return {
    ...toSchoolSummary(school),
    phone: s.phone,
    address: s.address,
    rejectionReason: s.rejectionReason,
    currentOrder: school.currentOrder ? orderDto(school.currentOrder) : null,
    orders: s.orders.map(orderDto),
    activity: activity.map((a) => ({ ...a, occurredAt: a.occurredAt.toISOString() })),
  };
}

export interface PortalPaymentInfo {
  transferInstructions: string | null;
  referenceProvider: string;
  /** contas da EduFlow onde o colégio pode pagar */
  bankAccounts: { id: string; bankName: string; holder: string; iban: string }[];
  validationHours: number;
  /** dias depois do fim até o portal ser desativado (null = não é automático) */
  graceDays: number | null;
}

/** O que o responsável do colégio vê no seu portal. */
export function toPortalView(school: School, activity: SchoolActivityEntry[], extras: PortalPaymentInfo) {
  const detail = toSchoolDetail(school, activity);
  return {
    ...detail,
    // o colégio não precisa de saber que membro da equipa fez cada ação
    activity: detail.activity.map(({ actor: _actor, ...rest }) => rest),
    paymentInfo: extras,
  };
}
