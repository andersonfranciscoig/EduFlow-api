import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { captureMail } from "../support/mail-capture";
import { PlatformApiHarness } from "../support/platform-api";

/**
 * L4 · OPERAÇÃO — criar um colégio de ponta a ponta no platform-api verdadeiro (BD local de teste):
 * email confirmado → registo → validação pela equipa → comprovativo → confirmação → colégio ativo e
 * a BD do colégio pedida ao provisioner. Também o que não pode acontecer pelo caminho.
 */
let api: PlatformApiHarness;
let mail: ReturnType<typeof captureMail>;
before(async () => {
  mail = captureMail();
  api = await PlatformApiHarness.start();
});
after(async () => {
  mail?.restore();
  await api?.stop();
});

/** Um IBAN angolano com os dígitos de controlo certos (mod 97). */
function iban(bban: string) {
  // AO → A=10, O=24; os dígitos de controlo calculam-se com "00" no fim
  const check = String(98n - (BigInt(`${bban}102400`) % 97n)).padStart(2, "0");
  return `AO${check}${bban}`;
}
const EMAIL = "direcao@colegio-operacao.ao";
const school = { name: "Colégio Operação", nif: "5417000001", phone: "923 456 789", province: "Luanda", municipality: "Talatona", address: "Rua da Operação, 10" };

