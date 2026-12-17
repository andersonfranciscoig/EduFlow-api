import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSubmit, lateFee, normalizeIban, paymentNumber } from "../../apps/school-api/src/modules/finance/domain/payments";

test("multa: sem plano, dentro do prazo ou no próprio dia não há multa", () => {
  assert.equal(lateFee(50_000, "2026-10-10", "2026-10-20", null), 0);
  assert.equal(lateFee(50_000, "2026-10-10", "2026-10-10", { kind: "PERCENT", value: 10 }), 0);
  assert.equal(lateFee(50_000, null, "2026-10-20", { kind: "FIXED", value: 1_000 }), 0);
});

test("multa: percentagem arredondada para cima e valor fixo", () => {
  assert.equal(lateFee(50_000, "2026-10-10", "2026-10-11", { kind: "PERCENT", value: 10 }), 5_000);
  assert.equal(lateFee(33_333, "2026-10-10", "2026-10-11", { kind: "PERCENT", value: 5 }), 1_667);
  assert.equal(lateFee(50_000, "2026-10-10", "2026-10-11", { kind: "FIXED", value: 2_500 }), 2_500);
});

test("IBAN: aceita com espaços, recusa dígitos de controlo errados e comprimento errado", () => {
  // dígitos de controlo calculados aqui, para não depender de uma conta real
  const bban = "004000006729503010102";
  let rest = 0;
  for (const d of `${bban}102400`) rest = (rest * 10 + Number(d)) % 97;
  const check = String(98 - rest).padStart(2, "0");
  const iban = `AO${check}${bban}`;
  assert.equal(normalizeIban(iban.replace(/(.{4})/g, "$1 ")), iban);
  assert.equal(normalizeIban(`AO${check === "10" ? "11" : "10"}${bban}`), null);
  assert.equal(normalizeIban(iban.slice(0, -1)), null);
});

test("pagamento: data futura, método desconhecido e sem cobranças são recusados", () => {
  const base = { chargeIds: ["a"], bankAccountId: "b", method: "TRANSFERENCIA", transactionNumber: "TX-1001", paidOn: "2026-10-10" };
  assert.equal(checkSubmit(base, "2026-10-10").ok, true);
  assert.equal(checkSubmit({ ...base, paidOn: "2026-10-11" }, "2026-10-10").ok, false);
  assert.equal(checkSubmit({ ...base, paidOn: "2026-02-30" }, "2026-10-10").ok, false);
  assert.equal(checkSubmit({ ...base, method: "EXPRESS" }, "2026-10-10").ok, false);
  assert.equal(checkSubmit({ ...base, chargeIds: [] }, "2026-10-10").ok, false);
});

test("número interno do pagamento", () => {
  assert.equal(paymentNumber(42), "PAG-000042");
});
