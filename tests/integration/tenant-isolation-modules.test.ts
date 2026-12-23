import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { SchoolApiHarness, type TestSchool, type TestUser } from "../support/school-api";

/**
 * L3 · ISOLAMENTO ENTRE COLÉGIOS, módulo a módulo, no school-api verdadeiro (duas BDs de colégio locais).
 *  1. Um token (equipa ou suporte) só vale no colégio que o emitiu — em todas as áreas.
 *  2. Com um token válido do colégio B, os identificadores do colégio A não existem (alunos, funcionários,
 *     pedidos de documentos, ficheiros, pagamentos, cartões).
 *  3. Dentro do colégio, as permissões e os perfis restritos (professor) são respeitados.
 * Também cobre o que entrou com a L3: corrigir na origem, documentos de um pagamento e pesquisa de cartões.
 */
let api: SchoolApiHarness;
let A: TestSchool;
let B: TestSchool;
let ownerA: TestUser;
let ownerB: TestUser;
const ids = { year: randomUUID(), cls: randomUUID(), group: randomUUID(), student: randomUUID(), employee: randomUUID(), bank: randomUUID() };
let typeId: string;
let cardTypeId: string;
let requestId: string;
let cardRequestId: string;
let paymentId: string;

/** O ano letivo, uma turma, um aluno matriculado e um funcionário — num colégio. */
async function seed(s: TestSchool, owner: TestUser) {
  const c = s.db.client;
  await c.query("INSERT INTO academic_years (id, name, starts_on, ends_on, status, created_at, updated_at) VALUES ($1, '2026/2027', '2026-09-01', '2027-07-31', 'ACTIVE', now(), now())", [ids.year]);
  await c.query("INSERT INTO school_classes (id, academic_year_id, grade, created_at) VALUES ($1, $2, 8, now())", [ids.cls, ids.year]);
  await c.query("INSERT INTO class_groups (id, academic_year_id, class_id, name, shift, created_at, updated_at) VALUES ($1, $2, $3, '8.ª A', 'MANHA', now(), now())", [ids.group, ids.year, ids.cls]);
  await c.query(`INSERT INTO students (id, number, full_name, birth_date, status, data, created_at, updated_at) VALUES ($1, 42, 'Ana Exemplo da Silva', '2012-03-10', 'ENROLLED', '{"idNumber":"004512345LA041"}', now(), now())`, [ids.student]);
  await c.query(
    "INSERT INTO enrollments (id, number, student_id, academic_year_id, class_id, group_id, shift, status, by_kind, enrolled_at, created_at, updated_at) VALUES ($1, 'MAT-0001', $2, $3, $4, $5, 'MANHA', 'ACTIVE', 'STAFF', now(), now(), now())",
    [randomUUID(), ids.student, ids.year, ids.cls, ids.group],
  );
  // o formulário do RH publicado como na aplicação (o cadastro do funcionário fica preso a essa versão)
  const pub = await api.call("POST", "/hr/settings/publish", { school: s, token: owner.token });
  assert.ok(pub.status < 300, `publicar o formulário do RH: ${pub.status} ${JSON.stringify(pub.body)}`);
  const form = (await c.query("SELECT id FROM hr_form_versions ORDER BY number DESC LIMIT 1")).rows[0].id as string;
  await c.query("INSERT INTO employees (id, number, form_version_id, status, full_name, job_title, created_at, updated_at) VALUES ($1, 7, $2, 'ACTIVE', 'João Exemplo', 'Professor', now(), now())", [ids.employee, form]);
}

