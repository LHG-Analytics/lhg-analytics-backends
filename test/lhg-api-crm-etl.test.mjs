// Job do CRM no lhg-api (Automo → schema raw do Supabase do CRM):
// configuração, doc_hash, transformação, destino FALSO (memória), agendador
// (histórico em blocos + incremental com releitura) e — se houver
// TEST_DATABASE_URL — o gravador Pg de verdade num schema descartável.
// Pool do Automo FALSO; CPFs/cédulas GERADOS aqui (dígitos aleatórios com DV
// calculado), nomes/telefones/e-mails FICTÍCIOS. Rodar depois do build.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(new URL("../lhg-api/package.json", import.meta.url));
require("reflect-metadata");
const cfgm = require("../lhg-api/dist/crm-etl/crm-etl.config.js");
const doc = require("../lhg-api/dist/crm-etl/crm-etl.doc.js");
const tr = require("../lhg-api/dist/crm-etl/crm-etl.transformar.js");
const raw = require("../lhg-api/dist/crm-etl/crm-etl.raw.js");
const dst = require("../lhg-api/dist/crm-etl/crm-etl.destino.js");
const { CrmEtlService } = require("../lhg-api/dist/crm-etl/crm-etl.service.js");
const { getTenant } = require("../lhg-api/dist/tenant/tenant.registry.js");

const segredo = () => crypto.randomBytes(32).toString("hex");
const CHAVE = { id: "k1", segredo: segredo() };
const config = (extra = {}) =>
  cfgm.lerConfigCrmEtl({ CRM_ETL_DATABASE_URL: "postgres://falso", CRM_DOC_HMAC_KEYS: `k1:${CHAVE.segredo}`, ...extra });

/** CPF válido GERADO (9 dígitos aleatórios + DV). */
function cpfGerado() {
  for (;;) {
    const b = Array.from({ length: 9 }, () => crypto.randomInt(10));
    const dv = (arr) => {
      const n = arr.length;
      const s = arr.reduce((acc, d, i) => acc + d * (n + 1 - i), 0);
      const r = (s * 10) % 11;
      return r === 10 ? 0 : r;
    };
    b.push(dv(b));
    b.push(dv(b));
    const d = b.join("");
    if (!/^(\d)\1{10}$/.test(d)) return d;
  }
}
/** Cédula equatoriana válida GERADA (província 17, módulo 10). */
function cedulaGerada() {
  const b = [1, 7, crypto.randomInt(6), ...Array.from({ length: 6 }, () => crypto.randomInt(10))];
  const s = b.reduce((acc, d, i) => {
    let v = d * (i % 2 === 0 ? 2 : 1);
    if (v > 9) v -= 9;
    return acc + v;
  }, 0);
  return [...b, (10 - (s % 10)) % 10].join("");
}
const mascara = (c) => `${c.slice(0, 3)}.${c.slice(3, 6)}.${c.slice(6, 9)}-${c.slice(9)}`;

const NOME = "Pessoa Ficticia Alfa";
const TEL = "(11) 90000-0001";
const EMAIL = "ficticio@example.com";

// ── Configuração ─────────────────────────────────────────────────────────────
describe("configuração", () => {
  test("desligado sem URL ou sem chave; chave curta não serve", () => {
    assert.equal(cfgm.lerConfigCrmEtl({}).ativo, false);
    assert.equal(cfgm.lerConfigCrmEtl({ CRM_ETL_DATABASE_URL: "postgres://x" }).ativo, false);
    assert.equal(cfgm.lerConfigCrmEtl({ CRM_ETL_DATABASE_URL: "postgres://x", CRM_DOC_HMAC_KEYS: "k1:curta" }).ativo, false);
    const c = config();
    assert.equal(c.ativo, true);
    assert.deepEqual(c.unidades, ["lush_ipiranga", "lush_lapa", "tout", "andar_de_cima", "liv", "altana"]);
    assert.equal(c.schema, "raw");
    assert.deepEqual(c.janela, [2, 6]);
    assert.equal(c.reprocessarDias, 7);
  });
  test("rotação: a 1ª chave é a atual", () => {
    const c = cfgm.lerConfigCrmEtl({ CRM_ETL_DATABASE_URL: "x", CRM_DOC_HMAC_KEYS: `k2:${segredo()},k1:${segredo()}` });
    assert.equal(c.chave.id, "k2");
  });
  test("recusa GETAN, schema e janela inválidos", () => {
    assert.equal(config({ CRM_ETL_UNIDADES: "tout,getan_grid" }).ativo, false);
    assert.equal(config({ CRM_ETL_SCHEMA: "raw; drop" }).ativo, false);
    assert.equal(config({ CRM_ETL_JANELA: "3-3" }).ativo, false);
    assert.equal(config({ CRM_ETL_REPROCESSAR_DIAS: "40" }).ativo, false);
  });
  test("janela que vira a meia-noite", () => {
    assert.equal(cfgm.dentroDaJanela(23, [22, 4]), true);
    assert.equal(cfgm.dentroDaJanela(3, [22, 4]), true);
    assert.equal(cfgm.dentroDaJanela(4, [22, 4]), false);
    assert.equal(cfgm.dentroDaJanela(2, [2, 6]), true);
    assert.equal(cfgm.dentroDaJanela(6, [2, 6]), false);
  });
});

// ── Documento ────────────────────────────────────────────────────────────────
describe("doc_hash", () => {
  test("CPF com máscara e sem máscara → mesmo hash; país no prefixo", () => {
    const c = cpfGerado();
    const a = doc.normalizarDocumento(mascara(c), "BR");
    const b = doc.normalizarDocumento(c, "BR");
    assert.equal(a.tipo, "CPF");
    assert.equal(doc.docHash(CHAVE.segredo, a), doc.docHash(CHAVE.segredo, b));
    assert.match(doc.docHash(CHAVE.segredo, a), /^[0-9a-f]{64}$/);
    // Outra chave → outro hash (sem a chave do CRM o hash não serve para nada).
    assert.notEqual(doc.docHash(segredo(), a), doc.docHash(CHAVE.segredo, a));
  });
  test("recusa DV errado, dígitos repetidos e lixo", () => {
    const c = cpfGerado();
    const errado = c.slice(0, 10) + String((Number(c[10]) + 1) % 10);
    assert.equal(doc.normalizarDocumento(errado, "BR"), null);
    assert.equal(doc.normalizarDocumento("111.111.111-11", "BR"), null);
    assert.equal(doc.normalizarDocumento("ABC", "BR"), null);
    assert.equal(doc.normalizarDocumento(null, "BR"), null);
  });
  test("cédula só no Equador (LIV); CPF continua valendo lá", () => {
    const ced = cedulaGerada();
    assert.equal(doc.normalizarDocumento(ced, "EC").tipo, "CEDULA_EC");
    assert.equal(doc.normalizarDocumento(ced, "BR"), null);
    assert.equal(doc.normalizarDocumento(cpfGerado(), "EC").tipo, "CPF");
  });
});

// ── Transformação ────────────────────────────────────────────────────────────
const ESTADIA = (o) => ({
  id_locacao: "5002",
  raiz: "5001",
  cadeia: ["5001", "5002"],
  chegada: "2026-11-15T22:00:00.000",
  ini: "2026-11-15T23:00:00.000",
  fim: "2026-11-16T05:30:00.000",
  perm: "200.00",
  ocup: "50.00",
  descv: "20.00",
  gorjeta: "10.00",
  tipo_desc: "VALOR",
  ocupantes: 2,
  categoria_id: 10,
  categoria: "LUXO",
  suite: "101",
  funcionario: 7,
  meios: ["PIX"],
  meios_dep: null,
  ...o,
});

function entrada(cpfA, cpfB, slug = "lush_ipiranga") {
  return {
    tenant: getTenant(slug),
    chave: CHAVE,
    estadias: [ESTADIA(), ESTADIA({ id_locacao: "6000", raiz: "6000", cadeia: ["6000"], chegada: "2026-11-16T10:00:00.000", ini: "2026-11-16T10:00:00.000", fim: "2026-11-16T12:00:00.000", descv: "0", meios: null, meios_dep: ["DINHEIRO"] })],
    pessoas: [
      // Acompanhante na última perna e titular na 1ª (chegada): titular = o da 1ª perna.
      { loc: "5002", id_cliente: "902", ordem: 1, id_pessoa: "802", doc: cpfB, celular: null, telefone1: null, telefone2: null, email: null, sexo: "FEMININO", primeiro_nome: "Beltrana", ano_nascimento: 1990, cadastro_em: null },
      { loc: "5001", id_cliente: "901", ordem: 1, id_pessoa: "801", doc: mascara(cpfA), celular: TEL, telefone1: null, telefone2: null, email: EMAIL, sexo: "MASCULINO", primeiro_nome: "Fictícia", ano_nascimento: 1985, cadastro_em: "2025-01-01T12:00:00Z" },
      // O mesmo cliente nas duas pernas: um registro só.
      { loc: "5002", id_cliente: "901", ordem: 2, id_pessoa: "801", doc: mascara(cpfA), celular: TEL, telefone1: null, telefone2: null, email: EMAIL, sexo: "MASCULINO", primeiro_nome: "Fictícia", ano_nascimento: 1985, cadastro_em: "2025-01-01T12:00:00Z" },
      // Locação fora do lote: ignorada.
      { loc: "9999", id_cliente: "999", ordem: 1, id_pessoa: "899", doc: null, celular: null, telefone1: null, telefone2: null, email: null, sexo: null, ano_nascimento: null, cadastro_em: null },
    ],
    itens: [
      { loc: "5002", id_item: "1", id_item_pai: null, id_pacote: null, produto_id: "11", produto: "CERVEJA X", tipo: "02 - CERVEJAS", quantidade: "2", preco: "15.50", lancado: "2026-11-16T00:10:00.000" },
      { loc: "5002", id_item: "2", id_item_pai: null, id_pacote: "3", produto_id: "12", produto: "PACOTE ROMANTICO", tipo: "PACOTE DE PRODUTOS", quantidade: "1", preco: "100.00", lancado: null },
      { loc: "6000", id_item: "3", id_item_pai: null, id_pacote: null, produto_id: "13", produto: "AGUA", tipo: "01 - AGUAS", quantidade: "1", preco: "5.00", lancado: null },
    ],
    reservas: [
      { id_reserva: "70", loc: "5001", id_cliente: "901", canal: "SITE", criada: "2026-11-10T09:00:00.000", inicio: "2026-11-15T22:00:00.000", cancelada: null, no_show: false, periodo: "PERNOITE", valor: "300.00", qtd_hospedes: 2, doc: cpfA },
      { id_reserva: "71", loc: null, id_cliente: "903", canal: "SITE", criada: "2026-11-14T09:00:00.000", inicio: "2026-11-16T14:00:00.000", cancelada: "2026-11-15T09:00:00.000", no_show: false, periodo: null, valor: null, qtd_hospedes: null, doc: null },
    ],
    tabelas: new Map([["5001", "TABELA PADRAO"]]),
    generos: new Map([["FICTICIA", "F"]]),
  };
}

