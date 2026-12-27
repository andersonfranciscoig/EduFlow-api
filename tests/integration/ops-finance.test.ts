import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { captureMail } from "../support/mail-capture";
import { addDays, angolanIban, familyAccount, luandaToday, proofPdf, SECRETARIA, type SchoolSetup, setupSchool, submitApplication } from "../support/ops";
import { type Reply, SchoolApiHarness, type TestSchool, type TestUser } from "../support/school-api";

/**
 * L4 · OPERAÇÃO — gestão financeira de ponta a ponta (BD local de teste): preçário e calendário das
 * propinas, cobranças da inscrição/matrícula/propinas, pagamentos da família e ao balcão, validação,
 * isenções, dívidas, relatórios, comprovativo interno e o bloqueio fiscal.
 */
let api: SchoolApiHarness;
let A: TestSchool;
let owner: TestUser;
let finance: TestUser;
let secretaria: TestUser;
let setup: SchoolSetup;
let mail: ReturnType<typeof captureMail>;
let family: string;
let bank: string;
let applicationId: string;
const FIN = ["finance.access", "finance.payments.view", "finance.payments.validate", "finance.charges.manage", "finance.reports.view", "finance.settings.manage"];

before(async () => {
  mail = captureMail();
  api = await SchoolApiHarness.start();
  [A] = api.schools;
  owner = await api.signIn(A, { owner: true });
  finance = await api.signIn(A, { role: "SECRETARIA", permissions: FIN });
  secretaria = await api.signIn(A, { role: "SECRETARIA", permissions: SECRETARIA });
  setup = await setupSchool(api, A, owner);
});
after(async () => {
  mail?.restore();
  await api?.stop();
});
const as = (u: TestUser) => (m: string, url: string, body?: unknown) => api.call(m, url, { school: A, token: u.token, body });
const fam = (m: string, url: string, body?: unknown) => api.call(m, url, { school: A, token: family, body });
const ok = (r: Reply, what: string) => {
  assert.ok([200, 201].includes(r.status), `${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 500)}`);
  return r.body;
};
/** As cobranças que a família vê (o que há a pagar). */
async function familyCharges() {
  const r = ok(await fam("GET", "/family/payments"), "o que há a pagar");
  const list = (r.charges ?? r.items ?? r.due ?? []) as { id: string; kind: string; amount: number; status: string; label: string; total?: number; lateFee?: number }[];
  assert.ok(Array.isArray(list), `formato: ${Object.keys(r)}`);
  return list;
}
async function familyPays(chargeIds: string[]) {
  const form = new FormData();
  form.set("chargeIds", chargeIds.join(","));
  form.set("bankAccountId", bank);
  form.set("method", "TRANSFERENCIA");
  form.set("transactionNumber", `TX-${randomUUID().slice(0, 8)}`);
  form.set("paidOn", luandaToday());
  form.set("file", proofPdf(randomUUID()), "comprovativo.pdf");
  return ok(await api.call("POST", "/family/payments", { school: A, token: family, form }), "a família envia o pagamento");
}
const chargeStatus = async (id: string) => (await A.db.client.query("SELECT status FROM charges WHERE id = $1", [id])).rows[0]?.status as string;

test("preçário: rubricas, preços da classe e calendário das propinas com multa", async () => {
  const o = as(owner);
  const items: Record<string, string> = {};
  // o colégio já vem com rubricas sugeridas: acertam-se as que existem e criam-se as que faltam
  const existing = ok(await o("GET", "/finance/fee-items"), "rubricas");
  const list = (existing.items ?? existing.feeItems ?? existing) as { id: string; name: string }[];
  for (const [name, billing, chargedAt] of [["Inscrição", "UNICA", "INSCRICAO"], ["Matrícula", "UNICA", "MATRICULA"], ["Propina", "MENSAL", "DURANTE"]] as const) {
    const found = list.find((x) => x.name === name);
    items[name] = found
      ? ok(await o("PATCH", `/finance/fee-items/${found.id}`, { name, billing, appliesTo: "TODOS", chargedAt }), `rubrica ${name}`).id ?? found.id
      : ok(await o("POST", "/finance/fee-items", { name, billing, appliesTo: "TODOS", chargedAt }), `rubrica ${name}`).id;
  }
  assert.equal((await o("POST", "/finance/fee-items", { name: "Propina", billing: "MENSAL" })).status, 409, "a mesma rubrica duas vezes não");
  ok(
    await o("PUT", `/finance/years/${setup.yearId}/pricing`, {
      items: [
        { classId: setup.classId, feeItemId: items["Inscrição"], amount: 5_000 },
        { classId: setup.classId, feeItemId: items["Matrícula"], amount: 10_000 },
        { classId: setup.classId, feeItemId: items.Propina, amount: 20_000 },
      ],
    }),
    "preços da classe",
  );
  assert.equal((await o("PUT", `/finance/years/${setup.yearId}/pricing`, { items: [{ classId: setup.classId, feeItemId: items.Propina, amount: -1 }] })).status, 400, "valor negativo recusado");
  const months = setup.months;
  ok(await o("PUT", `/finance/years/${setup.yearId}/fee-plan`, { months, dueDay: 10, lateFee: { kind: "PERCENT", value: 10 } }), "calendário das propinas");
  const pricing = ok(await o("GET", `/finance/years/${setup.yearId}/pricing`), "preçário do ano");
  assert.ok(JSON.stringify(pricing).includes("20000"), "o preço da propina aparece no preçário");
  // a secretaria sem ser direção não mexe no preçário
  assert.equal((await as(secretaria)("PUT", `/finance/years/${setup.yearId}/fee-plan`, { months, dueDay: 5, lateFee: { kind: "NONE", value: 0 } })).status, 403);

  // os pagamentos por transferência: a conta do colégio e as regras
  bank = ok(await as(finance)("POST", "/finance/payments/accounts", { bankName: "Banco Teste", holder: "Colégio A", iban: angolanIban("004000001234567810172"), active: true }), "conta bancária").id;
  ok(await as(finance)("PUT", "/finance/payments/settings", { transferEnabled: true, requireApplication: true, requireEnrollment: true, monthlyFrom: setup.months[0], validationHours: 48 }), "ligar os pagamentos");
});

