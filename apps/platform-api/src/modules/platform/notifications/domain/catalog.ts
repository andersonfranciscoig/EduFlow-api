import type { Permission } from "../../identity/domain/access-control";

/**
 * N2 · CATÁLOGO das notificações da equipa EduFlow: o que existe, de que categoria, e quem recebe
 * (os administradores têm todas as permissões; os gestores só as que lhes foram atribuídas).
 */
export const TEAM_CATEGORIES = {
  COLEGIOS: "Colégios",
  FATURACAO: "Faturação e pagamentos",
  INFRA: "Bases de dados e cópias",
  SEGURANCA: "Segurança",
  EQUIPA: "Equipa",
} as const;
export type TeamCategory = keyof typeof TEAM_CATEGORIES;

interface KindInfo {
  category: TeamCategory;
  label: string;
  hint: string;
  /** recebe quem tem UMA destas permissões */
  permissions: readonly Permission[];
}

export const TEAM_KINDS = {
  SCHOOL_REQUEST: { category: "COLEGIOS", label: "Pedidos de adesão", hint: "Um colégio registou-se e o pedido espera a análise da equipa.", permissions: ["schools.manage"] },
  SUBSCRIPTION_PROOF: { category: "FATURACAO", label: "Comprovativos da subscrição", hint: "Um colégio enviou o comprovativo da adesão ou da renovação: validar em 48 horas.", permissions: ["billing.manage"] },
  SUBSCRIPTION_ENDING: { category: "FATURACAO", label: "Subscrições a terminar", hint: "A subscrição de um colégio termina nos próximos 7 dias, ou terminou e o portal foi desativado.", permissions: ["billing.manage"] },
  EMAIL_CREDITS: { category: "FATURACAO", label: "Créditos de email", hint: "Um colégio enviou o comprovativo de um pacote de créditos de email.", permissions: ["billing.manage"] },
  PARTNERS: { category: "FATURACAO", label: "Parceiros", hint: "Um parceiro pediu a renovação do contrato, ou passou a cliente normal.", permissions: ["billing.manage"] },
  PAYMENT_METHODS: { category: "FATURACAO", label: "Lista de espera dos pagamentos", hint: "Um colégio pediu pagamento por referência ou Multicaixa Express.", permissions: ["billing.manage"] },
  PROVISIONING: { category: "INFRA", label: "Criação das bases de dados", hint: "A base de dados de um colégio falhou, ou está há mais de 15 minutos à espera do provisioner.", permissions: ["databases.manage"] },
  BACKUPS: { category: "INFRA", label: "Cópias de segurança e restauros", hint: "Uma cópia de segurança ou um restauro falhou.", permissions: ["databases.manage", "databases.restore"] },
  DATABASE_SERVERS: { category: "INFRA", label: "Servidores de base de dados", hint: "Um servidor de base de dados deixou de responder aos testes de ligação.", permissions: ["databases.manage"] },
  SECURITY_ALERTS: { category: "SEGURANCA", label: "Alertas de segurança", hint: "Abriu um alerta: pico de tráfego, força bruta, um endereço a inundar, erros ou uma API sem sinal.", permissions: ["security.alerts", "monitoring.manage"] },
  STAFF: { category: "EQUIPA", label: "Equipa", hint: "Alguém aceitou o convite e entrou na equipa, ou uma conta espera aprovação.", permissions: ["staff.manage"] },
} as const satisfies Record<string, KindInfo>;
export type TeamKind = keyof typeof TEAM_KINDS;
export const isTeamKind = (k: string): k is TeamKind => k in TEAM_KINDS;
export const isTeamCategory = (c: string): c is TeamCategory => c in TEAM_CATEGORIES;
export const teamKindsOf = (c: TeamCategory) => (Object.keys(TEAM_KINDS) as TeamKind[]).filter((k) => TEAM_KINDS[k].category === c);

/** Os tipos que uma pessoa recebe (pelas suas permissões efetivas). */
export const kindsFor = (permissions: readonly string[]) => (Object.keys(TEAM_KINDS) as TeamKind[]).filter((k) => TEAM_KINDS[k].permissions.some((p) => permissions.includes(p)));

/** Os filtros da caixa: as categorias que a pessoa tem (total e por ler) e os tipos de cada uma. */
export function teamInboxFilters(counts: { kind: string; total: number; unread: number }[]) {
  const by = new Map<TeamCategory, { total: number; unread: number; kinds: { value: string; label: string; total: number; unread: number }[] }>();
  for (const c of counts) {
    if (!isTeamKind(c.kind)) continue;
    const cat = TEAM_KINDS[c.kind].category;
    const e = by.get(cat) ?? { total: 0, unread: 0, kinds: [] };
    e.total += c.total;
    e.unread += c.unread;
    e.kinds.push({ value: c.kind, label: TEAM_KINDS[c.kind].label, total: c.total, unread: c.unread });
    by.set(cat, e);
  }
  return (Object.keys(TEAM_CATEGORIES) as TeamCategory[]).filter((k) => by.has(k)).map((k) => ({ value: k, label: TEAM_CATEGORIES[k], ...by.get(k)! }));
}