describe("transformar", () => {
  const cpfA = cpfGerado();
  const cpfB = cpfGerado();
  const lote = tr.transformar(entrada(cpfA, cpfB));

  test("NENHUM dado pessoal sai: sem documento, nome, telefone ou e-mail", () => {
    const tudo = JSON.stringify(lote);
    for (const proibido of [cpfA, mascara(cpfA), cpfB, NOME, TEL, EMAIL]) assert.ok(!tudo.includes(proibido));
    const hashA = doc.docHash(CHAVE.segredo, doc.normalizarDocumento(cpfA, "BR"));
    assert.ok(tudo.includes(hashA));
  });

  test("estadia = raiz da cadeia; valores, troca, período e dia comercial", () => {
    const e = lote.estadias.find((x) => x.id_estadia === "5001");
    assert.equal(e.id_locacao_final, "5002");
    assert.deepEqual(e.locacoes, ["5001", "5002"]);
    assert.equal(e.troca_de_suite, true);
    assert.equal(e.valor_consumo, "131.00"); // 2 × 15,50 + 100
    assert.equal(e.valor_bruto, "381.00");
    assert.equal(e.valor_total, "361.00");
    assert.equal(e.moeda, "BRL");
    assert.equal(e.chegada_em, "2026-11-15T22:00:00-03:00");
    // Check-out às 05:30 conta no dia comercial anterior.
    assert.equal(e.dia_comercial, "2026-11-15");
    assert.equal(e.duracao_min, 450);
    // Com reserva, chegada 22h e saída 05:30 (7h30): 12 horas pela duração.
    assert.equal(e.tipo_periodo, "TWELVE_HOURS");
    assert.equal(e.id_reserva, "70");
    assert.equal(e.canal, "SITE");
    assert.equal(e.tabela_preco, "TABELA PADRAO");
    assert.equal(e.qtd_pessoas, 2);
    assert.equal(e.flag_teste, false);
    const s = lote.estadias.find((x) => x.id_estadia === "6000");
    assert.equal(s.tipo_desconto, null);
    assert.deepEqual(s.meios_deposito, ["DINHEIRO"]);
    assert.equal(s.dia_comercial, "2026-11-16");
  });

  test("pessoas: todos os ligados, sem repetir, titular da 1ª perna", () => {
    const p = lote.pessoas.filter((x) => x.id_estadia === "5001");
    assert.deepEqual(p.map((x) => [x.id_cliente, x.ordem, x.papel]), [["901", 1, "titular"], ["902", 2, "acompanhante"]]);
    assert.equal(p[0].tem_telefone, true);
    assert.equal(p[0].tem_email, true);
    assert.equal(p[1].tem_telefone, false);
    assert.equal(p[0].doc_key_id, "k1");
    assert.equal(lote.clientes.length, 2);
    assert.ok(!lote.pessoas.some((x) => x.id_cliente === "999"));
  });

  test("itens como linhas, grupo e pacote", () => {
    assert.deepEqual(lote.itens.map((i) => [i.id_item, i.id_estadia, i.grupo, i.eh_pacote, i.valor_total]), [
      ["1", "5001", "Cervejas", false, "31.00"],
      ["2", "5001", "Pacotes_Decoracao_Servicos", true, "100.00"],
      ["3", "6000", "Bebidas_Nao_Alcoolicas", false, "5.00"],
    ]);
    assert.deepEqual(lote.pacotes.map((p) => [p.id_item, p.id_estadia]), [["2", "5001"]]);
  });

  test("reservas: ligada à estadia e cancelada sem estadia", () => {
    const r70 = lote.reservas.find((r) => r.id_reserva === "70");
    assert.equal(r70.id_estadia, "5001");
    assert.equal(r70.antecedencia_dias, 5);
    assert.ok(r70.doc_hash);
    const r71 = lote.reservas.find((r) => r.id_reserva === "71");
    assert.equal(r71.id_estadia, null);
    assert.equal(r71.cancelada_em, "2026-11-15T09:00:00-03:00");
    assert.equal(r71.doc_hash, null);
  });

  test("checksums por dia comercial", () => {
    assert.deepEqual(lote.checksums, {
      "2026-11-15": { estadias: 1, total_centavos: 36100, itens: 2, pessoas: 2 },
      "2026-11-16": { estadias: 1, total_centavos: 25500, itens: 1, pessoas: 0 },
    });
  });

  test("LIV: USD, fuso de Guayaquil e cédula", () => {
    const ced = cedulaGerada();
    const e = entrada(cpfGerado(), cpfGerado(), "liv");
    e.pessoas[1].doc = ced;
    const l = tr.transformar(e);
    assert.equal(l.estadias[0].moeda, "USD");
    assert.equal(l.estadias[0].chegada_em, "2026-11-15T22:00:00-05:00");
    assert.equal(l.pessoas.find((p) => p.id_cliente === "901").doc_tipo, "CEDULA_EC");
    assert.ok(!JSON.stringify(l).includes(ced));
  });

  test("tipo de período: Altana (1/2/4/12h) e Day Use com reserva", () => {
    const alt = getTenant("altana");
    assert.equal(tr.tipoPeriodo(alt, "2026-11-16T10:00:00.000", "2026-11-16T11:10:00.000", false), "ONE_HOUR");
    assert.equal(tr.tipoPeriodo(alt, "2026-11-16T10:00:00.000", "2026-11-16T13:00:00.000", true), "FOUR_HOURS");
    const ipi = getTenant("lush_ipiranga");
    assert.equal(tr.tipoPeriodo(ipi, "2026-11-16T05:00:00.000", "2026-11-16T19:00:00.000", true), "DAILY");
    assert.equal(tr.tipoPeriodo(ipi, "2026-11-16T05:00:00.000", "2026-11-16T19:00:00.000", false), "TWELVE_HOURS");
  });
});

// ── Destino falso ────────────────────────────────────────────────────────────
const exec = (o = {}) => ({ id: crypto.randomUUID(), unidade: "lush_ipiranga", modo: "incremental", desde: "2026-11-15T00:00:00.000", ate: "2026-11-17T00:00:00.000", iniciadoEm: new Date(), ...o });

describe("destino (memória)", () => {
  test("releitura: item cancelado e acompanhante removido somem; reserva não perde a estadia", async () => {
    const d = new dst.DestinoMemoria();
    const e = entrada(cpfGerado(), cpfGerado());
    await d.gravar(exec(), tr.transformar(e));
    assert.equal(d.linhas("itens_consumo").length, 3);
    assert.equal(d.linhas("pessoas_estadia").length, 2);

    e.itens = e.itens.filter((i) => i.id_item !== "1");
    e.pessoas = e.pessoas.filter((p) => p.id_cliente !== "902");
    // A reserva 70 relida pela DATA, sem a estadia no lote: mantém o id_estadia.
    const e2 = { ...e, reservas: [{ ...e.reservas[0], loc: "5001" }], estadias: e.estadias.filter((s) => s.raiz === "5001") };
    await d.gravar(exec(), tr.transformar(e2));
    const so70 = { ...e, estadias: [], itens: [], pessoas: [], reservas: [e.reservas[0]] };
    await d.gravar(exec(), tr.transformar(so70));
    assert.deepEqual(d.linhas("itens_consumo").map((i) => i.id_item).sort(), ["2", "3"]);
    assert.deepEqual(d.linhas("pessoas_estadia").map((p) => p.id_cliente), ["901"]);
    assert.equal(d.linhas("reservas").find((r) => r.id_reserva === "70").id_estadia, "5001");
    assert.equal(d.linhas("estadias").length, 2);
  });

  test("tudo ou nada: falha numa tabela não grava nada nem avança a marca d'água", async () => {
    const d = new dst.DestinoMemoria();
    d.falharEm = "itens_consumo";
    await assert.rejects(d.gravar(exec(), tr.transformar(entrada(cpfGerado(), cpfGerado()))));
    assert.equal(d.linhas("estadias").length, 0);
    assert.equal(await d.marcaDagua("lush_ipiranga"), null);
  });
});

// ── Agendador (pool falso) ───────────────────────────────────────────────────
function poolFalso(estadias) {
  const chamadas = [];
  return {
    chamadas,
    async query(_slug, sql) {
      assert.match(sql, /has_table_privilege/);
      return [{ tem_ordem: true, pode_tabela: false }];
    },
    async queryWithParams(slug, sql, params) {
      chamadas.push({ slug, sql: sql.slice(0, 40), params });
      if (sql.includes("WITH RECURSIVE fin")) return estadias.filter((e) => e.fim >= params[0] && e.fim < params[1]);
      return [];
    },
  };
}
const ms = (iso) => Date.parse(iso);

describe("agendador", () => {
  test("histórico em blocos de 1 mês e depois o incremental com releitura de 7 dias", async () => {
    const pool = poolFalso([ESTADIA({ fim: "2026-10-10T12:00:00.000" }), ESTADIA({ id_locacao: "7", raiz: "7", cadeia: ["7"], fim: "2026-11-20T12:00:00.000" })]);
    const d = new dst.DestinoMemoria();
    const s = new CrmEtlService(pool, d, config({ CRM_ETL_UNIDADES: "tout", CRM_ETL_BACKFILL_DESDE: "2026-08-01" }));
    const agora = ms("2026-11-24T03:00:00-03:00");
    s.relogio = () => agora;
    await s.ciclo(agora);
    const janelas = d.runs.map((r) => [r.modo, r.desde.slice(0, 10), r.ate.slice(0, 16)]);
    assert.deepEqual(janelas, [
      ["backfill", "2026-08-01", "2026-09-01T00:00"],
      ["backfill", "2026-09-01", "2026-10-01T00:00"],
      ["backfill", "2026-10-01", "2026-11-01T00:00"],
      ["backfill", "2026-11-01", "2026-11-24T03:00"],
      ["incremental", "2026-11-17", "2026-11-24T03:00"],
    ]);
    assert.equal(d.linhas("estadias").length, 2);
    // Mesmo dia: o incremental não repete.
    await s.ciclo(agora + 10 * 60_000);
    assert.equal(d.runs.length, 5);
  });

  test("fora da janela não lê o Automo", async () => {
    const pool = poolFalso([]);
    const s = new CrmEtlService(pool, new dst.DestinoMemoria(), config());
    await s.ciclo(ms("2026-11-24T14:00:00-03:00"));
    assert.equal(pool.chamadas.length, 0);
  });

  test("erro: registra só o código, não avança a marca e segue para a próxima unidade", async () => {
    const d = new dst.DestinoMemoria();
    const pool = poolFalso([]);
    const orig = pool.queryWithParams;
    pool.queryWithParams = async (slug, sql, params) => {
      if (slug === "tout") throw Object.assign(new Error(`falhou com o CPF ${cpfGerado()}`), { code: "57014" });
      return orig(slug, sql, params);
    };
    const s = new CrmEtlService(pool, d, config({ CRM_ETL_UNIDADES: "tout,altana", CRM_ETL_BACKFILL_DESDE: "2026-11-20" }));
    const agora = ms("2026-11-24T03:00:00-03:00");
    s.relogio = () => agora;
    await s.ciclo(agora);
    const erro = d.runs.find((r) => r.status === "erro");
    assert.equal(erro.unidade, "tout");
    assert.equal(erro.erro, "Error:57014");
    assert.equal(await d.marcaDagua("tout"), null);
    assert.ok(await d.marcaDagua("altana"));
  });
});

