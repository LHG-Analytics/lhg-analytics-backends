// Categorias de suíte: o consolidado usa a MESMA lista do tenant registry
// (fonte única). A cópia antiga divergiu (Lush Lapa sem as SUBLIME até 10/2026)
// e a Altana ficou sem a ALT (14) em todos os KPIs até 12/2026.
// Rodar depois do build: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("reflect-metadata");
const { TENANTS } = require("../lhg-api/dist/tenant/tenant.registry.js");
const { UNIT_CONFIGS } = require("../lhg-api/dist/consolidated/database/database.interfaces.js");
const { getCategoryIds } = require("../lhg-api/dist/consolidated/company/sql/company.queries.js");

test("todas as unidades do consolidado têm a MESMA lista de categorias do registry", () => {
  const unidades = Object.keys(UNIT_CONFIGS);
  assert.equal(unidades.length, 12);
  for (const u of unidades) {
    assert.ok(TENANTS[u], `${u} fora do registry`);
    assert.deepEqual(UNIT_CONFIGS[u].suiteConfig.categoryIds, TENANTS[u].suiteCategoryIds, u);
  }
});

test("Altana: a ALT (14) está na lista; a GERENCIA (13) não", () => {
  const ids = TENANTS.altana.suiteCategoryIds;
  assert.ok(ids.includes(14));
  assert.ok(!ids.includes(13));
  assert.deepEqual(ids, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14]);
  assert.match(getCategoryIds("altana"), /\b14\b/);
});

test("Lush Lapa: as SUBLIME (13 e 14) seguem nas duas visões", () => {
  for (const id of [13, 14]) {
    assert.ok(TENANTS.lush_lapa.suiteCategoryIds.includes(id));
    assert.ok(UNIT_CONFIGS.lush_lapa.suiteConfig.categoryIds.includes(id));
  }
});
