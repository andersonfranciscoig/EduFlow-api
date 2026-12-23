# Atividades dos professores e prazo de lançamento das notas

Migração `0061_activities_marks_deadline` (só acrescenta: a coluna `exam_seasons.marks_due_on` e as tabelas
`marks_deadline_requests` e `teacher_activities`).

## Atividades

- O professor da disciplina na turma lança **tarefas**, **atividades de férias** e **trabalhos**: título,
  instruções, data de entrega (de hoje ao fim do ano letivo) e, opcional, o enunciado (PDF, JPG ou PNG até
  10 MB, tipo confirmado pelos bytes, cifrado no armazenamento do colégio).
- A entrega é em papel, na aula. O encarregado (aluno menor) ou o próprio aluno maior (conta própria) recebe
  o aviso `STUDENT_ACTIVITIES` e descarrega/imprime o enunciado em `/familia/atividades`.
- "Conta para a avaliação contínua": ao lançar, cria-se a avaliação na caderneta (componente contínua do
  modelo, no período da entrega; numas férias entre períodos, o seguinte). As notas lançam-se na caderneta.
- Cancelar pede o motivo e avisa a família. A avaliação na caderneta fica (apaga-se lá, se for preciso).
- API: `GET /v1/activities/me`, `POST /v1/activities` (multipart `payload` + `file`), `POST /v1/activities/:id/cancel`,
  `GET /v1/activities/:id/file`; família: `GET /v1/family/activities?aluno=`, `GET /v1/family/activities/:id/file`.
- Portal: `/atividades` (professor: turma e disciplina → atividades) e `/familia/atividades`.

## Prazo de lançamento das notas

- Cada época do calendário de provas pode ter um **último dia para lançar as notas** das suas provas (no fim
  da época ou depois, dentro do ano letivo): `PUT /v1/exams/seasons/:id/marks-deadline`. No portal: a época →
  Publicar → "Prazo de lançamento das notas". Pode definir-se ou mudar-se antes ou depois de publicar.
- **2 dias antes**, o ciclo automático avisa (`MARKS_DEADLINE`, na plataforma e por email) cada professor com
  notas por lançar nessa época. O aviso não se repete.
- **Depois do prazo**, as notas das provas dessa época (lançar, corrigir, retirar, registar a prova na caderneta)
  dão `409 DEADLINE_PASSED`. O professor pede um novo prazo com a justificação (10–600 caracteres):
  `POST /v1/grading/marks-deadlines/requests`. A direção pedagógica (`grading.results.validate`, e o responsável)
  é avisada (`MARKS_LATE_REQUESTS`) e decide: aprova com um novo prazo (hoje a 30 dias) ou recusa com o motivo
  (`POST /v1/grading/marks-deadlines/requests/:id/decision`). O professor é avisado da decisão.
- **Notas em falta** (`GET /v1/grading/marks-deadlines`, portal `/pedagogico/notas-em-falta`): por época com prazo,
  as turmas e disciplinas com notas por lançar, o professor, o estado (dentro do prazo, a terminar, fora do prazo,
  com novo prazo) e os pedidos. O professor vê os seus prazos no topo da Caderneta.

## Testes

`tests/integration/activities-marks-deadline.test.ts` e `history-integrity.test.ts` (a 0061 só acrescenta), na BD local de teste.
