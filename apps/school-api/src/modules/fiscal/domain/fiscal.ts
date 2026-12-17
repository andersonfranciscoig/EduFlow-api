import { normalizeNif, PROVINCES } from "../../../../../../libs/kernel/src/domain/angola";
import { DomainError } from "../../../../../../libs/kernel/src/domain/DomainError";
import { fail, ok, type Result } from "../../../../../../libs/kernel/src/domain/Result";

/**
 * CONTEXTO FISCAL do colégio: quem emite, os estabelecimentos, quem paga e as credenciais.
 *
 * Aqui NÃO há regras de emissão, códigos de IVA, séries nem numeração: dependem da documentação da AGT
 * e da validação contabilística (docs/agt-certification/OPEN-QUESTIONS.md).
 */
export type FiscalErrorCode = "INVALID_INPUT" | "NOT_FOUND" | "INVALID_STATE" | "ALREADY_EXISTS" | "MFA_STEP_UP_REQUIRED" | "VAULT_UNAVAILABLE" | "PLATFORM_UNAVAILABLE";
export type FiscalError = DomainError<FiscalErrorCode>;
export const fiscalError = (code: FiscalErrorCode, message: string, meta?: Record<string, unknown>): FiscalError => new DomainError(code, message, meta);
const invalid = (message: string) => fail(fiscalError("INVALID_INPUT", message));

export { PROVINCES };

const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

export interface Place {
  province: string;
  municipality: string;
  address: string;
}
function checkPlace(i: Place): Result<Place, FiscalError> {
  const municipality = clean(i.municipality);
  const address = clean(i.address);
  if (!(PROVINCES as readonly string[]).includes(i.province)) return invalid("Escolha a província.");
  if (municipality.length < 2 || municipality.length > 80) return invalid("Indique o município.");
  if (address.length < 5 || address.length > 240) return invalid("Indique a morada (5 a 240 caracteres).");
  return ok({ province: i.province, municipality, address });
}

/** Sem NIF de propósito: o do emitente vem da plataforma, nunca de quem faz o pedido. */
export interface EntityInput extends Place {
  legalName: string;
  tradeName?: string | null;
}
export function checkEntity(i: EntityInput): Result<Place & { legalName: string; tradeName: string | null }, FiscalError> {
  const legalName = clean(i.legalName);
  const tradeName = clean(i.tradeName) || null;
  if (legalName.length < 3 || legalName.length > 200) return invalid("Indique o nome fiscal, como está no registo do contribuinte (3 a 200 caracteres).");
  if (tradeName && tradeName.length > 200) return invalid("O nome comercial tem no máximo 200 caracteres.");
  const place = checkPlace(i);
  return place.ok ? ok({ legalName, tradeName, ...place.value }) : place;
}

/** NOT_CONFIGURED: sem dados · DRAFT: por confirmar · NIF_CHANGED: o NIF mudou na plataforma · CONFIRMED */
export type EntityStatus = "NOT_CONFIGURED" | "DRAFT" | "NIF_CHANGED" | "CONFIRMED";
export function entityStatus(entity: { nif: string; confirmedAt: Date | null } | null, platformNif: string): EntityStatus {
  if (!entity) return "NOT_CONFIGURED";
  if (entity.nif !== platformNif) return "NIF_CHANGED";
  return entity.confirmedAt ? "CONFIRMED" : "DRAFT";
}

export interface EstablishmentInput extends Place {
  number: string;
  name: string;
  main: boolean;
  active: boolean;
}
export function checkEstablishment(i: EstablishmentInput): Result<EstablishmentInput, FiscalError> {
  const number = clean(i.number);
  const name = clean(i.name);
  if (!/^[A-Za-z0-9-]{1,20}$/.test(number)) return invalid("Indique o número do estabelecimento, como está registado na AGT (letras, algarismos e hífen).");
  if (name.length < 2 || name.length > 120) return invalid("Indique o nome do estabelecimento (2 a 120 caracteres).");
  if (i.main && !i.active) return invalid("O estabelecimento principal tem de estar ativo.");
  const place = checkPlace(i);
  return place.ok ? ok({ number, name, main: i.main, active: i.active, ...place.value }) : place;
}

export interface PayerInput {
  nif?: string | null;
  name: string;
  country?: string | null;
  address?: string | null;
}
export function checkPayer(i: PayerInput): Result<{ nif: string | null; name: string; country: string; address: string | null }, FiscalError> {
  const name = clean(i.name);
  const address = clean(i.address) || null;
  const country = clean(i.country).toUpperCase() || "AO";
  const raw = clean(i.nif);
  if (name.length < 3 || name.length > 200) return invalid("Indique o nome de quem paga (3 a 200 caracteres).");
  if (!/^[A-Z]{2}$/.test(country)) return invalid("Indique o país com duas letras (ex.: AO).");
  if (address && address.length > 240) return invalid("A morada tem no máximo 240 caracteres.");
  // o formato angolano só se exige a contribuintes de Angola
  const nif = !raw ? null : country === "AO" ? normalizeNif(raw) : /^[A-Za-z0-9.\-/ ]{3,30}$/.test(raw) ? raw.toUpperCase() : null;
  if (raw && !nif) return invalid("NIF inválido.");
  return ok({ nif, name, country, address });
}

export const ENVIRONMENTS = { HOMOLOGACAO: "Homologação", PRODUCAO: "Produção" } as const;
export type FiscalEnvironment = keyof typeof ENVIRONMENTS;
export const CREDENTIAL_KINDS = { SIGNING_KEY: "Chave de assinatura", API_LOGIN: "Acesso aos serviços" } as const;
export type CredentialKind = keyof typeof CREDENTIAL_KINDS;

/** Por agora só homologação: guardar credenciais de produção depende da aprovação da integração. */
export const OPEN_ENVIRONMENTS: FiscalEnvironment[] = ["HOMOLOGACAO"];
/** O mínimo publicado pela AGT (docs/agt-certification/AGT-REQUIREMENTS-MATRIX.md, K-01). */
export const MIN_KEY_BITS = 2048;

export function checkReason(raw: string): Result<string, FiscalError> {
  const t = clean(raw);
  return t.length < 5 || t.length > 300 ? invalid("Indique o motivo (5 a 300 caracteres).") : ok(t);
}

/** "joao@x.ao" → "jo•••": chega para reconhecer, não para usar. */
export const maskLogin = (user: string) => `${user.slice(0, 2)}•••`;
