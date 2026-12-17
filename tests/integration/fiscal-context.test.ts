import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { FiscalVault } from "../../apps/school-api/src/modules/fiscal/infrastructure/fiscal-vault";
import { pemPair } from "../support/keys";
import { SchoolApiHarness, type TestSchool } from "../support/school-api";

const F = "/finance/fiscal";
const vaultKey = pemPair("rsa").privateKey;
const place = { province: "Luanda", municipality: "Talatona", address: "Rua de Teste, 1" };
const entity = { legalName: "Colégio Teste, Lda", ...place };
const MANAGER = ["finance.access", "finance.fiscal.view", "finance.fiscal.manage"];
const KEEPER = ["finance.access", "finance.fiscal.view", "finance.fiscal.credentials"];

let api: SchoolApiHarness;
let A: TestSchool;
let B: TestSchool;
before(async () => {
  api = await SchoolApiHarness.start((dir) => {
    const file = path.join(dir, "fiscal.key");
    writeFileSync(file, vaultKey, { mode: 0o600 });
    return { FISCAL_CREDENTIALS_PRIVATE_KEY_FILE: file };
  });
  [A, B] = api.schools;
});
after(() => api?.stop());

const staff = (school: TestSchool, permissions: string[], mfaMinutesAgo = 0) => api.signIn(school, { role: "SECRETARIA", permissions, mfaMinutesAgo });

test("o NIF do emitente vem da plataforma; enviado no pedido é recusado", async () => {
  const u = await staff(A, MANAGER);
  const first = await api.call("GET", F, { school: A, token: u.token });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.status, "NOT_CONFIGURED");
  assert.equal(first.body.nif, A.nif);
  assert.ok(first.body.provinces.includes("Luanda"));
  assert.equal(first.body.integration, "NOT_AVAILABLE");

  const forged = await api.call("PUT", `${F}/entity`, { school: A, token: u.token, body: { ...entity, nif: B.nif } });
  assert.ok(forged.status >= 400 && forged.status < 500, `esperava recusa, veio ${forged.status}`);
  assert.equal((await api.call("GET", F, { school: A, token: u.token })).body.entity, null);

  assert.equal((await api.call("PUT", `${F}/entity`, { school: A, token: u.token, body: entity })).status, 200);
  const saved = await api.call("GET", F, { school: A, token: u.token });
  assert.equal(saved.body.status, "DRAFT");
  assert.equal(saved.body.entity.nif, A.nif);
});

test("confirmar pede o estabelecimento principal e a versão que a pessoa viu", async () => {
  const u = await staff(A, MANAGER);
  const seen = (await api.call("GET", F, { school: A, token: u.token })).body.entity.updatedAt;
  const confirm = (updatedAt: string) => api.call("POST", `${F}/entity/confirm`, { school: A, token: u.token, body: { updatedAt } });
  assert.equal((await confirm(seen)).status, 409);

  const sede = { number: "1", name: "Sede", main: true, active: true, ...place };
  assert.equal((await api.call("POST", `${F}/establishments`, { school: A, token: u.token, body: sede })).status, 201);
  assert.equal((await api.call("POST", `${F}/establishments`, { school: A, token: u.token, body: { ...sede, main: false } })).status, 409, "número repetido");
  assert.equal((await confirm(new Date(0).toISOString())).status, 409, "versão antiga");
  assert.equal((await confirm(seen)).status, 200);
  assert.equal((await api.call("GET", F, { school: A, token: u.token })).body.status, "CONFIRMED");

  // gravar o mesmo não perde a confirmação; mudar perde
  await api.call("PUT", `${F}/entity`, { school: A, token: u.token, body: entity });
  assert.equal((await api.call("GET", F, { school: A, token: u.token })).body.status, "CONFIRMED");
  await api.call("PUT", `${F}/entity`, { school: A, token: u.token, body: { ...entity, tradeName: "Teste" } });
  assert.equal((await api.call("GET", F, { school: A, token: u.token })).body.status, "DRAFT");
});

test("mudar de principal: há sempre um e só um", async () => {
  const u = await staff(A, MANAGER);
  const polo = { number: "2", name: "Polo", main: true, active: true, ...place };
  assert.equal((await api.call("POST", `${F}/establishments`, { school: A, token: u.token, body: polo })).status, 201);
  const list = (await api.call("GET", F, { school: A, token: u.token })).body.establishments as { id: string; number: string; main: boolean }[];
  assert.deepEqual(list.map((e) => [e.number, e.main]), [["2", true], ["1", false]]);
  const r = await api.call("PUT", `${F}/establishments/${list[0].id}`, { school: A, token: u.token, body: { ...polo, main: false } });
  assert.equal(r.status, 409);
});

