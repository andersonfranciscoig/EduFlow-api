import { Prisma, type PrismaClient } from ".prisma/tenant-client";
import type { CredentialKind, EstablishmentInput, FiscalEnvironment, Place } from "../domain/fiscal";

/** Uma alteração fiscal nunca se grava sem a sua linha no histórico (na mesma transação). */
export interface AuditEntry {
  type: string;
  subject: string;
  actor: { id: string; name: string };
  details?: Record<string, unknown>;
  at: Date;
}
export interface NewCredential {
  id: string;
  environment: FiscalEnvironment;
  kind: CredentialKind;
  hint: string;
  publicKey: string | null;
  keyBits: number | null;
  secretSealed: string;
}
export interface PayerRow {
  accountId: string;
  accountName: string;
  email: string;
  nif: string | null;
  name: string | null;
  country: string | null;
  address: string | null;
  updatedAt: Date | null;
}

type Tx = Prisma.TransactionClient;
const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
/** Tudo menos o segredo: quem consulta nunca o recebe, nem selado. */
const CREDENTIAL = { id: true, environment: true, kind: true, hint: true, keyBits: true, status: true, createdAt: true, retiredAt: true, retireReason: true } as const;

/** Contexto fiscal, na BD do próprio colégio. */
export class PrismaFiscalRepository {
  constructor(private readonly db: PrismaClient) {}

  private async audited<T>(entry: AuditEntry, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.$transaction(async (tx) => {
      const r = await work(tx);
      await tx.fiscalAuditLog.create({ data: { at: entry.at, type: entry.type, subject: entry.subject, actorId: entry.actor.id, actorName: entry.actor.name, details: (entry.details ?? {}) as Prisma.InputJsonValue } });
      return r;
    });
  }

  // ---------------------------------------------------------------- emitente

  entity() {
    return this.db.fiscalEntity.findUnique({ where: { id: 1 } });
  }

  async saveEntity(e: Place & { nif: string; legalName: string; tradeName: string | null }, audit: AuditEntry) {
    const data = { ...e, confirmedAt: null, confirmedById: null, updatedAt: audit.at };
    await this.audited(audit, (tx) => tx.fiscalEntity.upsert({ where: { id: 1 }, create: { id: 1, createdAt: audit.at, ...data }, update: data }));
  }

  /** Confirma exatamente o que a pessoa viu: se os dados ou o NIF mudaram entretanto, não confirma. */
  async confirmEntity(seen: { nif: string; updatedAt: Date }, audit: AuditEntry): Promise<boolean> {
    return this.db.$transaction(async (tx) => {
      const r = await tx.fiscalEntity.updateMany({ where: { id: 1, nif: seen.nif, updatedAt: seen.updatedAt, confirmedAt: null }, data: { confirmedAt: audit.at, confirmedById: audit.actor.id } });
      if (r.count !== 1) return false;
      await tx.fiscalAuditLog.create({ data: { at: audit.at, type: audit.type, subject: audit.subject, actorId: audit.actor.id, actorName: audit.actor.name, details: (audit.details ?? {}) as Prisma.InputJsonValue } });
      return true;
    });
  }

  // ---------------------------------------------------------------- estabelecimentos

  establishments() {
    return this.db.fiscalEstablishment.findMany({ orderBy: [{ isMain: "desc" }, { number: "asc" }] });
  }

  /** false = já existe outro com este número. */
  async saveEstablishment(id: string, e: EstablishmentInput, audit: AuditEntry): Promise<boolean> {
    const data = { number: e.number, name: e.name, province: e.province, municipality: e.municipality, address: e.address, isMain: e.main, active: e.active, updatedAt: audit.at };
    try {
      await this.audited(audit, async (tx) => {
        // só há um principal: o anterior deixa de o ser
        if (e.main) await tx.fiscalEstablishment.updateMany({ where: { isMain: true, id: { not: id } }, data: { isMain: false, updatedAt: audit.at } });
        await tx.fiscalEstablishment.upsert({ where: { id }, create: { id, createdAt: audit.at, ...data }, update: data });
      });
      return true;
    } catch (e) {
      if (isUnique(e)) return false;
      throw e;
    }
  }

