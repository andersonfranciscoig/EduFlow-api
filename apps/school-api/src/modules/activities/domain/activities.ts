import { DomainError } from "../../../../../../libs/kernel/src/domain/DomainError";

/**
 * ATIVIDADES DOS PROFESSORES — o que o professor dá à turma para fazer: tarefas (TPC), atividades de férias
 * (no fim de um período, para entregar depois) e trabalhos. Têm data de entrega e, opcionalmente, um
 * enunciado (PDF, JPG ou PNG) que o encarregado ou o aluno maior descarrega ou imprime. A entrega é em papel,
 * na aula. Se conta para a avaliação contínua, cria-se a avaliação na caderneta (as notas lançam-se lá).
 */
export type ActivityKind = "TAREFA" | "FERIAS" | "TRABALHO";
export const ACTIVITY_KINDS: Record<ActivityKind, { label: string; hint: string }> = {
  TAREFA: { label: "Tarefa", hint: "O trabalho de casa do dia ou da semana." },
  FERIAS: { label: "Atividade de férias", hint: "Para fazer nas férias do fim do período, com a data de entrega no regresso." },
  TRABALHO: { label: "Trabalho", hint: "Um trabalho com mais tempo (individual ou de grupo)." },
};
export const isActivityKind = (k: unknown): k is ActivityKind => typeof k === "string" && k in ACTIVITY_KINDS;
export type ActivityStatus = "PUBLISHED" | "CANCELLED";

export type ActivitiesErrorCode = "INVALID_INPUT" | "FORBIDDEN" | "NOT_FOUND" | "INVALID_STATE" | "NOT_AVAILABLE" | "YEAR_CLOSED";
export type ActivitiesError = DomainError<ActivitiesErrorCode>;
export const activitiesError = (code: ActivitiesErrorCode, message: string, meta?: Record<string, unknown>): ActivitiesError => new DomainError(code, message, meta);

const clean = (v: unknown, max: number) =>
  String(v ?? "")
    .replace(/[ \t]+/g, " ")
    .trim()
    .slice(0, max + 1);
const isDay = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

export interface ActivityInput {
  kind: ActivityKind;
  title: string;
  instructions: string | null;
  dueOn: string;
}

/** Os dados da atividade: tipo, título (3–120), instruções (até 4000) e a entrega (de hoje ao fim do ano letivo). */
export function checkActivity(raw: { kind?: unknown; title?: unknown; instructions?: unknown; dueOn?: unknown }, ctx: { today: string; yearEndsOn: string }): { ok: true; value: ActivityInput } | { ok: false; message: string } {
  if (!isActivityKind(raw.kind)) return { ok: false, message: "Escolha o tipo: tarefa, atividade de férias ou trabalho." };
  const title = clean(raw.title, 120);
  if (title.length < 3 || title.length > 120) return { ok: false, message: "O título tem 3 a 120 caracteres." };
  const instructions = String(raw.instructions ?? "").replace(/\r\n/g, "\n").trim();
  if (instructions.length > 4000) return { ok: false, message: "As instruções têm no máximo 4000 caracteres." };
  if (!isDay(raw.dueOn)) return { ok: false, message: "Indique a data de entrega." };
  if (raw.dueOn < ctx.today) return { ok: false, message: "A data de entrega não pode ser no passado." };
  if (raw.dueOn > ctx.yearEndsOn) return { ok: false, message: "A data de entrega tem de ficar dentro do ano letivo." };
  return { ok: true, value: { kind: raw.kind, title, instructions: instructions || null, dueOn: raw.dueOn } };
}

/**
 * O período em que a atividade conta (avaliação contínua): o da data de entrega; numas férias entre
 * períodos, o seguinte (é quando se entrega e se corrige).
 */
export function periodFor(periods: { position: number; startsOn: string; endsOn: string }[], dueOn: string): number | null {
  const sorted = [...periods].sort((a, b) => a.position - b.position);
  return sorted.find((p) => p.startsOn <= dueOn && dueOn <= p.endsOn)?.position ?? sorted.find((p) => p.startsOn > dueOn)?.position ?? null;
}