test("o NIF corrigido na plataforma obriga a rever e confirmar de novo", async () => {
  const u = await staff(B, MANAGER);
  await api.call("PUT", `${F}/entity`, { school: B, token: u.token, body: entity });
  await api.platform.client.query("UPDATE schools SET nif = '5000000099' WHERE id = $1", [B.id]);
  const v = await api.call("GET", F, { school: B, token: u.token });
  assert.equal(v.body.status, "NIF_CHANGED");
  assert.equal((await api.call("POST", `${F}/entity/confirm`, { school: B, token: u.token, body: { updatedAt: v.body.entity.updatedAt } })).status, 409);
  await api.call("PUT", `${F}/entity`, { school: B, token: u.token, body: entity });
  const again = await api.call("GET", F, { school: B, token: u.token });
  assert.equal(again.body.status, "DRAFT");
  assert.equal(again.body.entity.nif, "5000000099");
});

test("permissões: cada área pede a sua; professores e sessões sem permissão não entram", async () => {
  const none = await staff(A, ["finance.access", "finance.payments.view", "finance.settings.manage"]);
  const viewer = await staff(A, ["finance.access", "finance.fiscal.view"]);
  const manager = await staff(A, MANAGER);
  const teacher = await api.signIn(A, { role: "PROFESSOR", permissions: KEEPER });
  const status = async (u: { token: string }, method: string, url: string, body?: unknown) => (await api.call(method, `${F}${url}`, { school: A, token: u.token, body })).status;
  assert.equal(await status(none, "GET", ""), 403);
  assert.equal(await status(viewer, "GET", ""), 200);
  assert.equal(await status(viewer, "PUT", "/entity", entity), 403);
  assert.equal(await status(viewer, "GET", "/payers"), 403);
  assert.equal(await status(viewer, "GET", "/audit"), 403);
  assert.equal(await status(manager, "GET", "/credentials"), 403);
  assert.equal(await status(teacher, "GET", "/credentials"), 403);
  assert.equal((await api.call("GET", F, { school: A })).status, 401);
});

test("um colégio não lê nem altera o contexto fiscal de outro", async () => {
  const u = await staff(A, [...MANAGER, "finance.fiscal.credentials"]);
  for (const [method, url, body] of [["GET", ""], ["PUT", "/entity", entity], ["GET", "/credentials"], ["GET", "/audit"]] as [string, string, unknown?][]) {
    assert.equal((await api.call(method, `${F}${url}`, { school: B, token: u.token, body })).status, 401, `${method} ${url}`);
  }
  // um identificador do colégio A não serve no colégio B
  const ub = await staff(B, MANAGER);
  const idA = (await api.call("GET", F, { school: A, token: u.token })).body.establishments[0].id;
  assert.equal((await api.call("PUT", `${F}/establishments/${idA}`, { school: B, token: ub.token, body: { number: "9", name: "Intruso", main: true, active: true, ...place } })).status, 404);
});

