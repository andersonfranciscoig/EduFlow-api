import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { captureMail } from "../support/mail-capture";
import { familyAccount, SECRETARIA, type SchoolSetup, setupSchool, submitApplication } from "../support/ops";
import { SchoolApiHarness, type TestSchool, type TestUser } from "../support/school-api";

/**
 * N1 · avisos à equipa que faltavam (inscrições recebidas, matrículas pela família, pedidos do RH) e o
 * filtro da caixa por categoria, tipo e "só por ler" (equipa e família). BD local de teste.
 */
let api: SchoolApiHarness;
let A: TestSchool;
let owner: TestUser;
let secretaria: TestUser;
let financas: TestUser;
let setup: SchoolSetup;
let mail: ReturnType<typeof captureMail>;
let family: string;
let applicationId: string;

before(async () => {
  mail = captureMail();
  api = await SchoolApiHarness.start();
  [A] = api.schools;
  owner = await api.signIn(A, { owner: true });
  secretaria = await api.signIn(A, { role: "SECRETARIA", permissions: SECRETARIA });
  financas = await api.signIn(A, { role: "SECRETARIA", permissions: ["finance.payments.view"] });
  setup = await setupSchool(api, A, owner);
  family = await familyAccount(api, A, mail, "maria@familia.ao", "Maria Encarregada Teste");
});
after(async () => {
  mail?.restore();
  await api?.stop();
});
const as = (u: TestUser) => (m: string, url: string, body?: unknown) => api.call(m, url, { school: A, token: u.token, body });
const inbox = async (u: TestUser, q = "") => {
  const r = await as(u)("GET", `/notifications${q}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body as { unread: number; filter: { category: string | null; kind: string | null; unread: boolean }; filters: { value: string; total: number; unread: number; kinds: { value: string }[] }[]; items: { id: string; kind: string; category: string; title: string; link: string; read: boolean }[] };
};
/** Os avisos que seguem depois da resposta (matrícula): espera um pouco por eles. */
const eventually = async <T>(get: () => Promise<T>, ok: (v: T) => boolean, what: string) => {
  for (let i = 0; i < 40; i++) {
    const v = await get();
    if (ok(v)) return v;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.fail(`não chegou: ${what}`);
};

test("inscrição submetida pela família: avisa quem analisa (e o responsável), não as Finanças", async () => {
  const sub = await submitApplication(api, A, family, setup);
  applicationId = sub.applicationId;
  for (const u of [secretaria, owner]) {
    const b = await inbox(u);
    const n = b.items.find((x) => x.kind === "APPLICATIONS");
    assert.ok(n, `a ${u === owner ? "direção" : "secretaria"} recebe o aviso: ${JSON.stringify(b.items)}`);
    assert.match(n.title, /^Nova inscrição: Ana Teste Operação 1$/);
    assert.equal(n.link, `/secretaria/inscricoes/${applicationId}`);
    assert.equal(n.category, "SECRETARIA");
  }
  assert.equal((await inbox(financas)).items.filter((x) => x.kind === "APPLICATIONS").length, 0, "sem permissão de análise, nada");

  // alterada pela família enquanto espera: novo aviso (com outra chave), nunca duplicado
  const f = (m: string, u: string, body?: unknown) => api.call(m, u, { school: A, token: family, body });
  const view = (await f("GET", `/family/applications/${applicationId}`)).body;
  const r = await f("POST", `/family/applications/${applicationId}/submit`, { version: view.version, acceptTerms: true, legitimacy: true });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const titles = (await inbox(secretaria)).items.filter((x) => x.kind === "APPLICATIONS").map((x) => x.title);
  assert.deepEqual(titles, ["Inscrição alterada pela família: Ana Teste Operação 1", "Nova inscrição: Ana Teste Operação 1"]);
});

test("matrícula confirmada pela família: avisa quem gere as matrículas", async () => {
  const cfg = (await as(owner)("GET", "/admissions/enrollment-config")).body;
  const put = await as(owner)("PUT", "/admissions/enrollment-config", { enrollmentMode: "FAMILY", numberPrefix: cfg.numberPrefix, numberWithYear: cfg.numberWithYear, numberDigits: cfg.numberDigits, holdDays: cfg.holdDays });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const s = as(secretaria);
  assert.equal((await s("POST", `/admissions/applications/${applicationId}/review`, {})).status, 201);
  assert.equal((await s("POST", `/admissions/applications/${applicationId}/approve`, {})).status, 201);
  const e = await api.call("POST", `/family/applications/${applicationId}/enroll`, { school: A, token: family });
  assert.equal(e.status, 201, JSON.stringify(e.body));
  const b = await eventually(() => inbox(secretaria), (x) => x.items.some((i) => i.kind === "ENROLLMENTS"), "aviso da matrícula");
  const n = b.items.find((i) => i.kind === "ENROLLMENTS")!;
  assert.match(n.title, /^Matrícula confirmada: Ana Teste Operação 1$/);
  assert.equal(n.link, `/secretaria/inscricoes/${applicationId}`);
  assert.equal((await inbox(financas)).items.filter((x) => x.kind === "ENROLLMENTS").length, 0);
});

test("pedido de cadastro pela página pública: avisa o RH na plataforma", async () => {
  const o = as(owner);
  const type = await o("POST", "/hr/settings/employee-types", { name: "Administrativo", systemRole: null });
  assert.ok([200, 201].includes(type.status), JSON.stringify(type.body));
  const pub = await o("POST", "/hr/settings/publish");
  assert.ok([200, 201].includes(pub.status), JSON.stringify(pub.body));
  const r = await api.call("POST", "/public/hr/registration", { school: A, body: { fullName: "Rui Candidato Teste", email: "rui@candidato.ao", password: "Senha-Rui-2027!", employeeTypeId: type.body.id, acceptTerms: true } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const n = (await inbox(owner)).items.find((x) => x.kind === "HR_REQUESTS");
  assert.ok(n, "o responsável recebe o pedido");
  assert.equal(n.title, "Pedido de cadastro: Rui Candidato Teste");
  assert.equal(n.link, "/rh/pedidos");
  assert.equal((await inbox(secretaria)).items.filter((x) => x.kind === "HR_REQUESTS").length, 0, "a secretaria não");
});

test("filtros da caixa: por categoria, por tipo e só as por ler (equipa)", async () => {
  const all = await inbox(owner);
  const cats = all.filters.map((c) => c.value);
  assert.ok(cats.includes("SECRETARIA") && cats.includes("RH"), JSON.stringify(all.filters));
  const sec = all.filters.find((c) => c.value === "SECRETARIA")!;
  assert.equal(sec.total, all.items.filter((i) => i.category === "SECRETARIA").length);

  const bySec = await inbox(owner, "?categoria=SECRETARIA");
  assert.ok(bySec.items.length > 0 && bySec.items.every((i) => i.category === "SECRETARIA"));
  assert.equal(bySec.filter.category, "SECRETARIA");
  const byKind = await inbox(owner, "?tipo=HR_REQUESTS");
  assert.deepEqual([...new Set(byKind.items.map((i) => i.kind))], ["HR_REQUESTS"]);
  assert.equal(byKind.filter.category, "RH", "o tipo diz a categoria");
  // valores desconhecidos não filtram (nem dão erro)
  assert.equal((await inbox(owner, "?categoria=XPTO")).items.length, all.items.length);

  // lidas as da secretaria, "só por ler" fica só com as do RH
  const read = await as(owner)("POST", "/notifications/read", { ids: bySec.items.map((i) => i.id) });
  assert.equal(read.status, 200);
  const unread = await inbox(owner, "?porLer=1");
  assert.ok(unread.items.every((i) => !i.read && i.category !== "SECRETARIA"));
  assert.equal(unread.filters.find((c) => c.value === "SECRETARIA")!.unread, 0);
});

test("filtros da caixa da família: por categoria e só por ler", async () => {
  const get = async (q = "") => {
    const r = await api.call("GET", `/family/notifications${q}`, { school: A, token: family });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body as { filters: { value: string; total: number }[]; items: { kind: string; category: string; read: boolean }[] };
  };
  const all = await eventually(get, (b) => b.items.some((i) => i.kind === "ENROLLED"), "matrícula na área da família");
  assert.ok(all.filters.some((c) => c.value === "SECRETARIA"), JSON.stringify(all.filters));
  const sec = await get("?categoria=SECRETARIA");
  assert.ok(sec.items.length > 0 && sec.items.every((i) => i.category === "SECRETARIA"));
  assert.ok((await get("?tipo=ENROLLED")).items.every((i) => i.kind === "ENROLLED"));
  assert.ok((await get("?porLer=1")).items.every((i) => !i.read));
});