before(async () => {
  api = await SchoolApiHarness.start();
  [A, B] = api.schools;
  [ownerA, ownerB] = await Promise.all([api.signIn(A, { owner: true }), api.signIn(B, { owner: true })]);
  // os MESMOS identificadores nos dois colégios não podem misturar-se: só o colégio A tem dados
  await seed(A, ownerA);
  const c = A.db.client;
  await c.query("INSERT INTO payment_settings (id, transfer_enabled, active_since, updated_at) VALUES (1, true, now(), now()) ON CONFLICT (id) DO UPDATE SET transfer_enabled = true, active_since = now()");
  await c.query("INSERT INTO bank_accounts (id, bank_name, holder, iban, created_at, updated_at) VALUES ($1, 'Banco Teste', 'Colégio', 'AO-TESTE', now(), now())", [ids.bank]);

  const call = (method: string, url: string, body?: unknown) => api.call(method, url, { school: A, token: ownerA.token, body });
  const type = await call("POST", "/documents/types", {
    audience: "STUDENT", department: "SECRETARIA", category: "Declarações", name: "Declaração de frequência", method: "AUTO", pickup: true, download: false,
    slaDays: 3, requiresApproval: false, active: true,
    fields: [{ key: "finalidade", label: "Finalidade", kind: "TEXT", required: true }, { key: "destino", label: "Entidade", kind: "TEXT", required: false }],
  });
  assert.equal(type.status, 201, JSON.stringify(type.body));
  typeId = type.body.id;
  const tpl = await call("PUT", `/documents/types/${typeId}/template`, {
    title: "Declaração", body: "Declara-se que {{student_name}}, n.º {{student_number}}, frequenta a {{class_name}}, turma {{group_name}}. Para {{campo.finalidade}}.", signerName: null, signerRole: null, showLogo: false,
  });
  assert.equal(tpl.status, 200, JSON.stringify(tpl.body));
  const req = await call("POST", "/documents/requests", { typeId, studentId: ids.student, answers: { finalidade: "bolsa de estudo" } });
  assert.equal(req.status, 201, JSON.stringify(req.body));
  requestId = req.body.id;

  // o cartão de estudante com taxa: a cobrança paga-se com um pagamento
  const card = await call("POST", "/documents/types", {
    audience: "STUDENT", department: "SECRETARIA", category: "Cartões de estudante", name: "Cartão de estudante", method: "AUTO", pickup: true, download: false,
    fee: 2500, feePolicy: "BEFORE", slaDays: 5, requiresApproval: false, active: true, fields: [],
  });
  assert.equal(card.status, 201, JSON.stringify(card.body));
  cardTypeId = card.body.id;
  const creq = await call("POST", "/documents/requests", { typeId: cardTypeId, studentId: ids.student });
  assert.equal(creq.status, 201, JSON.stringify(creq.body));
  cardRequestId = creq.body.id;
  const { rows } = await c.query("SELECT charge_id FROM document_requests WHERE id = $1", [cardRequestId]);
  const form = new FormData();
  form.set("chargeIds", rows[0].charge_id);
  form.set("bankAccountId", ids.bank);
  form.set("method", "TRANSFERENCIA");
  form.set("transactionNumber", `TX-${randomUUID().slice(0, 8)}`);
  form.set("paidOn", "2026-12-01");
  form.set("file", new Blob([`%PDF-1.4\n%${randomUUID()}\n%%EOF\n`], { type: "application/pdf" }), "comprovativo.pdf");
  const pay = await api.call("POST", "/finance/payments", { school: A, token: ownerA.token, form });
  assert.equal(pay.status, 201, JSON.stringify(pay.body));
  paymentId = pay.body.id;
});
after(() => api?.stop());

// ================================================================ 1. o token só vale no seu colégio

/** Uma rota de leitura de cada área (equipa). */
const AREAS = [
  "/admissions/students",
  "/admissions/settings",
  "/hr/employees",
  "/hr/settings",
  "/exams",
  "/documents/types",
  "/documents/requests",
  "/documents/cards",
  "/communication/conversations",
  "/communication/announcements",
  "/finance/payments",
  "/finance/payments/settings",
  "/finance/expenses",
  "/finance/fiscal/emission",
  "/users",
  "/notifications",
];

test("todas as áreas: o token do colégio A funciona em A e é recusado (401) em B", async () => {
  for (const url of AREAS) {
    const home = await api.call("GET", url, { school: A, token: ownerA.token });
    assert.notEqual(home.status, 401, `${url} em A: ${JSON.stringify(home.body)}`);
    assert.notEqual(home.status, 404, `${url} tem de existir`);
    const away = await api.call("GET", url, { school: B, token: ownerA.token });
    assert.equal(away.status, 401, `${url} em B com o token de A deu ${away.status}`);
  }
});

