import { generateKeyPairSync } from "node:crypto";

/** Um par de chaves novo, em PEM. */
export function pemPair(kind: "rsa" | "ec", bits = 2048): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = kind === "rsa" ? generateKeyPairSync("rsa", { modulusLength: bits }) : generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(), privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
}
