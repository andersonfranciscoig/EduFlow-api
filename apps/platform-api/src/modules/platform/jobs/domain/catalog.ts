import type { Permission } from "../../identity/domain/access-control";

/** Onde a tarefa corre (e, por isso, como o painel a pode acionar). */
export type JobRunner = "PLATFORM" | "SCHOOL_API" | "GITHUB" | "PROVISIONER";

interface JobInfo {
  runner: JobRunner;
  group: "PLATAFORMA" | "COLEGIOS" | "INFRA";
  label: string;
  description: string;
  /** quando corre sozinha (no plano pago, sempre; no gratuito, só com o serviço acordado) */
  automatic: string;
  /** quem a vê no painel */
  view: Permission;
  /** quem a pode correr (null: não se corre pelo painel — só instruções) */
  run: Permission | null;
}

/**
 * N3 · AS TAREFAS AUTOMÁTICAS e como corrê-las à mão. No plano gratuito do Render os serviços adormecem
 * e os temporizadores não disparam; no plano pago passam a correr sozinhas e o botão fica para emergências.
 * Repetir qualquer uma é seguro: todas são idempotentes.
 */
export const MANUAL_JOBS = {
  SUBSCRIPTIONS: {
    runner: "PLATFORM",
    group: "PLATAFORMA",
    label: "Prazos do email e fim das subscrições",
    description: "Desativa os colégios que não passaram a um email corporativo em 30 dias, avisa das subscrições a terminar e desativa as que terminaram (se a equipa o definiu).",
    automatic: "De hora a hora, enquanto o platform-api está acordado.",
    view: "billing.view",
    run: "billing.manage",
  },
  SECURITY_ALERTS: {
    runner: "PLATFORM",
    group: "PLATAFORMA",
    label: "Alertas de segurança",
    description: "Lê a telemetria dos últimos minutos e abre os alertas (picos de tráfego, força bruta, erros, APIs sem sinal); fecha os que ficaram 30 min sem sinais.",
    automatic: "De minuto a minuto, enquanto o platform-api está acordado.",
    view: "monitoring.view",
    run: "monitoring.manage",
  },
  SCHOOL_DAILY: {
    runner: "SCHOOL_API",
    group: "COLEGIOS",
    label: "Tarefas diárias dos colégios",
    description:
      "Em cada colégio: prazo das presenças, resumos diários às famílias, avisos das provas, cobranças do dia, pagamentos fora do prazo e lembretes das propinas, avisos agendados e grupos, lembrete do prazo das notas. Repetir não duplica nada.",
    automatic: "De minuto a minuto, enquanto o school-api está acordado.",
    view: "monitoring.view",
    run: "monitoring.manage",
  },
  SCHOOL_SNAPSHOTS: {
    runner: "SCHOOL_API",
    group: "COLEGIOS",
    label: "Retrato diário dos colégios",
    description: "Conta as contas da equipa e das famílias, os alunos e os funcionários de cada colégio para a monitorização (só números).",
    automatic: "Uma vez por dia, enquanto o school-api está acordado.",
    view: "monitoring.view",
    run: "monitoring.manage",
  },
  BACKUPS: {
    runner: "GITHUB",
    group: "INFRA",
    label: "Cópias de segurança",
    description: "Cópia cifrada de cada colégio sem cópia nas últimas 24 h, retenção de 30 dias e teste de reposição numa base temporária.",
    automatic: "Todos os dias às 03:30 (Luanda), no GitHub Actions.",
    view: "databases.view",
    run: "databases.manage",
  },
  PROVISIONER: {
    runner: "PROVISIONER",
    group: "INFRA",
    label: "Provisioner",
    description: "Cria as bases de dados dos colégios ativados, testa os servidores, aplica as migrações dos colégios e faz as cópias e os restauros pedidos no painel.",
    automatic: "Enquanto estiver a correr (hoje: num computador da equipa; no plano pago, um worker no Render).",
    view: "databases.view",
    run: null,
  },
} as const satisfies Record<string, JobInfo>;

export type ManualJob = keyof typeof MANUAL_JOBS;
export const isManualJob = (j: string): j is ManualJob => j in MANUAL_JOBS;
export const JOB_GROUPS = { PLATAFORMA: "Plataforma", COLEGIOS: "Colégios", INFRA: "Bases de dados e cópias" } as const;
