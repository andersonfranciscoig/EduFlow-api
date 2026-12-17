import type { Clock, IdGenerator } from "../../../../../../libs/kernel/src/application/ports";
import { fail, ok, type Result } from "../../../../../../libs/kernel/src/domain/Result";
import {
  checkEntity,
  checkEstablishment,
  checkPayer,
  checkReason,
  CREDENTIAL_KINDS,
  type CredentialKind,
  type EntityInput,
  entityStatus,
  ENVIRONMENTS,
  type EstablishmentInput,
  type FiscalEnvironment,
  type FiscalError,
  fiscalError,
  maskLogin,
  MIN_KEY_BITS,
  OPEN_ENVIRONMENTS,
  PROVINCES,
  type PayerInput,
} from "../domain/fiscal";
import { type FiscalVault, readSigningKey } from "../infrastructure/fiscal-vault";
import type { AuditEntry, PrismaFiscalRepository } from "../infrastructure/prisma-fiscal";

type R<T> = Promise<Result<T, FiscalError>>;
export interface FiscalActor {
  id: string;
  name: string;
  mfaFresh: boolean;
}
/** O colégio do pedido, como a plataforma o registou (nunca a partir do corpo do pedido). */
export interface PlatformIdentity {
  schoolId: string;
  schoolName: string;
  nif: string;
  province: string;
  municipality: string;
  address: string;
}
const PAGE_SIZE = 30;
const MFA = "Confirme o código da verificação em dois passos para mexer nas credenciais fiscais.";

/**
 * Prepara o contexto fiscal de cada colégio: emitente, estabelecimentos, quem paga e credenciais.
 * Não emite documentos nem contacta a AGT.
 */
