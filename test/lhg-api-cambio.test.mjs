// Câmbio USD→BRL do LIV pela app.cambio_dia do CRM (a mesma taxa do CRM):
// regras puras (cambio.ts), o SQL que aplica a taxa registro a registro, os
// builders do consolidado e o serviço (com uma fonte FALSA, sem banco).
// Rodar depois do build: node --test test/*.test.mjs
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(new URL("../lhg-api/package.json", import.meta.url));
require("reflect-metadata");
const c = require("../lhg-api/dist/consolidated/utils/cambio.js");
const { CurrencyConversionService, SQL_CAMBIO, hojeEmQuito } = require(
  "../lhg-api/dist/consolidated/utils/currency-conversion.service.js",
);
const company = require("../lhg-api/dist/consolidated/company/sql/company.queries.js");
const bookings = require("../lhg-api/dist/consolidated/bookings/sql/bookings.queries.js");
const restaurant = require("../lhg-api/dist/consolidated/restaurant/sql/restaurant.queries.js");

const L = (dia, venda) => ({ dia, venda });

describe("cambio: datas", () => {
  test("somarDias atravessa mês e ano em UTC", () => {
    assert.equal(c.somarDias("2026-12-31", 1), "2027-01-01");
    assert.equal(c.somarDias("2026-03-01", -1), "2026-02-28");
    assert.throws(() => c.somarDias("31/12/2026", 1));
  });
  test("isoDeBr e diasEntre", () => {
    assert.equal(c.isoDeBr("09/12/2026"), "2026-12-09");
    assert.equal(c.diasEntre("2026-12-01", "2026-12-31"), 30);
    assert.throws(() => c.isoDeBr("2026-12-09"));
  });
  test("janela começa 1 dia antes (00h-05h59 do 1º dia é do dia comercial anterior)", () => {
    assert.deepEqual(c.janelaDoPeriodo("2026-12-01", "2026-12-07"), { desde: "2026-11-30", ate: "2026-12-07" });
    assert.throws(() => c.janelaDoPeriodo("2026-12-07", "2026-12-01"));
  });
});

describe("cambio: montarTaxas", () => {
  const HOJE = "2026-12-17";
  test("uma taxa por dia, na ordem", () => {
    const { taxas, faltando } = c.montarTaxas(
      "2026-12-10",
      "2026-12-12",
      [L("2026-12-12", 5.3), L("2026-12-10", 5.1), L("2026-12-11", 5.2)],
      HOJE,
    );
    assert.deepEqual(taxas, { inicio: "2026-12-10", taxas: [5.1, 5.2, 5.3] });
    assert.deepEqual(faltando, []);
  });
  test("linha que falta usa a última anterior (até 3 dias) e é registrada", () => {
    const { taxas, faltando } = c.montarTaxas(
      "2026-12-10",
      "2026-12-14",
      [L("2026-12-10", 5.1), L("2026-12-14", 5.4)],
      HOJE,
    );
    assert.deepEqual(taxas.taxas, [5.1, 5.1, 5.1, 5.1, 5.4]);
    assert.deepEqual(faltando, ["2026-12-11", "2026-12-12", "2026-12-13"]);
  });
  test("a linha anterior ao período (a da consulta UNION) cobre o começo", () => {
    const { taxas, faltando } = c.montarTaxas("2026-12-10", "2026-12-11", [L("2026-12-08", 5.0), L("2026-12-11", 5.2)], HOJE);
    assert.deepEqual(taxas.taxas, [5.0, 5.2]);
    assert.deepEqual(faltando, ["2026-12-10"]);
  });
  test("mais de 3 dias sem taxa: erro (não publica número que o CRM não publica)", () => {
    assert.throws(
      () => c.montarTaxas("2026-12-10", "2026-12-15", [L("2026-12-10", 5.1), L("2026-12-15", 5.4)], HOJE),
      /2026-12-14/,
    );
    assert.throws(() => c.montarTaxas("2026-12-10", "2026-12-10", [], HOJE), /sem taxa/);
  });
  test("dias depois de hoje repetem a última, sem erro nem registro", () => {
    const { taxas, faltando } = c.montarTaxas("2026-12-16", "2026-12-31", [L("2026-12-16", 5.5), L("2026-12-17", 5.6)], HOJE);
    assert.equal(taxas.taxas.length, 16);
    assert.ok(taxas.taxas.slice(1).every((x) => x === 5.6));
    assert.deepEqual(faltando, []);
  });
  test("linha inválida é recusada", () => {
    assert.throws(() => c.montarTaxas("2026-12-10", "2026-12-10", [L("2026-12-10", 0)], HOJE));
    assert.throws(() => c.montarTaxas("2026-12-10", "2026-12-10", [L("2026-12-10", NaN)], HOJE));
  });
  test("taxaDoDia limita à janela", () => {
    const t = { inicio: "2026-12-10", taxas: [5.1, 5.2] };
    assert.equal(c.taxaDoDia(t, "2026-12-11"), 5.2);
    assert.equal(c.taxaDoDia(t, "2026-12-01"), 5.1);
    assert.equal(c.taxaDoDia(t, "2026-12-30"), 5.2);
  });
});

