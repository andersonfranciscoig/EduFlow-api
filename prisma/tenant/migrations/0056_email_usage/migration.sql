-- O3 · EMAILS: a contagem do mês (dia 1 em Luanda) para o limite do plano e os créditos comprados.
--   essential_sent  códigos, ativação, recuperação, convites, suporte — seguem sempre, não contam
--   other_sent      os restantes (avisos, notificações, RH, inscrições…) — contam para o limite
--   credits_used    dos other_sent, os que passaram o limite e gastaram créditos comprados
--   blocked         não enviados (limite atingido e sem créditos); a notificação no portal continua
--   notice80_at / notice100_at  avisos já enviados ao responsável neste mês
CREATE TABLE "email_usage" (
    "month" TEXT NOT NULL,
    "essential_sent" INTEGER NOT NULL DEFAULT 0,
    "other_sent" INTEGER NOT NULL DEFAULT 0,
    "credits_used" INTEGER NOT NULL DEFAULT 0,
    "blocked" INTEGER NOT NULL DEFAULT 0,
    "notice80_at" TIMESTAMPTZ,
    "notice100_at" TIMESTAMPTZ,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT "email_usage_pkey" PRIMARY KEY ("month"),
    CONSTRAINT "email_usage_month_check" CHECK ("month" ~ '^\d{4}-\d{2}$')
);
