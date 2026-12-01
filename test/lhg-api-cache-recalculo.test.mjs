// Warmup que recalcula de verdade + período aberto que não sobrevive ao fim.
// Caso real (01/12/2026): o "mês atual" de 01/11–30/11 foi gravado à 00h de
// 30/11, com o dia 29 ainda em andamento (Lapa 1.698 locações). Todo warmup
// seguinte chamava o serviço, que lia a PRÓPRIA chave no cache e regravava o
// número velho com 12 h novas: novembro fechado nunca se corrigia (1.778 no
// banco). Rodar depois do build: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("reflect-metadata");
const { KpiCacheService, FOLGA_FIM_PERIODO_S } = require("../lhg-api/dist/cache/kpi-cache.service.js");
const { CachePeriodEnum } = require("../lhg-api/dist/cache/cache.interfaces.js");

const CUSTOM = CachePeriodEnum.CUSTOM;
const NOV = { start: new Date("2026-11-01T09:00:00Z"), end: new Date("2026-12-01T08:59:59Z") };

test("REPRODUZ: sem recalcular(), getOrCalculate devolve o número velho do cache", async () => {
  const cache = new KpiCacheService(); // sem REDIS_URL: Map em memória
  await cache.getOrCalculate("lush_lapa", "company", CUSTOM, async () => ({ locacoes: 1698 }), NOV);
  const r = await cache.getOrCalculate("lush_lapa", "company", CUSTOM, async () => ({ locacoes: 1778 }), NOV);
  assert.equal(r.fromCache, true);
  assert.equal(r.data.locacoes, 1698);
});

test("recalcular(): ignora o cache, calcula de novo e regrava o valor novo", async () => {
  const cache = new KpiCacheService();
  await cache.getOrCalculate("lush_lapa", "company", CUSTOM, async () => ({ locacoes: 1698 }), NOV);
  let chamadas = 0;
  const r = await cache.recalcular(() =>
    cache.getOrCalculate("lush_lapa", "company", CUSTOM, async () => (chamadas++, { locacoes: 1778 }), NOV),
  );
  assert.equal(chamadas, 1);
  assert.equal(r.fromCache, false);
  assert.equal(r.data.locacoes, 1778);
  // Fora do recalcular(), o pedido normal já recebe o número novo do cache.
  const depois = await cache.getOrCalculate("lush_lapa", "company", CUSTOM, async () => ({ locacoes: -1 }), NOV);
  assert.equal(depois.fromCache, true);
  assert.equal(depois.data.locacoes, 1778);
});

test("recalcular() vale para getOrCalculate em paralelo e aninhado, e não vaza para fora", async () => {
  const cache = new KpiCacheService();
  for (const u of ["a", "b"]) await cache.getOrCalculate(u, "company", CUSTOM, async () => "velho", NOV);
  const [a, b] = await cache.recalcular(async () => {
    await new Promise((r) => setTimeout(r, 5)); // atravessa um await
    return Promise.all(
      ["a", "b"].map((u) => cache.getOrCalculate(u, "company", CUSTOM, async () => "novo", NOV)),
    );
  });
  assert.equal(a.data, "novo");
  assert.equal(b.data, "novo");
  // Um pedido que corre AO MESMO TEMPO fora do warmup continua lendo o cache.
  const fora = await cache.getOrCalculate("a", "company", CUSTOM, async () => "outro", NOV);
  assert.equal(fora.fromCache, true);
});

test("período aberto: o TTL não passa do fim do período + folga", () => {
  const cache = new KpiCacheService();
  // 30/11 às 00h de Brasília (03:00 UTC); o período acaba 01/12 08:59:59 UTC.
  cache.agora = () => new Date("2026-11-30T03:00:00Z").getTime();
  const restante = Math.ceil((NOV.end.getTime() - cache.agora()) / 1000);
  assert.equal(cache.limitarAoFim(12 * 3600, NOV), Math.min(12 * 3600, restante + FOLGA_FIM_PERIODO_S));
  // 01/12 às 05:00 de Brasília: faltam ~1 h para o fim; vence 5 min depois do fim.
  cache.agora = () => new Date("2026-12-01T08:00:00Z").getTime();
  assert.equal(cache.limitarAoFim(12 * 3600, NOV), 3599 + FOLGA_FIM_PERIODO_S);
});

test("período fechado ou sem datas: TTL normal", () => {
  const cache = new KpiCacheService();
  cache.agora = () => new Date("2026-12-01T12:00:00Z").getTime();
  assert.equal(cache.limitarAoFim(12 * 3600, NOV), 12 * 3600);
  assert.equal(cache.limitarAoFim(600, undefined), 600);
  // Nunca abaixo de 60 s (evita gravar e vencer na hora).
  cache.agora = () => NOV.end.getTime() - 1000;
  assert.ok(cache.limitarAoFim(30, NOV) >= 60);
});

test("set() aplica o limite: no Map, o mês aberto vence no fim + folga", async () => {
  const cache = new KpiCacheService();
  cache.agora = () => new Date("2026-12-01T08:00:00Z").getTime();
  // O Map usa new Date() para o vencimento; o TTL gravado é o limitado.
  await cache.set("lush_lapa", "company", CUSTOM, { x: 1 }, NOV, 12 * 3600);
  const item = cache["cache"].get(cache.buildCacheKey("lush_lapa", "company", CUSTOM, NOV));
  const ttlGravado = Math.round((item.expiresAt.getTime() - item.cachedAt.getTime()) / 1000);
  assert.equal(ttlGravado, 3599 + FOLGA_FIM_PERIODO_S);
});
