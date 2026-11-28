-- OBSERVABILIDADE (O1): a BD de telemetria, registada no painel da equipa.
--   telemetry_store         uma linha: estado (NONE → PENDING → PROVISIONING → READY | FAILED), a versão do
--                           esquema aplicado e os URLs SELADOS de cada serviço (o school-api só insere; o
--                           painel só lê). Nunca há URLs em claro.
--   telemetry_store_secret  o URL do DONO da BD de telemetria, selado para o provisioner (a plataforma só o
--                           escreve; não o consegue ler)

CREATE TABLE "telemetry_store" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'NONE',
    "host" TEXT,
    "database" TEXT,
    "schema_version" INTEGER NOT NULL DEFAULT 0,
    -- URL do utilizador que só INSERE (school-api e platform-api escrevem as métricas): selado com a chave
    -- das credenciais dos colégios (privada só no school-api)
    "ingest_url_sealed" TEXT,
    -- URL do utilizador do painel (lê tudo e insere as métricas do próprio platform-api): selado com a chave
    -- telemetry-panel (privada só no platform-api)
    "panel_url_sealed" TEXT,
    "last_error" TEXT,
    "configured_by_id" UUID,
    "configured_by_name" TEXT,
    "requested_at" TIMESTAMP(3),
    "ready_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "telemetry_store_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "telemetry_store_single_check" CHECK ("id" = 1),
    CONSTRAINT "telemetry_store_status_check" CHECK ("status" IN ('NONE', 'PENDING', 'PROVISIONING', 'READY', 'FAILED'))
);
INSERT INTO "telemetry_store" ("id") VALUES (1);

CREATE TABLE "telemetry_store_secret" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "owner_url_ciphertext" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "telemetry_store_secret_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "telemetry_store_secret_single_check" CHECK ("id" = 1)
);
