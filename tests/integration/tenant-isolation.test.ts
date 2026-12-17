import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { SchoolApiHarness } from "../support/school-api";

/** Isolamento entre colégios, no school-api verdadeiro: um token só vale no colégio que o emitiu. */
let api: SchoolApiHarness;
before(async () => {
  api = await SchoolApiHarness.start();
});
after(() => api?.stop());

test("cada responsável entra no seu colégio", async () => {
  const [a, b] = api.schools;
  for (const school of [a, b]) {
    const u = await api.signIn(school, { owner: true });
    const r = await api.call("GET", "/finance/payments/settings", { school, token: u.token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
});

test("o token do colégio A é recusado no colégio B, mesmo do responsável", async () => {
  const [a, b] = api.schools;
  const u = await api.signIn(a, { role: "SECRETARIA", permissions: ["finance.access", "finance.payments.view"] });
  assert.equal((await api.call("GET", "/finance/payments", { school: a, token: u.token })).status, 200);
  assert.equal((await api.call("GET", "/finance/payments", { school: b, token: u.token })).status, 401);
});

test("uma conta bancária criada no colégio A não existe no colégio B", async () => {
  const [a, b] = api.schools;
  await a.db.client.query(`INSERT INTO bank_accounts (id, bank_name, holder, iban, created_at, updated_at) VALUES (gen_random_uuid(), 'Banco A', 'Colégio A', 'AO-TESTE', now(), now())`);
  const ua = await api.signIn(a, { role: "SECRETARIA", permissions: ["finance.access"] });
  const ub = await api.signIn(b, { role: "SECRETARIA", permissions: ["finance.access"] });
  const ra = await api.call("GET", "/finance/payments/settings", { school: a, token: ua.token });
  const rb = await api.call("GET", "/finance/payments/settings", { school: b, token: ub.token });
  assert.equal(ra.body.accounts.length, 1);
  assert.equal(rb.body.accounts.length, 0);
});

test("sem token, com token adulterado ou num colégio que não existe: recusado", async () => {
  const [a] = api.schools;
  const u = await api.signIn(a, { role: "SECRETARIA", permissions: ["finance.access"] });
  assert.equal((await api.call("GET", "/finance/payments/settings", { school: a })).status, 401);
  assert.equal((await api.call("GET", "/finance/payments/settings", { school: a, token: `${u.token.slice(0, -4)}AAAA` })).status, 401);
  assert.equal((await api.call("GET", "/finance/payments/settings", { school: { ...a, slug: "nao-existe" }, token: u.token })).status, 404);
});

test("sem a permissão, a rota é recusada", async () => {
  const [a] = api.schools;
  const u = await api.signIn(a, { role: "SECRETARIA" });
  assert.equal((await api.call("GET", "/finance/payments", { school: a, token: u.token })).status, 403);
});

test("o utilizador do diretório não lê dados reservados da plataforma", async () => {
  const c = api.platform.client;
  await c.query("SET ROLE eduflow_school_directory");
  try {
    await assert.rejects(c.query("SELECT owner_password_hash FROM schools"), /permission denied/);
    await assert.rejects(c.query("SELECT total FROM subscription_orders"), /permission denied/);
    await assert.rejects(c.query("UPDATE tenant_databases SET active = false"), /permission denied/);
  } finally {
    await c.query("RESET ROLE");
  }
});