test("inscrição com taxa: sem a taxa paga e validada, não se aprova; validada, a cobrança fica paga", async () => {
  family = await familyAccount(api, A, mail, "pagador@familia.ao", "Paulo Pagador Teste");
  applicationId = (await submitApplication(api, A, family, setup)).applicationId;
  const due = await familyCharges();
  const fee = due.find((c) => c.kind === "INSCRICAO");
  assert.ok(fee, `a taxa de inscrição aparece à família: ${JSON.stringify(due)}`);
  assert.equal(fee.amount, 5_000);

  const s = as(secretaria);
  await s("POST", `/admissions/applications/${applicationId}/review`, {});
  const blocked = await s("POST", `/admissions/applications/${applicationId}/approve`, {});
  assert.equal(blocked.status, 409, `aprovar sem a taxa paga: ${JSON.stringify(blocked.body)}`);
  assert.equal(blocked.body.code, "PAYMENT_PENDING");

  const pay = await familyPays([fee.id]);
  assert.equal(await chargeStatus(fee.id), "OPEN", "em validação a cobrança continua por pagar");
  assert.equal((await s("POST", `/admissions/applications/${applicationId}/approve`, {})).status, 409, "em validação ainda não se aprova");
  // quem só vê as finanças não valida
  const viewer = await api.signIn(A, { role: "SECRETARIA", permissions: ["finance.access", "finance.payments.view"] });
  assert.equal((await as(viewer)("POST", `/finance/payments/${pay.id}/validate`)).status, 403);
  ok(await as(finance)("POST", `/finance/payments/${pay.id}/validate`), "validar o pagamento");
  assert.equal(await chargeStatus(fee.id), "PAID");
  const detail = ok(await as(finance)("GET", `/finance/payments/${pay.id}`), "o pagamento validado");
  assert.match(detail.number, /^PAG-\d{6}$/, "o comprovativo interno tem número PAG-");
  // o email segue depois da resposta: com a suite toda a correr, pode demorar um pouco
  const told = () => mail.sent.some((m) => m.includes("pagador@familia.ao") && /validad|confirmad/i.test(m));
  for (let i = 0; i < 40 && !told(); i++) await new Promise((r) => setTimeout(r, 150));
  assert.ok(told(), "a família é avisada");
  ok(await s("POST", `/admissions/applications/${applicationId}/approve`, {}), "aprovar com a taxa paga");
});

test("matrícula com taxa e propinas: depois de matriculado, o aluno tem as propinas do calendário, com o prazo do dia limite", async () => {
  const due = await familyCharges();
  const fee = due.find((c) => c.kind === "MATRICULA" && c.status === "OPEN");
  assert.ok(fee, `a taxa de matrícula aparece: ${JSON.stringify(due)}`);
  const s = as(secretaria);
  const blocked = await s("POST", `/admissions/applications/${applicationId}/enroll`, { groupId: setup.groupId });
  assert.ok(blocked.status === 409, `matricular sem a taxa paga: ${blocked.status} ${JSON.stringify(blocked.body)}`);
  const pay = await familyPays([fee.id]);
  ok(await as(finance)("POST", `/finance/payments/${pay.id}/validate`), "validar a matrícula");
  ok(await s("POST", `/admissions/applications/${applicationId}/enroll`, { groupId: setup.groupId }), "matricular");

  const after = await familyCharges();
  const fees = after.filter((c) => c.kind === "PROPINA");
  // matriculado este mês: as propinas deste mês até ao fim do ano letivo
  const thisMonth = luandaToday().slice(0, 7);
  const expected = setup.months.filter((m) => m >= thisMonth);
  assert.equal(fees.length, expected.length, `propinas: ${fees.map((c) => c.label).join(", ")}`);
  assert.ok(fees.every((c) => c.amount === 20_000));
  const { rows } = await A.db.client.query("SELECT label, due_on::text AS due FROM charges WHERE kind = 'PROPINA' ORDER BY due_on");
  assert.equal(rows[0].due, `${thisMonth}-10`, "o prazo vem do dia limite do calendário");
});

