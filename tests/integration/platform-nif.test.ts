import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { PlatformApiHarness } from "../support/platform-api";

let api: PlatformApiHarness;
before(async () => {
  api = await PlatformApiHarness.start();
});
after(() => api?.stop());

test("corrigir o NIF de um colégio: permissão, 2FA recente, motivo, NIF livre e histórico", async () => {
  const a = await api.addSchool("colegio-a", "5000000001");
  await api.addSchool("colegio-b", "5000000002");
  const admin = await api.signIn("ADMIN");
  const stale = await api.signIn("ADMIN", 60);
  const change = (body: unknown, token?: string) => api.call("POST", `/platform/schools/${a}/nif`, { token, body });
  const ok = { nif: "5000000003", reason: "engano no registo" };

  assert.equal((await change(ok)).status, 401);
  assert.equal((await change(ok, stale.token)).body.code, "MFA_STEP_UP_REQUIRED");
  assert.equal((await change({ ...ok, reason: "x" }, admin.token)).status >= 400, true);
  assert.equal((await change({ ...ok, nif: "12" }, admin.token)).body.code, "INVALID_SCHOOL_DATA");
  assert.equal((await change({ ...ok, nif: "5000000002" }, admin.token)).body.code, "NIF_TAKEN");
  const nif = async () => (await api.db.client.query("SELECT nif FROM schools WHERE id = $1", [a])).rows[0].nif;
  assert.equal(await nif(), "5000000001", "nada mudou com os pedidos recusados");

  const r = await change(ok, admin.token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.nif, "5000000003");
  assert.equal(await nif(), "5000000003");
  const { rows } = await api.db.client.query("SELECT type, actor_staff_id, details FROM school_activity WHERE school_id = $1", [a]);
  assert.deepEqual(rows, [{ type: "NIF_CHANGED", actor_staff_id: admin.id, details: { from: "5000000001", to: "5000000003", reason: "engano no registo" } }]);
});
