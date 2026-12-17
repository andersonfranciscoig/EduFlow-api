# Segurança do contexto fiscal

## Credenciais

| Controlo | Como |
|---|---|
| Cifra | Envelope AES-256-GCM, com a chave cifrada por RSA-OAEP. Só o `school-api` o abre |
| Chave própria | `FISCAL_CREDENTIALS_PRIVATE_KEY_FILE`, separada das outras chaves. Sem ela, o serviço arranca mas não guarda credenciais |
| Nunca em claro | A base de dados recusa um segredo que não esteja selado |
| Nunca devolvidas | As respostas mostram só a impressão digital da chave pública ou o utilizador mascarado |
| Nunca nos logs | Confirmado por um teste que lê tudo o que o serviço escreve |
| Entrada | 2FA feita há menos de 10 minutos, permissão própria e limite de 10 pedidos por minuto |
| Formato | Só RSA privada em PEM, sem senha, com 2048 bits ou mais |
| Retirar | Com motivo. O segredo é apagado e a chave pública fica, para confirmar assinaturas antigas. Uma chave retirada não volta a entrar |
| Ambiente | Por agora só se aceitam credenciais de homologação |

A chave privada da EKANDA CODE (assinatura do software) ainda não é usada; é do módulo 4.

## Históricos

- `fiscal_audit_log` e `fiscal_credentials` têm triggers que impedem apagar, trocar ou esvaziar.
- Cada alteração fiscal grava-se com a sua linha de histórico, na mesma transacção.
- A migração só cria tabelas novas. Um teste compara todas as outras tabelas antes e depois: estrutura, regras, triggers e linhas.

## Por resolver

| Assunto | Estado |
|---|---|
| O histórico das finanças (`school_activity`) não tem protecção na base de dados (NC-13) | Por decidir: é usado por todos os módulos e a migração `0057` já o alterou ao fundir fichas |
| O dono da base de dados pode desligar os triggers | Limite conhecido; mitiga-se com cópias de segurança externas |
| Cópias automáticas desligadas em produção (NC-17) | Depende da EKANDA CODE |
