// "Sessões revogadas a partir de X" no lhg-api: o guard recusa o access_token
// emitido antes de um logout no HUB, e o poller lê as revogações do
// authentication (endpoint interno, credencial derivada do JWT_SECRET).
// Rodar depois do build (usa lhg-api/dist). Segredo de TESTE gerado aqui.
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("reflect-metadata");
const jwt = require("jsonwebtoken");
const sr = require("../lhg-api/dist/auth/sessoes-revogadas.js");
const { SessoesRevogadasService } = require("../lhg-api/dist/auth/sessoes-revogadas.service.js");
const { JwtAuthGuard } = require("../lhg-api/dist/auth/jwt-auth.guard.js");

const SEGREDO = crypto.randomBytes(32).toString("hex");
process.env.JWT_SECRET = SEGREDO;

const REV_MS = 1_800_000_000_500;
const REV_S = Math.floor(REV_MS / 1000);
const base = { id: 7, email: "p@example.invalid", name: "P", unit: "LHG", role: "ADMIN" };
const token = (iat) => jwt.sign({ ...base, iat }, SEGREDO, { expiresIn: 10 ** 9 });
const ctx = (tok) => {
  const req = { cookies: { access_token: tok }, headers: {} };
  return {
    req,
    c: {
      getHandler: () => null,
      getClass: () => null,
      switchToHttp: () => ({ getRequest: () => req }),
    },
  };
};
const guard = new JwtAuthGuard({ getAllAndOverride: () => false });

describe("guard do lhg-api", () => {
  beforeEach(() => sr.limparRevogacoes());

  test("token anterior à revogação → 401; mesmo segundo ou depois → passa", () => {
    sr.registrarRevogacao(7, REV_MS);
    assert.throws(() => guard.canActivate(ctx(token(REV_S - 1)).c), /Sessão encerrada/);
    const { c, req } = ctx(token(REV_S));
    assert.equal(guard.canActivate(c), true);
    assert.equal(req.user.id, 7);
  });

  test("sem revogação da pessoa: passa como antes", () => {
    sr.registrarRevogacao(99, REV_MS);
    assert.equal(guard.canActivate(ctx(token(REV_S - 1000)).c), true);
  });
});

describe("poller das revogações", () => {
  let srv;
  let pedidos = [];
  let responder = 200;
  before(async () => {
    srv = http.createServer((req, res) => {
      pedidos.push(req);
      const ok = req.headers["x-lhg-interno"] === sr.chaveInterna(SEGREDO);
      if (!ok || responder !== 200) {
        res.writeHead(ok ? responder : 401).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ agora: Date.now(), itens: [{ id: 7, em: REV_MS }] }));
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    process.env.SESSOES_REVOGADAS_URL = `http://127.0.0.1:${srv.address().port}/api/internal/sessoes-revogadas`;
  });
  after(() => {
    srv.close();
    delete process.env.SESSOES_REVOGADAS_URL;
  });
  beforeEach(() => {
    sr.limparRevogacoes();
    pedidos = [];
    responder = 200;
  });

  test("lê com a credencial derivada (não o segredo) e alimenta o mapa; o cursor avança", async () => {
    const s = new SessoesRevogadasService();
    await s.ler();
    assert.equal(sr.sessaoRevogada(7, REV_S - 1), true);
    assert.ok(!pedidos[0].headers["x-lhg-interno"].includes(SEGREDO));
    await s.ler();
    assert.match(pedidos[1].url, new RegExp(`desde=${REV_MS}`));
  });

  test("authentication fora (500): mantém o mapa atual e não derruba ninguém", async () => {
    sr.registrarRevogacao(5, REV_MS);
    responder = 500;
    const s = new SessoesRevogadasService();
    await s.ler();
    assert.equal(sr.sessaoRevogada(5, REV_S - 1), true);
    assert.equal(sr.sessaoRevogada(7, REV_S - 1), false);
  });
});