// ── Gravador Pg (só com TEST_DATABASE_URL; no CI, o Postgres do job) ─────────
describe("destino Pg", { skip: !process.env.TEST_DATABASE_URL && "sem TEST_DATABASE_URL" }, () => {
  const schema = `crm_raw_teste_${crypto.randomBytes(4).toString("hex")}`;
  let pg;
  let d;
  let c;
  after(async () => {
    if (!pg) return;
    await d?.fechar();
    await c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await c.end();
  });

  test("DDL proposta + gravação, releitura e marca d'água", async () => {
    pg = require("pg");
    c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await c.connect();
    await c.query(raw.ddlRaw(schema));
    d = new dst.DestinoPg(process.env.TEST_DATABASE_URL, schema);
    const e = entrada(cpfGerado(), cpfGerado());
    const cont = await d.gravar(exec(), tr.transformar(e));
    assert.deepEqual(cont, { estadias: 2, clientes: 2, pessoas: 2, itens: 3, pacotes: 1, reservas: 2, reservasPacotes: 0, excluidos_lgpd: 0 });
    e.itens = e.itens.filter((i) => i.id_item !== "1");
    await d.gravar(exec({ ate: "2026-11-18T00:00:00.000" }), tr.transformar(e));
    await d.gravar(exec({ ate: "2026-11-18T00:00:00.000" }), tr.transformar({ ...e, estadias: [], itens: [], pessoas: [], reservas: [{ ...e.reservas[0] }] }));
    const q = async (s) => (await c.query(s)).rows;
    assert.deepEqual((await q(`SELECT id_item FROM ${schema}.itens_consumo ORDER BY 1`)).map((r) => r.id_item), ["2", "3"]);
    const [e1] = await q(`SELECT valor_total::text, dia_comercial::text, chegada_em AT TIME ZONE 'UTC' AS chegada, locacoes FROM ${schema}.estadias WHERE id_estadia = 5001`);
    assert.equal(e1.valor_total, "330.00");
    assert.equal(e1.dia_comercial, "2026-11-15");
    assert.deepEqual(e1.locacoes, ["5001", "5002"]);
    const [r70] = await q(`SELECT id_estadia::text FROM ${schema}.reservas WHERE id_reserva = 70`);
    assert.equal(r70.id_estadia, "5001");
    assert.equal(await d.marcaDagua("lush_ipiranga"), "2026-11-18T00:00:00.000");
    const [run] = await q(`SELECT status, contagens->>'itens' AS itens FROM ${schema}.etl_runs ORDER BY terminado_em LIMIT 1`);
    assert.deepEqual(run, { status: "ok", itens: "3" });
  });
});

// ── A7: CPFs genéricos e A1: gênero pelo 1º nome (contrato-raw-v1) ───────────
const gen = require("../lhg-api/dist/crm-etl/crm-etl.genero.js");

describe("A7: CPFs genéricos", () => {
  test("os CPFs 'de exemplo' passam no DV, mas não viram doc_hash", () => {
    for (const c of ["12345678909", "01234567890", "00000000191", "98765432100", "11122233396", "10000000019"]) {
      assert.ok(doc.CPFS_GENERICOS.has(c));
      assert.equal(doc.cpfValido(c), false, c);
      assert.equal(doc.normalizarDocumento(mascara(c), "BR"), null, c);
    }
    assert.equal(doc.normalizarDocumento(cpfGerado(), "BR").tipo, "CPF");
  });
});

describe("A1: gênero pelo 1º nome", () => {
  test("dicionário: feminino com ≥3 FEMININO e ≥50%; masculino com ≥3 MASCULINO e ≤5% FEMININO; acento não importa", () => {
    const d = gen.montarDicionario([
      { nome: "Fictícia", f: 6, m: 4 }, // vazios gravados como MASCULINO: ainda é feminino
      { nome: "FICTICIA", f: 1, m: 0 },
      { nome: "Ciclano", f: 0, m: 30 },
      { nome: "Ambíguo", f: 3, m: 10 }, // 23% feminino: nem um nem outro
      { nome: "Raro", f: 2, m: 0 }, // poucas ocorrências
    ]);
    assert.equal(d.get("FICTICIA"), "F");
    assert.equal(d.get("CICLANO"), "M");
    assert.equal(d.has("AMBIGUO"), false);
    assert.equal(d.has("RARO"), false);
  });
  test("decisão: FEMININO do Automo > nome > MASCULINO do Automo > sem gênero", () => {
    const d = new Map([["FICTICIA", "F"], ["CICLANO", "M"]]);
    assert.deepEqual(gen.generoDe("FEMININO", "Ciclano", d), { genero: "F", genero_fonte: "automo" });
    assert.deepEqual(gen.generoDe("MASCULINO", "Fictícia Silva", d), { genero: "F", genero_fonte: "nome" });
    assert.deepEqual(gen.generoDe(null, "ciclano", d), { genero: "M", genero_fonte: "nome" });
    assert.deepEqual(gen.generoDe("MASCULINO", "Desconhecido", d), { genero: "M", genero_fonte: "automo" });
    assert.deepEqual(gen.generoDe("OUTRO", "Desconhecido", d), { genero: null, genero_fonte: null });
    assert.deepEqual(gen.generoDe(null, null, undefined), { genero: null, genero_fonte: null });
  });
  test("no lote: sexo bruto, gênero corrigido, e o 1º nome NUNCA sai", () => {
    const lote = tr.transformar(entrada(cpfGerado(), cpfGerado()));
    const c901 = lote.clientes.find((c) => c.id_cliente === "901");
    const c902 = lote.clientes.find((c) => c.id_cliente === "902");
    assert.deepEqual([c901.sexo, c901.genero, c901.genero_fonte], ["MASCULINO", "F", "nome"]);
    assert.deepEqual([c902.sexo, c902.genero, c902.genero_fonte], ["FEMININO", "F", "automo"]);
    const tudo = JSON.stringify(lote);
    for (const proibido of ["Fictícia", "FICTICIA", "Ficticia", "Beltrana", "primeiro_nome"]) assert.ok(!tudo.includes(proibido), proibido);
  });
  test("o SQL do dicionário devolve só agregados por 1º nome", () => {
    assert.match(gen.SQL_DICIONARIO_NOMES, /GROUP BY 1/);
    assert.match(gen.SQL_DICIONARIO_NOMES, /HAVING count\(\*\) >= 3/);
  });
});

// ── TLS: verificar o servidor do CRM com o certificado raiz (CRM_ETL_DB_CA) ─
describe("TLS com o certificado raiz do CRM", () => {
  // PEM FICTÍCIO (só a forma); o real é o prod-ca-2021.crt do Supabase.
  const PEM = "-----BEGIN CERTIFICATE-----\nMIIBFICTICIOabc\nDEFghi==\n-----END CERTIFICATE-----";
  test("lerCa: PEM com \n literal, PEM real ou base64; lixo = inválida", () => {
    assert.equal(cfgm.lerCa(undefined), null);
    assert.equal(cfgm.lerCa(PEM.replace(/\n/g, "\n")), PEM + "\n");
    assert.equal(cfgm.lerCa(PEM), PEM + "\n");
    assert.equal(cfgm.lerCa(Buffer.from(PEM).toString("base64")), PEM + "\n");
    assert.equal(cfgm.lerCa("qualquer coisa"), "invalida");
  });
  test("certificado informado mas inválido: o job NÃO liga (falha fechada); sem certificado, liga só criptografando", () => {
    assert.equal(config({ CRM_ETL_DB_CA: "lixo" }).ativo, false);
    assert.match(config({ CRM_ETL_DB_CA: "lixo" }).motivo, /CRM_ETL_DB_CA/);
    assert.equal(config().ca, null);
    assert.equal(config({ CRM_ETL_DB_CA: PEM.replace(/\n/g, "\n") }).ca, PEM + "\n");
  });
  test("opcoesConexao: com CA tira os parâmetros de SSL da URL e verifica cadeia + host; sem CA, URL intacta", () => {
    const url = "postgresql://u:p@aws-0-x.pooler.supabase.com:6543/postgres?sslmode=require&uselibpqcompat=true";
    assert.deepEqual(dst.opcoesConexao(url, null), { connectionString: url });
    const o = dst.opcoesConexao(url, PEM);
    assert.doesNotMatch(o.connectionString, /sslmode|uselibpqcompat/);
    assert.deepEqual(o.ssl, { ca: PEM, rejectUnauthorized: true, servername: "aws-0-x.pooler.supabase.com" });
  });
});

describe("A3: motivo de exclusão do consumo", () => {
  const mot = require("../lhg-api/dist/crm-etl/crm-etl.motivo.js");
  // Itens reais do Automo das 6 unidades (levantamento de 29/11/2026).
  const casos = [
    // danificado
    ["TAXAS DE REEMBOLSOS", "TAXA DE REEMBOLSO COPO QUEBRADO", 2500, "danificado"],
    ["TAXAS DE REEMBOLSOS", "TAXA DE REEMOLSO CHINELO", 5000, "danificado"], // grafia da Altana
    ["OUTROS SERVICOS", "CHAVE PERDIDA", 2000, "danificado"],
    ["ITENS EXTRAS", "CHAVE PERDIDA1", 2000, "danificado"],
    ["DIVERSOS", "TAXA DE MAU USO", 5000, "danificado"],
    ["DIVERSOS", "TAXA DE ALAGAMENTO", 2500, "danificado"],
    ["DIVERSOS", "CHAVE OU CHAVEIRO", 2500, "danificado"],
    ["16 - CONVENIENCIA E HIGIENE", "COPO TULIPA QUEBRA", 1300, "danificado"],
    ["SERVICOS", "TAXA DE REPARACAO", 5000, "danificado"],
    ["OTROS", "COPAS ROTAS", 300, "danificado"],
    ["OTROS", "SABANAS MANCHADAS DE $5", 500, "danificado"],
    ["OTROS", "ALFOMBRA MOJADA $10", 1000, "danificado"],
    ["OTROS", "DAÑO EN PISCINA", 2500, "danificado"],
    ["OTROS", "PORTON DAÑADO", 2500, "danificado"],
    // complemento
    ["SERVICOS", "COMPLEMENTO DE TARIFA", 100, "complemento"],
    ["OUTROS", "COMPLEMENTO DE TARIFA", 100, "complemento"],
    ["SERVICOS", "APP DE ENTREGA AJUSTE", 96, "complemento"],
    ["ITENS EXTRAS", "TACA VINHO EXTRA", 0, "complemento"],
    ["ITENS EXTRAS", "COPO COM GELO", 0, "complemento"],
    ["DIVERSOS", "SACA ROLHAS", 0, "complemento"],
    ["EMPRESTIMO", "COPO EMPRESTIMO", 0, "complemento"],
    ["EMPRESTIMO", "TALHER EMPRESTIMO (GARFO E FACA)", 0, "complemento"],
    ["CAUCAO", "CAUCAO SACA ROLHA", 4253, "taxa"],
    ["OTROS", "PORCION DE LIMON", 0, "complemento"],
    // taxa
    ["CAUCAO", "CAUCAO CONTROLE DE TV", 0, "taxa"],
    ["CAUCAO", "CAUCAO TOALHA DE BANHO EXTRA", 5000, "taxa"],
    ["ITENS EXTRAS", "CAUCAO CONTROLE DE TV", 0, "taxa"],
    ["EMPRESTIMO", "EDREDON EMPRESTIMO", 0, "taxa"],
    ["SOUVENIRS", "CINZEIRO EMPRESTIMO", 0, "taxa"],
    ["OUTROS SERVICOS", "ESTACIONAMENTO 12 HRS", 2500, "taxa"],
    ["SERVICOS", "TAXA DE PISCINA", 20000, "taxa"],
    ["DIVERSOS", "TAXA ARRUMACAO EXTRA", 1500, "taxa"],
    ["ITENS EXTRAS", "TOALHA DE BANHO EXTRA", 5000, "taxa"],
    // consumo real (nulo)
    ["02 - CERVEJAS", "HEINEKEN LONG NECK", 1800, null],
    ["08 - ADICIONAIS", "BALDE DE GELO", 1500, null],
    ["08 - ADICIONAIS", "BULE DE CAFE CORTESIA", 0, null],
    ["RESERVAS", "SERVICO DECORACAO ROMANTICA", 30000, null],
    ["PACOTE DE PRODUTOS", "SERVICO LUSH RELAX (SITE)", 3700, null],
    ["ITENS EXTRAS", "TACA VINHO EXTRA", 94, null], // cobrada: não é acessório grátis
    ["ITENS EXTRAS", "CINZEIRO EXTRA", 1500, null],
    ["SOUVENIRS", "TACAS VENDA", 3100, null],
    ["OTROS", "KIT DENTAL", 250, null],
  ];
  for (const [tipo, produto, preco, esperado] of casos) {
    test(`${produto} (${tipo}, ${preco}¢) → ${esperado}`, () => {
      assert.equal(mot.motivoExclusao(tipo, produto, preco), esperado);
    });
  }

  test("só valores aceitos pelo CHECK do CRM", () => {
    assert.deepEqual([...mot.MOTIVOS_EXCLUSAO], ["taxa", "complemento", "danificado"]);
  });

  test("transformar: o item ganha o motivo e continua no consumo da estadia", () => {
    const ent = entrada(cpfGerado(), cpfGerado());
    ent.itens.push({ loc: "5002", id_item: "9", id_item_pai: null, id_pacote: null, produto_id: "19", produto: "COMPLEMENTO DE TARIFA", tipo: "SERVICOS", quantidade: "10", preco: "1.00", lancado: null });
    const lote = tr.transformar(ent);
    const it = (id) => lote.itens.find((i) => i.id_item === id);
    assert.equal(it("9").motivo_exclusao, "complemento");
    assert.equal(it("1").motivo_exclusao, null);
    assert.equal(lote.estadias.find((x) => x.id_estadia === "5001").valor_consumo, "141.00"); // 131 + 10
  });

  test("raw.itens_consumo tem a coluna motivo_exclusao", () => {
    assert.ok(raw.TABELAS_RAW.itens.colunas.some((c) => c.nome === "motivo_exclusao"));
  });
});