describe("cambio: sqlComTaxa", () => {
  const T = { inicio: "2026-11-30", taxas: [5.1, 5.25, 5.3] };
  test("sem taxas (unidade em BRL), devolve a expressão intacta", () => {
    assert.equal(c.sqlComTaxa("la.valortotal", "la.datainicialdaocupacao"), "la.valortotal");
  });
  test("com taxas: multiplica pela taxa do dia comercial (corte das 6h), índice limitado", () => {
    const s = c.sqlComTaxa("la.valortotal", "la.datainicialdaocupacao", T);
    assert.equal(
      s,
      "((la.valortotal) * (ARRAY[5.1,5.25,5.3]::numeric[])[LEAST(GREATEST((DATE(la.datainicialdaocupacao - INTERVAL '6 hours') - DATE '2026-11-30') + 1, 1), 3)])",
    );
  });
  test("recusa taxas inválidas (nunca entra texto livre no SQL)", () => {
    assert.throws(() => c.sqlComTaxa("x", "y", { inicio: "2026-11-30'; drop", taxas: [5] }));
    assert.throws(() => c.sqlComTaxa("x", "y", { inicio: "2026-11-30", taxas: [] }));
    assert.throws(() => c.sqlComTaxa("x", "y", { inicio: "2026-11-30", taxas: [5, -1] }));
    assert.throws(() => c.sqlComTaxa("x", "y", { inicio: "2026-11-30", taxas: [Infinity] }));
  });
});