test("a sessão de suporte aberta para o colégio A não entra no colégio B", async () => {
  const token = await api.supportSession(A, "READ");
  assert.ok(token, "o suporte abre sessão em A");
  assert.notEqual((await api.call("GET", "/admissions/students", { school: A, token })).status, 401);
  assert.equal((await api.call("GET", "/admissions/students", { school: B, token })).status, 401);
});

test("um token sem colégio (cabeçalho X-Tenant de outro colégio) não muda de colégio a meio", async () => {
  // o mesmo pedido, ora para A ora para B: só A responde com os dados de A
  const r = await api.call("GET", `/admissions/students/${ids.student}`, { school: A, token: ownerA.token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await api.call("GET", `/admissions/students/${ids.student}`, { school: B, token: ownerA.token })).status, 401);
});

// ================================================================ 2. os dados de A não existem em B

test("alunos e funcionários: os identificadores de A não existem em B", async () => {
  assert.equal((await api.call("GET", `/admissions/students/${ids.student}`, { school: B, token: ownerB.token })).status, 404);
  assert.equal((await api.call("GET", `/hr/employees/${ids.employee}`, { school: A, token: ownerA.token })).status, 200);
  assert.equal((await api.call("GET", `/hr/employees/${ids.employee}`, { school: B, token: ownerB.token })).status, 404);
  const list = await api.call("GET", "/admissions/students?q=Ana", { school: B, token: ownerB.token });
  assert.equal(list.status, 200);
  assert.ok(!JSON.stringify(list.body).includes(ids.student), "a pesquisa em B não devolve o aluno de A");
});

test("documentos: o pedido de A, o seu ficheiro, a correção e a pré-visualização não existem em B", async () => {
  for (const [method, url, body] of [
    ["GET", `/documents/requests/${requestId}`],
    ["GET", `/documents/requests/${requestId}/sources`],
    ["GET", `/documents/requests/${requestId}/file`],
    ["GET", `/documents/requests/${requestId}/preview`],
    ["PUT", `/documents/requests/${requestId}/answers`, { revision: 1, answers: { finalidade: "outra" }, reason: "tentativa de outro colégio" }],
    ["POST", `/documents/requests/${requestId}/notes`, { note: "nota de outro colégio", internal: true }],
  ] as const) {
    const r = await api.call(method, url, { school: B, token: ownerB.token, body });
    assert.equal(r.status, 404, `${method} ${url} em B deu ${r.status}: ${JSON.stringify(r.body)}`);
  }
  const { rows } = await A.db.client.query("SELECT answers->>'finalidade' AS f FROM document_requests WHERE id = $1", [requestId]);
  assert.equal(rows[0].f, "bolsa de estudo", "nada mudou em A");
});

test("pagamentos: o pagamento de A não existe em B, nem os documentos que pagou", async () => {
  assert.equal((await api.call("GET", `/finance/payments/${paymentId}`, { school: A, token: ownerA.token })).status, 200);
  assert.equal((await api.call("GET", `/finance/payments/${paymentId}`, { school: B, token: ownerB.token })).status, 404);
  assert.equal((await api.call("GET", `/finance/payments/${paymentId}/proof`, { school: B, token: ownerB.token })).status, 404);
  const r = await api.call("GET", `/documents/payments/${paymentId}/requests`, { school: B, token: ownerB.token });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.items, []);
});

test("cartões: a pesquisa e o histórico do aluno de A não aparecem em B", async () => {
  // B passa a ter os MESMOS identificadores (ano, turma, aluno) que A, com outro nome: cada colégio só lê a sua BD
  await seed(B, ownerB);
  const inA = await api.call("GET", "/documents/cards/students?q=Ana", { school: A, token: ownerA.token });
  assert.equal(inA.status, 200, JSON.stringify(inA.body));
  assert.equal(inA.body.items.length, 1);
  await B.db.client.query("UPDATE students SET full_name = 'Bruno do Colégio B' WHERE id = $1", [ids.student]);
  const inB = await api.call("GET", "/documents/cards/students?q=Ana", { school: B, token: ownerB.token });
  assert.equal(inB.status, 200);
  assert.deepEqual(inB.body.items, []);
  const bruno = await api.call("GET", "/documents/cards/students?q=Bruno", { school: B, token: ownerB.token });
  assert.equal(bruno.body.items[0]?.name, "Bruno do Colégio B");
  const againA = await api.call("GET", "/documents/cards/students?q=Bruno", { school: A, token: ownerA.token });
  assert.deepEqual(againA.body.items, []);
});