test("credenciais: pedem 2FA recente, só homologação, ficam seladas e nunca aparecem em respostas nem nos logs", async () => {
  const { privateKey } = pemPair("rsa");
  const password = `senha-${randomUUID()}`;
  const key = { environment: "HOMOLOGACAO", privateKey };
  const login = { environment: "HOMOLOGACAO", username: "utilizador-teste", password };
  const old = await staff(A, KEEPER, 60);
  const u = await staff(A, KEEPER);

  // tudo o que o serviço escrever na consola durante o teste
  let logged = "";
  const restore = [process.stdout, process.stderr].map((s) => {
    const write = s.write.bind(s);
    s.write = ((chunk: string | Uint8Array, ...rest: never[]) => {
      logged += String(chunk);
      return write(chunk, ...rest);
    }) as typeof s.write;
    return () => void (s.write = write);
  });
  const replies: unknown[] = [];
  const call = async (token: string, url: string, body: unknown) => {
    const r = await api.call("POST", `${F}/credentials${url}`, { school: A, token, body });
    replies.push(r.body);
    return r;
  };
  try {
    const stale = await call(old.token, "/signing-key", key);
    assert.equal(stale.body.code, "MFA_STEP_UP_REQUIRED", JSON.stringify(stale));
    assert.equal((await call(u.token, "/signing-key", { ...key, environment: "PRODUCAO" })).status, 409);
    assert.equal((await call(u.token, "/signing-key", { ...key, privateKey: privateKey.replace("PRIVATE", "PUBLIC") })).status, 422);
    const added = await call(u.token, "/signing-key", key);
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.equal((await call(u.token, "/signing-key", key)).status, 409, "já há uma ativa");
    assert.equal((await call(u.token, "/api-login", login)).status, 201);

    const listed = await api.call("GET", `${F}/credentials`, { school: A, token: u.token });
    replies.push(listed.body);
    assert.equal(listed.body.items.length, 2);

    const { rows } = await A.db.client.query("SELECT * FROM fiscal_credentials WHERE kind = 'SIGNING_KEY'");
    const sealed = rows[0].secret_sealed as string;
    const vault = new FiscalVault(vaultKey);
    const ctx = { credentialId: rows[0].id as string, environment: "HOMOLOGACAO", kind: "SIGNING_KEY" } as const;
    assert.equal(vault.open({ schoolId: A.id, ...ctx }, sealed), privateKey);
    assert.throws(() => vault.open({ schoolId: B.id, ...ctx }, sealed), /não pertence/);

    const retired = await api.call("POST", `${F}/credentials/${rows[0].id}/retire`, { school: A, token: u.token, body: { reason: "troca de chave" } });
    assert.equal(retired.status, 200);
    const after = (await A.db.client.query("SELECT status, secret_sealed, public_key FROM fiscal_credentials WHERE id = $1", [rows[0].id])).rows[0];
    assert.deepEqual([after.status, after.secret_sealed, !!after.public_key], ["RETIRED", null, true]);
    assert.equal((await call(u.token, "/signing-key", key)).status, 409, "uma chave retirada não volta a entrar");
  } finally {
    restore.forEach((f) => f());
  }

  const body = privateKey.split("\n")[3];
  const audit = JSON.stringify((await A.db.client.query("SELECT details FROM fiscal_audit_log")).rows);
  for (const [where, text] of [["logs", logged], ["respostas", JSON.stringify(replies)], ["histórico", audit]]) {
    for (const secret of [password, body, "env1.", "utilizador-teste"]) assert.ok(!text.includes(secret), `um segredo apareceu em: ${where}`);
  }
});

test("a BD recusa apagar ou trocar credenciais e alterar o histórico fiscal", async () => {
  const c = A.db.client;
  await assert.rejects(c.query("DELETE FROM fiscal_credentials"), /não se apaga/);
  await assert.rejects(c.query("TRUNCATE fiscal_credentials"), /não se apaga/);
  await assert.rejects(c.query("UPDATE fiscal_credentials SET hint = 'outra' WHERE status = 'ACTIVE'"), /só se pode retirar/);
  await assert.rejects(c.query("UPDATE fiscal_credentials SET status = 'ACTIVE', secret_sealed = 'env1.x', retired_at = null WHERE status = 'RETIRED'"), /só se pode retirar/);
  await assert.rejects(c.query("UPDATE fiscal_audit_log SET actor_name = 'outro'"), /só de acrescentar/);
  await assert.rejects(c.query("DELETE FROM fiscal_audit_log"), /só de acrescentar/);
  await assert.rejects(c.query("TRUNCATE fiscal_audit_log"), /só de acrescentar/);
  // um segredo por cifrar não entra
  await assert.rejects(
    c.query("INSERT INTO fiscal_credentials (id, environment, kind, hint, secret_sealed, created_by_id, created_at) VALUES (gen_random_uuid(), 'PRODUCAO', 'API_LOGIN', 'x', 'senha em claro', gen_random_uuid(), now())"),
    /fiscal_credentials_sealed_check/,
  );
});

test("dados fiscais de quem paga: gravam-se por conta da família e ficam no histórico", async () => {
  const u = await staff(A, ["finance.access", "finance.fiscal.view", "finance.fiscal.payers"]);
  const account = randomUUID();
  await A.db.client.query("INSERT INTO family_accounts (id, email, full_name, password_hash, status, created_at, updated_at) VALUES ($1, 'familia.teste@exemplo.ao', 'Família Teste', 'x', 'ACTIVE', now(), now())", [account]);
  const put = (id: string, body: unknown) => api.call("PUT", `${F}/payers/${id}`, { school: A, token: u.token, body });
  assert.equal((await put(account, { name: "Ana Teste", nif: "12" })).status, 422);
  assert.equal((await put(randomUUID(), { name: "Ana Teste" })).status, 404);
  assert.equal((await put(account, { name: "Ana Teste", nif: "004512345LA041" })).status, 200);
  const list = await api.call("GET", `${F}/payers?q=familia.teste`, { school: A, token: u.token });
  assert.equal(list.body.total, 1);
  assert.equal(list.body.items[0].fiscal.nif, "004512345LA041");
  const { rows } = await A.db.client.query("SELECT type, actor_id FROM fiscal_audit_log WHERE subject = $1", [account]);
  assert.deepEqual(rows, [{ type: "FISCAL_PAYER_SAVED", actor_id: u.id }]);
});
