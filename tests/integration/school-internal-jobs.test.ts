import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { SchoolApiHarness } from "../support/school-api";

let api: SchoolApiHarness;
before(async () => {
  api = await SchoolApiHarness.start();
});
after(() => api?.stop());

test("N3 · school-api: as tarefas à mão só com um pedido assinado da plataforma, para aquela tarefa", async () => {
  const school = api.schools[0];
  const run = (job: string, token?: string) => api.call("POST", `/internal/jobs/${job}`, { school, token });

  // sem pedido, com um bilhete de suporte, com o pedido de outra tarefa ou de longa duração: recusado
  assert.equal((await run("SCHOOL_DAILY")).status, 401);
  assert.equal((await run("SCHOOL_DAILY", "x.y.z")).status, 401);
  assert.equal((await run("SCHOOL_DAILY", await api.jobToken("SCHOOL_DAILY", { audience: "eduflow:school-support-ticket" }))).status, 401);
  assert.equal((await run("SCHOOL_DAILY", await api.jobToken("SCHOOL_SNAPSHOTS"))).status, 401);
  const long = await run("SCHOOL_DAILY", await api.jobToken("SCHOOL_DAILY", { expiresIn: 3600 }));
  assert.equal(long.status, 401);
  assert.equal(long.body.code, "INVALID_JOB_TOKEN");
  assert.equal((await run("OUTRA", await api.jobToken("OUTRA"))).status, 404);
  // um pedido de tarefa não abre uma sessão de suporte
  assert.equal((await api.call("POST", "/auth/support/exchange", { school, body: { ticket: await api.jobToken("SCHOOL_DAILY") } })).status, 401);

  // válido: corre a volta por todos os colégios e devolve o resumo
  const daily = await run("SCHOOL_DAILY", await api.jobToken("SCHOOL_DAILY"));
  assert.equal(daily.status, 200, JSON.stringify(daily.body));
  assert.match(daily.body.summary, /colégio\(s\) percorrido\(s\)/);
  assert.equal(typeof daily.body.failed, "number");

  const snap = await run("SCHOOL_SNAPSHOTS", await api.jobToken("SCHOOL_SNAPSHOTS"));
  assert.equal(snap.status, 200, JSON.stringify(snap.body));
  assert.match(snap.body.summary, /telemetria ainda não está configurada/);
});