// ================================================================ 3. permissões dentro do colégio

test("o professor não entra nos documentos, nas finanças nem nos funcionários", async () => {
  const prof = await api.signIn(A, { role: "PROFESSOR", permissions: ["documents.access", "documents.requests.view", "finance.access", "finance.payments.view"] });
  for (const url of ["/documents/requests", `/documents/requests/${requestId}/sources`, "/documents/cards", "/finance/payments", "/hr/employees"]) {
    const r = await api.call("GET", url, { school: A, token: prof.token });
    assert.equal(r.status, 403, `${url} para o professor deu ${r.status}`);
  }
});

test("sem a permissão certa: ver não chega para corrigir; sem a dos cartões não se pesquisa", async () => {
  const viewer = await api.signIn(A, { role: "SECRETARIA", permissions: ["documents.access", "documents.requests.view"] });
  const src = await api.call("GET", `/documents/requests/${requestId}/sources`, { school: A, token: viewer.token });
  assert.equal(src.status, 200, JSON.stringify(src.body));
  assert.equal(src.body.canCorrect, false);
  const put = await api.call("PUT", `/documents/requests/${requestId}/answers`, { school: A, token: viewer.token, body: { revision: src.body.revision, answers: { finalidade: "outra" }, reason: "sem permissão" } });
  assert.equal(put.status, 403, JSON.stringify(put.body));
  assert.equal((await api.call("GET", "/documents/cards/students?q=Ana", { school: A, token: viewer.token })).status, 403);
  // quem só vê as finanças não vê os pedidos de documentos do pagamento (lista vazia, sem erro)
  const finance = await api.signIn(A, { role: "SECRETARIA", permissions: ["finance.access", "finance.payments.view"] });
  const docs = await api.call("GET", `/documents/payments/${paymentId}/requests`, { school: A, token: finance.token });
  assert.ok(docs.status === 200 || docs.status === 403, `deu ${docs.status}`);
  if (docs.status === 200) assert.deepEqual(docs.body.items, []);
});

// ================================================================ o que entrou com a L3

