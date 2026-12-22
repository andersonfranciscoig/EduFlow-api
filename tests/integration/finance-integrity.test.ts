import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { totp } from "../../libs/kernel/src/infrastructure/totp";
import { FISCAL_EMISSION } from "../../libs/kernel/src/domain/fiscal-emission";
import { SchoolApiHarness, type TestSchool, type TestUser } from "../support/school-api";

/** Lançamento (L1): o histórico financeiro não se apaga nem se reescreve, anular pede a 2FA e a emissão fiscal está bloqueada. */
let api: SchoolApiHarness;
let A: TestSchool;
let finance: TestUser;
let bank: string;
let application: string;
let year: string;

const PERMS = ["finance.access", "finance.payments.view", "finance.payments.validate", "finance.charges.manage"];

before(async () => {
  api = await SchoolApiHarness.start();
  [A] = api.schools;
  const c = A.db.client;
  finance = await api.signIn(A, { role: "SECRETARIA", permissions: PERMS });
  [bank, application, year] = [randomUUID(), randomUUID(), randomUUID()];
  const account = randomUUID();
  await c.query("INSERT INTO payment_settings (id, transfer_enabled, active_since, updated_at) VALUES (1, true, now(), now()) ON CONFLICT (id) DO UPDATE SET transfer_enabled = true, active_since = now()");
  await c.query("INSERT INTO bank_accounts (id, bank_name, holder, iban, created_at, updated_at) VALUES ($1, 'Banco Teste', 'Colégio', 'AO-TESTE', now(), now())", [bank]);
  await c.query("INSERT INTO academic_years (id, name, starts_on, ends_on, created_at, updated_at) VALUES ($1, '2026/2027', '2026-09-01', '2027-07-31', now(), now())", [year]);
  await c.query("INSERT INTO family_accounts (id, email, full_name, password_hash, status, created_at, updated_at) VALUES ($1, 'familia@exemplo.ao', 'Família Teste', 'x', 'ACTIVE', now(), now())", [account]);
  await c.query("INSERT INTO applications (id, account_id, process_type, form_version, created_at, updated_at) VALUES ($1, $2, 'NOVA', 1, now(), now())", [application, account]);
});
after(() => api?.stop());

async function charge(amount: number) {
  const id = randomUUID();
  await A.db.client.query("INSERT INTO charges (id, kind, label, amount, academic_year_id, application_id, created_at, updated_at) VALUES ($1, 'OUTRA', 'Taxa de teste', $2, $3, $4, now(), now())", [id, amount, year, application]);
  return id;
}
async function validated(amount = 10_000) {
  const c = await charge(amount);
  const form = new FormData();
  form.set("chargeIds", c);
  form.set("bankAccountId", bank);
  form.set("method", "TRANSFERENCIA");
  form.set("transactionNumber", `TX-${randomUUID().slice(0, 12)}`);
  form.set("paidOn", "2026-12-01");
  form.set("file", new Blob([`%PDF-1.4\n%${randomUUID()}\n%%EOF\n`], { type: "application/pdf" }), "comprovativo.pdf");
  const r = await api.call("POST", "/finance/payments", { school: A, token: finance.token, form });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal((await post(`${r.body.id}/validate`)).status, 200);
  return { charge: c, id: r.body.id as string };
}
const post = (url: string, body?: unknown, token = finance.token) => api.call("POST", `/finance/payments/${url}`, { school: A, token, body });
const sql = (q: string, p: unknown[] = []) => A.db.client.query(q, p);
const refused = async (q: string, p: unknown[] = []) => {
  await assert.rejects(sql(q, p), /não|exige/i, q);
};

test("anular uma validação pede o código da 2FA confirmado há pouco", async () => {
  const stale = await api.signIn(A, { role: "SECRETARIA", permissions: PERMS, mfaMinutesAgo: 60 });
  const { id, charge: c } = await validated();
  const r = await post(`${id}/reject`, { reason: "valor não entrou na conta" }, stale.token);
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "MFA_STEP_UP_REQUIRED");
  assert.equal((await sql("SELECT status FROM payments WHERE id = $1", [id])).rows[0].status, "VALIDATED", "nada mudou");

  const step = await api.call("POST", "/auth/mfa/step-up", { school: A, token: stale.token, body: { code: totp.now(stale.mfaSecret) } });
  assert.equal(step.status, 204);
  assert.equal((await post(`${id}/reject`, { reason: "valor não entrou na conta" }, stale.token)).status, 200);
  assert.equal((await sql("SELECT status FROM charges WHERE id = $1", [c])).rows[0].status, "OPEN");

  const detail = await api.call("GET", `/finance/payments/${id}`, { school: A, token: finance.token });
  assert.equal(detail.body.reversed, true, "o comprovativo interno passa a mostrar que foi anulado");
});

