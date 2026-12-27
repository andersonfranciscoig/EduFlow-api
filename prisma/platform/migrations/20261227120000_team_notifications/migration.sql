-- N2 · NOTIFICAÇÕES DA EQUIPA no painel (só acrescenta; nada é alterado nem apagado).
-- Cada membro tem a sua caixa. O platform-api gera os avisos a partir do estado da plataforma (pedidos de
-- adesão, comprovativos por validar, alertas de segurança, falhas do provisioner…), quando a equipa usa o
-- painel: funciona no plano gratuito, sem tarefas periódicas.
--   dedupe_key  o assunto (ex.: "order-proof:<id>:<quando>"): o mesmo aviso não chega duas vezes à mesma pessoa
CREATE TABLE "team_notifications" (
    "id" UUID NOT NULL,
    "staff_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT,
    "link" TEXT,
    "dedupe_key" TEXT NOT NULL,
    "read_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT "team_notifications_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "team_notifications_staff_fkey" FOREIGN KEY ("staff_id") REFERENCES "staff_members"("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE UNIQUE INDEX "team_notifications_staff_dedupe_key" ON "team_notifications"("staff_id", "dedupe_key");
CREATE INDEX "team_notifications_staff_idx" ON "team_notifications"("staff_id", "created_at" DESC);