test("corrigir na origem: cada dado diz de onde vem; os campos do pedido corrigem-se com motivo e ficam no histórico", async () => {
  const src = await api.call("GET", `/documents/requests/${requestId}/sources`, { school: A, token: ownerA.token });
  assert.equal(src.status, 200, JSON.stringify(src.body));
  const by = Object.fromEntries(src.body.items.map((i: { key: string; source: string; value: string | null }) => [i.key, i]));
  assert.equal(by.student_name.source, "STUDENT");
  assert.equal(by.student_name.value, "Ana Exemplo da Silva");
  assert.equal(by.group_name.source, "ENROLLMENT");
  assert.equal(by.group_name.value, "8.ª A");
  assert.equal(by["campo.finalidade"].source, "REQUEST");
  assert.equal(by["campo.finalidade"].fieldKey, "finalidade");
  assert.deepEqual(src.body.missing, []);
  assert.equal(src.body.canCorrect, true);

  const put = (body: unknown) => api.call("PUT", `/documents/requests/${requestId}/answers`, { school: A, token: ownerA.token, body });
  assert.equal((await put({ revision: src.body.revision, answers: { finalidade: "transferência" }, reason: "" })).status, 422, "motivo obrigatório");
  assert.equal((await put({ revision: src.body.revision, answers: { finalidade: "" }, reason: "apagar" })).status, 422, "um campo obrigatório não fica vazio");
  assert.equal((await put({ revision: src.body.revision, answers: { finalidade: "bolsa de estudo" }, reason: "igual" })).status, 422, "sem mudanças");
  const ok = await put({ revision: src.body.revision, answers: { finalidade: "transferência de escola" }, reason: "a família enganou-se na finalidade" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal((await put({ revision: src.body.revision, answers: { finalidade: "outra" }, reason: "revisão antiga" })).status, 409, "duas pessoas não se pisam");

  const { rows } = await A.db.client.query("SELECT answers->>'finalidade' AS f, revision FROM document_requests WHERE id = $1", [requestId]);
  assert.deepEqual(rows[0], { f: "transferência de escola", revision: src.body.revision + 1 });
  const ev = await A.db.client.query("SELECT note, internal FROM document_request_events WHERE request_id = $1 AND kind = 'NOTE' ORDER BY at DESC LIMIT 1", [requestId]);
  assert.equal(ev.rows[0].internal, true);
  assert.match(ev.rows[0].note, /Finalidade: “bolsa de estudo” → “transferência de escola”.*a família enganou-se/);
});

test("corrigir na origem: um dado em falta na ficha aparece em falta (não se inventa) e a correção é na ficha", async () => {
  await A.db.client.query("UPDATE enrollments SET group_id = NULL WHERE student_id = $1", [ids.student]);
  try {
    const src = await api.call("GET", `/documents/requests/${requestId}/sources`, { school: A, token: ownerA.token });
    assert.ok(src.body.missing.includes("Turma"), JSON.stringify(src.body.missing));
    const group = src.body.items.find((i: { key: string }) => i.key === "group_name");
    assert.equal(group.value, null);
    assert.equal(group.fieldKey, null, "a turma não se corrige no pedido");
  } finally {
    await A.db.client.query("UPDATE enrollments SET group_id = $2 WHERE student_id = $1", [ids.student, ids.group]);
  }
});

test("documentos de um pagamento: o pedido de cartão aparece, com o aluno e a turma, para seguir para a emissão", async () => {
  const r = await api.call("GET", `/documents/payments/${paymentId}/requests`, { school: A, token: ownerA.token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.items.length, 1);
  const d = r.body.items[0];
  assert.equal(d.id, cardRequestId);
  assert.equal(d.isCard, true);
  assert.equal(d.studentId, ids.student);
  assert.equal(d.groupId, ids.group);
  assert.equal(d.canProcess, true);
  assert.equal(d.canCards, true);
  // a secretaria passa o pedido à preparação: com a taxa por validar, fica à espera do pagamento
  const rev = (await A.db.client.query("SELECT revision FROM document_requests WHERE id = $1", [cardRequestId])).rows[0].revision as number;
  const moved = await api.call("POST", `/documents/requests/${cardRequestId}/process`, { school: A, token: ownerA.token, body: { revision: rev } });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.status, "AWAITING_PAYMENT");
  // validar o pagamento faz o pedido avançar para "Em processamento" (pronto a emitir)
  assert.equal((await api.call("POST", `/finance/payments/${paymentId}/validate`, { school: A, token: ownerA.token })).status, 200);
  const after = await api.call("GET", `/documents/payments/${paymentId}/requests`, { school: A, token: ownerA.token });
  assert.equal(after.body.items[0].status, "PROCESSING");
});

test("pesquisa de cartões: por nome, n.º de aluno (com ou sem zeros), BI; menos de 2 letras é recusado", async () => {
  const q = async (text: string) => (await api.call("GET", `/documents/cards/students?q=${encodeURIComponent(text)}`, { school: A, token: ownerA.token })).body;
  assert.equal((await q("exemplo da")).items[0]?.id, ids.student);
  assert.equal((await q("42")).items[0]?.id, ids.student);
  assert.equal((await q("00042")).items[0]?.id, ids.student);
  assert.equal((await q("004512345")).items[0]?.id, ids.student);
  const hit = (await q("Ana")).items[0];
  assert.equal(hit.groupId, ids.group);
  assert.equal(hit.card, null);
  assert.deepEqual((await q("ninguém")).items, []);
  assert.equal((await api.call("GET", "/documents/cards/students?q=a", { school: A, token: ownerA.token })).status, 422);
  // caracteres especiais não viram curingas
  assert.deepEqual((await q("%%")).items, []);
});
