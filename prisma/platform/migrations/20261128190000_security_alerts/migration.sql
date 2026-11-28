-- OBSERVABILIDADE (O4): alertas de segurança e de saúde, avaliados de minuto a minuto pelo platform-api
-- sobre a telemetria (picos de tráfego, um prefixo de IP a inundar, força bruta nas entradas, muitos 429 ou
-- 403, erros do servidor, API sem sinal).
--   dedupe_key  o assunto do alerta (ex.: "BRUTE_FORCE|203.0.113.0/24"): enquanto não estiver resolvido,
--               o mesmo assunto atualiza o alerta aberto (ocorrências, último sinal) em vez de abrir outro
--   status      OPEN → ACKNOWLEDGED (alguém está a ver) → RESOLVED (à mão, ou sozinho 30 min sem sinal)
CREATE TABLE "security_alerts" (
    "id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "detail" JSONB NOT NULL DEFAULT '{}',
    "dedupe_key" TEXT NOT NULL,
    "tenant" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "occurrences" INTEGER NOT NULL DEFAULT 1,
    "first_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
    "last_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
    "notified_at" TIMESTAMPTZ,
    "acknowledged_by_name" TEXT,
    "acknowledged_at" TIMESTAMPTZ,
    "resolved_by_name" TEXT,
    "resolved_at" TIMESTAMPTZ,
    CONSTRAINT "security_alerts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "security_alerts_severity_check" CHECK ("severity" IN ('WARNING', 'CRITICAL')),
    CONSTRAINT "security_alerts_status_check" CHECK ("status" IN ('OPEN', 'ACKNOWLEDGED', 'RESOLVED'))
);
-- um alerta por assunto enquanto não estiver resolvido
CREATE UNIQUE INDEX "security_alerts_open_key" ON "security_alerts"("dedupe_key") WHERE "status" <> 'RESOLVED';
CREATE INDEX "security_alerts_status_idx" ON "security_alerts"("status", "last_at" DESC);
