# Preparação para a certificação AGT

Preparação técnica da plataforma EduFlow para a facturação electrónica da Administração Geral Tributária (AGT) de Angola.

- **Produtor do software:** EKANDA CODE, LDA.
- **Emitentes das facturas:** as instituições de ensino, cada uma com o seu NIF, as suas séries e as suas chaves.

> **O software não está certificado.** A certificação depende da avaliação e da aprovação formal da AGT.

## Estado

> **Suspenso desde 2026-12-22.** O EduFlow entra em produção em Janeiro de 2027 sem emissão fiscal, que fica
> bloqueada com o aviso oficial (ver [docs/lancamento](../lancamento/README.md)). Este trabalho e os módulos 1 e 2
> ficam guardados tal como estão; os módulos 3 a 7 retomam-se depois.

| Fase | Estado |
|---|---|
| 1. Auditoria | Concluída a 2026-12-17 |
| 2. Matriz de requisitos e diagnóstico | Matriz preliminar; falta confirmá-la com a documentação Schema 2 completa |
| Módulo 1 · Testes automatizados | Concluído (`agt/m1-testes`) |
| Módulo 2 · Contexto fiscal | Estrutura concluída, sem ligação à AGT (`agt/m2-contexto-fiscal`) |
| Módulos 3, 4 e 5 | **Parados** à espera da documentação da AGT e do contabilista |
| Módulo 6 · Ecrãs (parte já possível) | Portal: Finanças → Dados fiscais. Painel: corrigir o NIF na ficha do colégio |
| Módulo 7 | Por iniciar |

## Documentos

| Ficheiro | Conteúdo |
|---|---|
| [AUDIT-PHASE-1.md](AUDIT-PHASE-1.md) | Arquitectura encontrada, inventário fiscal e não conformidades |
| [AGT-REQUIREMENTS-MATRIX.md](AGT-REQUIREMENTS-MATRIX.md) | Requisitos, fonte, grau de confiança e estado no código |
| [MULTI-TENANCY.md](MULTI-TENANCY.md) | Contexto fiscal, isolamento, APIs e permissões |
| [SECURITY.md](SECURITY.md) | Credenciais, históricos e o que falta |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Passos de instalação, por aplicar |
| [TEST-RESULTS.md](TEST-RESULTS.md) | Testes e evidências |
| [MODULE-DEPENDENCIES.md](MODULE-DEPENDENCIES.md) | O que os módulos 3, 4 e 5 precisam para começar |
| [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md) | Decisões da EKANDA CODE, do contabilista e dúvidas para a AGT |

Os restantes documentos previstos (integração, criptografia, documentos fiscais, lista de submissão e modelos de declaração) são criados com o módulo a que pertencem.

## Não conformidades da auditoria já tratadas

| N.º | Estado |
|---|---|
| NC-07 (contexto do emitente) | Resolvida |
| NC-08 (corrigir o NIF) | Resolvida (API e painel) |
| NC-09 (NIF de quem paga) | Estrutura, API e ecrã prontos; falta a ligação à emissão (módulo 3) |
| NC-10 (estabelecimentos) | Resolvida |
| NC-15 (permissões fiscais e suporte) | Resolvida |
| NC-16 (testes e CI) | Resolvida; a CI corre pela primeira vez no PR final |

As outras mantêm-se como em [AUDIT-PHASE-1.md](AUDIT-PHASE-1.md).