describe("cambio: builders do consolidado", () => {
  const T = { inicio: "2026-11-30", taxas: [5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8] };
  const arr = (s) => (s.match(/ARRAY\[/g) || []).length;
  // [builder, quantas expressões de valor ele converte]
  const casos = [
    [company.getBigNumbersSQL, 3],
    [company.getRevenueByDateSQL, 3],
    [company.getTrevparByDateSQL, 1],
    [company.getRevparByDateSQL, 1],
    [company.getSaleDirectSQL, 2],
    [bookings.getBookingsBigNumbersSQL, 4],
    [bookings.getBillingByDateSQL, 2],
    [bookings.getEcommerceBigNumbersSQL, 3],
    [bookings.getEcommerceByDateSQL, 1],
    [restaurant.getRestaurantBigNumbersSQL, 1],
    [restaurant.getTotalSalesAndRevenueSQL, 3],
    [restaurant.getRevenueAbByDateSQL, 1],
    [restaurant.getTotalRevenueByDateSQL, 3],
  ];
  for (const [fn, n] of casos) {
    test(`${fn.name}: sem taxas não muda; com taxas converte ${n} valor(es)`, () => {
      const semFx = fn("liv", "01/12/2026", "07/12/2026");
      assert.equal(arr(semFx), 0);
      assert.doesNotMatch(semFx, /INTERVAL '6 hours'/);
      const comFx = fn("liv", "01/12/2026", "07/12/2026", T);
      assert.equal(arr(comFx), n);
      assert.match(comFx, /DATE '2026-11-30'/);
    });
  }
  test("a unidade em BRL gera o MESMO SQL de antes (sem taxas)", () => {
    assert.equal(company.getBigNumbersSQL("tout", "01/12/2026", "07/12/2026"), company.getBigNumbersSQL("tout", "01/12/2026", "07/12/2026", undefined));
  });
});

describe("CurrencyConversionService (fonte falsa)", () => {
  const AGORA = new Date("2026-12-17T15:00:00Z"); // 10h em Quito
  function fonteFalsa(linhas) {
    const chamadas = [];
    return {
      chamadas,
      falhar: false,
      async linhas(desde, ate) {
        chamadas.push([desde, ate]);
        if (this.falhar) throw new Error("conexão recusada");
        return linhas.filter((l) => l.dia <= ate);
      },
    };
  }
  const linhas = [];
  for (let d = "2026-11-25"; d <= "2026-12-17"; d = c.somarDias(d, 1)) linhas.push(L(d, 5 + c.diasEntre("2026-11-25", d) / 100));

  test("unidade em BRL: undefined, sem tocar na fonte", async () => {
    const s = new CurrencyConversionService();
    const f = fonteFalsa(linhas);
    s.usarFonte(f, () => AGORA);
    assert.equal(await s.taxasDoPeriodo("tout", "01/12/2026", "07/12/2026"), undefined);
    assert.equal(f.chamadas.length, 0);
    assert.equal(s.converte("liv"), true);
    assert.equal(s.converte("lush_lapa"), false);
  });
  test("LIV: busca [início−1, fim], uma taxa por dia, com cache de 1 h", async () => {
    const s = new CurrencyConversionService();
    const f = fonteFalsa(linhas);
    let agora = AGORA;
    s.usarFonte(f, () => agora);
    const t = await s.taxasDoPeriodo("liv", "01/12/2026", "07/12/2026");
    assert.deepEqual(f.chamadas, [["2026-11-30", "2026-12-07"]]);
    assert.equal(t.inicio, "2026-11-30");
    assert.equal(t.taxas.length, 8);
    assert.equal(t.taxas[0], 5.05);
    await s.taxasDoPeriodo("liv", "01/12/2026", "07/12/2026");
    assert.equal(f.chamadas.length, 1, "cache");
    agora = new Date(AGORA.getTime() + 61 * 60 * 1000);
    await s.taxasDoPeriodo("liv", "01/12/2026", "07/12/2026");
    assert.equal(f.chamadas.length, 2, "cache vencido relê");
  });
  test("fonte fora: usa o cache vencido; sem cache, erro (nada de taxa fixa)", async () => {
    const s = new CurrencyConversionService();
    const f = fonteFalsa(linhas);
    let agora = AGORA;
    s.usarFonte(f, () => agora);
    const t = await s.taxasDoPeriodo("liv", "01/12/2026", "07/12/2026");
    f.falhar = true;
    agora = new Date(AGORA.getTime() + 2 * 60 * 60 * 1000);
    assert.deepEqual(await s.taxasDoPeriodo("liv", "01/12/2026", "07/12/2026"), t);
    await assert.rejects(s.taxasDoPeriodo("liv", "02/12/2026", "07/12/2026"), /câmbio indisponível/);
  });
  test("sem a tabela até hoje (backfill ausente): erro, o LIV sai do consolidado", async () => {
    const s = new CurrencyConversionService();
    s.usarFonte(fonteFalsa(linhas.filter((l) => l.dia >= "2026-12-11")), () => AGORA);
    await assert.rejects(s.taxasDoPeriodo("liv", "01/11/2026", "30/11/2026"), /sem taxa/);
  });
  test("hojeEmQuito usa o fuso de Quito (UTC−5)", () => {
    assert.equal(hojeEmQuito(new Date("2026-12-18T03:00:00Z")), "2026-12-17");
    assert.equal(hojeEmQuito(new Date("2026-12-18T06:00:00Z")), "2026-12-18");
  });
  test("o SQL lê só a app.cambio_dia em USD, com parâmetros, e a última linha anterior", () => {
    assert.match(SQL_CAMBIO, /FROM app\.cambio_dia/);
    assert.match(SQL_CAMBIO, /moeda = 'USD' AND dia BETWEEN \$1::date AND \$2::date/);
    assert.match(SQL_CAMBIO, /dia < \$1::date ORDER BY dia DESC LIMIT 1/);
    assert.doesNotMatch(SQL_CAMBIO, /\bSET\b/i);
  });
});
