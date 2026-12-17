import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { checkEntity, checkEstablishment, checkPayer, entityStatus, maskLogin } from "../../apps/school-api/src/modules/fiscal/domain/fiscal";
import { FiscalVault, readSigningKey, type SecretContext } from "../../apps/school-api/src/modules/fiscal/infrastructure/fiscal-vault";
import { ALL_PERMISSIONS, normalizePermissions, SUPPORT_PERMISSIONS } from "../../apps/school-api/src/modules/identity/domain/permissions";
import { pemPair } from "../support/keys";

const place = { province: "Luanda", municipality: "Talatona", address: "Rua de Teste, 1" };

test("emitente: dados limpos; província, morada e nome obrigatórios", () => {
  const r = checkEntity({ legalName: "  Colégio   Teste, Lda ", tradeName: " ", ...place });
  assert.deepEqual(r, { ok: true, value: { legalName: "Colégio Teste, Lda", tradeName: null, ...place } });
  assert.equal(checkEntity({ legalName: "AB", ...place }).ok, false);
  assert.equal(checkEntity({ legalName: "Colégio", ...place, province: "Lisboa" }).ok, false);
  assert.equal(checkEntity({ legalName: "Colégio", ...place, address: "x" }).ok, false);
});

test("estado do emitente: muda de NIF na plataforma → volta a ser preciso confirmar", () => {
  assert.equal(entityStatus(null, "5000000001"), "NOT_CONFIGURED");
  assert.equal(entityStatus({ nif: "5000000001", confirmedAt: null }, "5000000001"), "DRAFT");
  assert.equal(entityStatus({ nif: "5000000001", confirmedAt: new Date() }, "5000000001"), "CONFIRMED");
  assert.equal(entityStatus({ nif: "5000000001", confirmedAt: new Date() }, "5000000009"), "NIF_CHANGED");
});

test("estabelecimento: o principal não pode estar inativo", () => {
  const base = { number: "1", name: "Sede", main: true, active: true, ...place };
  assert.equal(checkEstablishment(base).ok, true);
  assert.equal(checkEstablishment({ ...base, active: false }).ok, false);
  assert.equal(checkEstablishment({ ...base, number: "1 / A" }).ok, false);
});

test("quem paga: NIF opcional; o formato angolano só se exige em Angola", () => {
  assert.deepEqual(checkPayer({ name: "Ana Teste" }), { ok: true, value: { nif: null, name: "Ana Teste", country: "AO", address: null } });
  const ao = checkPayer({ name: "Ana Teste", nif: "004 512 345-la041" });
  assert.equal(ao.ok && ao.value.nif, "004512345LA041");
  assert.equal(checkPayer({ name: "Ana Teste", nif: "12" }).ok, false);
  assert.equal(checkPayer({ name: "Ana Teste", nif: "PT-123", country: "pt" }).ok, true);
  assert.equal(checkPayer({ name: "Ana Teste", country: "ANG" }).ok, false);
});

test("permissões fiscais: gerir traz consultar; o suporte EduFlow não tem nenhuma", () => {
  const r = normalizePermissions(["finance.fiscal.credentials"]);
  assert.ok(r.ok && r.value.includes("finance.fiscal.view") && r.value.includes("finance.access"));
  assert.ok(r.ok && !r.value.includes("finance.fiscal.manage"));
  assert.equal(ALL_PERMISSIONS.filter((p) => p.startsWith("finance.fiscal.")).length, 4);
  assert.deepEqual(SUPPORT_PERMISSIONS.filter((p) => p.startsWith("finance.fiscal.")), []);
});

test("cofre: o segredo só abre no colégio, ambiente e credencial a que pertence", () => {
  const vault = new FiscalVault(pemPair("rsa").privateKey);
  const ctx: SecretContext = { schoolId: "a", credentialId: "c1", environment: "HOMOLOGACAO", kind: "API_LOGIN" };
  const sealed = vault.seal(ctx, "valor-secreto");
  assert.ok(sealed.startsWith("env1.") && !sealed.includes("valor-secreto"));
  assert.equal(vault.open(ctx, sealed), "valor-secreto");
  for (const other of [{ schoolId: "b" }, { credentialId: "c2" }, { environment: "PRODUCAO" }, { kind: "SIGNING_KEY" }] as Partial<SecretContext>[]) {
    assert.throws(() => vault.open({ ...ctx, ...other }, sealed), /não pertence/);
  }
  assert.throws(() => new FiscalVault(pemPair("rsa").privateKey).open(ctx, sealed), /ilegível/);
});

test("cofre sem chave: fechado, não guarda nada", () => {
  const vault = new FiscalVault(null);
  assert.equal(vault.ready, false);
  assert.throws(() => vault.seal({ schoolId: "a", credentialId: "c", environment: "HOMOLOGACAO", kind: "API_LOGIN" }, "x"));
});

test("chave de assinatura: só RSA privada; PKCS#1 e PKCS#8 dão a mesma impressão digital", () => {
  const rsa = pemPair("rsa");
  const a = readSigningKey(rsa.privateKey);
  const pkcs1 = createPrivateKey(rsa.privateKey).export({ type: "pkcs1", format: "pem" }).toString();
  assert.equal(a?.bits, 2048);
  assert.equal(readSigningKey(pkcs1)?.fingerprint, a?.fingerprint);
  assert.equal(a?.publicPem, rsa.publicKey);
  assert.equal(readSigningKey(rsa.publicKey), null);
  assert.equal(readSigningKey(pemPair("ec").privateKey), null);
  assert.equal(readSigningKey("-----BEGIN PRIVATE KEY-----\nlixo\n-----END PRIVATE KEY-----"), null);
  const withPass = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "x" }).toString();
  assert.equal(readSigningKey(withPass), null);
});

test("o utilizador dos serviços mostra-se mascarado", () => {
  assert.equal(maskLogin("utilizador"), "ut•••");
});
