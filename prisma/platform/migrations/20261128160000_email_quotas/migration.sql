-- OBSERVABILIDADE (O3): emails — limite mensal por plano e créditos comprados pelos colégios.
--   plans.email_quota_monthly  emails NÃO essenciais por mês incluídos no plano (null = sem limite).
--                              Os essenciais (códigos, ativação, recuperação, convites, acesso do suporte)
--                              seguem sempre e não contam.
--   email_packages             pacotes de créditos que a equipa vende (ex.: 500 emails por X Kz)
--   email_credit_orders        pedidos de créditos de um colégio: pacote → transferência/depósito com
--                              comprovativo → a equipa valida (≤ 48 h). Créditos PAGOS não expiram e só se
--                              gastam depois do limite do mês.

ALTER TABLE "plans" ADD COLUMN "email_quota_monthly" INTEGER;
ALTER TABLE "plans" ADD CONSTRAINT "plans_email_quota_check" CHECK ("email_quota_monthly" IS NULL OR "email_quota_monthly" >= 0);

CREATE TABLE "email_packages" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "emails" INTEGER NOT NULL,
    "price" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "email_packages_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "email_packages_values_check" CHECK ("emails" > 0 AND "price" > 0)
);

CREATE TABLE "email_credit_orders" (
    "id" UUID NOT NULL,
    "number" TEXT NOT NULL,
    "school_id" UUID NOT NULL,
    "package_id" UUID,
    "package_name" TEXT NOT NULL,
    "emails" INTEGER NOT NULL,
    "price" INTEGER NOT NULL,
    -- AWAITING_PAYMENT → PROOF_SUBMITTED → PAID | (comprovativo recusado volta a AWAITING_PAYMENT) | CANCELLED
    "status" TEXT NOT NULL DEFAULT 'AWAITING_PAYMENT',
    "bank_name" TEXT,
    "bank_iban" TEXT,
    "transaction_number" TEXT,
    "proof_kind" TEXT,
    "proof_paid_on" DATE,
    "proof_key" TEXT,
    "proof_file_name" TEXT,
    "proof_mime_type" TEXT,
    "proof_submitted_at" TIMESTAMP(3),
    "rejection_reason" TEXT,
    "reviewed_by_id" UUID,
    "reviewed_by_name" TEXT,
    "paid_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "email_credit_orders_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "email_credit_orders_status_check" CHECK ("status" IN ('AWAITING_PAYMENT', 'PROOF_SUBMITTED', 'PAID', 'CANCELLED')),
    CONSTRAINT "email_credit_orders_school_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE,
    CONSTRAINT "email_credit_orders_package_fkey" FOREIGN KEY ("package_id") REFERENCES "email_packages"("id") ON DELETE SET NULL
);
CREATE UNIQUE INDEX "email_credit_orders_number_key" ON "email_credit_orders"("number");
CREATE INDEX "email_credit_orders_school_idx" ON "email_credit_orders"("school_id", "created_at" DESC);
CREATE INDEX "email_credit_orders_status_idx" ON "email_credit_orders"("status");
-- um único pedido em aberto por colégio
CREATE UNIQUE INDEX "email_credit_orders_one_open" ON "email_credit_orders"("school_id") WHERE "status" IN ('AWAITING_PAYMENT', 'PROOF_SUBMITTED');
