require("module-alias/register");

// ============================================================================
// Topologia pós-migração multi-tenant (2026-07-25): 3 processos.
//   proxy   — server.mjs (entrypoint público, porta $PORT)
//   lhg-api — backend multi-tenant: todas as unidades + Consolidated (:3010)
//   auth    — authentication: login/refresh/logout/me/users (:3005)
// Os 6 backends por unidade foram aposentados (o lhg-api os substitui).
// ============================================================================

// ============================================================================
// Limites de memória por processo (isolamento: um pico do lhg-api não pode
// derrubar a instância inteira, com o login junto).
// - max-old-space-size: teto do heap do V8. Perto dele o GC fica agressivo e,
//   se estourar, só o PROCESSO cai (o PM2 o reinicia).
// - max_memory_restart: o PM2 reinicia SÓ aquele processo quando o RSS passa
//   do limite, antes de a instância ficar sem memória.
// Valores-base (medição local em 27/10/2026): auth ~105 MB em repouso;
// lhg-api ~105 MB em repouso e ~390 MB de pico num warmup PARCIAL (sem as
// unidades GETAN). Os padrões dão folga de ~4x e cabem numa instância de
// 4 GB ou mais. Ajuste pelas variáveis abaixo, no Render, conforme a RAM do
// plano e o gráfico de memória (Metrics).
// ATENÇÃO: reiniciar o lhg-api limpa o cache em memória (Map); o auto-warmup
// do boot reaquece sozinho.
// ============================================================================
const LHG_API_HEAP_MB = process.env.LHG_API_HEAP_MB || "1536";
const LHG_API_MAX_MEMORY = process.env.LHG_API_MAX_MEMORY || "1800M";
const AUTH_HEAP_MB = process.env.AUTH_HEAP_MB || "256";
const AUTH_MAX_MEMORY = process.env.AUTH_MAX_MEMORY || "400M";

