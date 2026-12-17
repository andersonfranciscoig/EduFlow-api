import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { pemPair } from "../support/keys";
import { openSealed, sealSecret } from "../../libs/kernel/src/infrastructure/keys";
import { SecretBox } from "../../libs/kernel/src/infrastructure/secret-box";

const pair = () => pemPair("rsa");

test("envelope: só a chave privada certa o abre e qualquer alteração é detetada", () => {
  const a = pair();
  const b = pair();
  const secret = "segredo com acentuação · ".repeat(200);
  const sealed = sealSecret(a.publicKey, secret);
  assert.equal(openSealed(a.privateKey, sealed), secret);
  assert.ok(!sealed.includes("segredo"));
  assert.throws(() => openSealed(b.privateKey, sealed));
  const parts = sealed.split(".");
  const data = Buffer.from(parts[4], "base64url");
  data[0] ^= 1;
  assert.throws(() => openSealed(a.privateKey, [...parts.slice(0, 4), data.toString("base64url")].join(".")));
});

test("SecretBox: cifra autenticada e nunca o mesmo resultado duas vezes", () => {
  const box = new SecretBox(randomBytes(32).toString("base64"));
  const one = box.encrypt("abc");
  assert.equal(box.decrypt(one), "abc");
  assert.notEqual(one, box.encrypt("abc"));
  assert.throws(() => new SecretBox(randomBytes(32).toString("base64")).decrypt(one));
  assert.throws(() => new SecretBox("curta"));
});