  // ---------------------------------------------------------------- quem paga

  async payers(f: { q?: string; page: number; pageSize: number }) {
    const where = f.q ? Prisma.sql`WHERE a.full_name ILIKE ${`%${f.q}%`} OR a.email ILIKE ${`%${f.q}%`} OR p.name ILIKE ${`%${f.q}%`} OR p.nif ILIKE ${`%${f.q}%`}` : Prisma.empty;
    const [items, [count]] = await Promise.all([
      this.db.$queryRaw<PayerRow[]>`
        SELECT a.id AS "accountId", a.full_name AS "accountName", a.email, p.nif, p.name, p.country, p.address, p.updated_at AS "updatedAt"
          FROM family_accounts a LEFT JOIN fiscal_payers p ON p.account_id = a.id ${where}
         ORDER BY a.full_name, a.id LIMIT ${f.pageSize} OFFSET ${(f.page - 1) * f.pageSize}`,
      this.db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM family_accounts a LEFT JOIN fiscal_payers p ON p.account_id = a.id ${where}`,
    ]);
    return { items, total: count.n };
  }

  payer(accountId: string) {
    return this.db.fiscalPayer.findUnique({ where: { accountId } });
  }

  async accountExists(accountId: string) {
    return (await this.db.familyAccount.count({ where: { id: accountId } })) > 0;
  }

  async savePayer(accountId: string, p: { nif: string | null; name: string; country: string; address: string | null }, audit: AuditEntry) {
    const data = { ...p, updatedById: audit.actor.id, updatedAt: audit.at };
    await this.audited(audit, (tx) => tx.fiscalPayer.upsert({ where: { accountId }, create: { accountId, createdAt: audit.at, ...data }, update: data }));
  }

  // ---------------------------------------------------------------- credenciais

  credentials() {
    return this.db.fiscalCredential.findMany({ select: CREDENTIAL, orderBy: [{ status: "asc" }, { createdAt: "desc" }] });
  }

  /** false = já há uma ativa deste tipo e ambiente, ou a chave já esteve registada. */
  async addCredential(c: NewCredential, audit: AuditEntry): Promise<boolean> {
    try {
      await this.audited(audit, (tx) => tx.fiscalCredential.create({ data: { ...c, status: "ACTIVE", createdById: audit.actor.id, createdAt: audit.at }, select: { id: true } }));
      return true;
    } catch (e) {
      if (isUnique(e)) return false;
      throw e;
    }
  }

  /** Retira a credencial e apaga o segredo (fica a chave pública). false = não existe ou já estava retirada. */
  async retireCredential(id: string, reason: string, audit: AuditEntry): Promise<boolean> {
    return this.db.$transaction(async (tx) => {
      const r = await tx.fiscalCredential.updateMany({ where: { id, status: "ACTIVE" }, data: { status: "RETIRED", secretSealed: null, retiredById: audit.actor.id, retiredAt: audit.at, retireReason: reason } });
      if (r.count !== 1) return false;
      await tx.fiscalAuditLog.create({ data: { at: audit.at, type: audit.type, subject: audit.subject, actorId: audit.actor.id, actorName: audit.actor.name, details: (audit.details ?? {}) as Prisma.InputJsonValue } });
      return true;
    });
  }

  // ---------------------------------------------------------------- histórico

  async audit(f: { page: number; pageSize: number }) {
    const [rows, total] = await Promise.all([this.db.fiscalAuditLog.findMany({ orderBy: { seq: "desc" }, take: f.pageSize, skip: (f.page - 1) * f.pageSize }), this.db.fiscalAuditLog.count()]);
    return { total, items: rows.map((r) => ({ seq: Number(r.seq), at: r.at, type: r.type, subject: r.subject, by: r.actorName, details: r.details })) };
  }
}