module.exports = {
  apps: [
    {
      name: "proxy",
      script: "./server.mjs",
      node_args: "-r module-alias/register",
      env: {
        PORT: process.env.PORT || 3000,
      },
      env_production: {
        PORT: process.env.PORT || 3000,
      },
    },
    {
      // Backend multi-tenant unificado — serve /lhg/{unit}/api/... e o Consolidated.
      name: "lhg-api",
      script: "./lhg-api/dist/main.js",
      node_args: `--max-old-space-size=${LHG_API_HEAP_MB}`,
      max_memory_restart: LHG_API_MAX_MEMORY,
      env: {
        NODE_ENV: "production",
        // Fuso do PROCESSO. Critico: o driver pg converte colunas
        // "timestamp without time zone" usando o fuso do processo, e o AUTOMO
        // grava hora LOCAL (BRT). Sem isso, rodando em UTC (padrao do Render),
        // uma locacao das 20:00 chega ao JS como 17:00 — 3h de deslocamento em
        // TODO agrupamento por dia/dia-da-semana feito em JavaScript (afeta o
        // Restaurante inteiro e a ocupacao por dia da semana).
        TZ: "America/Sao_Paulo",
        PORT: 3010, // fixa a porta interna (evita herdar o $PORT do Render, que é do proxy)
        JWT_SECRET: process.env.JWT_SECRET,
        ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
        DATABASE_URL_LOCAL_IPIRANGA: process.env.DATABASE_URL_LOCAL_IPIRANGA,
        DATABASE_URL_LOCAL_LAPA: process.env.DATABASE_URL_LOCAL_LAPA,
        DATABASE_URL_LOCAL_TOUT: process.env.DATABASE_URL_LOCAL_TOUT,
        DATABASE_URL_LOCAL_ANDAR_DE_CIMA: process.env.DATABASE_URL_LOCAL_ANDAR_DE_CIMA,
        DATABASE_URL_LOCAL_LIV: process.env.DATABASE_URL_LOCAL_LIV,
        DATABASE_URL_LOCAL_ALTANA: process.env.DATABASE_URL_LOCAL_ALTANA,
        DATABASE_URL_LOCAL_GETAN_GARAVELO:
          process.env.DATABASE_URL_LOCAL_GETAN_GARAVELO,
        DATABASE_URL_LOCAL_GETAN_PQ_OESTE:
          process.env.DATABASE_URL_LOCAL_GETAN_PQ_OESTE,
        DATABASE_URL_LOCAL_GETAN_INDEPENDENCIA:
          process.env.DATABASE_URL_LOCAL_GETAN_INDEPENDENCIA,
        DATABASE_URL_LOCAL_GETAN_NOVO_MUNDO:
          process.env.DATABASE_URL_LOCAL_GETAN_NOVO_MUNDO,
        DATABASE_URL_LOCAL_GETAN_VERA_CRUZ:
          process.env.DATABASE_URL_LOCAL_GETAN_VERA_CRUZ,
        DATABASE_URL_LOCAL_GETAN_GRID: process.env.DATABASE_URL_LOCAL_GETAN_GRID,
        // Cache Redis (opcional): se ausente, o KpiCacheService usa Map em memória.
        // CACHE_PREFIX separa os ambientes num Redis compartilhado (ex.: prod/dev).
        REDIS_URL: process.env.REDIS_URL,
        CACHE_PREFIX: process.env.CACHE_PREFIX,
        // Auto-warmup no boot (default ligado). WARMUP_ON_BOOT=false desliga.
        WARMUP_ON_BOOT: process.env.WARMUP_ON_BOOT,
        WARMUP_ON_BOOT_DELAY_MS: process.env.WARMUP_ON_BOOT_DELAY_MS,
        // Vigia das réplicas: e-mail de "réplica atrasada" (a mesma chave do
        // Resend do authentication). Só a produção (CACHE_PREFIX=prod) envia; nos
        // outros ambientes, e sem RESEND_API_KEY, só o log e o aviso nas telas.
        RESEND_API_KEY: process.env.RESEND_API_KEY,
        ALERTA_REPLICA_PARA: process.env.ALERTA_REPLICA_PARA,
        ALERTA_REPLICA_DESLIGADO: process.env.ALERTA_REPLICA_DESLIGADO,
        REPLICA_ATRASO_MAX_MIN: process.env.REPLICA_ATRASO_MAX_MIN,
        // Job do CRM (Automo → raw do Supabase do CRM). Desligado sem as duas
        // primeiras. Só UM ambiente pode ter CRM_ETL_DATABASE_URL (um gravador).
        CRM_ETL_DATABASE_URL: process.env.CRM_ETL_DATABASE_URL,
        CRM_DOC_HMAC_KEYS: process.env.CRM_DOC_HMAC_KEYS,
        CRM_ETL_SCHEMA: process.env.CRM_ETL_SCHEMA,
        CRM_ETL_UNIDADES: process.env.CRM_ETL_UNIDADES,
        CRM_ETL_BACKFILL_DESDE: process.env.CRM_ETL_BACKFILL_DESDE,
        CRM_ETL_JANELA: process.env.CRM_ETL_JANELA,
        CRM_ETL_REPROCESSAR_DIAS: process.env.CRM_ETL_REPROCESSAR_DIAS,
        // Certificado raiz do Supabase (PEM com \n ou base64): verifica o servidor do CRM.
        CRM_ETL_DB_CA: process.env.CRM_ETL_DB_CA,
        // Identidade cifrada (raw.clientes_pii). Sem as duas, só a PII fica desligada.
        // CRM_PII_UNIDADES é explícito (1ª carga: altana).
        CRM_PII_KEYS: process.env.CRM_PII_KEYS,
        CRM_PII_UNIDADES: process.env.CRM_PII_UNIDADES,
        // Commit do deploy (o Render define): vai no raw.pii_runs.versao_job.
        RENDER_GIT_COMMIT: process.env.RENDER_GIT_COMMIT,
      },
      env_production: {
        PORT: 3010,
      },
    },
    {
      name: "auth",
      script: "./authentication/dist/main.js",
      node_args: `--max-old-space-size=${AUTH_HEAP_MB}`,
      max_memory_restart: AUTH_MAX_MEMORY,
      env: {
        NODE_ENV: "production",
        SUPABASE_URL_USERS: process.env.SUPABASE_URL_USERS,
        JWT_SECRET: process.env.JWT_SECRET,
        JWT_EXPIRATION_TIME: process.env.JWT_EXPIRATION_TIME,
        // Segredo do token do widget do LHG Help Desk (GET /api/helpdesk/token).
        // Separado do JWT_SECRET; sem ele o endpoint responde 503.
        HELPDESK_JWT_SECRET: process.env.HELPDESK_JWT_SECRET,
        PORT_AUTH: 3005,
      },
      env_production: {
        PORT_AUTH: 3005,
      },
    },
  ],
  deploy: {
    production: {
      post_deploy: "npm install && npm run build",
    },
  },
};