describe("reservas: Guia agendado e valor pago do site", () => {
  test("SQL lê reserva_programada_guia e o lançamento RESERVA cabeça só no site", () => {
    const sql = require("../lhg-api/dist/crm-etl/crm-etl.sql.js").SQL_RESERVAS;
    assert.match(sql, /COALESCE\(r\.reserva_programada_guia, false\) AS programada_guia/);
    assert.match(sql, /WHEN r\.id_tipoorigemreserva = 4 THEN/);
    assert.match(sql, /nl\.tipolancamento = 'RESERVA'/);
    assert.match(sql, /nl\.id_contapagarreceber IS NULL AND nl\.dataexclusao IS NULL/);
  });

  test("transformar repassa programada_guia e valor_pago_site", () => {
    const ent = entrada(cpfGerado(), cpfGerado());
    ent.reservas[0] = { ...ent.reservas[0], canal: "RESERVA_API", valor_pago_site: "312.50", programada_guia: false };
    ent.reservas[1] = { ...ent.reservas[1], canal: "GUIA_DE_MOTEIS", valor_pago_site: null, programada_guia: true };
    const lote = tr.transformar(ent);
    const r = (id) => lote.reservas.find((x) => x.id_reserva === id);
    assert.equal(r("70").valor_pago_site, "312.50");
    assert.equal(r("70").programada_guia, false);
    assert.equal(r("71").valor_pago_site, null);
    assert.equal(r("71").programada_guia, true);
  });

  test("linha antiga sem os campos: programada_guia false e valor_pago_site nulo", () => {
    const lote = tr.transformar(entrada(cpfGerado(), cpfGerado()));
    for (const x of lote.reservas) {
      assert.equal(x.programada_guia, false);
      assert.equal(x.valor_pago_site, null);
    }
  });

  test("raw.reservas tem as duas colunas", () => {
    const nomes = raw.TABELAS_RAW.reservas.colunas.map((c) => c.nome);
    assert.ok(nomes.includes("programada_guia") && nomes.includes("valor_pago_site"));
  });
});

describe("pacotes das reservas (raw.reservas_pacotes)", () => {
  const sql = require("../lhg-api/dist/crm-etl/crm-etl.sql.js");
  const pac = (id, reserva, extra = {}) => ({
    id_pacote_uso: id, id_reserva: reserva, pacote_id: "30", pacote: "PACOTE ROMANTICO",
    usado: "2026-11-15T21:00:00.000", excluido: null, valor_catalogo: "120.00", ...extra,
  });

  test("SQL: capacidade com to_regclass e consulta sem dado pessoal", () => {
    assert.match(sql.SQL_CAPACIDADES, /to_regclass\('pacotesprodutosutilizados_reserva'\)/);
    assert.match(sql.SQL_CAPACIDADES, /AS pode_pacotes/);
    assert.match(sql.SQL_PACOTES_RESERVA, /pr\.reserva_id = ANY\(\$1::int\[\]\)/);
    assert.doesNotMatch(sql.SQL_PACOTES_RESERVA, /pessoa|identificador|telefone|email/i);
  });

  test("transformar: 1 linha por pacote usado, fuso da unidade, excluídos também vão", () => {
    const e = entrada(cpfGerado(), cpfGerado());
    e.pacotesReserva = [pac("900", "70"), pac("901", "70", { excluido: "2026-11-15T22:00:00.000" })];
    const lote = tr.transformar(e);
    assert.equal(lote.reservasPacotes.length, 2);
    const [a, b] = lote.reservasPacotes;
    assert.deepEqual(a, {
      unidade: "lush_ipiranga", id_pacote_uso: "900", id_reserva: "70", pacote_id: "30",
      pacote: "PACOTE ROMANTICO", usado_em: "2026-11-15T21:00:00-03:00", excluido_em: null, valor_catalogo: "120.00",
    });
    assert.equal(b.excluido_em, "2026-11-15T22:00:00-03:00");
    assert.deepEqual(lote.idsReservasComPacotes.sort(), ["70", "71"]);
  });

  test("sem leitura (sem permissão): nenhuma linha e nada a substituir", () => {
    const lote = tr.transformar(entrada(cpfGerado(), cpfGerado()));
    assert.deepEqual(lote.reservasPacotes, []);
    assert.deepEqual(lote.idsReservasComPacotes, []);
  });

  test("destino: substitui por reserva (pacote removido some); sem leitura, mantém", async () => {
    const d = new dst.DestinoMemoria();
    const e = entrada(cpfGerado(), cpfGerado());
    e.pacotesReserva = [pac("900", "70"), pac("901", "70")];
    await d.gravar(exec(), tr.transformar(e));
    assert.deepEqual(d.linhas("reservas_pacotes").map((p) => p.id_pacote_uso).sort(), ["900", "901"]);
    // Releitura: o 901 foi removido da reserva no Automo.
    e.pacotesReserva = [pac("900", "70")];
    await d.gravar(exec(), tr.transformar(e));
    assert.deepEqual(d.linhas("reservas_pacotes").map((p) => p.id_pacote_uso), ["900"]);
    // Bloco sem leitura de pacotes: não apaga nada.
    delete e.pacotesReserva;
    await d.gravar(exec(), tr.transformar(e));
    assert.deepEqual(d.linhas("reservas_pacotes").map((p) => p.id_pacote_uso), ["900"]);
  });

  test("contrato: chave (unidade, id_pacote_uso), modo porReserva, tabela opcional", () => {
    const t = raw.TABELAS_RAW.reservasPacotes;
    assert.equal(t.nome, "reservas_pacotes");
    assert.deepEqual(t.chave, ["unidade", "id_pacote_uso"]);
    assert.equal(t.modo, "porReserva");
    assert.equal(t.opcional, true);
    assert.deepEqual(t.colunas.map((c) => c.nome), [
      "unidade", "id_pacote_uso", "id_reserva", "pacote_id", "pacote", "usado_em", "excluido_em", "valor_catalogo",
    ]);
  });
});

describe("destino Pg: reservas_pacotes", { skip: !process.env.TEST_DATABASE_URL && "sem TEST_DATABASE_URL" }, () => {
  const schema = `crm_raw_pac_${crypto.randomBytes(4).toString("hex")}`;
  let pg, c, d;
  after(async () => {
    await d?.fechar();
    if (c) { await c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await c.end(); }
  });
  const pac = (id, reserva) => ({ id_pacote_uso: id, id_reserva: reserva, pacote_id: "30", pacote: "P", usado: null, excluido: null, valor_catalogo: null });

  test("tabela ainda não criada pelo CRM: o bloco grava o resto e pula só ela; criada, substitui por reserva", async () => {
    pg = require("pg");
    c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await c.connect();
    await c.query(raw.ddlRaw(schema));
    await c.query(`DROP TABLE ${schema}.reservas_pacotes`);
    d = new dst.DestinoPg(process.env.TEST_DATABASE_URL, schema);
    const e = entrada(cpfGerado(), cpfGerado());
    e.pacotesReserva = [pac("900", "70")];
    await d.gravar(exec(), tr.transformar(e)); // não falha
    const q = async (s) => (await c.query(s)).rows;
    assert.equal((await q(`SELECT count(*)::int n FROM ${schema}.estadias`))[0].n, 2);

    await c.query(`CREATE TABLE ${schema}.reservas_pacotes (unidade text NOT NULL, id_pacote_uso bigint NOT NULL, id_reserva bigint NOT NULL,
      pacote_id bigint, pacote text, usado_em timestamptz, excluido_em timestamptz, valor_catalogo numeric(15,2),
      atualizado_em timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (unidade, id_pacote_uso))`);
    e.pacotesReserva = [pac("900", "70"), pac("901", "70")];
    await d.gravar(exec(), tr.transformar(e));
    e.pacotesReserva = [pac("901", "70")];
    await d.gravar(exec(), tr.transformar(e));
    assert.deepEqual((await q(`SELECT id_pacote_uso::text FROM ${schema}.reservas_pacotes ORDER BY 1`)).map((r) => r.id_pacote_uso), ["901"]);
  });
});

