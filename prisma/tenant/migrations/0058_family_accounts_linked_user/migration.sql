-- I3 · CONTA ÚNICA: a conta de família (encarregado ou aluno maior) de alguém que também é da equipa
-- fica ligada à conta de funcionário. Enquanto essa conta estiver ativa, entra-se só pela área da equipa
-- (senha + 2FA) e muda-se de perfil lá dentro; a senha da conta de família deixa de servir.
ALTER TABLE "family_accounts" ADD COLUMN "user_id" UUID;
ALTER TABLE "family_accounts" ADD CONSTRAINT "family_accounts_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "school_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE UNIQUE INDEX "family_accounts_user_id_key" ON "family_accounts"("user_id");

-- contas que já existem com o mesmo email: são da mesma pessoa (os dois emails foram confirmados)
UPDATE "family_accounts" f SET "user_id" = u."id", "updated_at" = now()
  FROM "school_users" u
 WHERE f."user_id" IS NULL AND u."email" IS NOT NULL AND lower(u."email") = lower(f."email")
   AND NOT EXISTS (SELECT 1 FROM "family_accounts" x WHERE x."user_id" = u."id");
