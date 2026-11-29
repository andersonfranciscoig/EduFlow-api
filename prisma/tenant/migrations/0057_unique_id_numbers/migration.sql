-- I1 · N.º DO BILHETE DE IDENTIDADE ÚNICO (aluno e funcionário).
-- O BI continua nos dados (students.data / employees.personal); a coluna é gerada a partir deles,
-- com a mesma normalização da aplicação (sem espaços, pontos nem hífenes; maiúsculas).
ALTER TABLE "students" ADD COLUMN "id_number" TEXT
  GENERATED ALWAYS AS (nullif(upper(regexp_replace("data"->>'idNumber', '[[:space:].-]', '', 'g')), '')) STORED;
ALTER TABLE "employees" ADD COLUMN "id_number" TEXT
  GENERATED ALWAYS AS (nullif(upper(regexp_replace("personal"->>'idNumber', '[[:space:].-]', '', 'g')), '')) STORED;
ALTER TABLE "guardians" ADD COLUMN "id_number" TEXT
  GENERATED ALWAYS AS (nullif(upper(regexp_replace("data"->>'idNumber', '[[:space:].-]', '', 'g')), '')) STORED;
CREATE INDEX "guardians_id_number_idx" ON "guardians" ("id_number") WHERE "id_number" IS NOT NULL;