describe("reservas: desconto, categoria reservada e futuras (contrato 09/12)", () => {
  const sqlm = require("../lhg-api/dist/crm-etl/crm-etl.sql.js");
  const NOVAS = ["desconto_reserva", "valor_deposito", "categoria_reservada_id", "categoria_reservada"];

  test("SQL lê o desconto, a categoria (da reserva ou da suíte reservada) e as CRIADAS na janela", () => {
    const sql = sqlm.SQL_RESERVAS;
    assert.match(sql, /r\.desconto_reserva::numeric\(15,2\)::text AS desconto_reserva/);
    assert.match(sql, /r\.valor_deposito::numeric\(15,2\)::text AS valor_deposito/);
    assert.match(sql, /COALESCE\(r\.id_categoriareserva, ar\.id_categoriaapartamento\)/);
    assert.match(sql, /dataatendimento >= \$2::timestamp AND dataatendimento < \$3::timestamp/);
  });

  test("transformar repassa os 3 campos; linha antiga sem eles fica nula", () => {
    const ent = entrada(cpfGerado(), cpfGerado());
    ent.reservas[0] = { ...ent.reservas[0], desconto_reserva: "120.00", valor_deposito: "480.00", categoria_reservada_id: 9, categoria_reservada: "SUITE PISCINA" };
    const lote = tr.transformar(ent);
    const r = (id) => lote.reservas.find((x) => x.id_reserva === id);
    assert.deepEqual([r("70").desconto_reserva, r("70").valor_deposito, r("70").categoria_reservada_id, r("70").categoria_reservada], ["120.00", "480.00", 9, "SUITE PISCINA"]);
    assert.deepEqual([r("71").desconto_reserva, r("71").valor_deposito, r("71").categoria_reservada_id, r("71").categoria_reservada], [null, null, null, null]);
  });

  test("as 4 colunas são OPCIONAIS (nulas) no contrato", () => {
    const cols = raw.TABELAS_RAW.reservas.colunas.filter((c) => NOVAS.includes(c.nome));
    assert.equal(cols.length, 4);
    assert.ok(cols.every((c) => c.opcional && c.nulo));
    assert.match(raw.ddlRaw("raw"), /desconto_reserva numeric\(15,2\),/);
  });

  test("CRM_ETL_RECARGA_RESERVAS_DESDE: válida liga a recarga; inválida não liga e não desliga o ETL", () => {
    assert.equal(config({ CRM_ETL_RECARGA_RESERVAS_DESDE: "2026-11-01" }).recargaReservasDesde, "2026-11-01");
    const inv = config({ CRM_ETL_RECARGA_RESERVAS_DESDE: "01/11/2026" });
    assert.deepEqual([inv.ativo, inv.recargaReservasDesde], [true, null]);
    assert.equal(config().recargaReservasDesde, null);
  });

  test("memória sem as colunas: grava o resto sem elas", async () => {
    const d = new dst.DestinoMemoria();
    d.semColunas = new Set(NOVAS);
    const ent = entrada(cpfGerado(), cpfGerado());
    ent.reservas[0] = { ...ent.reservas[0], desconto_reserva: "10.00" };
    await d.gravar(exec(), tr.transformar(ent));
    assert.deepEqual(await d.colunasAusentes("reservas"), NOVAS);
    assert.ok(d.linhas("reservas").every((l) => !("desconto_reserva" in l)));
  });

  test("recarga: espera as colunas; depois relê SÓ reservas desde a data, sem etl_runs, uma vez por processo", async () => {
    const d = new dst.DestinoMemoria();
    d.semColunas = new Set(NOVAS);
    const pool = poolFalso([]);
    const orig = pool.queryWithParams;
    const linha = { ...entrada(cpfGerado(), cpfGerado()).reservas[0], loc: null, desconto_reserva: "50.00", categoria_reservada_id: 3, categoria_reservada: "STANDARD" };
    pool.queryWithParams = async (slug, sql, params) => {
      if (sql.includes("AS id_reserva") && params[1] === "2026-11-01T00:00:00.000") {
        pool.chamadas.push({ slug, recarga: true, params });
        return [linha];
      }
      return orig(slug, sql, params);
    };
    const s = new CrmEtlService(pool, d, config({ CRM_ETL_UNIDADES: "tout", CRM_ETL_BACKFILL_DESDE: "2026-12-01", CRM_ETL_RECARGA_RESERVAS_DESDE: "2026-11-01" }));
    const agora = ms("2026-12-10T03:00:00-03:00");
    s.relogio = () => agora;
    await s.ciclo(agora);
    assert.equal(pool.chamadas.filter((c) => c.recarga).length, 0); // colunas ausentes: não lê
    const runs = d.runs.length;
    d.semColunas = new Set();
    d.cupons = ["BACKTOLIV"];
    await s.ciclo(agora + 10 * 60_000);
    const rec = pool.chamadas.filter((c) => c.recarga);
    assert.equal(rec.length, 1);
    assert.equal(rec[0].params[1], "2026-11-01T00:00:00.000");
    assert.equal(d.runs.length, runs); // nenhuma linha nova em etl_runs
    const r = d.linhas("reservas").find((x) => x.id_reserva === linha.id_reserva);
    assert.deepEqual([r.desconto_reserva, r.categoria_reservada], ["50.00", "STANDARD"]);
    await s.ciclo(agora + 20 * 60_000);
    assert.equal(pool.chamadas.filter((c) => c.recarga).length, 1); // não repete
  });
});

describe("reservas INTRADIA (fora da janela, a cada N min)", () => {
  const TOUT = (extra = {}) => config({ CRM_ETL_UNIDADES: "tout,liv", CRM_ETL_BACKFILL_DESDE: "2026-12-01", ...extra });
  const ehReservas = (sql, params) => sql.includes("AS id_reserva") && Array.isArray(params[0]) && params[0].length === 0;
  function poolReservas(falhar = new Set()) {
    const pool = poolFalso([]);
    const linha = { ...entrada(cpfGerado(), cpfGerado()).reservas[0], loc: null, cancelada: "2026-12-15T10:00:00.000", no_show: false };
    pool.leituras = [];
    pool.queryWithParams = async (slug, sql, params) => {
      if (!ehReservas(sql, params)) throw new Error("só reservas na carga intradia");
      pool.leituras.push({ slug, params });
      if (falhar.has(slug)) throw Object.assign(new Error("x"), { code: "57014" });
      return [{ ...linha }];
    };
    return { pool, linha };
  }

  test("config: padrão 30 min; 0, fora de 15–240 ou inválido desligam só a intradia", () => {
    assert.equal(config().reservasIntervaloMin, 30);
    assert.equal(config({ CRM_ETL_RESERVAS_INTERVALO_MIN: "60" }).reservasIntervaloMin, 60);
    for (const v of ["0", "10", "241", "abc", "-5", "30.5"]) {
      const c = config({ CRM_ETL_RESERVAS_INTERVALO_MIN: v });
      assert.deepEqual([c.ativo, c.reservasIntervaloMin], [true, null], v);
    }
  });

  test("fora da janela: lê SÓ reservas (últimos 2 dias e próximos 90), upsert sem etl_runs, e respeita o intervalo", async () => {
    const d = new dst.DestinoMemoria();
    const { pool, linha } = poolReservas();
    const s = new CrmEtlService(pool, d, TOUT());
    const agora = ms("2026-12-15T14:00:00-03:00");
    s.relogio = () => agora;
    await s.cicloReservas(agora);
    assert.deepEqual(pool.leituras.map((l) => l.slug), ["tout", "liv"]);
    assert.deepEqual(pool.leituras[0].params, [[], "2026-12-13T14:00:00.000", "2027-03-15T14:00:00.000"]);
    assert.equal(d.runs.length, 0);
    const r = d.linhas("reservas").find((x) => x.unidade === "tout" && x.id_reserva === linha.id_reserva);
    assert.ok(r && r.cancelada_em, "grava o cancelamento");
    await s.cicloReservas(agora + 29 * 60_000); // antes dos 30 min: nada
    assert.equal(pool.leituras.length, 2);
    await s.cicloReservas(agora + 30 * 60_000);
    assert.equal(pool.leituras.length, 4);
    // idempotente: a mesma reserva continua sendo UMA linha
    assert.equal(d.linhas("reservas").filter((x) => x.unidade === "tout" && x.id_reserva === linha.id_reserva).length, 1);
  });

  test("dentro da janela da madrugada, desligada ou com o ETL da noite rodando: não lê nada", async () => {
    const { pool } = poolReservas();
    const s = new CrmEtlService(pool, new dst.DestinoMemoria(), TOUT());
    await s.cicloReservas(ms("2026-12-15T03:00:00-03:00"));
    const off = new CrmEtlService(pool, new dst.DestinoMemoria(), TOUT({ CRM_ETL_RESERVAS_INTERVALO_MIN: "0" }));
    await off.cicloReservas(ms("2026-12-15T14:00:00-03:00"));
    const noite = new CrmEtlService(pool, new dst.DestinoMemoria(), TOUT());
    noite.rodando = true;
    await noite.cicloReservas(ms("2026-12-15T14:00:00-03:00"));
    assert.equal(pool.leituras.length, 0);
  });

  test("não se sobrepõe: com uma carga em andamento, a outra não começa", async () => {
    const { pool } = poolReservas();
    let soltar;
    const orig = pool.queryWithParams;
    pool.queryWithParams = async (...a) => { await new Promise((r) => (soltar = r)); return orig(...a); };
    const s = new CrmEtlService(pool, new dst.DestinoMemoria(), TOUT({ CRM_ETL_UNIDADES: "tout" }));
    const agora = ms("2026-12-15T14:00:00-03:00");
    s.relogio = () => agora;
    const p1 = s.cicloReservas(agora);
    await s.cicloReservas(agora + 60 * 60_000); // a 1ª ainda está rodando
    await new Promise((r) => setImmediate(r)); // a 1ª chega à leitura (depois de ler as exclusões LGPD)
    soltar();
    await p1;
    assert.equal(pool.leituras.length, 1);
  });

  test("falha: tenta de novo 1x no fim da carga, segue com as outras unidades e vira ALERTA após 3 seguidas", async () => {
    const d = new dst.DestinoMemoria();
    const falhar = new Set(["tout"]);
    const { pool } = poolReservas(falhar);
    const s = new CrmEtlService(pool, d, TOUT());
    const erros = [];
    s.logger.error = (m) => erros.push(m);
    s.logger.warn = () => undefined;
    let agora = ms("2026-12-15T14:00:00-03:00");
    s.relogio = () => agora;
    await s.cicloReservas(agora);
    assert.deepEqual(pool.leituras.map((l) => l.slug), ["tout", "liv", "tout"]);
    assert.ok(d.linhas("reservas").some((x) => x.unidade === "liv"));
    for (let i = 0; i < 2; i++) { agora += 30 * 60_000; await s.cicloReservas(agora); }
    assert.equal(erros.length, 1);
    assert.match(erros[0], /reservas_intradia\.ALERTA unidade=tout falhas_seguidas=3/);
    assert.doesNotMatch(erros[0], /\d{11}|@/); // só unidade e contagem
    falhar.clear();
    agora += 30 * 60_000;
    await s.cicloReservas(agora);
    assert.equal(s.falhasReservas.has("tout"), false); // zera depois de um ok
  });

  test("pacotes: substitui SÓ os das reservas lidas; sem permissão nas tabelas de pacote, não lê nem apaga", async () => {
    const d = new dst.DestinoMemoria();
    const { pool, linha } = poolReservas();
    const orig = pool.queryWithParams;
    const pac = (id, o = {}) => ({ id_pacote_uso: id, id_reserva: linha.id_reserva, pacote_id: "5", pacote: "EXPERIENCIA", usado: null, excluido: null, valor_catalogo: "100.00", ...o });
    let pacotes = [pac("900"), pac("901")];
    pool.query = async () => [{ tem_ordem: true, pode_tabela: false, pode_pacotes: true }];
    pool.queryWithParams = async (slug, sql, params) => {
      if (sql.includes("AS id_pacote_uso")) {
        assert.deepEqual(params, [[Number(linha.id_reserva)]]);
        return pacotes;
      }
      return orig(slug, sql, params);
    };
    // pacote de OUTRA reserva já no CRM: não pode ser tocado
    await d.gravarReservas("tout", [], { linhas: [{ unidade: "tout", id_pacote_uso: "1", id_reserva: "999", pacote_id: "5", pacote: "X", usado_em: null, excluido_em: null, valor_catalogo: null }], idsReservas: ["999"] });
    const s = new CrmEtlService(pool, d, TOUT({ CRM_ETL_UNIDADES: "tout" }));
    let agora = ms("2026-12-15T14:00:00-03:00");
    s.relogio = () => agora;
    await s.cicloReservas(agora);
    const ids = () => d.linhas("reservas_pacotes").map((p) => p.id_pacote_uso).sort();
    assert.deepEqual(ids(), ["1", "900", "901"]);
    pacotes = [pac("900")]; // 901 removido no Automo
    agora += 30 * 60_000;
    await s.cicloReservas(agora);
    assert.deepEqual(ids(), ["1", "900"]);
    // sem permissão: não lê pacote e não apaga nada
    const semPerm = new CrmEtlService({ ...pool, query: async () => [{ tem_ordem: true, pode_tabela: false, pode_pacotes: false }] }, d, TOUT({ CRM_ETL_UNIDADES: "tout" }));
    pacotes = [];
    await semPerm.cicloReservas(agora);
    assert.deepEqual(ids(), ["1", "900"]);
  });

  test("clientes das reservas vão para a fila do sob demanda (só com ela ligada)", async () => {
    const { pool, linha } = poolReservas();
    const sd = require("../lhg-api/dist/crm-etl/crm-etl.sob-demanda.js");
    const s = new CrmEtlService(pool, new dst.DestinoMemoria(), TOUT({ CRM_ETL_UNIDADES: "tout" }));
    s.fila = new sd.FilaClientesNovos();
    const agora = ms("2026-12-15T14:00:00-03:00");
    s.relogio = () => agora;
    await s.cicloReservas(agora);
    assert.deepEqual(s.fila.tirar("tout", 10), []); // fila desligada: não guarda
    s.fila.ativa = true;
    await s.cicloReservas(agora + 30 * 60_000);
    assert.deepEqual(s.fila.tirar("tout", 10), [Number(linha.id_cliente)]);
  });

  test("teto de tempo: passou, as unidades que faltam ficam para a próxima", async () => {
    const { pool } = poolReservas();
    const s = new CrmEtlService(pool, new dst.DestinoMemoria(), TOUT());
    s.logger.warn = () => undefined;
    let agora = ms("2026-12-15T14:00:00-03:00");
    const orig = pool.queryWithParams;
    pool.queryWithParams = async (...a) => { const r = await orig(...a); agora += 6 * 60_000; return r; };
    s.relogio = () => agora;
    await s.cicloReservas(agora);
    assert.deepEqual(pool.leituras.map((l) => l.slug), ["tout"]);
  });
});

