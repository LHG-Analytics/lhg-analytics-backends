// Testes do /health agregado do proxy (Health Check Path do Render).
// Rodar a partir da raiz do repo: node --test test/
// Usa servidores falsos no lugar do auth e do lhg-api; não precisa de banco.
// Os prazos são encurtados por env (sondagem a cada 100 ms, prazo de 300 ms,
// janela de 1,5 s) para simular em segundos o warmup lento e o processo travado.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";

const INTERVALO = 100;
const PRAZO = 300;
const JANELA = 1500;
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

// Servidor falso cujo comportamento muda durante o teste.
function fakeServer() {
  const state = { status: 200, delayMs: 0, hits: 0 };
  const server = http.createServer((_req, res) => {
    state.hits += 1;
    setTimeout(() => {
      res.writeHead(state.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: state.status === 200 ? "ok" : "x" }));
    }, state.delayMs);
  });
  return { state, server };
}

const procs = [];
const servers = [];

async function subirProxy(pAuth, pApi) {
  const pProxy = await freePort();
  const proc = spawn(process.execPath, ["server.mjs"], {
    env: {
      ...process.env,
      PORT: String(pProxy),
      HEALTH_AUTH_URL: `http://127.0.0.1:${pAuth}/api/health`,
      HEALTH_API_URL: `http://127.0.0.1:${pApi}/health`,
      HEALTH_PROBE_INTERVAL_MS: String(INTERVALO),
      HEALTH_PROBE_TIMEOUT_MS: String(PRAZO),
      HEALTH_STALE_MS: String(JANELA),
    },
    stdio: "ignore",
  });
  procs.push(proc);
  const base = `http://127.0.0.1:${pProxy}`;
  for (let i = 0; i < 150; i++) {
    try {
      await fetch(base + "/health");
      return base;
    } catch {
      await esperar(100);
    }
  }
  throw new Error("proxy não subiu");
}

async function subirFake() {
  const f = fakeServer();
  const port = await freePort();
  await new Promise((r) => f.server.listen(port, r));
  servers.push(f.server);
  return { ...f, port };
}

const auth = await subirFake();
const api = await subirFake();
let base;

const get = async (path, b = base) => {
  const r = await fetch(b + path);
  return { status: r.status, body: await r.json() };
};

// Espera o estado em segundo plano refletir a mudança (algumas sondagens).
const assentar = () => esperar(INTERVALO + PRAZO + 200);

before(async () => {
  base = await subirProxy(auth.port, api.port);
  await assentar();
});

after(() => {
  for (const p of procs) p.kill();
  for (const s of servers) s.close();
});

test("200 quando auth e lhg-api respondem ao liveness", async () => {
  const r = await get("/health");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { status: "ok", checks: { auth: "ok", api: "ok" } });
});

test("503 NA HORA indicando quem caiu quando um processo responde erro", async () => {
  api.state.status = 500;
  await assentar();
  const r = await get("/health");
  assert.equal(r.status, 503);
  assert.deepEqual(r.body.checks, { auth: "ok", api: "down" });
  api.state.status = 200;
  await assentar();
  assert.equal((await get("/health")).status, 200);
});

test("warmup lento (mais que o prazo, menos que a janela) NÃO reprova o health", async () => {
  // O lhg-api passa ~1 s respondendo além do prazo de cada sondagem.
  api.state.delayMs = PRAZO * 2;
  const vistos = [];
  const t0 = Date.now();
  while (Date.now() - t0 < JANELA * 0.6) {
    const r = await get("/health");
    vistos.push(r.status);
    await esperar(100);
  }
  assert.ok(vistos.every((s) => s === 200), `houve reprovação no warmup: ${vistos}`);
  const r = await get("/health");
  assert.equal(r.body.checks.api, "slow");
  api.state.delayMs = 0;
  await assentar();
  assert.deepEqual((await get("/health")).body.checks, { auth: "ok", api: "ok" });
});

test("processo travado além da janela → 503 (o Render reinicia)", async () => {
  auth.state.delayMs = 60_000; // não responde mais
  await esperar(JANELA + PRAZO + INTERVALO + 300);
  const r = await get("/health");
  assert.equal(r.status, 503);
  assert.equal(r.body.checks.auth, "down");
  auth.state.delayMs = 0;
  // A sondagem presa termina no prazo; a seguinte já pega o 200.
  await esperar(PRAZO + INTERVALO + 300);
  assert.equal((await get("/health")).status, 200);
});

test("no boot, sem nenhum 200 ainda, lento conta como down (não recebe tráfego)", async () => {
  const lento = await subirFake();
  lento.state.delayMs = 60_000;
  const b = await subirProxy(auth.port, lento.port);
  await assentar();
  const r = await get("/health", b);
  assert.equal(r.status, 503);
  assert.equal(r.body.checks.api, "down");
});

test("o /health responde na hora, sem esperar as sondagens", async () => {
  api.state.delayMs = PRAZO * 2;
  const t0 = Date.now();
  await get("/health");
  assert.ok(Date.now() - t0 < 200, "o /health esperou a sondagem");
  api.state.delayMs = 0;
  await assentar();
});

test("resposta sem versão, host ou detalhe interno", async () => {
  const r = await get("/health");
  assert.deepEqual(Object.keys(r.body).sort(), ["checks", "status"]);
  assert.doesNotMatch(JSON.stringify(r.body), /127\.0\.0\.1|localhost|\d+\.\d+\.\d+/);
});
