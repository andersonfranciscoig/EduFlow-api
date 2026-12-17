import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { SchoolApiHarness, type TestSchool, type TestUser } from "../support/school-api";

/** Operações financeiras que já existem: têm de continuar iguais com o contexto fiscal ao lado. */
let api: SchoolApiHarness;
let A: TestSchool;
let finance: TestUser;
let bank: string;
let application: string;
let year: string;
let tx = 0;

before(async () => {
  api = await SchoolApiHarness.start();
  [A] = api.schools;
  const c = A.db.client;
  finance = await api.signIn(A, { role: "SECRETARIA", permissions: ["finance.access", "finance.payments.view", "finance.payments.validate", "finance.charges.manage"] });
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
function pay(chargeIds: string[], o: { total?: number; transaction?: string; token?: string } = {}) {
  const form = new FormData();
  form.set("chargeIds", chargeIds.join(","));
  form.set("bankAccountId", bank);
  form.set("method", "TRANSFERENCIA");
  form.set("transactionNumber", o.transaction ?? `TX-${++tx}-${randomUUID().slice(0, 8)}`);
  form.set("paidOn", "2026-12-01");
  if (o.total !== undefined) form.set("total", String(o.total));
  form.set("file", new Blob([`%PDF-1.4\n%${randomUUID()}\n%%EOF\n`], { type: "application/pdf" }), "comprovativo.pdf");
  return api.call("POST", "/finance/payments", { school: A, token: o.token ?? finance.token, form });
}
const post = (url: string, body?: unknown, token = finance.token) => api.call("POST", `/finance/payments/${url}`, { school: A, token, body });
const state = async (id: string) => (await A.db.client.query("SELECT status FROM charges WHERE id = $1", [id])).rows[0].status as string;
const history = async (id: string) => (await A.db.client.query("SELECT type FROM school_activity WHERE subject_id = $1 ORDER BY occurred_at", [id])).rows.map((r) => r.type as string);

test("registar e validar: a cobrança só fica paga depois de validada; o total soma as cobranças", async () => {
  const [a, b] = [await charge(15_000), await charge(5_000)];
  const r = await pay([a, b], { total: 20_000 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.total, 20_000);
  assert.equal(await state(a), "OPEN");
  assert.equal((await post(`${r.body.id}/validate`)).status, 200);
  assert.deepEqual([await state(a), await state(b)], ["PAID", "PAID"]);
  assert.equal((await post(`${r.body.id}/validate`)).status, 409, "não se valida duas vezes");
});

test("anular uma validação: reabre a cobrança e conserva o pagamento, os itens e todo o histórico", async () => {
  const c = await charge(12_500);
  const id = (await pay([c])).body.id as string;
  await post(`${id}/validate`);
  assert.equal((await post(`${id}/reject`, { reason: "x" })).status, 422, "motivo obrigatório");
  assert.equal((await post(`${id}/reject`, { reason: "valor não entrou na conta" })).status, 200);
  assert.equal(await state(c), "OPEN");
  assert.deepEqual(await history(id), ["PAYMENT_SUBMITTED", "PAYMENT_VALIDATED", "PAYMENT_REVERSED"]);
  const { rows } = await A.db.client.query("SELECT p.status, p.total, p.decision_note, count(i.*)::int AS items FROM payments p JOIN payment_items i ON i.payment_id = p.id WHERE p.id = $1 GROUP BY p.id", [id]);
  assert.deepEqual(rows, [{ status: "REJECTED", total: 12_500, decision_note: "valor não entrou na conta", items: 1 }]);
});

test("dois pagamentos ao mesmo tempo para a mesma cobrança: só um entra", async () => {
  const c = await charge(9_000);
  const statuses = (await Promise.all([1, 2, 3, 4].map(() => pay([c])))).map((r) => r.status).sort();
  assert.deepEqual(statuses, [201, 409, 409, 409]);
  const { rows } = await A.db.client.query("SELECT count(*)::int AS n FROM payment_items WHERE charge_id = $1", [c]);
  assert.equal(rows[0].n, 1);
});

test("o mesmo n.º de transação não serve para dois pagamentos; um total desatualizado é recusado", async () => {
  const [a, b] = [await charge(1_000), await charge(2_000)];
  assert.equal((await pay([a], { transaction: "TX-REPETIDA" })).status, 201);
  assert.equal((await pay([b], { transaction: "tx-repetida" })).body.code, "DUPLICATE_TRANSACTION");
  assert.equal((await pay([b], { total: 1_999 })).body.code, "CHARGES_CHANGED");
  assert.equal(await state(b), "OPEN");
});

test("quem só consulta não regista nem valida", async () => {
  const viewer = await api.signIn(A, { role: "SECRETARIA", permissions: ["finance.access", "finance.payments.view"] });
  const c = await charge(3_000);
  assert.equal((await pay([c], { token: viewer.token })).status, 403);
  const id = (await pay([c])).body.id as string;
  assert.equal((await post(`${id}/validate`, undefined, viewer.token)).status, 403);
});
