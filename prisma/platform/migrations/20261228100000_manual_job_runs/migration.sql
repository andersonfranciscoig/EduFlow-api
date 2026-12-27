-- N3 · Tarefas automáticas corridas à mão a partir do painel (plano gratuito: os serviços dormem e os
-- temporizadores não disparam). Só acrescenta: uma tabela com o histórico de cada execução.
CREATE TABLE "manual_job_runs" (
    "id" UUID NOT NULL,
    "job" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "requested_by_id" UUID,
    "requested_by_name" TEXT NOT NULL,
    "summary" TEXT,
    "error" TEXT,
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    "finished_at" TIMESTAMPTZ(6),

    CONSTRAINT "manual_job_runs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "manual_job_runs_job_idx" ON "manual_job_runs"("job", "started_at" DESC);
-- uma execução de cada tarefa de cada vez (também com várias instâncias)
CREATE UNIQUE INDEX "manual_job_runs_one_running" ON "manual_job_runs"("job") WHERE "status" = 'RUNNING';
