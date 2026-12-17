// Invalidação SÓ do Consolidado: apaga "consolidated" e "consolidated_<unidade>"
// e deixa o cache das unidades intacto (limpar tudo depois de deploy já
// derrubou a produção). Sem REDIS_URL: Map em memória.
// Rodar depois do build: node --test test/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("reflect-metadata");
const { KpiCacheService } = require("../lhg-api/dist/cache/kpi-cache.service.js");
const { CachePeriodEnum } = require("../lhg-api/dist/cache/cache.interfaces.js");
const { CacheController } = require("../lhg-api/dist/cache/cache.controller.js");

const CUSTOM = CachePeriodEnum.CUSTOM;
const P = { start: new Date("2026-12-01T09:00:00Z"), end: new Date("2026-12-08T08:59:59Z") };

async function popular(cache) {
  for (const unit of ["consolidated", "consolidated_liv", "lush_lapa", "liv"]) {
    await cache.getOrCalculate(unit, "company", CUSTOM, async () => ({ unit, v: 1 }), P);
  }
}
const emCache = async (cache, unit) =>
  (await cache.getOrCalculate(unit, "company", CUSTOM, async () => ({ unit, v: 2 }), P)).fromCache;

test("invalidateConsolidado apaga só o consolidado (geral e por unidade)", async () => {
  const cache = new KpiCacheService();
  await popular(cache);
  assert.equal(await cache.invalidateConsolidado(), 2);
  assert.equal(await emCache(cache, "consolidated"), false);
  assert.equal(await emCache(cache, "consolidated_liv"), false);
  assert.equal(await emCache(cache, "lush_lapa"), true, "unidade intacta");
  assert.equal(await emCache(cache, "liv"), true, "o LIV por unidade também fica");
});

test("POST /api/cache/clear-consolidated devolve a contagem e não reaquece", async () => {
  const cache = new KpiCacheService();
  await popular(cache);
  const ctrl = new CacheController(cache, { get: () => assert.fail("não deve reaquecer") }, {});
  const r = await ctrl.clearConsolidated();
  assert.equal(r.cleared, 2);
  assert.match(r.timestamp, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(await emCache(cache, "lush_lapa"), true);
});