test("criar um colégio: do registo ao colégio ativo, com a BD pedida ao provisioner", async () => {
  const admin = await api.signIn("ADMIN");
  // a equipa prepara o catálogo: um plano e a conta bancária para as transferências
  const plan = await api.call("POST", "/platform/billing/plans", { token: admin.token, body: { code: "BASE", name: "Base", monthlyPrice: 25_000, maxStudents: 300 } });
  assert.equal(plan.status, 201, JSON.stringify(plan.body));
  const bank = await api.call("POST", "/platform/billing/bank-accounts", { token: admin.token, body: { bankName: "Banco Teste", holder: "EKANDA CODE, LDA", iban: iban("004000001234567810172") } });
  assert.equal(bank.status, 201, JSON.stringify(bank.body));
  const plans = await api.call("GET", "/public/billing/plans");
  assert.ok(JSON.stringify(plans.body).includes(plan.body.id), "o plano aparece no catálogo público");

  // 1. o email corporativo confirma-se com um código
  assert.equal((await api.call("POST", "/public/schools/check-email", { body: { email: EMAIL } })).status, 200);
  assert.equal((await api.call("POST", "/public/schools/email-code", { body: { email: EMAIL } })).status, 200);
  const code = mail.codeFor(EMAIL);
  assert.ok(code, "o código foi enviado por email");
  assert.equal((await api.call("POST", "/public/schools/email-code/verify", { body: { email: EMAIL, code: code === "000000" ? "111111" : "000000" } })).status >= 400, true, "código errado recusado");
  const proof = await api.call("POST", "/public/schools/email-code/verify", { body: { email: EMAIL, code } });
  assert.equal(proof.status, 200, JSON.stringify(proof.body));

  // 2. registo do colégio e do pedido de subscrição
  const body = { owner: { name: "Maria Responsável", email: EMAIL, password: "Senha-Muito-Segura-2027", emailProof: proof.body.emailProof }, school, subscription: { planId: plan.body.id, cycle: { kind: "ANNUAL" } } };
  const reg = await api.call("POST", "/public/schools/register", { body });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const ownerToken = reg.body.accessToken ?? reg.body.token;
  assert.ok(ownerToken, `o registo devolve a sessão do responsável: ${Object.keys(reg.body)}`);
  assert.equal((await api.call("POST", "/public/schools/register", { body })).status >= 400, true, "a prova do email é de uso único");
  const taken = await api.call("POST", "/public/schools/check-nif", { body: { nif: school.nif } });
  assert.equal(taken.body.available ?? !taken.body.taken, false, `o NIF fica ocupado: ${JSON.stringify(taken.body)}`);

  let me = await api.call("GET", "/schools/me", { token: ownerToken });
  assert.equal(me.status, 200, JSON.stringify(me.body));
  assert.equal(me.body.status, "PENDING_REVIEW");
  const id = me.body.id as string;

  // 3. a equipa valida o pedido e escolhe a transferência
  const approve = await api.call("POST", `/platform/schools/${id}/approve`, { token: admin.token, body: { method: "TRANSFER", bankAccountId: bank.body.id, databaseServerId: null } });
  assert.equal(approve.status, 200, JSON.stringify(approve.body));
  me = await api.call("GET", "/schools/me", { token: ownerToken });
  assert.equal(me.body.status, "AWAITING_PAYMENT");

  // 4. o colégio envia o comprovativo; sem ficheiro é recusado
  const noFile = new FormData();
  noFile.set("transactionNumber", "TX-0001");
  assert.equal((await api.call("POST", "/schools/me/payment/proof", { token: ownerToken, form: noFile })).status, 400);
  const form = new FormData();
  form.set("transactionNumber", "TX-0001");
  form.set("kind", "TRANSFERENCIA");
  form.set("paidOn", "2026-12-20");
  form.set("bankAccountId", bank.body.id);
  // um ficheiro disfarçado (HTML com nome e tipo de PDF) é recusado: conta o conteúdo, não o que o browser diz
  form.set("proof", new Blob(["<html><script>alert(1)</script></html>"], { type: "application/pdf" }), "comprovativo.pdf");
  const disguised = await api.call("POST", "/schools/me/payment/proof", { token: ownerToken, form });
  assert.equal(disguised.body.code, "INVALID_PROOF", JSON.stringify(disguised.body));
  form.set("proof", new Blob(["%PDF-1.4\n%comprovativo\n%%EOF\n"], { type: "application/pdf" }), "comprovativo.pdf");
  const sent = await api.call("POST", "/schools/me/payment/proof", { token: ownerToken, form });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  me = await api.call("GET", "/schools/me", { token: ownerToken });
  assert.equal(me.body.status, "PAYMENT_UNDER_REVIEW");

  // 5. a equipa confirma no banco: o colégio fica ativo e a BD é pedida ao provisioner
  const confirm = await api.call("POST", `/platform/schools/${id}/payment/confirm`, { token: admin.token });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  me = await api.call("GET", "/schools/me", { token: ownerToken });
  assert.equal(me.body.status, "ACTIVE");
  assert.ok(me.body.subscriptionEndsAt, "a subscrição tem fim");
  const jobs = await api.db.client.query("SELECT status FROM tenant_provisioning_jobs WHERE school_id = $1", [id]);
  assert.equal(jobs.rows.length, 1, "um pedido de BD para o colégio");
  const { rows } = await api.db.client.query("SELECT type FROM school_activity WHERE school_id = $1 ORDER BY occurred_at", [id]);
  const types = rows.map((r) => r.type as string);
  for (const t of ["SCHOOL_REGISTERED", "SCHOOL_APPROVED", "PROOF_SUBMITTED", "PAYMENT_CONFIRMED", "SCHOOL_ACTIVATED"]) assert.ok(types.includes(t), `histórico tem ${t}: ${types}`);

  // o responsável entra com a senha do registo; senha errada recusada
  assert.equal((await api.call("POST", "/public/schools/sign-in", { body: { email: EMAIL, password: "errada-errada" } })).status, 401);
  const signIn = await api.call("POST", "/public/schools/sign-in", { body: { email: EMAIL, password: "Senha-Muito-Segura-2027" } });
  assert.equal(signIn.status, 200, JSON.stringify(signIn.body));
});

test("criar um colégio: o que é recusado (NIF repetido, email pessoal sem código, sem permissão)", async () => {
  const gestor = await api.signIn("GESTOR");
  const nif = await api.call("POST", "/public/schools/check-nif", { body: { nif: school.nif } });
  assert.equal(nif.body.available ?? !nif.body.taken, false, `NIF já registado: ${JSON.stringify(nif.body)}`);
  const reg = await api.call("POST", "/public/schools/register", {
    body: { owner: { name: "Outra Pessoa", email: "outra@colegio-operacao.ao", password: "Senha-Muito-Segura-2027", emailProof: "x".repeat(40) }, school: { ...school, nif: "5417000002" }, subscription: { planId: "00000000-0000-0000-0000-000000000000", cycle: { kind: "MONTHLY" } } },
  });
  assert.ok(reg.status >= 400, `prova do email inventada recusada (${reg.status})`);
  // sem sessão da equipa, as rotas de gestão estão fechadas
  assert.equal((await api.call("GET", "/platform/schools")).status, 401);
  const list = await api.call("GET", "/platform/schools", { token: gestor.token });
  assert.ok(list.status === 200 || list.status === 403, `o gestor vê ou é recusado conforme o papel (${list.status})`);
});