test("recusar um pagamento ainda por validar não pede a 2FA", async () => {
  const stale = await api.signIn(A, { role: "SECRETARIA", permissions: PERMS, mfaMinutesAgo: 60 });
  const c = await charge(4_000);
  const form = new FormData();
  form.set("chargeIds", c);
  form.set("bankAccountId", bank);
  form.set("method", "TRANSFERENCIA");
  form.set("transactionNumber", `TX-${randomUUID().slice(0, 12)}`);
  form.set("paidOn", "2026-12-01");
  form.set("file", new Blob([`%PDF-1.4\n%${randomUUID()}\n%%EOF\n`], { type: "application/pdf" }), "c.pdf");
  const id = (await api.call("POST", "/finance/payments", { school: A, token: finance.token, form })).body.id as string;
  assert.equal((await post(`${id}/reject`, { reason: "comprovativo ilegível" }, stale.token)).status, 200);
  const detail = await api.call("GET", `/finance/payments/${id}`, { school: A, token: finance.token });
  assert.equal(detail.body.reversed, false);
});

test("cada mudança de estado fica em payment_events, escrita pela base de dados", async () => {
  const { id } = await validated();
  await post(`${id}/reject`, { reason: "estorno do banco" });
  const { rows } = await sql("SELECT from_status, to_status, note FROM payment_events WHERE payment_id = $1 ORDER BY seq", [id]);
  assert.deepEqual(
    rows.map((r) => [r.from_status, r.to_status]),
    [[null, "SUBMITTED"], ["SUBMITTED", "VALIDATED"], ["VALIDATED", "REJECTED"]],
  );
  assert.equal(rows[2].note, "estorno do banco");
});

test("a base de dados recusa apagar ou reescrever pagamentos, itens, eventos e cobranças pagas", async () => {
  const { id, charge: c } = await validated(7_000);
  await refused("DELETE FROM payments WHERE id = $1", [id]);
  await refused("UPDATE payments SET total = 1 WHERE id = $1", [id]);
  await refused("UPDATE payments SET transaction_number = 'OUTRO' WHERE id = $1", [id]);
  await refused("UPDATE payments SET status = 'SUBMITTED' WHERE id = $1", [id]);
  await refused("UPDATE payments SET status = 'REJECTED' WHERE id = $1", [id]);
  await refused("UPDATE payment_items SET amount = 1 WHERE payment_id = $1", [id]);
  await refused("DELETE FROM payment_items WHERE payment_id = $1", [id]);
  await refused("UPDATE payment_events SET note = 'x' WHERE payment_id = $1", [id]);
  await refused("DELETE FROM payment_events WHERE payment_id = $1", [id]);
  await refused("UPDATE charges SET amount = 1 WHERE id = $1", [c]);
  await refused("DELETE FROM charges WHERE id = $1", [c]);
  await refused("TRUNCATE payment_events");

  const { rows } = await sql("SELECT p.status, p.total, (SELECT count(*)::int FROM payment_items WHERE payment_id = p.id) AS items, (SELECT count(*)::int FROM payment_events WHERE payment_id = p.id) AS events FROM payments p WHERE id = $1", [id]);
  assert.deepEqual(rows, [{ status: "VALIDATED", total: 7_000, items: 1, events: 2 }]);
});

test("emissão fiscal: bloqueada para todos, com a mensagem oficial", async () => {
  const owner = await api.signIn(A, { owner: true, permissions: [...PERMS, "finance.fiscal.view", "finance.fiscal.manage", "finance.fiscal.credentials", "finance.settings.manage"] });
  const info = await api.call("GET", "/finance/fiscal/emission", { school: A, token: owner.token });
  assert.equal(info.status, 200);
  assert.equal(info.body.available, false);
  assert.equal(info.body.title, "Facturação electrónica temporariamente indisponível");
  assert.deepEqual(info.body.paragraphs, [...FISCAL_EMISSION.message]);
  assert.equal(info.body.internalReceiptLabel, "COMPROVATIVO INTERNO DE PAGAMENTO — NÃO É FACTURA FISCAL");

  for (const [method, url] of [
    ["POST", "/finance/fiscal/documents"],
    ["GET", "/finance/fiscal/documents/123"],
    ["POST", "/finance/fiscal/documents/123/credit-note"],
    ["PUT", "/finance/fiscal/series"],
    ["POST", "/finance/fiscal/series/2027"],
    ["POST", "/finance/fiscal/agt/submit"],
  ] as const) {
    const r = await api.call(method, url, { school: A, token: owner.token, body: method === "GET" ? undefined : { type: "FT" } });
    assert.equal(r.status, 503, `${method} ${url}`);
    assert.equal(r.body.code, "FISCAL_EMISSION_UNAVAILABLE");
    assert.equal(r.body.meta.title, FISCAL_EMISSION.title);
  }
  // sem sessão continua a ser recusado antes de tudo
  assert.equal((await api.call("POST", "/finance/fiscal/documents", { school: A, body: {} })).status, 401);
});