export class FiscalContext {
  constructor(
    private readonly vault: FiscalVault,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {}

  private entry(actor: FiscalActor, type: string, subject: string, details?: Record<string, unknown>): AuditEntry {
    return { type, subject, actor: { id: actor.id, name: actor.name }, details, at: this.clock.now() };
  }

  // ============================================================ emitente

  async view(repo: PrismaFiscalRepository, platform: PlatformIdentity) {
    const [entity, establishments] = await Promise.all([repo.entity(), repo.establishments()]);
    return {
      /** a facturação electrónica ainda não existe: isto é só a preparação dos dados */
      integration: "NOT_AVAILABLE" as const,
      status: entityStatus(entity, platform.nif),
      nif: platform.nif,
      provinces: PROVINCES,
      entity: entity
        ? { nif: entity.nif, legalName: entity.legalName, tradeName: entity.tradeName, province: entity.province, municipality: entity.municipality, address: entity.address, confirmedAt: entity.confirmedAt?.toISOString() ?? null, updatedAt: entity.updatedAt.toISOString() }
        : null,
      /** o que já se sabe do registo na plataforma, para preencher */
      suggested: { legalName: platform.schoolName, province: platform.province, municipality: platform.municipality, address: platform.address },
      establishments: establishments.map((e) => ({ id: e.id, number: e.number, name: e.name, province: e.province, municipality: e.municipality, address: e.address, main: e.isMain, active: e.active })),
    };
  }

  async saveEntity(repo: PrismaFiscalRepository, platform: PlatformIdentity, actor: FiscalActor, input: EntityInput): R<{ saved: true }> {
    const data = checkEntity(input);
    if (!data.ok) return data;
    const before = await repo.entity();
    const after = { nif: platform.nif, ...data.value };
    const keys = Object.keys(after) as (keyof typeof after)[];
    // sem alterações: não se perde a confirmação nem se enche o histórico
    if (before && keys.every((k) => before[k] === after[k])) return ok({ saved: true as const });
    await repo.saveEntity(after, this.entry(actor, "FISCAL_ENTITY_SAVED", "entity", { before: before ? Object.fromEntries(keys.map((k) => [k, before[k]])) : null, after }));
    return ok({ saved: true as const });
  }

  async confirmEntity(repo: PrismaFiscalRepository, platform: PlatformIdentity, actor: FiscalActor, seenUpdatedAt: string): R<{ confirmed: true }> {
    const [entity, establishments] = await Promise.all([repo.entity(), repo.establishments()]);
    const status = entityStatus(entity, platform.nif);
    if (!entity || status === "NOT_CONFIGURED") return fail(fiscalError("INVALID_STATE", "Preencha primeiro os dados fiscais do colégio."));
    if (status === "NIF_CHANGED") return fail(fiscalError("INVALID_STATE", "O NIF do colégio mudou no registo. Reveja os dados e grave-os de novo antes de confirmar."));
    if (status === "CONFIRMED") return ok({ confirmed: true as const });
    if (!establishments.some((e) => e.isMain)) return fail(fiscalError("INVALID_STATE", "Indique primeiro o estabelecimento principal."));
    const changed = fail(fiscalError("INVALID_STATE", "Os dados mudaram entretanto. Reveja-os antes de confirmar."));
    if (entity.updatedAt.toISOString() !== seenUpdatedAt) return changed;
    const done = await repo.confirmEntity({ nif: platform.nif, updatedAt: entity.updatedAt }, this.entry(actor, "FISCAL_ENTITY_CONFIRMED", "entity", { nif: entity.nif, legalName: entity.legalName }));
    return done ? ok({ confirmed: true as const }) : changed;
  }

  // ============================================================ estabelecimentos

  async saveEstablishment(repo: PrismaFiscalRepository, actor: FiscalActor, id: string | null, input: EstablishmentInput): R<{ id: string }> {
    const data = checkEstablishment(input);
    if (!data.ok) return data;
    const all = await repo.establishments();
    const before = id ? all.find((e) => e.id === id) : null;
    if (id && !before) return fail(fiscalError("NOT_FOUND", "Estabelecimento não encontrado."));
    if (before?.isMain && !data.value.main) return fail(fiscalError("INVALID_STATE", "Para mudar o principal, marque outro estabelecimento como principal."));
    if (!all.length && !data.value.main) return fail(fiscalError("INVALID_INPUT", "O primeiro estabelecimento é o principal."));
    const target = id ?? this.ids.next();
    const entry = this.entry(actor, before ? "FISCAL_ESTABLISHMENT_CHANGED" : "FISCAL_ESTABLISHMENT_ADDED", target, {
      before: before ? { number: before.number, name: before.name, province: before.province, municipality: before.municipality, address: before.address, main: before.isMain, active: before.active } : null,
      after: data.value,
    });
    if (!(await repo.saveEstablishment(target, data.value, entry))) return fail(fiscalError("ALREADY_EXISTS", "Já existe um estabelecimento com este número."));
    return ok({ id: target });
  }

  // ============================================================ quem paga

  async payers(repo: PrismaFiscalRepository, input: { q?: string; page?: number }) {
    const page = Math.max(1, Math.floor(input.page ?? 1));
    const r = await repo.payers({ q: input.q?.trim().slice(0, 80) || undefined, page, pageSize: PAGE_SIZE });
    return {
      page,
      pageSize: PAGE_SIZE,
      total: r.total,
      items: r.items.map((p) => ({ accountId: p.accountId, accountName: p.accountName, email: p.email, fiscal: p.name ? { nif: p.nif, name: p.name, country: p.country, address: p.address, updatedAt: p.updatedAt?.toISOString() ?? null } : null })),
    };
  }

  async savePayer(repo: PrismaFiscalRepository, actor: FiscalActor, accountId: string, input: PayerInput): R<{ saved: true }> {
    const data = checkPayer(input);
    if (!data.ok) return data;
    if (!(await repo.accountExists(accountId))) return fail(fiscalError("NOT_FOUND", "Conta da família não encontrada."));
    const before = await repo.payer(accountId);
    await repo.savePayer(accountId, data.value, this.entry(actor, "FISCAL_PAYER_SAVED", accountId, { before: before ? { nif: before.nif, name: before.name, country: before.country, address: before.address } : null, after: data.value }));
    return ok({ saved: true as const });
  }

  // ============================================================ credenciais

  async credentials(repo: PrismaFiscalRepository, actor: FiscalActor) {
    return {
      /** false: antes de mexer, pede-se o código da 2FA (POST v1/auth/mfa/step-up) */
      mfaFresh: actor.mfaFresh,
      vaultReady: this.vault.ready,
      environments: OPEN_ENVIRONMENTS.map((value) => ({ value, label: ENVIRONMENTS[value] })),
      items: (await repo.credentials()).map((c) => ({
        id: c.id,
        environment: c.environment,
        environmentLabel: ENVIRONMENTS[c.environment as FiscalEnvironment],
        kind: c.kind,
        kindLabel: CREDENTIAL_KINDS[c.kind as CredentialKind],
        hint: c.hint,
        keyBits: c.keyBits,
        status: c.status,
        createdAt: c.createdAt.toISOString(),
        retiredAt: c.retiredAt?.toISOString() ?? null,
        retireReason: c.retireReason,
      })),
    };
  }

  private ready(actor: FiscalActor, environment: FiscalEnvironment): Result<true, FiscalError> {
    if (!actor.mfaFresh) return fail(fiscalError("MFA_STEP_UP_REQUIRED", MFA));
    if (!OPEN_ENVIRONMENTS.includes(environment)) return fail(fiscalError("INVALID_STATE", "Ainda não se podem guardar credenciais de produção."));
    if (!this.vault.ready) return fail(fiscalError("VAULT_UNAVAILABLE", "O cofre das credenciais fiscais ainda não está configurado. Fale com a EduFlow."));
    return ok(true as const);
  }

  async addSigningKey(repo: PrismaFiscalRepository, schoolId: string, actor: FiscalActor, environment: FiscalEnvironment, pem: string): R<{ id: string; fingerprint: string }> {
    const ready = this.ready(actor, environment);
    if (!ready.ok) return ready;
    const key = readSigningKey(pem);
    if (!key) return fail(fiscalError("INVALID_INPUT", "Envie a chave privada RSA em formato PEM, sem senha."));
    if (key.bits < MIN_KEY_BITS) return fail(fiscalError("INVALID_INPUT", `A chave tem ${key.bits} bits; o mínimo são ${MIN_KEY_BITS}.`));
    const id = this.ids.next();
    const secretSealed = this.vault.seal({ schoolId, credentialId: id, environment, kind: "SIGNING_KEY" }, key.privatePem);
    const added = await repo.addCredential({ id, environment, kind: "SIGNING_KEY", hint: key.fingerprint, publicKey: key.publicPem, keyBits: key.bits, secretSealed }, this.entry(actor, "FISCAL_CREDENTIAL_ADDED", id, { environment, kind: "SIGNING_KEY", fingerprint: key.fingerprint, bits: key.bits }));
    return added ? ok({ id, fingerprint: key.fingerprint }) : fail(fiscalError("ALREADY_EXISTS", "Já há uma chave ativa neste ambiente (retire-a primeiro) ou esta chave já esteve registada."));
  }

  async addApiLogin(repo: PrismaFiscalRepository, schoolId: string, actor: FiscalActor, environment: FiscalEnvironment, login: { username: string; password: string }): R<{ id: string }> {
    const ready = this.ready(actor, environment);
    if (!ready.ok) return ready;
    const username = login.username.trim();
    if (username.length < 3 || !login.password) return fail(fiscalError("INVALID_INPUT", "Indique o utilizador e a senha."));
    const id = this.ids.next();
    const hint = maskLogin(username);
    const secretSealed = this.vault.seal({ schoolId, credentialId: id, environment, kind: "API_LOGIN" }, JSON.stringify({ username, password: login.password }));
    const added = await repo.addCredential({ id, environment, kind: "API_LOGIN", hint, publicKey: null, keyBits: null, secretSealed }, this.entry(actor, "FISCAL_CREDENTIAL_ADDED", id, { environment, kind: "API_LOGIN", hint }));
    return added ? ok({ id }) : fail(fiscalError("ALREADY_EXISTS", "Já há um acesso ativo neste ambiente: retire-o primeiro."));
  }

  async retireCredential(repo: PrismaFiscalRepository, actor: FiscalActor, id: string, rawReason: string): R<{ retired: true }> {
    if (!actor.mfaFresh) return fail(fiscalError("MFA_STEP_UP_REQUIRED", MFA));
    const reason = checkReason(rawReason);
    if (!reason.ok) return reason;
    const done = await repo.retireCredential(id, reason.value, this.entry(actor, "FISCAL_CREDENTIAL_RETIRED", id, { reason: reason.value }));
    return done ? ok({ retired: true as const }) : fail(fiscalError("NOT_FOUND", "Credencial não encontrada ou já retirada."));
  }

  // ============================================================ histórico

  async audit(repo: PrismaFiscalRepository, page = 1) {
    const r = await repo.audit({ page, pageSize: PAGE_SIZE });
    return { page, pageSize: PAGE_SIZE, total: r.total, items: r.items.map((i) => ({ ...i, at: i.at.toISOString() })) };
  }
}
