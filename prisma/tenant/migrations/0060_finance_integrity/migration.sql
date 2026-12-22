-- =============================================================================
--  INTEGRIDADE DOS MOVIMENTOS FINANCEIROS (lançamento, sem faturação fiscal).
--  Só acrescenta regras: nenhuma linha existente muda.
--
--  payments       não se apagam; o que foi pago (valor, conta, transação, data, comprovativo) não se altera;
--                 o estado só segue os caminhos previstos — anular uma validação exige o motivo
--  payment_items  não se alteram nem se apagam
--  charges        não se apagam; uma cobrança paga não muda de valor nem de descrição
--  payment_events histórico de cada mudança de estado, escrito pela própria BD (só de acrescentar)
-- =============================================================================
CREATE TABLE "payment_events" (
    "seq" BIGSERIAL NOT NULL,
    "payment_id" UUID NOT NULL,
    "from_status" TEXT,
    "to_status" TEXT NOT NULL,
    "actor_id" UUID,
    "note" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT now(),
    CONSTRAINT "payment_events_pkey" PRIMARY KEY ("seq"),
    CONSTRAINT "payment_events_payment_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE RESTRICT
);
CREATE INDEX "payment_events_payment_idx" ON "payment_events"("payment_id", "seq");

CREATE FUNCTION finance_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% é só de acrescentar: não se altera nem se apaga', TG_TABLE_NAME;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER payment_events_no_change BEFORE UPDATE OR DELETE ON "payment_events" FOR EACH ROW EXECUTE FUNCTION finance_append_only();
CREATE TRIGGER payment_events_no_truncate BEFORE TRUNCATE ON "payment_events" FOR EACH STATEMENT EXECUTE FUNCTION finance_append_only();
CREATE TRIGGER payment_items_no_change BEFORE UPDATE OR DELETE ON "payment_items" FOR EACH ROW EXECUTE FUNCTION finance_append_only();
CREATE TRIGGER payment_items_no_truncate BEFORE TRUNCATE ON "payment_items" FOR EACH STATEMENT EXECUTE FUNCTION finance_append_only();

CREATE FUNCTION payments_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payments: um pagamento não se apaga (recuse-o ou anule a validação, com motivo)';
  END IF;
  IF (NEW."id", NEW."number", NEW."account_id", NEW."payer_name", NEW."method", NEW."bank_account_id", NEW."bank_name", NEW."bank_iban", NEW."transaction_number",
      NEW."paid_on", NEW."total", NEW."note", NEW."proof_name", NEW."proof_mime_type", NEW."proof_size", NEW."proof_sha256", NEW."proof_storage_key",
      NEW."created_by_kind", NEW."created_by_id", NEW."submitted_at", NEW."due_at")
     IS DISTINCT FROM
     (OLD."id", OLD."number", OLD."account_id", OLD."payer_name", OLD."method", OLD."bank_account_id", OLD."bank_name", OLD."bank_iban", OLD."transaction_number",
      OLD."paid_on", OLD."total", OLD."note", OLD."proof_name", OLD."proof_mime_type", OLD."proof_size", OLD."proof_sha256", OLD."proof_storage_key",
      OLD."created_by_kind", OLD."created_by_id", OLD."submitted_at", OLD."due_at") THEN
    -- a conta da família pode desaparecer (ON DELETE SET NULL); o resto fica como foi submetido
    IF NOT (NEW."account_id" IS NULL AND OLD."account_id" IS NOT NULL
            AND (NEW."id", NEW."number", NEW."payer_name", NEW."method", NEW."bank_name", NEW."bank_iban", NEW."transaction_number", NEW."paid_on", NEW."total", NEW."proof_sha256", NEW."proof_storage_key")
                IS NOT DISTINCT FROM (OLD."id", OLD."number", OLD."payer_name", OLD."method", OLD."bank_name", OLD."bank_iban", OLD."transaction_number", OLD."paid_on", OLD."total", OLD."proof_sha256", OLD."proof_storage_key")) THEN
      RAISE EXCEPTION 'payments: o que foi pago não se altera';
    END IF;
  END IF;
  IF NEW."status" IS DISTINCT FROM OLD."status" THEN
    IF NOT ((OLD."status" = 'SUBMITTED' AND NEW."status" IN ('VALIDATED', 'REJECTED', 'CANCELLED'))
            OR (OLD."status" = 'VALIDATED' AND NEW."status" = 'REJECTED')) THEN
      RAISE EXCEPTION 'payments: um pagamento % não passa a %', OLD."status", NEW."status";
    END IF;
    IF OLD."status" = 'VALIDATED' AND (NEW."decision_note" IS NULL OR NEW."decision_note" IS NOT DISTINCT FROM OLD."decision_note") THEN
      RAISE EXCEPTION 'payments: anular uma validação exige o motivo';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER payments_guard BEFORE UPDATE OR DELETE ON "payments" FOR EACH ROW EXECUTE FUNCTION payments_guard();
CREATE TRIGGER payments_no_truncate BEFORE TRUNCATE ON "payments" FOR EACH STATEMENT EXECUTE FUNCTION finance_append_only();

-- cada mudança de estado fica registada, venha de onde vier
CREATE FUNCTION payments_log() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO "payment_events" ("payment_id", "from_status", "to_status", "actor_id", "at") VALUES (NEW."id", NULL, NEW."status", NEW."created_by_id", NEW."submitted_at");
  ELSIF NEW."status" IS DISTINCT FROM OLD."status" THEN
    INSERT INTO "payment_events" ("payment_id", "from_status", "to_status", "actor_id", "note", "at")
    VALUES (NEW."id", OLD."status", NEW."status", NEW."decided_by_id", NEW."decision_note", coalesce(NEW."decided_at", now()));
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER payments_log AFTER INSERT OR UPDATE OF "status" ON "payments" FOR EACH ROW EXECUTE FUNCTION payments_log();

CREATE FUNCTION charges_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'charges: uma cobrança não se apaga (fica sem efeito ou isenta, com motivo)';
  END IF;
  IF OLD."status" = 'PAID' AND (NEW."amount", NEW."label", NEW."kind") IS DISTINCT FROM (OLD."amount", OLD."label", OLD."kind") THEN
    RAISE EXCEPTION 'charges: uma cobrança paga não muda de valor nem de descrição';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER charges_guard BEFORE UPDATE OR DELETE ON "charges" FOR EACH ROW EXECUTE FUNCTION charges_guard();
CREATE TRIGGER charges_no_truncate BEFORE TRUNCATE ON "charges" FOR EACH STATEMENT EXECUTE FUNCTION finance_append_only();
