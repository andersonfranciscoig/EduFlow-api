import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { totp } from "../../libs/kernel/src/infrastructure/totp";
import { SchoolApiHarness } from "../support/school-api";

let api: SchoolApiHarness;
before(async () => {
  api = await SchoolApiHarness.start();
});
after(() => api?.stop());

const KEEPER = ["finance.access", "finance.fiscal.view", "finance.fiscal.credentials"];

test("confirmar a 2FA na sessão: só o código certo, uma vez, e só nessa sessão", async () => {
  const [a] = api.schools;
  const u = await api.signIn(a, { role: "SECRETARIA", permissions: KEEPER, mfaMinutesAgo: 60 });
  const fresh = async (token: string) => (await api.call("GET", "/finance/fiscal/credentials", { school: a, token })).body.mfaFresh;
  const step = (code: string, token = u.token) => api.call("POST", "/auth/mfa/step-up", { school: a, token, body: { code } });

  assert.equal(await fresh(u.token), false);
  const code = totp.now(u.mfaSecret);
  const wrong = code === "000000" ? "111111" : "000000";
  assert.equal((await step(wrong)).body.code, "INVALID_MFA_CODE");
  assert.equal(await fresh(u.token), false);
  assert.equal((await step(code)).status, 204);
  assert.equal(await fresh(u.token), true);
  assert.equal((await step(code)).body.code, "INVALID_MFA_CODE", "o mesmo código não serve duas vezes");

  const other = await api.signIn(a, { role: "SECRETARIA", permissions: KEEPER, mfaMinutesAgo: 60 });
  assert.equal(await fresh(other.token), false);
  assert.equal((await api.call("POST", "/auth/mfa/step-up", { school: a, body: { code } })).status, 401);
});

test("muitos códigos errados bloqueiam a conta, como na entrada", async () => {
  const [a] = api.schools;
  const u = await api.signIn(a, { role: "SECRETARIA", permissions: KEEPER });
  const wrong = totp.now(u.mfaSecret) === "000000" ? "111111" : "000000";
  let last = "";
  for (let i = 0; i < 8 && last !== "ACCOUNT_LOCKED"; i++) last = (await api.call("POST", "/auth/mfa/step-up", { school: a, token: u.token, body: { code: wrong } })).body.code;
  assert.equal(last, "ACCOUNT_LOCKED");
});

test("uma sessão de suporte EduFlow não entra no contexto fiscal, nem em modo de edição", async () => {
  const [a] = api.schools;
  const token = await api.supportSession(a, "WRITE");
  assert.equal((await api.call("GET", "/finance/payments/settings", { school: a, token })).status, 200, "a sessão de suporte é válida");
  for (const url of ["", "/credentials", "/payers", "/audit"]) {
    const r = await api.call("GET", `/finance/fiscal${url}`, { school: a, token });
    assert.deepEqual([r.status, r.body.code], [403, "SUPPORT_FORBIDDEN"], url);
  }
  assert.equal((await api.call("POST", "/auth/mfa/step-up", { school: a, token, body: { code: "123456" } })).status, 403);
});
