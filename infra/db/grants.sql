-- =============================================================================
--  Permissões por tabela (executar como eduflow_migrator após cada migração).
--  Regra: cada serviço só toca no que precisa.
-- =============================================================================

-- platform-api: dados da plataforma…
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO eduflow_platform_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO eduflow_platform_app;
-- …mas não as credenciais (cifradas) das BDs dos colégios nem o histórico de migrações
REVOKE ALL ON public.tenant_databases FROM eduflow_platform_app;
-- …exceto ligar/desligar o portal de um colégio (desativar/reativar): só a coluna "active"
GRANT SELECT (school_id, size_bytes, size_measured_at), UPDATE (active) ON public.tenant_databases TO eduflow_platform_app;
REVOKE ALL ON public._prisma_migrations FROM eduflow_platform_app;
-- URLs dos servidores de BD: a plataforma ESCREVE mas não LÊ (write-only).
-- (SELECT só na chave, necessário para UPDATE/DELETE … WHERE server_id = …)
REVOKE ALL ON public.database_server_secrets FROM eduflow_platform_app;
GRANT INSERT ON public.database_server_secrets TO eduflow_platform_app;
GRANT SELECT (server_id), UPDATE (url_ciphertext, updated_at) ON public.database_server_secrets TO eduflow_platform_app;
GRANT DELETE ON public.database_server_secrets TO eduflow_platform_app;
-- telemetria: o URL do dono só se escreve (selado para o provisioner); a plataforma não o lê
REVOKE ALL ON public.telemetry_store_secret FROM eduflow_platform_app;
GRANT INSERT ON public.telemetry_store_secret TO eduflow_platform_app;
GRANT SELECT (id), UPDATE (owner_url_ciphertext, updated_at) ON public.telemetry_store_secret TO eduflow_platform_app;
-- …e o estado: a plataforma pede (PENDING) e lê o URL selado do painel; o do school-api não lhe serve
REVOKE ALL ON public.telemetry_store FROM eduflow_platform_app;
GRANT SELECT (id, status, host, database, schema_version, panel_url_sealed, last_error, configured_by_id, configured_by_name, requested_at, ready_at, updated_at),
      UPDATE (status, host, database, last_error, configured_by_id, configured_by_name, requested_at, updated_at) ON public.telemetry_store TO eduflow_platform_app;

-- provisioner: fila de provisionamento, diretório e servidores de BD
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM eduflow_provisioner;
GRANT SELECT, UPDATE ON public.tenant_provisioning_jobs TO eduflow_provisioner;
GRANT SELECT, INSERT, UPDATE ON public.tenant_databases TO eduflow_provisioner;
GRANT SELECT ON public.database_server_secrets TO eduflow_provisioner;
GRANT SELECT (id, kind, status, host, port, database, ssl_mode, health, server_version, tls_active, consecutive_failures),
      UPDATE (health, last_checked_at, last_latency_ms, server_version, tls_active, last_error, consecutive_failures, used_bytes, updated_at)
  ON public.database_servers TO eduflow_provisioner;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.database_server_checks TO eduflow_provisioner;
-- telemetria: abre o URL do dono, cria as tabelas e os utilizadores, publica os URLs selados de cada serviço
GRANT SELECT ON public.telemetry_store_secret TO eduflow_provisioner;
GRANT SELECT, UPDATE (status, schema_version, ingest_url_sealed, panel_url_sealed, last_error, ready_at, updated_at) ON public.telemetry_store TO eduflow_provisioner;
-- cópias de segurança: fila (pedidas pela equipa) + automáticas + retenção
GRANT SELECT, INSERT, UPDATE ON public.database_backups TO eduflow_provisioner;
-- restauros: pedidos pela equipa; o provisioner só os executa (não cria nem apaga pedidos)
GRANT SELECT, UPDATE (status, safety_backup_id, rolled_back, error, started_at, completed_at) ON public.database_restores TO eduflow_provisioner;
-- school-api: só lê o diretório
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM eduflow_school_directory;
GRANT SELECT ON public.tenant_databases TO eduflow_school_directory;
-- …e o logótipo (público) do colégio e o fim da subscrição (aviso no portal)
GRANT SELECT (id, logo_url, subscription_ends_at) ON public.schools TO eduflow_school_directory;
-- …e o NIF e a morada do registo: o emitente das facturas nunca vem de um pedido
GRANT SELECT (nif, province, municipality, address) ON public.schools TO eduflow_school_directory;
-- …e a app do UploadThing do colégio: só o token SELADO (abre-o com a chave privada dele)
GRANT SELECT (school_id, app_id, token_sealed) ON public.school_storage TO eduflow_school_directory;
-- …e o URL SELADO do utilizador que só insere métricas na BD de telemetria (abre-o com a chave privada dele)
GRANT SELECT (id, status, ingest_url_sealed) ON public.telemetry_store TO eduflow_school_directory;
-- …e a lista de espera dos pagamentos (referência, Express): pedir, retirar e ver o estado (sem as notas da equipa;
-- ler note/requested_by_name é exigido pelo ON CONFLICT … EXCLUDED)
GRANT SELECT (school_id, method, status, note, requested_by_name, requested_at), INSERT (school_id, method, note, requested_by_name),
      UPDATE (status, note, requested_by_name, requested_at, updated_at) ON public.payment_integration_requests TO eduflow_school_directory;
-- …e o que limita os emails NÃO essenciais (O3): o limite mensal do plano pago e os créditos comprados (só números)
GRANT SELECT (id, email_quota_monthly) ON public.plans TO eduflow_school_directory;
GRANT SELECT (school_id, plan_id, status, created_at) ON public.subscription_orders TO eduflow_school_directory;
GRANT SELECT (school_id, emails, status) ON public.email_credit_orders TO eduflow_school_directory;
