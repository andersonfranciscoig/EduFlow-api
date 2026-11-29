-- PARCEIROS (P2): convites para colégios novos e o fim do contrato.
--   partner_invites   convite por email (link de uso único, 7 dias) com o contrato proposto (serviços em USD,
--                     periodicidade): ao aceitar, o colégio regista-se já validado, com a 1.ª fatura por pagar
--   partner_contracts quem terminou o contrato (TEAM: a equipa encerrou; SCHOOL: o colégio passou a cliente
--                     normal) e o pedido de renovação do colégio quando o contrato chega ao fim

CREATE TABLE "partner_invites" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "school_name" TEXT,
    "token_hash" TEXT NOT NULL,
    -- PENDING | ACCEPTED | REVOKED
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "cycle_months" INTEGER NOT NULL,
    "ends_on" DATE,
    "notes" TEXT,
    -- [{ serviceId, usdMonthly }]
    "services" JSONB NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_by_name" TEXT,
    "accepted_school_id" UUID,
    "accepted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "partner_invites_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "partner_invites_status_check" CHECK ("status" IN ('PENDING', 'ACCEPTED', 'REVOKED')),
    CONSTRAINT "partner_invites_school_fkey" FOREIGN KEY ("accepted_school_id") REFERENCES "schools"("id") ON DELETE SET NULL
);
CREATE UNIQUE INDEX "partner_invites_token_key" ON "partner_invites"("token_hash");
-- um convite pendente por email
CREATE UNIQUE INDEX "partner_invites_one_pending" ON "partner_invites"(lower("email")) WHERE "status" = 'PENDING';

ALTER TABLE "partner_contracts" ADD COLUMN "ended_by_kind" TEXT;
ALTER TABLE "partner_contracts" ADD COLUMN "renewal_requested_at" TIMESTAMP(3);
ALTER TABLE "partner_contracts" ADD CONSTRAINT "partner_contracts_ended_by_check" CHECK ("ended_by_kind" IS NULL OR "ended_by_kind" IN ('TEAM', 'SCHOOL'));