-- Funde um registo noutro: tudo o que aponta para o que sai (chaves estrangeiras e a atividade) passa
-- para o que fica, e o que sai apaga-se. Corre dentro de um bloco com EXCEPTION (um savepoint): se algum
-- passo colidir (ex.: duas matrículas no mesmo ano), nada desse par muda e fica para resolver à mão.
CREATE FUNCTION "eduflow_merge_into"(tbl regclass, keep_id uuid, drop_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE fk record;
BEGIN
  -- o mesmo encarregado ligado aos dois: fica a ligação do que fica
  IF tbl = '"students"'::regclass THEN
    DELETE FROM "student_guardians" d USING "student_guardians" k
     WHERE d."student_id" = drop_id AND k."student_id" = keep_id AND k."guardian_id" = d."guardian_id";
  END IF;
  FOR fk IN
    SELECT c.conrelid::regclass AS child, a.attname AS col
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
     WHERE c.contype = 'f' AND c.confrelid = tbl AND array_length(c.conkey, 1) = 1
  LOOP
    EXECUTE format('UPDATE %s SET %I = $1 WHERE %I = $2', fk.child, fk.col, fk.col) USING keep_id, drop_id;
  END LOOP;
  UPDATE "school_activity" SET "subject_id" = keep_id WHERE "subject_id" = drop_id;
END $$;

-- Duplicados que se fundem sozinhos: o mesmo BI E a mesma data de nascimento (com datas diferentes
-- é provável um BI mal escrito: não se junta — a secretaria/o RH veem a lista e corrigem).
DO $$
DECLARE g record; keep record; d record; left_over int;
BEGIN
  -- ---- alunos: fica o matriculado (com n.º), depois o mais antigo
  FOR g IN SELECT "id_number", "birth_date" FROM "students" WHERE "id_number" IS NOT NULL GROUP BY 1, 2 HAVING count(*) > 1 LOOP
    SELECT * INTO keep FROM "students" WHERE "id_number" = g."id_number" AND "birth_date" = g."birth_date"
     ORDER BY ("number" IS NULL), "created_at", "id" LIMIT 1;
    FOR d IN SELECT * FROM "students" WHERE "id_number" = g."id_number" AND "birth_date" = g."birth_date" AND "id" <> keep."id" LOOP
      BEGIN
        PERFORM "eduflow_merge_into"('"students"'::regclass, keep."id", d."id");
        -- a conta e o n.º do que sai passam para o que fica (se este não os tiver)
        UPDATE "students" SET "account_id" = NULL, "number" = NULL WHERE "id" = d."id";
        UPDATE "students" SET "account_id" = coalesce("account_id", d."account_id"), "number" = coalesce("number", d."number"), "updated_at" = now() WHERE "id" = keep."id";
        DELETE FROM "students" WHERE "id" = d."id";
        INSERT INTO "school_activity" ("id", "type", "subject_id", "details", "occurred_at")
        VALUES (gen_random_uuid(), 'STUDENT_MERGED', keep."id", jsonb_build_object('mergedId', d."id", 'mergedNumber', d."number", 'reason', 'Mesmo n.º do BI e data de nascimento'), now());
      EXCEPTION WHEN unique_violation OR foreign_key_violation THEN
        RAISE NOTICE 'aluno % não fundido em %: %', d."id", keep."id", SQLERRM;
      END;
    END LOOP;
  END LOOP;

  -- ---- funcionários (fora os rejeitados e os desligados): fica o que tem conta, depois o que tem n.º, depois o mais antigo
  FOR g IN SELECT "id_number", "personal"->>'birthDate' AS birth FROM "employees"
            WHERE "id_number" IS NOT NULL AND "status" NOT IN ('REJECTED', 'TERMINATED') AND "personal"->>'birthDate' IS NOT NULL
            GROUP BY 1, 2 HAVING count(*) > 1 LOOP
    SELECT * INTO keep FROM "employees" WHERE "id_number" = g."id_number" AND "personal"->>'birthDate' = g.birth AND "status" NOT IN ('REJECTED', 'TERMINATED')
     ORDER BY ("user_id" IS NULL), ("number" IS NULL), "created_at", "id" LIMIT 1;
    FOR d IN SELECT * FROM "employees" WHERE "id_number" = g."id_number" AND "personal"->>'birthDate' = g.birth AND "status" NOT IN ('REJECTED', 'TERMINATED') AND "id" <> keep."id" LOOP
      BEGIN
        PERFORM "eduflow_merge_into"('"employees"'::regclass, keep."id", d."id");
        UPDATE "employees" SET "user_id" = NULL, "number" = NULL, "request_id" = NULL WHERE "id" = d."id";
        UPDATE "employees" SET "user_id" = coalesce("user_id", d."user_id"), "number" = coalesce("number", d."number"), "request_id" = coalesce("request_id", d."request_id"), "updated_at" = now() WHERE "id" = keep."id";
        DELETE FROM "employees" WHERE "id" = d."id";
        INSERT INTO "school_activity" ("id", "type", "subject_id", "details", "occurred_at")
        VALUES (gen_random_uuid(), 'HR_EMPLOYEE_MERGED', keep."id", jsonb_build_object('mergedId', d."id", 'mergedNumber', d."number", 'reason', 'Mesmo n.º do BI e data de nascimento'), now());
      EXCEPTION WHEN unique_violation OR foreign_key_violation THEN
        RAISE NOTICE 'funcionário % não fundido em %: %', d."id", keep."id", SQLERRM;
      END;
    END LOOP;
  END LOOP;

  -- ---- o índice único só entra sem duplicados; até lá, a aplicação verifica antes de gravar
  SELECT count(*) INTO left_over FROM (SELECT 1 FROM "students" WHERE "id_number" IS NOT NULL GROUP BY "id_number" HAVING count(*) > 1) x;
  IF left_over = 0 THEN
    CREATE UNIQUE INDEX "students_id_number_key" ON "students" ("id_number") WHERE "id_number" IS NOT NULL;
  ELSE
    CREATE INDEX "students_id_number_idx" ON "students" ("id_number") WHERE "id_number" IS NOT NULL;
    RAISE NOTICE '% BI de alunos repetidos por resolver', left_over;
  END IF;
  SELECT count(*) INTO left_over FROM (SELECT 1 FROM "employees" WHERE "id_number" IS NOT NULL AND "status" NOT IN ('REJECTED', 'TERMINATED') GROUP BY "id_number" HAVING count(*) > 1) x;
  IF left_over = 0 THEN
    CREATE UNIQUE INDEX "employees_id_number_key" ON "employees" ("id_number") WHERE "id_number" IS NOT NULL AND "status" NOT IN ('REJECTED', 'TERMINATED');
  ELSE
    CREATE INDEX "employees_id_number_idx" ON "employees" ("id_number") WHERE "id_number" IS NOT NULL;
    RAISE NOTICE '% BI de funcionários repetidos por resolver', left_over;
  END IF;
END $$;

DROP FUNCTION "eduflow_merge_into"(regclass, uuid, uuid);