describe("destino Pg: colunas novas de raw.reservas", { skip: !process.env.TEST_DATABASE_URL && "sem TEST_DATABASE_URL" }, () => {
  const schema = `crm_raw_res_${crypto.randomBytes(4).toString("hex")}`;
  let pg, c, d;
  after(async () => {
    await d?.fechar();
    if (c) { await c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await c.end(); }
  });

  test("sem as colunas grava sem elas; com elas grava; gravarReservas não cria etl_runs", async () => {
    pg = require("pg");
    c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await c.connect();
    await c.query(raw.ddlRaw(schema));
    for (const n of ["desconto_reserva", "valor_deposito", "categoria_reservada_id", "categoria_reservada"]) await c.query(`ALTER TABLE ${schema}.reservas DROP COLUMN ${n}`);
    d = new dst.DestinoPg(process.env.TEST_DATABASE_URL, schema);
    const e = entrada(cpfGerado(), cpfGerado());
    e.reservas[0] = { ...e.reservas[0], desconto_reserva: "80.00", valor_deposito: "320.00", categoria_reservada_id: 9, categoria_reservada: "PISCINA" };
    await d.gravar(exec(), tr.transformar(e)); // não falha
    assert.equal((await d.colunasAusentes("reservas")).length, 4);
    await c.query(`ALTER TABLE ${schema}.reservas ADD COLUMN desconto_reserva numeric(15,2), ADD COLUMN valor_deposito numeric(15,2), ADD COLUMN categoria_reservada_id integer, ADD COLUMN categoria_reservada text`);
    assert.deepEqual(await d.colunasAusentes("reservas"), []);
    const antes = (await c.query(`SELECT count(*)::int n FROM ${schema}.etl_runs`)).rows[0].n;
    const n = await d.gravarReservas("lush_ipiranga", tr.transformar(e).reservas);
    assert.equal(n, 2);
    const [r] = (await c.query(`SELECT desconto_reserva::text, valor_deposito::text, categoria_reservada_id, categoria_reservada, id_estadia::text FROM ${schema}.reservas WHERE id_reserva = 70`)).rows;
    assert.deepEqual(r, { desconto_reserva: "80.00", valor_deposito: "320.00", categoria_reservada_id: 9, categoria_reservada: "PISCINA", id_estadia: "5001" });
    assert.equal((await c.query(`SELECT count(*)::int n FROM ${schema}.etl_runs`)).rows[0].n, antes);
  });

  test("gravarReservas com pacotes: substitui só os das reservas lidas; sem a tabela de pacotes, grava só as reservas", async () => {
    const P = (id, res) => ({ unidade: "lush_ipiranga", id_pacote_uso: id, id_reserva: res, pacote_id: "5", pacote: "EXPERIENCIA", usado_em: null, excluido_em: null, valor_catalogo: "100.00" });
    const e = entrada(cpfGerado(), cpfGerado());
    const reservas = tr.transformar(e).reservas;
    await d.gravarReservas("lush_ipiranga", [], { linhas: [P("1", "999")], idsReservas: ["999"] });
    await d.gravarReservas("lush_ipiranga", reservas, { linhas: [P("900", "70"), P("901", "70")], idsReservas: ["70"] });
    await d.gravarReservas("lush_ipiranga", reservas, { linhas: [P("900", "70")], idsReservas: ["70"] });
    const ids = async () => (await c.query(`SELECT id_pacote_uso::text i FROM ${schema}.reservas_pacotes ORDER BY 1`)).rows.map((r) => r.i);
    assert.deepEqual(await ids(), ["1", "900"]);
    await c.query(`DROP TABLE ${schema}.reservas_pacotes`);
    assert.equal(await d.gravarReservas("lush_ipiranga", reservas, { linhas: [P("902", "70")], idsReservas: ["70"] }), 2);
  });
});

