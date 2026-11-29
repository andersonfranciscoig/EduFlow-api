-- PARCEIROS (P1): colégios com contrato próprio. Pagam só os serviços de infraestrutura (base de dados,
-- armazenamento, email, servidor das aplicações), que custam em USD e se cobram em Kz ao câmbio do dia.
--   exchange_rates            o câmbio USD → Kz, definido pela equipa (o mais recente vale para as faturas novas)
--   partner_services          o catálogo de serviços que se podem pôr num contrato
--   partner_contracts         o contrato de um colégio: periodicidade, estado, datas
--   partner_contract_services os serviços desse contrato, cada um com o seu preço mensal em USD
--   subscription_orders       as faturas do contrato são pedidos de renovação com partner_contract_id e o detalhe
--                             (linhas em USD, taxa, total em USD) — o pagamento segue o fluxo da subscrição

CREATE TABLE "exchange_rates" (
    "id" UUID NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    -- Kz por 1 unidade da moeda
    "rate" DOUBLE PRECISION NOT NULL,
    "set_by_name" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "exchange_rates_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "exchange_rates_rate_check" CHECK ("rate" > 0)
);
CREATE INDEX "exchange_rates_currency_idx" ON "exchange_rates"("currency", "created_at" DESC);

CREATE TABLE "partner_services" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "partner_services_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "partner_services_code_key" ON "partner_services"("code");
INSERT INTO "partner_services" ("id", "code", "name", "description", "sort_order") VALUES
  (gen_random_uuid(), 'DATABASE', 'Base de dados', 'A base de dados do colégio (Neon).', 1),
  (gen_random_uuid(), 'STORAGE', 'Armazenamento de ficheiros', 'Uploads: documentos, fotografias, comprovativos (UploadThing).', 2),
  (gen_random_uuid(), 'EMAIL', 'Email', 'Envio de emails (Brevo).', 3),
  (gen_random_uuid(), 'SERVER', 'Servidor das aplicações', 'Onde correm as APIs e o portal (Render, Vercel).', 4);

CREATE TABLE "partner_contracts" (
    "id" UUID NOT NULL,
    "school_id" UUID NOT NULL,
    -- ACTIVE | ENDED
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    -- meses de cada fatura (1 mensal, 3 trimestral, 12 anual…)
    "cycle_months" INTEGER NOT NULL DEFAULT 1,
    "starts_on" DATE NOT NULL,
    "ends_on" DATE,
    "notes" TEXT,
    "created_by_name" TEXT,
    "ended_at" TIMESTAMP(3),
    "ended_by_name" TEXT,
    "end_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "partner_contracts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "partner_contracts_school_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE,
    CONSTRAINT "partner_contracts_status_check" CHECK ("status" IN ('ACTIVE', 'ENDED')),
    CONSTRAINT "partner_contracts_cycle_check" CHECK ("cycle_months" BETWEEN 1 AND 36)
);
-- um contrato ativo por colégio
CREATE UNIQUE INDEX "partner_contracts_one_active" ON "partner_contracts"("school_id") WHERE "status" = 'ACTIVE';

CREATE TABLE "partner_contract_services" (
    "contract_id" UUID NOT NULL,
    "service_id" UUID NOT NULL,
    -- preço mensal em USD (dólares, com cêntimos)
    "usd_monthly" DOUBLE PRECISION NOT NULL,
    CONSTRAINT "partner_contract_services_pkey" PRIMARY KEY ("contract_id", "service_id"),
    CONSTRAINT "partner_contract_services_contract_fkey" FOREIGN KEY ("contract_id") REFERENCES "partner_contracts"("id") ON DELETE CASCADE,
    CONSTRAINT "partner_contract_services_service_fkey" FOREIGN KEY ("service_id") REFERENCES "partner_services"("id"),
    CONSTRAINT "partner_contract_services_price_check" CHECK ("usd_monthly" >= 0)
);

ALTER TABLE "subscription_orders" ADD COLUMN "partner_contract_id" UUID;
ALTER TABLE "subscription_orders" ADD COLUMN "partner_details" JSONB;
