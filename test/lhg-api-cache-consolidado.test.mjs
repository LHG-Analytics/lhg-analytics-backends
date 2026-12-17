// Invalidação SÓ do Consolidado: apaga "consolidated" e "consolidated_<unidade>"
// e deixa o cache das unidades intacto (limpar tudo depois de deploy já
// derrubou a produção). As rotas que APAGAM cache exigem X-Cache-Admin-Token
// (CACHE_ADMIN_TOKEN); sem a variável, ficam desligadas (404).
// Sem REDIS_URL: Map em memória. Token de TESTE gerado na hora.
// Rodar depois do build: node --test test/*.test.mjs
import { test, describe, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("reflect-metadata");
const { KpiCacheService } = require("../lhg-api/dist/cache/kpi-cache.service.js");
const { CachePeriodEnum } = require("../lhg-api/dist/cache/cache.interfaces.js");
const { CacheController } = require("../lhg-api/dist/cache/cache.controller.js");
const { conferirTokenCache, CACHE_ADMIN_HEADER } = require("../lhg-api/dist/cache/cache-admin-token.js");

const CUSTOM = CachePeriodEnum.CUSTOM;
const P = { start: new Date("2026-12-01T09:00:00Z"), end: new Date("2026-12-08T08:59:59Z") };
const TOKEN = crypto.randomBytes(32).toString("hex");
const antes = process.env.CACHE_ADMIN_TOKEN;
after(() => {
  if (antes === undefined) delete process.env.CACHE_ADMIN_TOKEN;
  else process.env.CACHE_ADMIN_TOKEN = antes;
});

async function popular(cache) {
  for (const unit of ["consolidated", "consolidated_liv", "lush_lapa", "liv"]) {
    await cache.getOrCalculate(unit, "company", CUSTOM, async () => ({ unit, v: 1 }), P);
  }
}
const emCache = async (cache, unit) =>
  (await cache.getOrCalculate(unit, "company", CUSTOM, async () => ({ unit, v: 2 }), P)).fromCache;
const naoReaquece = { get: () => assert.fail("não deve reaquecer") };

test("invalidateConsolidado apaga só o consolidado (geral e por unidade)", async () => {
  const cache = new KpiCacheService();
  await popular(cache);
  assert.equal(await cache.invalidateConsolidado(), 2);
  assert.equal(await emCache(cache, "consolidated"), false);
  assert.equal(await emCache(cache, "consolidated_liv"), false);
  assert.equal(await emCache(cache, "lush_lapa"), true, "unidade intacta");
  assert.equal(await emCache(cache, "liv"), true, "o LIV por unidade também fica");
});

describe("token de admin do cache", () => {
  beforeEach(() => {
    process.env.CACHE_ADMIN_TOKEN = TOKEN;
  });

  test("conferirTokenCache: ok, recusado e sem_config", () => {
    assert.equal(CACHE_ADMIN_HEADER, "x-cache-admin-token");
    assert.equal(conferirTokenCache(TOKEN), "ok");
    assert.equal(conferirTokenCache(TOKEN + "x"), "recusado");
    assert.equal(conferirTokenCache(TOKEN.slice(0, -1)), "recusado");
    assert.equal(conferirTokenCache(undefined), "recusado");
    assert.equal(conferirTokenCache(""), "recusado");
    assert.equal(conferirTokenCache(["a"]), "recusado");
    assert.equal(conferirTokenCache(TOKEN, {}), "sem_config");
    assert.equal(conferirTokenCache("x".repeat(31), { CACHE_ADMIN_TOKEN: "x".repeat(31) }), "sem_config", "curto = desligado");
  });

  test("clear-consolidated com o token: apaga só o consolidado e não reaquece", async () => {
    const cache = new KpiCacheService();
    await popular(cache);
    const ctrl = new CacheController(cache, naoReaquece, {});
    const r = await ctrl.clearConsolidated(TOKEN);
    assert.equal(r.cleared, 2);
    assert.equal(await emCache(cache, "lush_lapa"), true);
  });

  test("clear-consolidated sem token ou com token errado: 401 e NADA apagado", async () => {
    const cache = new KpiCacheService();
    await popular(cache);
    const ctrl = new CacheController(cache, naoReaquece, {});
    for (const t of [undefined, "", "errado", TOKEN.toUpperCase()]) {
      await assert.rejects(ctrl.clearConsolidated(t), (e) => e.getStatus() === 401);
    }
    assert.equal(await emCache(cache, "consolidated"), true, "nada apagado");
  });

  test("clear (tudo) sem token: 401 e NADA apagado", async () => {
    const cache = new KpiCacheService();
    await popular(cache);
    const ctrl = new CacheController(cache, naoReaquece, {});
    await assert.rejects(ctrl.clearCache(undefined), (e) => e.getStatus() === 401);
    await assert.rejects(ctrl.clearCache("errado"), (e) => e.getStatus() === 401);
    assert.equal(await emCache(cache, "lush_lapa"), true);
    assert.equal(await emCache(cache, "consolidated"), true);
  });

  test("sem CACHE_ADMIN_TOKEN no ambiente: as duas rotas ficam desligadas (404)", async () => {
    delete process.env.CACHE_ADMIN_TOKEN;
    const cache = new KpiCacheService();
    await popular(cache);
    const ctrl = new CacheController(cache, naoReaquece, {});
    await assert.rejects(ctrl.clearConsolidated(TOKEN), (e) => e.getStatus() === 404);
    await assert.rejects(ctrl.clearCache(TOKEN), (e) => e.getStatus() === 404);
    assert.equal(await emCache(cache, "lush_lapa"), true);
  });
});
