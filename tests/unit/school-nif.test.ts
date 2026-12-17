import assert from "node:assert/strict";
import { test } from "node:test";
import { School } from "../../apps/platform-api/src/modules/platform/schools/domain/School";

const school = () => School.restore({ id: "s", nif: "5000000001", status: "ACTIVE", orders: [] } as unknown as Parameters<typeof School.restore>[0]);
const now = new Date("2026-12-17T10:00:00Z");

test("corrigir o NIF: normaliza, exige motivo e fica registado o anterior e o novo", () => {
  const s = school();
  assert.equal(s.changeNif("123", "engano no registo", "eq", now).ok, false);
  assert.equal(s.changeNif("5000000001", "engano no registo", "eq", now).ok, false);
  assert.equal(s.changeNif("5000000002", "x", "eq", now).ok, false);
  assert.equal(s.snapshot.nif, "5000000001");
  assert.equal(s.changeNif("500 000 0002", "engano no registo", "eq", now).ok, true);
  assert.equal(s.snapshot.nif, "5000000002");
  const [event] = s.pullEvents();
  assert.equal(event.type, "NIF_CHANGED");
  assert.equal(event.actorStaffId, "eq");
  assert.deepEqual(event.details, { from: "5000000001", to: "5000000002", reason: "engano no registo" });
});
