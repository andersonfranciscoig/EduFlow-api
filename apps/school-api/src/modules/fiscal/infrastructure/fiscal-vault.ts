import { createHash, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { openSealed, sealSecret } from "../../../../../../libs/kernel/src/infrastructure/keys";
import type { CredentialKind, FiscalEnvironment } from "../domain/fiscal";

/** A que credencial pertence um segredo: vai DENTRO do envelope e confirma-se ao abrir. */
export interface SecretContext {
  schoolId: string;
  credentialId: string;
  environment: FiscalEnvironment;
  kind: CredentialKind;
}
const FIELDS = ["schoolId", "credentialId", "environment", "kind"] as const;

/**
 * Cofre das credenciais fiscais dos colégios.
 *
 * Cada segredo fica num envelope (AES-256-GCM, com a chave cifrada por RSA-OAEP) que só este serviço abre,
 * com uma chave própria (FISCAL_CREDENTIALS_PRIVATE_KEY_FILE). O envelope leva o colégio, o ambiente e a
 * credencial: copiado para outro colégio ou para outra linha, não abre.
 * Sem chave configurada o cofre fica fechado e nada se guarda. Nenhum erro daqui leva o conteúdo do segredo.
 */
export class FiscalVault {
  private readonly privatePem: string | null;
  private readonly publicPem: string | null;

  constructor(privatePem: string | null) {
    this.privatePem = privatePem;
    this.publicPem = privatePem ? createPublicKey(privatePem).export({ type: "spki", format: "pem" }).toString() : null;
  }

  get ready() {
    return this.privatePem !== null;
  }

  seal(context: SecretContext, secret: string): string {
    if (!this.publicPem) throw new Error("Cofre fiscal sem chave configurada.");
    return sealSecret(this.publicPem, JSON.stringify({ ...Object.fromEntries(FIELDS.map((f) => [f, context[f]])), secret }));
  }

  open(context: SecretContext, sealed: string): string {
    if (!this.privatePem) throw new Error("Cofre fiscal sem chave configurada.");
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(openSealed(this.privatePem, sealed)) as Record<string, unknown>;
    } catch {
      throw new Error("Credencial fiscal ilegível.");
    }
    if (FIELDS.some((f) => payload[f] !== context[f]) || typeof payload.secret !== "string") throw new Error("Esta credencial fiscal não pertence a este colégio.");
    return payload.secret;
  }
}

export interface SigningKeyInfo {
  /** PKCS#8, sempre no mesmo formato */
  privatePem: string;
  publicPem: string;
  bits: number;
  /** SHA-256 da chave pública (SPKI, DER), em hexadecimal */
  fingerprint: string;
}

/** Lê uma chave privada RSA em PEM. null = não é uma chave privada RSA sem senha. */
export function readSigningKey(pem: string): SigningKeyInfo | null {
  // só PEM de uma chave PRIVADA (createPublicKey aceitaria também uma pública)
  if (!/^-----BEGIN (RSA )?PRIVATE KEY-----/.test(pem.trim())) return null;
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    return null;
  }
  if (key.asymmetricKeyType !== "rsa") return null;
  const pub = createPublicKey(key);
  return {
    privatePem: key.export({ type: "pkcs8", format: "pem" }).toString(),
    publicPem: pub.export({ type: "spki", format: "pem" }).toString(),
    bits: key.asymmetricKeyDetails?.modulusLength ?? 0,
    fingerprint: createHash("sha256").update(pub.export({ type: "spki", format: "der" })).digest("hex"),
  };
}
