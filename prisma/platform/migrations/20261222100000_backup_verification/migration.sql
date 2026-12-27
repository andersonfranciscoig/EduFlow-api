-- Teste de reposição de cada cópia: descarregada, decifrada e reposta numa BD temporária.
-- Só acrescenta colunas (as cópias que existem ficam por testar).
ALTER TABLE "database_backups" ADD COLUMN "verified_at" TIMESTAMP(3),
ADD COLUMN "verify_error" TEXT;
