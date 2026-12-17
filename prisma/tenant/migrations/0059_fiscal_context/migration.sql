-- =============================================================================
--  CONTEXTO FISCAL do colégio (preparação para a facturação electrónica).
--  Só estrutura: não emite documentos, não numera, não calcula impostos e não fala com a AGT.
--  Só cria tabelas novas: cobranças, pagamentos, documentos e notas ficam como estão.
--
--  fiscal_entity          (uma linha) quem emite: o NIF vem SEMPRE da plataforma, nunca do pedido
--  fiscal_establishments  estabelecimentos do colégio
--  fiscal_payers          dados fiscais de quem paga (por conta da família)
--  fiscal_credentials     chaves e acessos do colégio, SELADOS (só o school-api os abre)
--  fiscal_audit_log       histórico só de acrescentar
-- =============================================================================
CREATE TABLE "fiscal_entity" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "nif" TEXT NOT NULL,
    "legal_name" TEXT NOT NULL,
    "trade_name" TEXT,
    "province" TEXT NOT NULL,
    "municipality" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    -- null: por confirmar (qualquer alteração volta a pedir confirmação)
    "confirmed_at" TIMESTAMP(3),
    "confirmed_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "fiscal_entity_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "fiscal_entity_single" CHECK ("id" = 1),
    CONSTRAINT "fiscal_entity_confirm_check" CHECK (("confirmed_at" IS NULL) = ("confirmed_by_id" IS NULL))
);

CREATE TABLE "fiscal_establishments" (
    "id" UUID NOT NULL,
    -- o identificador com que o estabelecimento está registado na AGT
    "number" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "province" TEXT NOT NULL,
    "municipality" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "is_main" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "fiscal_establishments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "fiscal_establishments_main_check" CHECK (NOT "is_main" OR "active")
);
CREATE UNIQUE INDEX "fiscal_establishments_number_key" ON "fiscal_establishments"("number");
CREATE UNIQUE INDEX "fiscal_establishments_main_key" ON "fiscal_establishments"("is_main") WHERE "is_main";

CREATE TABLE "fiscal_payers" (
    "account_id" UUID NOT NULL,
    -- null: quem paga não indicou NIF (o tratamento fiscal desse caso decide-se na emissão)
    "nif" TEXT,
    "name" TEXT NOT NULL,
    -- ISO 3166-1 alfa-2
    "country" TEXT NOT NULL DEFAULT 'AO',
    "address" TEXT,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "fiscal_payers_pkey" PRIMARY KEY ("account_id"),
    CONSTRAINT "fiscal_payers_country_check" CHECK ("country" ~ '^[A-Z]{2}$'),
    CONSTRAINT "fiscal_payers_account_fkey" FOREIGN KEY ("account_id") REFERENCES "family_accounts"("id") ON DELETE RESTRICT
);
CREATE INDEX "fiscal_payers_nif_idx" ON "fiscal_payers"("nif") WHERE "nif" IS NOT NULL;

CREATE TABLE "fiscal_credentials" (
    "id" UUID NOT NULL,
    -- HOMOLOGACAO | PRODUCAO
    "environment" TEXT NOT NULL,
    -- SIGNING_KEY (chave privada RSA) | API_LOGIN (utilizador e senha)
    "kind" TEXT NOT NULL,
    -- para reconhecer a credencial sem a revelar: impressão digital da chave pública ou utilizador mascarado
    "hint" TEXT NOT NULL,
    "public_key" TEXT,
    "key_bits" INTEGER,
    -- envelope cifrado, ligado ao colégio e a esta linha; apaga-se ao retirar a credencial
    "secret_sealed" TEXT,
    -- ACTIVE | RETIRED
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL,
    "retired_by_id" UUID,
    "retired_at" TIMESTAMP(3),
    "retire_reason" TEXT,
    CONSTRAINT "fiscal_credentials_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "fiscal_credentials_environment_check" CHECK ("environment" IN ('HOMOLOGACAO', 'PRODUCAO')),
    CONSTRAINT "fiscal_credentials_kind_check" CHECK ("kind" IN ('SIGNING_KEY', 'API_LOGIN')),
    CONSTRAINT "fiscal_credentials_status_check" CHECK ("status" IN ('ACTIVE', 'RETIRED')),
    CONSTRAINT "fiscal_credentials_key_check" CHECK (("kind" = 'SIGNING_KEY') = ("public_key" IS NOT NULL AND "key_bits" IS NOT NULL)),
    -- uma credencial retirada já não tem segredo; uma ativa tem sempre, e selado
    CONSTRAINT "fiscal_credentials_secret_check" CHECK (("status" = 'ACTIVE') = ("secret_sealed" IS NOT NULL)),
    CONSTRAINT "fiscal_credentials_sealed_check" CHECK ("secret_sealed" IS NULL OR "secret_sealed" LIKE 'env1.%'),
    CONSTRAINT "fiscal_credentials_retired_check" CHECK (("status" = 'RETIRED') = ("retired_at" IS NOT NULL))
);
-- uma só ativa por ambiente e tipo
CREATE UNIQUE INDEX "fiscal_credentials_active_key" ON "fiscal_credentials"("environment", "kind") WHERE "status" = 'ACTIVE';
-- uma chave retirada não volta a entrar
CREATE UNIQUE INDEX "fiscal_credentials_signing_key" ON "fiscal_credentials"("hint") WHERE "kind" = 'SIGNING_KEY';

-- Não se apagam nem se trocam por dentro: só se retiram. A chave pública fica, para confirmar assinaturas antigas.
CREATE FUNCTION fiscal_credentials_retire_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'fiscal_credentials não se apaga: retire a credencial';
  END IF;
  IF OLD."status" <> 'ACTIVE' OR NEW."status" <> 'RETIRED'
     OR (NEW."id", NEW."environment", NEW."kind", NEW."hint", NEW."public_key", NEW."key_bits", NEW."created_by_id", NEW."created_at")
        IS DISTINCT FROM (OLD."id", OLD."environment", OLD."kind", OLD."hint", OLD."public_key", OLD."key_bits", OLD."created_by_id", OLD."created_at") THEN
    RAISE EXCEPTION 'fiscal_credentials: só se pode retirar uma credencial ativa';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER fiscal_credentials_guard BEFORE UPDATE OR DELETE ON "fiscal_credentials" FOR EACH ROW EXECUTE FUNCTION fiscal_credentials_retire_only();
CREATE TRIGGER fiscal_credentials_no_truncate BEFORE TRUNCATE ON "fiscal_credentials" FOR EACH STATEMENT EXECUTE FUNCTION fiscal_credentials_retire_only();

CREATE TABLE "fiscal_audit_log" (
    "seq" BIGSERIAL NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "type" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "actor_id" UUID NOT NULL,
    -- cópia do nome na altura
    "actor_name" TEXT NOT NULL,
    -- nunca leva segredos
    "details" JSONB NOT NULL DEFAULT '{}',
    CONSTRAINT "fiscal_audit_log_pkey" PRIMARY KEY ("seq")
);
CREATE FUNCTION fiscal_audit_log_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'fiscal_audit_log é só de acrescentar';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER fiscal_audit_log_no_change BEFORE UPDATE OR DELETE ON "fiscal_audit_log" FOR EACH ROW EXECUTE FUNCTION fiscal_audit_log_append_only();
CREATE TRIGGER fiscal_audit_log_no_truncate BEFORE TRUNCATE ON "fiscal_audit_log" FOR EACH STATEMENT EXECUTE FUNCTION fiscal_audit_log_append_only();
