import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { captureMail } from "../support/mail-capture";
import { approveAndEnroll, familyAccount, PNG, SECRETARIA, type SchoolSetup, setupSchool, submitApplication } from "../support/ops";
import { type Reply, SchoolApiHarness, type TestSchool, type TestUser } from "../support/school-api";

/**
 * L4 · OPERAÇÃO — recursos humanos e comunicação (BD local de teste): cadastro de um funcionário pelo RH
 * (preencher, submeter, aprovar, ativar o vínculo, dar acesso ao portal) e a comunicação com as famílias
 * (aviso publicado para os encarregados, mensagem da escola à família e resposta), com as permissões.
 */
let api: SchoolApiHarness;
let A: TestSchool;
let owner: TestUser;
let setup: SchoolSetup;
let mail: ReturnType<typeof captureMail>;
let family: string;
let employeeId: string;

before(async () => {
  mail = captureMail();
  api = await SchoolApiHarness.start();
  [A] = api.schools;
  owner = await api.signIn(A, { owner: true });
  setup = await setupSchool(api, A, owner);
  // uma família com um educando matriculado (para a comunicação)
  family = await familyAccount(api, A, mail, "comunica@familia.ao", "Rosa Encarregada Teste");
  const sec = await api.signIn(A, { role: "SECRETARIA", permissions: SECRETARIA });
  const { applicationId } = await submitApplication(api, A, family, setup);
  await approveAndEnroll(api, A, sec, applicationId, setup.groupId);
});
after(async () => {
  mail?.restore();
  await api?.stop();
});
const as = (u: TestUser) => (m: string, url: string, body?: unknown) => api.call(m, url, { school: A, token: u.token, body });
const ok = (r: Reply, what: string) => {
  assert.ok([200, 201].includes(r.status), `${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 600)}`);
  return r.body;
};
const HR = ["hr.access", "hr.employees.view", "hr.employees.create", "hr.employees.edit", "hr.employees.approve", "hr.settings.manage"];

test("funcionário: o RH cria, preenche, submete, aprova, ativa o vínculo e dá acesso ao portal", async () => {
  const o = as(owner);
  // o tipo entra na versão publicada do formulário
  const type = ok(await o("POST", "/hr/settings/employee-types", { name: "Docente", systemRole: "PROFESSOR" }), "tipo de funcionário");
  ok(await o("POST", "/hr/settings/publish"), "publicar o formulário do RH");
  const hr = await api.signIn(A, { role: "RH", permissions: HR });
  const h = as(hr);
  const created = ok(await h("POST", "/hr/employees", { fullName: "Pedro Professor Teste", email: "pedro@colegio-a.ao", phone: "923111222", employeeTypeId: type.id }), "criar o cadastro");
  employeeId = created.id;
  assert.equal(created.status, "DRAFT");
  const personal: Record<string, unknown> = {
    fullName: "Pedro Professor Teste", gender: "Masculino", birthDate: "1988-04-12", nationality: "Angolana", birthplace: "Luanda", maritalStatus: "Casado(a)",
    idNumber: "007654321LA011", idIssuedOn: "2021-01-10", idExpiresOn: "2031-01-10", phone: "923111222", email: "pedro@colegio-a.ao",
    province: "Luanda", municipality: "Talatona", neighborhood: "Camama", address: "Rua do Professor, 5",
  };
  // os obrigatórios que o formulário publicado pede e o teste ainda não tem
  for (const f of created.form.personal as { key: string; type: string; required: boolean; options?: string[] }[]) {
    if (f.required && personal[f.key] === undefined && f.type !== "FILE") personal[f.key] = f.type === "SELECT" ? f.options?.[0] : f.type === "DATE" ? "2020-01-01" : "Valor de teste";
  }
  // a fotografia (o tipo confirma-se pelos bytes)
  const photo = new FormData();
  photo.set("slot", "PHOTO");
  photo.set("file", new Blob([PNG], { type: "image/png" }), "fotografia.png");
  ok(await api.call("POST", `/hr/employees/${employeeId}/documents`, { school: A, token: hr.token, form: photo }), "a fotografia do funcionário");
  let rev = (await h("GET", `/hr/employees/${employeeId}`)).body.employee.revision as number;
  const steps = ((await h("GET", `/hr/employees/${employeeId}`)).body.employee.steps ?? [{ key: "personal" }]) as { key: string }[];
  for (const s of steps) {
    const r = ok(await h("PUT", `/hr/employees/${employeeId}/steps/${s.key}`, { revision: rev, values: s.key === "personal" ? personal : {}, complete: true }), `passo ${s.key}`);
    assert.deepEqual(r.errors ?? {}, {}, `erros no passo ${s.key}: ${JSON.stringify(r.errors)}`);
    rev = r.revision ?? r.employee?.revision ?? rev + 1;
  }
  ok(await h("POST", `/hr/employees/${employeeId}/submit`, { revision: rev }), "submeter");
  // sem a permissão de aprovar, não aprova
  const clerk = await api.signIn(A, { role: "RH", permissions: ["hr.access", "hr.employees.view", "hr.employees.edit"] });
  assert.equal((await as(clerk)("POST", `/hr/employees/${employeeId}/approve`, { jobTitle: "Professor", department: "Ensino" })).status, 403);
  const approved = ok(await h("POST", `/hr/employees/${employeeId}/approve`, { jobTitle: "Professor", department: "Ensino" }), "aprovar");
  assert.ok(approved.number ?? approved.employee?.number, "aprovado: tem n.º de funcionário");
  // desligar exige justificação; ativar não
  assert.ok((await h("POST", `/hr/employees/${employeeId}/employment`, { status: "TERMINATED" })).status >= 400, "desligar sem justificação recusado");
  ok(await h("POST", `/hr/employees/${employeeId}/employment`, { status: "ACTIVE" }), "ativar o vínculo");
  const access = ok(await h("POST", `/hr/employees/${employeeId}/portal-access`), "dar acesso ao portal");
  void access;
  const { rows } = await A.db.client.query("SELECT e.status, u.role, u.email FROM employees e JOIN school_users u ON u.id = e.user_id WHERE e.id = $1", [employeeId]);
  assert.deepEqual(rows[0], { status: "ACTIVE", role: "PROFESSOR", email: "pedro@colegio-a.ao" }, "a conta do portal fica ligada, com o papel do tipo");
  assert.ok(mail.sent.some((m) => m.includes("pedro@colegio-a.ao")), "o convite para o portal seguiu por email");
  // o BI é único entre funcionários
  const dup = ok(await h("POST", "/hr/employees", { fullName: "Outra Pessoa", email: "outra@colegio-a.ao", phone: "923111333", employeeTypeId: type.id }), "outro cadastro");
  const r = ok(await h("PUT", `/hr/employees/${dup.id}/steps/personal`, { revision: dup.revision, values: { ...personal, email: "outra@colegio-a.ao", fullName: "Outra Pessoa" }, complete: true }), "o mesmo BI");
  assert.ok(r.errors?.idNumber, `o BI de outro funcionário não se repete: ${JSON.stringify(r.errors)}`);
});