test("dívidas, isenção com motivo, pagamento ao balcão e relatórios", async () => {
  const f = as(finance);
  const open = ok(await f("GET", "/finance/payments/charges?estado=OPEN"), "cobranças por pagar");
  const list = (open.items ?? open.charges ?? open) as { id: string; kind: string; amount: number }[];
  const fees = list.filter((c) => c.kind === "PROPINA");
  assert.ok(fees.length >= 3, `as propinas estão nas dívidas: ${JSON.stringify(open).slice(0, 300)}`);

  // isenção (o "desconto" total de uma propina): só com motivo; pode retirar-se
  const [first, second, third] = fees;
  assert.equal((await f("POST", `/finance/payments/charges/${first.id}/waive`, { reason: "" })).status, 422);
  ok(await f("POST", `/finance/payments/charges/${first.id}/waive`, { reason: "Bolsa de mérito (dezembro)" }), "isentar");
  assert.equal(await chargeStatus(first.id), "WAIVED");
  ok(await f("POST", `/finance/payments/charges/${first.id}/reopen`, { reason: "A bolsa começa em janeiro" }), "retirar a isenção");
  assert.equal(await chargeStatus(first.id), "OPEN");
  ok(await f("POST", `/finance/payments/charges/${third.id}/waive`, { reason: "Bolsa de mérito" }), "isentar outra");

  // pagamento entregue em mão (registado pelas Finanças), validado
  const form = new FormData();
  form.set("chargeIds", second.id);
  form.set("bankAccountId", bank);
  form.set("method", "DEPOSITO");
  form.set("transactionNumber", `DEP-${randomUUID().slice(0, 6)}`);
  form.set("paidOn", luandaToday());
  form.set("file", proofPdf(randomUUID()), "talao.pdf");
  const reg = await api.call("POST", "/finance/payments", { school: A, token: finance.token, form });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  // o mesmo n.º de transação na mesma conta não entra duas vezes
  const again = await api.call("POST", "/finance/payments", { school: A, token: finance.token, form });
  assert.ok(again.status >= 400, `transação repetida: ${again.status}`);
  ok(await f("POST", `/finance/payments/${reg.body.id}/validate`), "validar o pagamento ao balcão");
  assert.equal(await chargeStatus(second.id), "PAID");

  // relatórios: receitas (o que entrou), dívidas (o que falta) e isenções
  const overview = ok(await f("GET", `/finance/reports/overview?ano=${setup.yearId}`), "painel das finanças");
  assert.ok(JSON.stringify(overview).length > 50);
  const period = `de=${addDays(luandaToday(), -31)}&ate=${addDays(luandaToday(), 1)}`;
  const income = ok(await f("GET", `/finance/reports/RECEITAS?ano=${setup.yearId}&${period}`), "receitas");
  assert.ok(JSON.stringify(income).includes("35000") || JSON.stringify(income).includes("35 000"), `receitas: 5000 + 10000 + 20000: ${JSON.stringify(income).slice(0, 400)}`);
  const debts = ok(await f("GET", `/finance/reports/DIVIDAS?ano=${setup.yearId}`), "dívidas");
  assert.ok(JSON.stringify(debts).includes("Ana Teste Operação"), "o aluno aparece nas dívidas");
  const waived = ok(await f("GET", `/finance/reports/ISENCOES?ano=${setup.yearId}&${period}`), "isenções");
  assert.ok(JSON.stringify(waived).includes("Bolsa de mérito"), "a isenção aparece com o motivo");
  // relatórios só com a permissão
  assert.equal((await as(secretaria)("GET", `/finance/reports/DIVIDAS?ano=${setup.yearId}`)).status, 403);
});

test("bloqueio fiscal: a emissão de documentos fiscais está indisponível para todos, também para o responsável", async () => {
  const e = ok(await as(owner)("GET", "/finance/fiscal/emission"), "estado da emissão fiscal");
  assert.equal(e.available, false);
  for (const url of ["/finance/fiscal/documents", "/finance/fiscal/series", "/finance/fiscal/agt"]) {
    const r = await as(owner)("POST", url, {});
    assert.equal(r.status, 503, `${url}: ${r.status}`);
    assert.equal(r.body.code, "FISCAL_EMISSION_UNAVAILABLE");
  }
});
