import "module-alias/register.js";
import http from "node:http";
import express from "express";
import { createProxyMiddleware } from "http-proxy-middleware";

const app = express();

// ============================================================================
// Health agregado (LIVENESS) — Health Check Path do Render.
// Responde 200 só se o authentication (:3005) e o lhg-api (:3010) responderem
// aos seus healthchecks de liveness, que NÃO tocam banco (uma oscilação do
// Supabase/AUTOMO não pode fazer o Render reiniciar a instância em loop).
// A resposta não traz versão, host nem detalhe interno.
//
// LENTO não é PARADO. No warmup do boot o lhg-api passa minutos com o event
// loop ocupado e responde devagar; em 28/11/2026 um probe de 2 s reprovou o
// health por ~1 min e o Render reiniciou a instância inteira (502 em produção).
// Por isso os alvos são sondados EM SEGUNDO PLANO e o /health responde na hora,
// com o último estado de cada um:
//   - respondeu 200                         → ok
//   - erro explícito (≠ 200, conexão recusada) → down NA HORA (como antes)
//   - sem resposta no prazo (lento)         → "slow", que ainda conta como vivo
//     enquanto o último 200 tiver menos de HEALTH_STALE_MS; passou disso é
//     processo travado → down
//   - nunca respondeu 200 (boot)            → down: o Render só manda tráfego
//     para a instância nova depois que os dois processos responderem.
// ============================================================================
// As variáveis existem só para os testes.
const num = (v, padrao) => (Number(v) > 0 ? Number(v) : padrao);
const HEALTH_PROBE_INTERVAL_MS = num(process.env.HEALTH_PROBE_INTERVAL_MS, 5000);
const HEALTH_PROBE_TIMEOUT_MS = num(process.env.HEALTH_PROBE_TIMEOUT_MS, 10000);
const HEALTH_STALE_MS = num(process.env.HEALTH_STALE_MS, 120000);
// Os dois alvos são LIVENESS e não tocam banco: o /api/health do auth só
// responde {status:'ok'} e o /health do lhg-api só lê o registro ESTÁTICO de
// unidades (sem pool, sem query).
const HEALTH_TARGETS = {
  auth: process.env.HEALTH_AUTH_URL || "http://127.0.0.1:3005/api/health",
  api: process.env.HEALTH_API_URL || "http://127.0.0.1:3010/health",
};

/** Uma sondagem: "ok" (200), "lento" (sem resposta no prazo) ou "erro". */
function probe(url) {
  return new Promise((resolve) => {
    let fim = false;
    const responder = (r) => {
      if (!fim) {
        fim = true;
        resolve(r);
      }
    };
    const req = http.get(url, { timeout: HEALTH_PROBE_TIMEOUT_MS }, (res) => {
      res.resume(); // descarta o corpo
      responder(res.statusCode === 200 ? "ok" : "erro");
    });
    req.on("timeout", () => {
      responder("lento");
      req.destroy();
    });
    req.on("error", () => responder("erro"));
  });
}

// Último resultado e hora do último 200 de cada alvo.
const healthState = Object.fromEntries(
  Object.keys(HEALTH_TARGETS).map((n) => [n, { ultimo: null, ultimoOk: null }])
);

// Uma sondagem por vez por alvo: a próxima só sai depois que a anterior acabar.
function vigiar(nome) {
  probe(HEALTH_TARGETS[nome]).then((r) => {
    const s = healthState[nome];
    s.ultimo = r;
    if (r === "ok") s.ultimoOk = Date.now();
    setTimeout(() => vigiar(nome), HEALTH_PROBE_INTERVAL_MS).unref();
  });
}
Object.keys(HEALTH_TARGETS).forEach(vigiar);

/** "ok", "slow" (lento, mas com um 200 recente) ou "down". */
function situacao({ ultimo, ultimoOk }) {
  if (ultimo === "ok") return "ok";
  if (ultimo === "lento" && ultimoOk !== null && Date.now() - ultimoOk < HEALTH_STALE_MS) return "slow";
  return "down";
}