test("comunicação: aviso para os encarregados chega à família, que confirma a leitura", async () => {
  const o = as(owner);
  const opts = ok(await o("GET", "/communication/announcements/manage/options"), "opções dos avisos");
  const categoryId = (opts.categories?.[0]?.id ?? opts.categories?.[0]?.value) as string;
  assert.ok(categoryId, `há categorias: ${JSON.stringify(opts).slice(0, 300)}`);
  const ann = ok(
    await o("POST", "/communication/announcements/manage", { title: "Reunião de encarregados", body: "Sábado às 9h no salão do colégio.", categoryId, priority: "HIGH", requiresAck: true, targets: [{ kind: "GUARDIANS" }], action: "PUBLISH" }),
    "publicar o aviso",
  );
  const mine = ok(await api.call("GET", "/family/announcements", { school: A, token: family }), "os avisos da família");
  const seen = JSON.stringify(mine);
  assert.ok(seen.includes("Reunião de encarregados"), "o aviso chega ao encarregado");
  const ack = await api.call("POST", `/family/announcements/${ann.id}/ack`, { school: A, token: family, body: {} });
  assert.ok([200, 201].includes(ack.status), `confirmar a leitura: ${ack.status} ${JSON.stringify(ack.body)}`);
  const manage = ok(await o("GET", `/communication/announcements/manage/${ann.id}`), "o aviso visto por quem o gere");
  assert.ok(JSON.stringify(manage).includes("Rosa Encarregada Teste"), "quem gere vê quem confirmou");
  // sem a permissão de publicar, não publica
  const teacher = await api.signIn(A, { role: "SECRETARIA", permissions: ["communication.access"] });
  const denied = await as(teacher)("POST", "/communication/announcements/manage", { title: "Sem permissão", body: "Texto do aviso que não deve sair.", categoryId, targets: [{ kind: "ALL" }], action: "PUBLISH" });
  assert.ok(denied.status === 403, `publicar sem permissão: ${denied.status} ${JSON.stringify(denied.body)}`);
});

test("comunicação: a escola escreve à família e a família responde; cada um só vê as suas conversas", async () => {
  const o = as(owner);
  const { rows } = await A.db.client.query("SELECT id FROM family_accounts WHERE email = 'comunica@familia.ao'");
  const conv = ok(await o("POST", "/communication/conversations", { with: { kind: "FAMILY", id: rows[0].id } }), "abrir a conversa com a família");
  ok(await o("POST", `/communication/conversations/${conv.id}/messages`, { body: "Bom dia, a Ana esteve muito bem no teste." }), "a escola escreve");
  const famList = ok(await api.call("GET", "/family/messages/conversations", { school: A, token: family }), "as conversas da família");
  assert.ok(JSON.stringify(famList).includes(conv.id), "a família vê a conversa");
  ok(await api.call("POST", `/family/messages/conversations/${conv.id}/messages`, { school: A, token: family, body: { body: "Obrigada pela informação!" } }), "a família responde");
  const msgs = ok(await o("GET", `/communication/conversations/${conv.id}/messages`), "as mensagens");
  assert.ok(JSON.stringify(msgs).includes("Obrigada pela informação!"), "a resposta chega à escola");
  // outra pessoa da equipa (que não é membro) não abre a conversa
  const other = await api.signIn(A, { role: "SECRETARIA", permissions: ["communication.access"] });
  const peek = await as(other)("GET", `/communication/conversations/${conv.id}/messages`);
  assert.ok(peek.status === 403 || peek.status === 404, `quem não é membro não lê: ${peek.status}`);
  // outra família também não
  const stranger = await familyAccount(api, A, mail, "estranha@familia.ao", "Estranha Teste");
  const s = await api.call("GET", `/family/messages/conversations/${conv.id}/messages`, { school: A, token: stranger });
  assert.ok(s.status === 403 || s.status === 404, `outra família não lê: ${s.status}`);
});