// ── F4: aniversário (dia/mês) e colaboradores ─────────────────────────────────
describe("F4: aniversário (dia e mês) em raw.clientes", () => {
  const sqlm = require("../lhg-api/dist/crm-etl/crm-etl.sql.js");

  test("diaMes(): os dois válidos ou os dois null", () => {
    assert.deepEqual(tr.diaMes(3, 15), { mes_nascimento: 3, dia_nascimento: 15 });
    assert.deepEqual(tr.diaMes("12", "31"), { mes_nascimento: 12, dia_nascimento: 31 });
    assert.deepEqual(tr.diaMes(2, 29), { mes_nascimento: 2, dia_nascimento: 29 }); // 29/02 vale
    for (const [m, d] of [[null, 1], [1, null], [0, 1], [13, 1], [1, 0], [1, 32], [1.5, 2], [undefined, undefined], [4, 31], [2, 30], [6, 31], [11, 31]]) {
      assert.deepEqual(tr.diaMes(m, d), { mes_nascimento: null, dia_nascimento: null }, `${m}/${d}`);
    }
  });

  test("SQL: só dia e mês saem, e só com ano 1920–2010; a data inteira não sai", () => {
    for (const sql of [sqlm.SQL_NASCIMENTOS, sqlm.sqlPessoas(true)]) {
      assert.match(sql, /BETWEEN 1920 AND 2010 THEN EXTRACT\(MONTH FROM p\.nascimento\)::int END AS mes_nascimento/);
      assert.match(sql, /BETWEEN 1920 AND 2010 THEN EXTRACT\(DAY FROM p\.nascimento\)::int END AS dia_nascimento/);
      assert.doesNotMatch(sql, /p\.nascimento AS|to_char\(p\.nascimento|p\.nascimento::text/);
    }
    assert.doesNotMatch(sqlm.SQL_NASCIMENTOS, /nome|identificador|celular|telefone|email/);
  });

  test("transformar: o cliente leva dia e mês; sem eles, null", () => {
    const e = entrada(cpfGerado(), cpfGerado());
    e.pessoas = e.pessoas.map((p) => (p.id_cliente === "901" ? { ...p, mes_nascimento: 7, dia_nascimento: 9 } : p));
    const c = (id) => tr.transformar(e).clientes.find((x) => x.id_cliente === id);
    assert.deepEqual([c("901").mes_nascimento, c("901").dia_nascimento, c("901").ano_nascimento], [7, 9, 1985]);
    assert.deepEqual([c("902").mes_nascimento, c("902").dia_nascimento], [null, null]);
  });

  test("as 2 colunas são OPCIONAIS no contrato (o ETL não depende da migration)", () => {
    const cols = raw.TABELAS_RAW.clientes.colunas.filter((c) => ["mes_nascimento", "dia_nascimento"].includes(c.nome));
    assert.deepEqual(cols.map((c) => [c.nome, c.tipo, c.nulo, c.opcional]), [
      ["mes_nascimento", "smallint", true, true],
      ["dia_nascimento", "smallint", true, true],
    ]);
  });
});

describe("F4: colaboradores (raw.colaboradores, só hashes)", () => {
  const sqlm = require("../lhg-api/dist/crm-etl/crm-etl.sql.js");
  const pii = require("../lhg-api/dist/crm-etl/crm-etl.pii.js");
  const un = tr.unidadeCrm("lush_ipiranga");

  test("SQL: funcionario → pessoapapel → pessoa; ativo = sem dataexclusao; o nome nem é lido", () => {
    const sql = sqlm.SQL_COLABORADORES;
    assert.match(sql, /JOIN pessoapapel pp ON pp\.id = f\.id/);
    assert.match(sql, /\(f\.dataexclusao IS NULL AND pp\.dataexclusao IS NULL\) AS ativo/);
    assert.doesNotMatch(sql, /p\.nome|nascimento|observacao/);
  });

  test("os MESMOS hashes de raw.clientes (doc) e de raw.clientes_pii (tel/e-mail); nada em claro", () => {
    const cpf = cpfGerado();
    const l = { id_colaborador: "55", doc: mascara(cpf), celular: TEL, telefone1: null, telefone2: null, email: EMAIL.toUpperCase(), ativo: true, desligado_em: null };
    const r = tr.colaboradorRaw(un, CHAVE, l);
    const cliente = tr.clienteRaw(un, CHAVE, { id_cliente: "1", id_pessoa: "1", doc: cpf, celular: null, telefone1: null, telefone2: null, email: null, sexo: null, ano_nascimento: null, cadastro_em: null });
    const p = pii.linhaPii("lush_ipiranga", "BR", { id_cliente: "1", id_pessoa: "1", versao: 1, nome: NOME, doc: cpf, celular: TEL, telefone1: null, telefone2: null, email: EMAIL }, { aes: { id: "a1", chave: crypto.randomBytes(32) }, hmac: CHAVE });
    assert.equal(r.doc_hash, cliente.doc_hash);
    assert.equal(r.tel_hash, p.tel_hash);
    assert.equal(r.email_hash, p.email_hash);
    assert.deepEqual([r.doc_key_id, r.hash_key_id, r.ativo, r.desligado_em], ["k1", "k1", true, null]);
    const tudo = JSON.stringify(r);
    for (const proibido of [cpf, mascara(cpf), TEL, EMAIL, EMAIL.toUpperCase(), "90000"]) assert.ok(!tudo.includes(proibido));
    assert.deepEqual(Object.keys(r).sort(), raw.TABELAS_RAW.colaboradores.colunas.map((c) => c.nome).sort());
  });

  test("sem documento/contato válidos: hashes null; desligado leva a data, ativo não", () => {
    const r = tr.colaboradorRaw(un, CHAVE, { id_colaborador: "56", doc: "123", celular: "123", telefone1: null, telefone2: null, email: "sem-arroba", ativo: false, desligado_em: "2026-11-30" });
    assert.deepEqual([r.doc_hash, r.tel_hash, r.email_hash, r.hash_key_id, r.ativo, r.desligado_em], [null, null, null, null, false, "2026-11-30"]);
    assert.equal(tr.colaboradorRaw(un, CHAVE, { id_colaborador: "57", doc: null, celular: null, telefone1: null, telefone2: null, email: null, ativo: true, desligado_em: "2026-01-01" }).desligado_em, null);
  });

  test("tabela OPCIONAL fora do lote das estadias (não entra em ORDEM_GRAVACAO)", () => {
    assert.equal(raw.TABELAS_RAW.colaboradores.opcional, true);
    assert.ok(!raw.ORDEM_GRAVACAO.includes("colaboradores"));
    assert.match(raw.ddlRaw("raw"), /CREATE TABLE raw\.colaboradores/);
  });
});

describe("F4 no agendador (destino em memória)", () => {
  const sqlm = require("../lhg-api/dist/crm-etl/crm-etl.sql.js");
  const poolF4 = () => {
    const p = poolFalso([]);
    const orig = p.queryWithParams;
    p.queryWithParams = async (slug, sql, params) => {
      if (sql === sqlm.SQL_NASCIMENTOS) {
        p.chamadas.push({ f4: "nasc" });
        return [{ id_cliente: "901", mes_nascimento: 7, dia_nascimento: 9 }, { id_cliente: "777", mes_nascimento: 2, dia_nascimento: 28 }];
      }
      if (sql === sqlm.SQL_COLABORADORES) {
        p.chamadas.push({ f4: "colab" });
        return p.colab ?? [{ id_colaborador: "55", doc: cpfGerado(), celular: null, telefone1: null, telefone2: null, email: null, ativo: true, desligado_em: null }];
      }
      return orig(slug, sql, params);
    };
    return p;
  };
  const agora = ms("2026-12-11T03:00:00-03:00");
  const servicoF4 = (pool, d) => {
    const s = new CrmEtlService(pool, d, config({ CRM_ETL_UNIDADES: "tout", CRM_ETL_BACKFILL_DESDE: "2026-12-09" }));
    s.relogio = () => agora;
    return s;
  };

  test("sem a migration (colunas e tabela ausentes): nada é lido nem gravado", async () => {
    const pool = poolF4();
    const d = new dst.DestinoMemoria();
    d.semColunas = new Set(["mes_nascimento", "dia_nascimento"]);
    d.semTabelas = new Set(["colaboradores"]);
    await servicoF4(pool, d).ciclo(agora);
    assert.equal(pool.chamadas.filter((c) => c.f4).length, 0);
    assert.equal(d.linhas("colaboradores").length, 0);
  });

  test("com a migration: sincroniza o aniversário (atualiza, limpa) e grava colaboradores; uma vez por noite", async () => {
    const pool = poolF4();
    const d = new dst.DestinoMemoria();
    d.tabelas.set("clientes", new Map([
      ["tout|901", { unidade: "tout", id_cliente: "901", mes_nascimento: null, dia_nascimento: null }],
      ["tout|902", { unidade: "tout", id_cliente: "902", mes_nascimento: 1, dia_nascimento: 1 }],
      ["altana|901", { unidade: "altana", id_cliente: "901", mes_nascimento: 5, dia_nascimento: 5 }],
    ]));
    d.tabelas.set("colaboradores", new Map([["tout|10", { unidade: "tout", id_colaborador: "10", ativo: true, desligado_em: null }]]));
    const s = servicoF4(pool, d);
    await s.ciclo(agora);
    const cli = (k) => d.tabelas.get("clientes").get(k);
    assert.deepEqual([cli("tout|901").mes_nascimento, cli("tout|901").dia_nascimento], [7, 9]);
    assert.deepEqual([cli("tout|902").mes_nascimento, cli("tout|902").dia_nascimento], [null, null]);
    assert.equal(cli("altana|901").mes_nascimento, 5); // outra unidade: intocada
    assert.equal(d.tabelas.get("clientes").has("tout|777"), false); // não cria cliente
    const col = d.linhas("colaboradores");
    assert.equal(col.find((c) => c.id_colaborador === "55").ativo, true);
    const antigo = col.find((c) => c.id_colaborador === "10");
    assert.equal(antigo.ativo, false);
    assert.match(antigo.desligado_em, /^\d{4}-\d{2}-\d{2}$/);
    const n = pool.chamadas.filter((c) => c.f4).length;
    assert.equal(n, 2);
    await s.ciclo(agora + 10 * 60_000);
    assert.equal(pool.chamadas.filter((c) => c.f4).length, n); // não repete na mesma noite
  });

  test("leitura VAZIA de colaboradores não desativa ninguém", async () => {
    const pool = poolF4();
    pool.colab = [];
    const d = new dst.DestinoMemoria();
    d.tabelas.set("colaboradores", new Map([["tout|10", { unidade: "tout", id_colaborador: "10", ativo: true, desligado_em: null }]]));
    await servicoF4(pool, d).ciclo(agora);
    assert.equal(d.tabelas.get("colaboradores").get("tout|10").ativo, true);
  });
});

describe("F4 no destino Pg", { skip: !process.env.TEST_DATABASE_URL && "sem TEST_DATABASE_URL" }, () => {
  const schema = `crm_raw_f4_${crypto.randomBytes(4).toString("hex")}`;
  let pg, c, d;
  after(async () => {
    await d?.fechar();
    if (c) { await c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await c.end(); }
  });

  test("prontoF4 segue a migration; sincroniza o aniversário e a foto dos colaboradores", async () => {
    pg = require("pg");
    c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await c.connect();
    await c.query(raw.ddlRaw(schema));
    await c.query(`ALTER TABLE ${schema}.clientes DROP COLUMN mes_nascimento, DROP COLUMN dia_nascimento`);
    await c.query(`DROP TABLE ${schema}.colaboradores`);
    d = new dst.DestinoPg(process.env.TEST_DATABASE_URL, schema);
    assert.deepEqual(await d.prontoF4(), { nascimento: false, colaboradores: false });
    // o ETL normal grava clientes SEM as colunas novas (não falha)
    const exec = { id: crypto.randomUUID(), unidade: "lush_ipiranga", modo: "incremental", desde: "2026-11-15T00:00:00.000", ate: "2026-11-17T00:00:00.000", iniciadoEm: new Date() };
    await d.gravar(exec, tr.transformar(entrada(cpfGerado(), cpfGerado())));
    // migration do CRM
    await c.query(`ALTER TABLE ${schema}.clientes ADD COLUMN mes_nascimento smallint, ADD COLUMN dia_nascimento smallint`);
    await c.query(raw.ddlRaw(schema).split(";").find((x) => x.includes(`CREATE TABLE ${schema}.colaboradores`)));
    assert.deepEqual(await d.prontoF4(), { nascimento: true, colaboradores: true });

    await c.query(`UPDATE ${schema}.clientes SET mes_nascimento = 1, dia_nascimento = 1 WHERE id_cliente = 902`);
    const r1 = await d.sincronizarNascimentos("lush_ipiranga", [
      { id_cliente: "901", mes_nascimento: 7, dia_nascimento: 9 },
      { id_cliente: "777", mes_nascimento: 2, dia_nascimento: 28 },
    ]);
    assert.deepEqual(r1, { atualizados: 1, limpos: 1 });
    const nasc = (await c.query(`SELECT id_cliente::text, mes_nascimento, dia_nascimento FROM ${schema}.clientes ORDER BY 1`)).rows;
    assert.deepEqual(nasc, [
      { id_cliente: "901", mes_nascimento: 7, dia_nascimento: 9 },
      { id_cliente: "902", mes_nascimento: null, dia_nascimento: null },
    ]);
    // de novo, sem mudança: nada atualizado
    assert.deepEqual(await d.sincronizarNascimentos("lush_ipiranga", [{ id_cliente: "901", mes_nascimento: 7, dia_nascimento: 9 }]), { atualizados: 0, limpos: 0 });
    // LGPD: o excluído não é atualizado nem limpo.
    const exLgpd = new Set(["901"]);
    assert.deepEqual(await d.sincronizarNascimentos("lush_ipiranga", [{ id_cliente: "901", mes_nascimento: 1, dia_nascimento: 2 }], exLgpd), { atualizados: 0, limpos: 0 });
    assert.deepEqual(await d.sincronizarNascimentos("lush_ipiranga", [], exLgpd), { atualizados: 0, limpos: 0 });

    const un = tr.unidadeCrm("lush_ipiranga");
    const linha = (id, ativo = true) => tr.colaboradorRaw(un, CHAVE, { id_colaborador: id, doc: cpfGerado(), celular: TEL, telefone1: null, telefone2: null, email: null, ativo, desligado_em: ativo ? null : "2026-12-01" });
    assert.deepEqual(await d.gravarColaboradores("lush_ipiranga", [linha("1"), linha("2"), linha("3", false)]), { gravados: 3, desativados: 0 });
    assert.deepEqual(await d.gravarColaboradores("lush_ipiranga", [linha("1"), linha("3", false)]), { gravados: 2, desativados: 1 });
    const col = (await c.query(`SELECT id_colaborador::text AS id, ativo, desligado_em IS NOT NULL AS tem_data, doc_hash IS NOT NULL AS doc, tel_hash IS NOT NULL AS tel FROM ${schema}.colaboradores ORDER BY 1`)).rows;
    assert.deepEqual(col, [
      { id: "1", ativo: true, tem_data: false, doc: true, tel: true },
      { id: "2", ativo: false, tem_data: true, doc: true, tel: true },
      { id: "3", ativo: false, tem_data: true, doc: true, tel: true },
    ]);
  });
});

// ── Cupom do site (raw.reservas.cupom_codigo) ────────────────────────────────
const sqlm = require("../lhg-api/dist/crm-etl/crm-etl.sql.js");
const CAMPANHAS = ["BACKTOLIV", "FIMDEANO10", "CONVITE20"];
const FORA_DA_LISTA = "CODIGOFORA99";

/** Entrada com 3 reservas: código de campanha, fora da lista e sem marcador. */
function entradaCupom(cupons) {
  const ent = entrada(cpfGerado(), cpfGerado());
  const base = ent.reservas[0];
  ent.reservas = [
    { ...base, id_reserva: "70", cupom_codigo: "BACKTOLIV" },
    { ...base, id_reserva: "71", cupom_codigo: FORA_DA_LISTA },
    { ...base, id_reserva: "72", cupom_codigo: null },
    { ...base, id_reserva: "73", cupom_codigo: "?" },
  ];
  return { ...ent, cupons };
}
const cupomDe = (d, id) => d.linhas("reservas").find((r) => String(r.id_reserva) === id)?.cupom_codigo;

describe("cupom: transformar", () => {
  test("lista normalizada; OUTRO_CUPOM na lista é ignorado", () => {
    assert.deepEqual([...tr.listaCupons([" backtoliv ", "OUTRO_CUPOM", "", null, "BACKTOLIV"])], ["BACKTOLIV"]);
  });
  test("campanha passa; fora da lista e ilegível viram OUTRO_CUPOM; sem marcador, null", () => {
    const lote = tr.transformar(entradaCupom(tr.listaCupons(CAMPANHAS)));
    assert.deepEqual(lote.reservas.map((r) => r.cupom_codigo), ["BACKTOLIV", "OUTRO_CUPOM", null, "OUTRO_CUPOM"]);
    assert.ok(!JSON.stringify(lote).includes(FORA_DA_LISTA));
  });
  test("sem lista (ausente, nula ou vazia): o campo nem existe e o código bruto não sai", () => {
    for (const cupons of [undefined, null, new Set()]) {
      const lote = tr.transformar(entradaCupom(cupons));
      assert.ok(lote.reservas.every((r) => !("cupom_codigo" in r)));
      assert.ok(!JSON.stringify(lote).includes(FORA_DA_LISTA));
    }
  });
  test("coluna opcional, que não apaga com null e só vai quando enviada", () => {
    const col = raw.TABELAS_RAW.reservas.colunas.find((c) => c.nome === "cupom_codigo");
    assert.deepEqual([col.tipo, col.nulo, col.opcional, col.manterSeNulo, col.soSeEnviada], ["text", true, true, true, true]);
    const up = dst.sqlUpsertRaw("raw", raw.TABELAS_RAW.reservas);
    assert.match(up, /cupom_codigo = COALESCE\(EXCLUDED\.cupom_codigo, "raw"\."reservas"\.cupom_codigo\)/);
  });
  test("a observação só aparece no SQL dentro da extração do código", () => {
    assert.ok(sqlm.SQL_RESERVAS.includes(`${sqlm.CUPOM_SQL} AS cupom_codigo`));
    assert.doesNotMatch(sqlm.SQL_RESERVAS.replace(sqlm.CUPOM_SQL, ""), /r\.observacao/);
  });
});

describe("cupom: serviço (destino em memória)", () => {
  function preparar(d, extra = {}) {
    const pool = poolFalso([]);
    const orig = pool.queryWithParams;
    const linhas = entradaCupom().reservas.map((r) => ({ ...r, loc: null }));
    pool.queryWithParams = async (slug, sql, params) => (sql === sqlm.SQL_RESERVAS ? linhas : orig(slug, sql, params));
    const s = new CrmEtlService(pool, d, config({ CRM_ETL_UNIDADES: "tout", CRM_ETL_BACKFILL_DESDE: "2026-12-01", ...extra }));
    const logs = [];
    for (const nivel of ["log", "warn", "error"]) s.logger[nivel] = (m) => logs.push(`${nivel} ${m}`);
    return { s, logs };
  }
  const rodar = (s) => s.executar("tout", "incremental", "2026-12-01T00:00:00.000", "2026-12-10T00:00:00.000");
  const semVazar = (logs) => {
    for (const proibido of [FORA_DA_LISTA, "BACKTOLIV"]) assert.ok(logs.every((l) => !l.includes(proibido)));
  };

  test("grava campanha e OUTRO_CUPOM; log só com contagens; campanha nova vale na execução seguinte", async () => {
    const d = new dst.DestinoMemoria();
    d.cupons = [...CAMPANHAS];
    const { s, logs } = preparar(d);
    await rodar(s);
    assert.deepEqual(["70", "71", "72", "73"].map((i) => cupomDe(d, i)), ["BACKTOLIV", "OUTRO_CUPOM", null, "OUTRO_CUPOM"]);
    assert.ok(logs.some((l) => / cupons=1 outros=2 /.test(l)));
    semVazar(logs);
    d.cupons.push(FORA_DA_LISTA);
    await rodar(s);
    assert.equal(cupomDe(d, "71"), FORA_DA_LISTA); // OUTRO_CUPOM trocado por código da lista
  });

  test("null não apaga o código já gravado", async () => {
    const d = new dst.DestinoMemoria();
    d.cupons = [...CAMPANHAS];
    const base = entradaCupom(tr.listaCupons(CAMPANHAS));
    await d.gravarReservas("lush_ipiranga", tr.transformar(base).reservas);
    base.reservas = base.reservas.map((r) => ({ ...r, cupom_codigo: null }));
    await d.gravarReservas("lush_ipiranga", tr.transformar(base).reservas);
    assert.equal(cupomDe(d, "70"), "BACKTOLIV");
  });

  for (const [nome, estragar, motivo] of [
    ["lista vazia", (d) => (d.cupons = []), "lista_vazia"],
    ["só OUTRO_CUPOM na lista", (d) => (d.cupons = ["OUTRO_CUPOM"]), "lista_vazia"],
    ["view com erro", (d) => (d.falharCupons = true), "Error:42P01"],
  ]) {
    test(`${nome}: a carga segue, a coluna não é enviada, o gravado não muda e avisa 1x`, async () => {
      const d = new dst.DestinoMemoria();
      d.cupons = [...CAMPANHAS];
      const { s, logs } = preparar(d);
      await rodar(s);
      estragar(d);
      await rodar(s);
      await rodar(s);
      assert.equal(d.runs.filter((r) => r.status === "ok").length, 3);
      assert.equal(cupomDe(d, "70"), "BACKTOLIV");
      const avisos = logs.filter((l) => l.includes("cupons_indisponiveis"));
      assert.equal(avisos.length, 1);
      assert.ok(avisos[0].endsWith(`erro=${motivo}`));
      semVazar(logs);
    });
  }

  test("coluna ausente no destino: não lê a lista e grava sem ela", async () => {
    const d = new dst.DestinoMemoria();
    d.cupons = [...CAMPANHAS];
    d.semColunas = new Set(["cupom_codigo"]);
    const { s } = preparar(d);
    await rodar(s);
    assert.equal(d.leiturasCupons, 0);
    assert.ok(d.linhas("reservas").length && d.linhas("reservas").every((l) => !("cupom_codigo" in l)));
  });

  test("intradia envia o cupom", async () => {
    const d = new dst.DestinoMemoria();
    d.cupons = [...CAMPANHAS];
    const { s, logs } = preparar(d);
    await s.cicloReservas(ms("2026-12-10T15:00:00-03:00"));
    assert.equal(cupomDe(d, "70"), "BACKTOLIV");
    assert.ok(logs.some((l) => l.includes("reservas_intradia") && l.includes("cupons=1 outros=2")));
    semVazar(logs);
  });

  test("recarga aguarda a lista (sem ler o Automo) e depois grava os cupons", async () => {
    const d = new dst.DestinoMemoria();
    const { s, logs } = preparar(d, { CRM_ETL_RECARGA_RESERVAS_DESDE: "2026-12-01" });
    const agora = ms("2026-12-10T03:00:00-03:00");
    assert.equal(await s.recarregarReservas("tout", agora), false);
    assert.equal(d.linhas("reservas").length, 0);
    d.cupons = [...CAMPANHAS];
    assert.equal(await s.recarregarReservas("tout", agora), true);
    assert.equal(cupomDe(d, "70"), "BACKTOLIV");
    semVazar(logs);
  });
});

// A regex é a do Postgres (semântica diferente da do JavaScript): provada nele.
describe("cupom: CUPOM_SQL no Postgres", { skip: !process.env.TEST_DATABASE_URL && "sem TEST_DATABASE_URL" }, () => {
  const CASOS = [
    ["CUPOM", "CUPOM: BACKTOLIV (10% de desconto)", "BACKTOLIV"],
    ["CUPON", "CUPON: FIMDEANO10 (10%)", "FIMDEANO10"],
    ["minúsculas", "cupom: convite20 (20%)", "CONVITE20"],
    ["depois de outro texto", "texto qualquer | CUPOM: BACKTOLIV (10%)", "BACKTOLIV"],
    ["asterisco após o código", "CUPOM: BACKTOLIV* (10%)", "BACKTOLIV"],
    ["sem descrição", "CUPOM: BACKTOLIV", "BACKTOLIV"],
    ["em outra linha, com |", "texto\n| CUPOM: BACKTOLIV (10%)", "BACKTOLIV"],
    ["texto casual", "cliente perguntou se tem cupom: amanhã", null],
    ["palavra sem dois-pontos", "CUPOM de desconto informado na recepção", null],
    ["ilegível", "CUPOM: ??? (10%)", "?"],
    ["código com espaço", "CUPOM: DOIS NOMES (10%)", "?"],
    ["marcador sem código", "CUPOM: ", "?"],
    ["vazia", "", null],
    ["nula", null, null],
    ["sem desconto", "CUPOM: BACKTOLIV (10%)", null, 4, 0],
    ["desconto nulo", "CUPOM: BACKTOLIV (10%)", null, 4, null],
    ["outra origem", "CUPOM: BACKTOLIV (10%)", null, 1, 50],
  ];
  test("moldes reais, casos negativos, origem e desconto", async () => {
    const pg = require("pg");
    const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await c.connect();
    try {
      for (const [nome, observacao, esperado, origem = 4, desconto = 50] of CASOS) {
        const { rows } = await c.query(
          `SELECT ${sqlm.CUPOM_SQL} AS cupom FROM (SELECT $1::text AS observacao, $2::int AS id_tipoorigemreserva, $3::numeric AS desconto_reserva) r`,
          [observacao, origem, desconto],
        );
        assert.equal(rows[0].cupom, esperado, nome);
      }
    } finally {
      await c.end();
    }
  });
});

describe("cupom: destino Pg", { skip: !process.env.TEST_DATABASE_URL && "sem TEST_DATABASE_URL" }, () => {
  const schema = `raw_cupom_${crypto.randomBytes(4).toString("hex")}`;
  let c;
  let d;
  after(async () => {
    await c?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await c?.end();
    await d?.fechar();
  });
  test("view ausente dá 42P01; grava, null não apaga, sem lista não mexe e OUTRO_CUPOM é trocado", async () => {
    const pg = require("pg");
    c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await c.connect();
    await c.query(raw.ddlRaw(schema));
    d = new dst.DestinoPg(process.env.TEST_DATABASE_URL, schema);
    await assert.rejects(d.cuponsCampanha(), { code: "42P01" });
    await c.query(`CREATE VIEW ${schema}.cupons_campanha AS SELECT unnest(ARRAY['BACKTOLIV']) AS codigo`);
    assert.deepEqual(await d.cuponsCampanha(), ["BACKTOLIV"]);
    const gravar = async (cupons, mudar = (r) => r) => {
      const ent = entradaCupom(cupons);
      ent.reservas = ent.reservas.map(mudar);
      await d.gravarReservas("lush_ipiranga", tr.transformar(ent).reservas);
      const q = await c.query(`SELECT id_reserva::int AS id, cupom_codigo FROM ${schema}.reservas ORDER BY 1`);
      return q.rows.map((r) => r.cupom_codigo);
    };
    const primeiro = ["BACKTOLIV", "OUTRO_CUPOM", null, "OUTRO_CUPOM"];
    assert.deepEqual(await gravar(tr.listaCupons(["BACKTOLIV"])), primeiro);
    assert.deepEqual(await gravar(tr.listaCupons(["BACKTOLIV"]), (r) => ({ ...r, cupom_codigo: null })), primeiro);
    assert.deepEqual(await gravar(null), primeiro);
    assert.deepEqual(await gravar(tr.listaCupons(["BACKTOLIV", FORA_DA_LISTA])), ["BACKTOLIV", FORA_DA_LISTA, null, "OUTRO_CUPOM"]);
  });
});
