-- 0061 · Atividades dos professores e prazo de lançamento das notas (só acrescenta; não mexe em dados).
--
--  exam_seasons.marks_due_on    o último dia para lançar as notas das provas da época (null = sem prazo)
--  marks_deadline_requests      pedidos dos professores para lançar depois do prazo (justificação →
--                               a direção pedagógica aprova com um novo prazo ou recusa com motivo)
--  teacher_activities           tarefas, atividades de férias e trabalhos: enunciado (ficheiro opcional,
--                               cifrado no armazenamento do colégio), data de entrega e, se conta para a
--                               avaliação contínua, a avaliação criada na caderneta

ALTER TABLE "exam_seasons" ADD COLUMN "marks_due_on" DATE;

CREATE TABLE "marks_deadline_requests" (
    "id" UUID NOT NULL,
    "season_id" UUID NOT NULL,
    "group_id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "employee_id" UUID,
    "requested_by_id" UUID,
    "requested_by_name" TEXT,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "due_on" DATE,
    "decision_note" TEXT,
    "decided_by_id" UUID,
    "decided_by_name" TEXT,
    "decided_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "marks_deadline_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "marks_deadline_requests_status_check" CHECK ("status" IN ('PENDING', 'APPROVED', 'REJECTED')),
    CONSTRAINT "marks_deadline_requests_approved_check" CHECK ("status" <> 'APPROVED' OR "due_on" IS NOT NULL),
    CONSTRAINT "marks_deadline_requests_season_fkey" FOREIGN KEY ("season_id") REFERENCES "exam_seasons"("id") ON DELETE CASCADE,
    CONSTRAINT "marks_deadline_requests_group_fkey" FOREIGN KEY ("group_id") REFERENCES "class_groups"("id") ON DELETE CASCADE,
    CONSTRAINT "marks_deadline_requests_subject_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE CASCADE,
    CONSTRAINT "marks_deadline_requests_employee_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE SET NULL
);
-- um pedido por decidir de cada vez, por época × turma × disciplina
CREATE UNIQUE INDEX "marks_deadline_requests_pending_key" ON "marks_deadline_requests"("season_id", "group_id", "subject_id") WHERE "status" = 'PENDING';
CREATE INDEX "marks_deadline_requests_season_idx" ON "marks_deadline_requests"("season_id", "status");

CREATE TABLE "teacher_activities" (
    "id" UUID NOT NULL,
    "academic_year_id" UUID NOT NULL,
    "group_id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "employee_id" UUID,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "instructions" TEXT,
    "due_on" DATE NOT NULL,
    "assessment_id" UUID,
    "file_key" TEXT,
    "file_name" TEXT,
    "file_mime" TEXT,
    "file_size" INTEGER,
    "file_sha256" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PUBLISHED',
    "cancel_reason" TEXT,
    "created_by_id" UUID,
    "created_by_name" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "teacher_activities_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "teacher_activities_kind_check" CHECK ("kind" IN ('TAREFA', 'FERIAS', 'TRABALHO')),
    CONSTRAINT "teacher_activities_status_check" CHECK ("status" IN ('PUBLISHED', 'CANCELLED')),
    CONSTRAINT "teacher_activities_year_fkey" FOREIGN KEY ("academic_year_id") REFERENCES "academic_years"("id") ON DELETE CASCADE,
    CONSTRAINT "teacher_activities_group_fkey" FOREIGN KEY ("group_id") REFERENCES "class_groups"("id") ON DELETE CASCADE,
    CONSTRAINT "teacher_activities_subject_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT,
    CONSTRAINT "teacher_activities_employee_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE SET NULL,
    CONSTRAINT "teacher_activities_assessment_fkey" FOREIGN KEY ("assessment_id") REFERENCES "grading_assessments"("id") ON DELETE SET NULL
);
CREATE INDEX "teacher_activities_group_idx" ON "teacher_activities"("group_id", "due_on" DESC);
CREATE INDEX "teacher_activities_employee_idx" ON "teacher_activities"("employee_id", "due_on" DESC);