app.get("/health", (_req, res) => {
  const checks = Object.fromEntries(
    Object.entries(healthState).map(([n, s]) => [n, situacao(s)])
  );
  const ok = Object.values(checks).every((c) => c !== "down");
  res.set("Cache-Control", "no-store");
  res.status(ok ? 200 : 503).json({ status: ok ? "ok" : "down", checks });
});

// ============================================================================
// Topologia pós-migração multi-tenant (2026-07-25) — entrypoint público.
//   /auth/api/{Company|Bookings|Restaurant|Governance}/*  → lhg-api Consolidated (:3010)
//   /auth/api/*  (login/refresh/logout/me/users)          → authentication (:3005)
//   /lhg/*       (rota canônica nova: /lhg/{unit}/api/...) → lhg-api (:3010)
//   /{unit}/{prefixo}/api/*  (compat com paths ANTIGOS)   → lhg-api (:3010)
// ============================================================================

// Consolidated: os KPIs consolidados migraram do authentication para o lhg-api.
// Este interceptor (registrado ANTES do /auth genérico) manda só os KPIs para o
// lhg-api; login/refresh/logout/me/users continuam no serviço de autenticação.
const CONSOLIDATED_KPIS = /^\/(Company|Bookings|Restaurant|Governance)\//;
// xfwd: anexa ao X-Forwarded-For o endereço de quem chegou ao proxy (o
// balanceador do Render). O auth usa `trust proxy` = 3 saltos para achar o IP
// real do cliente (ver authentication/src/common/trust-proxy.ts).
app.use(
  "/auth/api",
  createProxyMiddleware({
    changeOrigin: true,
    xfwd: true,
    router: (req) =>
      CONSOLIDATED_KPIS.test(req.url)
        ? "http://localhost:3010"
        : "http://localhost:3005",
    pathRewrite: (path) =>
      CONSOLIDATED_KPIS.test(path) ? `/api/consolidated${path}` : `/api${path}`,
  })
);

// Auth genérico — remove "/auth" antes de enviar ao Nest (que escuta em /api).
app.use(
  "/auth",
  createProxyMiddleware({
    target: "http://localhost:3005",
    changeOrigin: true,
    xfwd: true, // ver comentário do /auth/api acima
    secure: false,
    pathRewrite: {
      "^/auth": "", // remove "/auth" da URL
    },
    onProxyReq: (proxyReq, req) => {
      if (req.headers["authorization"]) {
        proxyReq.setHeader("Authorization", req.headers["authorization"]);
      }
    },
  })
);

// Rota canônica nova do backend multi-tenant (lhg-api): /lhg/{unit}/api/...
app.use(
  "/lhg",
  createProxyMiddleware({
    target: "http://localhost:3010",
    changeOrigin: true,
    pathRewrite: { "^/lhg": "" },
  })
);

// ============================================================================
// COMPAT: preserva os paths ANTIGOS do frontend (/{unit}/{prefixo}/api/...),
// reescrevendo para o padrão do lhg-api (/{unit}/api/...). Rede de segurança
// enquanto o frontend não estiver 100% no formato novo (/lhg/...). Quando essa
// migração se confirmar, este bloco pode ser removido.
// OBS: o http-proxy-middleware recebe a URL já SEM o prefixo do mount (/{unit}),
// então o rewrite opera sobre /{prefixo}/api/...
// ============================================================================
const UNIT_PREFIXES = {
  lush_ipiranga: "ipiranga",
  lush_lapa: "lapa",
  tout: "tout",
  andar_de_cima: "andar_de_cima",
  liv: "liv",
  altana: "altana",
};
for (const [unit, prefix] of Object.entries(UNIT_PREFIXES)) {
  app.use(
    `/${unit}`,
    createProxyMiddleware({
      target: "http://localhost:3010",
      changeOrigin: true,
      pathRewrite: { [`^/${prefix}/api`]: `/${unit}/api` },
    })
  );
}

const port = process.env.PORT || 3000;
app.listen(port, "0.0.0.0", () => {
  console.log(`🚀 Proxy rodando na porta ${port}`);
});
