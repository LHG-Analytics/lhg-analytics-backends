// Identidade cifrada do cliente (raw.clientes_pii, contrato v1 de 01/12/2026):
// normalização, AES-256-GCM, HMAC com prefixo de tipo, vetores FIXOS do
// contrato (chave de TESTE fictícia), passada da PII no agendador (completa,
// incremental, semanal, LGPD, falha no meio) e "nenhum valor pessoal em log".
// Tudo FICTÍCIO: nomes, telefones, e-mails e documentos inventados/gerados.
// Rodar depois do build (usa o lhg-api/dist).
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(new URL("../lhg-api/package.json", import.meta.url));
require("reflect-metadata");
const { Logger } = require("@nestjs/common");
const cfgm = require("../lhg-api/dist/crm-etl/crm-etl.config.js");
const pii = require("../lhg-api/dist/crm-etl/crm-etl.pii.js");
const pd = require("../lhg-api/dist/crm-etl/crm-etl.pii-destino.js");
const raw = require("../lhg-api/dist/crm-etl/crm-etl.raw.js");
const dst = require("../lhg-api/dist/crm-etl/crm-etl.destino.js");
const { CrmEtlService } = require("../lhg-api/dist/crm-etl/crm-etl.service.js");

/** Chave HMAC de TESTE (a mesma dos vetores do contrato). Nunca a real. */
const HMAC_TESTE = "chave-de-teste-FICTICIA-nao-usar-em-producao-01";
const AES_TESTE = crypto.randomBytes(32);
const AES_B64 = AES_TESTE.toString("base64");
const env = (extra = {}) => ({
  CRM_ETL_DATABASE_URL: "postgres://falso",
  CRM_DOC_HMAC_KEYS: `k1:${HMAC_TESTE}`,
  CRM_PII_KEYS: `p1:${AES_B64}`,
  CRM_PII_UNIDADES: "altana",
  ...extra,
});
const config = (extra) => cfgm.lerConfigCrmEtl(env(extra));

// ── Configuração ─────────────────────────────────────────────────────────────
describe("configuração da PII", () => {
  test("ligada só com chave válida E unidades explícitas; o ETL não depende dela", () => {
    const c = config();
    assert.equal(c.ativo, true);
    assert.equal(c.pii.chave.id, "p1");
    assert.equal(c.pii.chave.chave.length, 32);
    assert.deepEqual(c.pii.unidades, ["altana"]);
    const casos = [
      [{ CRM_PII_KEYS: "" }, "sem CRM_PII_KEYS"],
      [{ CRM_PII_KEYS: "p1:curta" }, "CRM_PII_KEYS inválida (keyId:base64 de 32 bytes)"],
      [{ CRM_PII_KEYS: `p1:${crypto.randomBytes(16).toString("base64")}` }, "CRM_PII_KEYS inválida (keyId:base64 de 32 bytes)"],
      [{ CRM_PII_KEYS: AES_B64 }, "CRM_PII_KEYS inválida (keyId:base64 de 32 bytes)"],
      [{ CRM_PII_UNIDADES: "" }, "sem CRM_PII_UNIDADES"],
      [{ CRM_PII_UNIDADES: "altana", CRM_ETL_UNIDADES: "tout" }, "CRM_PII_UNIDADES fora de CRM_ETL_UNIDADES"],
      [{ CRM_ETL_DATABASE_URL: "" }, "ETL desligado"],
    ];
    for (const [extra, motivo] of casos) {
      const k = config(extra);
      assert.equal(k.pii, null, motivo);
      assert.equal(k.piiMotivo, motivo);
      if (extra.CRM_ETL_DATABASE_URL === undefined) assert.equal(k.ativo, true, "PII inválida não desliga o ETL");
    }
    // A 1ª chave cifra; as outras (rotação) são aceitas na variável.
    assert.equal(config({ CRM_PII_KEYS: `p2:${AES_B64},p1:${crypto.randomBytes(32).toString("base64")}` }).pii.chave.id, "p2");
  });
});

// ── Vetores do contrato (anexo do contrato-raw-clientes-pii-v1) ──────────────
// entrada → mensagem do HMAC → hash (HMAC-SHA256 hex com HMAC_TESTE).
const VETORES = [
  ["doc", "BR", "111.444.777-35", "BR:11144477735", "1a2c7863aa4d51d5a6b5af9b33f81316eeb9f73e15622ca3f7d1b5ff5aacb56f"],
  ["doc", "BR", "123.456.789-09", null, null], // CPF genérico
  ["doc", "EC", "1710034065", "EC:1710034065", "4365c1f3158fe427e87b91239b41febd91458c617cc79499cd5b564e6b89cc10"],
  ["doc", "EC", "1760000000", null, null], // cédula inválida (3º dígito ≥ 6)
  ["tel", "BR", "(11) 98765-4321", "TEL:+5511987654321", "585abd584c82d45263f2f14478a16cf6147cdea4ecd631b82d115984a1ce2602"],
  ["tel", "BR", "(11) 3456-7890", "TEL:+551134567890", "a986886fbbaa56d08a0370b795f93ecc37b21d5eeea52d40a80c52af3523e8b3"], // fixo
  ["tel", "BR", "(11) 8765-4321", "TEL:+5511987654321", "585abd584c82d45263f2f14478a16cf6147cdea4ecd631b82d115984a1ce2602"], // celular antigo
  ["tel", "BR", "0 15 11 98765-4321", "TEL:+5511987654321", "585abd584c82d45263f2f14478a16cf6147cdea4ecd631b82d115984a1ce2602"], // 0 + operadora
  ["tel", "BR", "011 98765-4321", "TEL:+5511987654321", "585abd584c82d45263f2f14478a16cf6147cdea4ecd631b82d115984a1ce2602"], // 0 + DDD
  ["tel", "BR", "+55 11 98765-4321", "TEL:+5511987654321", "585abd584c82d45263f2f14478a16cf6147cdea4ecd631b82d115984a1ce2602"],
  ["tel", "BR", "(11) 8765-43210", null, null], // 11 dígitos sem o 9
  ["tel", "BR", "(10) 98765-4321", null, null], // DDD com 0
  ["tel", "BR", "(11) 99999-9999", null, null], // repetido
  ["tel", "EC", "098 765 4321", "TEL:+593987654321", "dd87a7a246002b0c75cd12c5e72f37a7cb9c826a987f547e21d031845e40868c"],
  ["tel", "EC", "987654321", "TEL:+593987654321", "dd87a7a246002b0c75cd12c5e72f37a7cb9c826a987f547e21d031845e40868c"],
  ["email", "BR", " Fulano.Ficticio@Example.COM ", "EMAIL:fulano.ficticio@example.com", "70afa6bbbedb0e5aa2c7ca58acefd0a67ef182972c66d2097b5b3a23df674b8b"],
  ["email", "BR", "naotem@gmail.com", null, null],
  ["email", "BR", "sem@email.com", null, null],
];

describe("vetores do contrato", () => {
  const doc = require("../lhg-api/dist/crm-etl/crm-etl.doc.js");
  for (const [tipo, pais, entrada, mensagem, hash] of VETORES) {
    test(`${tipo} ${pais} ${JSON.stringify(entrada)}`, () => {
      let m = null;
      if (tipo === "doc") m = doc.normalizarDocumento(entrada, pais)?.texto ?? null;
      if (tipo === "tel") {
        const t = pii.normalizarTelefone(entrada, pais);
        m = t && pii.mensagemTel(t);
      }
      if (tipo === "email") {
        const e = pii.normalizarEmail(entrada);
        m = e && pii.mensagemEmail(e);
      }
      assert.equal(m, mensagem);
      assert.equal(m ? pii.hmacHex(HMAC_TESTE, m) : null, hash);
      // doc_hash do ETL atual = o mesmo HMAC (a busca do CRM calcula igual).
      if (tipo === "doc" && m) assert.equal(doc.docHash(HMAC_TESTE, doc.normalizarDocumento(entrada, pais)), hash);
    });
  }
});

// ── Normalização ─────────────────────────────────────────────────────────────
describe("normalização", () => {
  test("nome: pontas e espaços repetidos, caixa original; vazio vira null", () => {
    assert.equal(pii.normalizarNome("  Pessoa   Ficticia  Alfa "), "Pessoa Ficticia Alfa");
    assert.equal(pii.normalizarNome("   "), null);
    assert.equal(pii.normalizarNome(null), null);
  });
  test("telefone: escolha celular > telefone1 > telefone2, sem repetir, até 2 outros", () => {
    const r = pii.escolherTelefones(["(11) 8765-4321", "11 98765-4321", "(11) 3456-7890", "(21) 3456-7890"], "BR");
    assert.equal(r.escolhido, "+5511987654321");
    assert.deepEqual(r.outros, ["+551134567890", "+552134567890"]);
    assert.deepEqual(pii.escolherTelefones([null, "lixo", "(11) 3456-7890"], "BR"), { escolhido: "+551134567890", outros: [] });
    assert.deepEqual(pii.escolherTelefones([null, "", undefined], "BR"), { escolhido: null, outros: [] });
  });
  test("e-mail: formato e lista de 'não tem'", () => {
    for (const e of ["semarroba.com", "a b@x.com", "x@y", "fulano@@x.com", "nao.tem@x.com.br", "fulano@naotem.com"])
      assert.equal(pii.normalizarEmail(e), null, e);
    assert.equal(pii.normalizarEmail("Ficticio+tag@Exemplo.com.br"), "ficticio+tag@exemplo.com.br");
  });
});

// ── Cifra ────────────────────────────────────────────────────────────────────
describe("AES-256-GCM", () => {
  test("base64(iv12 ‖ cifrado ‖ tag16), iv novo a cada vez, AAD amarra à linha", () => {
    const aad = pii.aadPii("altana", "42", "nome");
    const a = pii.cifrar(AES_TESTE, aad, "Pessoa Ficticia");
    const b = pii.cifrar(AES_TESTE, aad, "Pessoa Ficticia");
    assert.notEqual(a, b);
    assert.match(a, /^[A-Za-z0-9+/]+={0,2}$/);
    assert.equal(Buffer.from(a, "base64").length, 12 + Buffer.byteLength("Pessoa Ficticia") + 16);
    assert.ok(Buffer.from(pii.cifrar(AES_TESTE, aad, "A"), "base64").length >= 29, "CHECK da M1: ≥ 29 bytes");
    assert.equal(pii.decifrar(AES_TESTE, aad, a), "Pessoa Ficticia");
    // Copiado para outro cliente ou outro campo: não abre.
    assert.throws(() => pii.decifrar(AES_TESTE, pii.aadPii("altana", "43", "nome"), a));
    assert.throws(() => pii.decifrar(AES_TESTE, pii.aadPii("altana", "42", "email"), a));
    assert.throws(() => pii.decifrar(crypto.randomBytes(32), aad, a));
  });
});

// ── Linha ────────────────────────────────────────────────────────────────────
const PESSOA = (extra = {}) => ({
  id_cliente: "101",
  id_pessoa: "9001",
  versao: 3,
  nome: "  Pessoa  Ficticia Beta ",
  doc: "111.444.777-35",
  celular: "(11) 98765-4321",
  telefone1: "11987654321",
  telefone2: "(11) 3456-7890",
  email: "Beta.Ficticia@Example.com",
  ...extra,
});
const CHAVES = { aes: { id: "p1", chave: AES_TESTE }, hmac: { id: "k1", segredo: HMAC_TESTE } };

describe("linha do raw.clientes_pii", () => {
  test("cifra os 4 campos com AAD própria e calcula os hashes com prefixo", () => {
    const l = pii.linhaPii("altana", "BR", PESSOA(), CHAVES);
    const abre = (campo, v) => pii.decifrar(AES_TESTE, pii.aadPii("altana", "101", campo), v);
    assert.equal(abre("nome", l.nome_enc), "Pessoa Ficticia Beta");
    assert.equal(abre("doc", l.doc_enc), "11144477735");
    assert.equal(abre("tel", l.tel_enc), "+5511987654321");
    assert.equal(abre("email", l.email_enc), "beta.ficticia@example.com");
    assert.equal(l.tel_hash, pii.hmacHex(HMAC_TESTE, "TEL:+5511987654321"));
    assert.deepEqual(l.tel_hashes_outros, [pii.hmacHex(HMAC_TESTE, "TEL:+551134567890")]); // o repetido não entra
    assert.equal(l.email_hash, pii.hmacHex(HMAC_TESTE, "EMAIL:beta.ficticia@example.com"));
    assert.equal(l.key_id, "p1");
    assert.equal(l.hash_key_id, "k1");
    assert.equal(l.origem_versao, 3);
    for (const h of [l.tel_hash, l.email_hash, ...l.tel_hashes_outros]) assert.match(h, /^[0-9a-f]{64}$/);
    // Nunca chaves de campos proibidos.
    for (const k of Object.keys(l)) assert.doesNotMatch(k, /observ|rg|endereco|cep|nascimento/);
  });
  test("documento só se válido; sem contato → nulos e sem hash_key_id", () => {
    const l = pii.linhaPii("altana", "BR", PESSOA({ doc: "123.456.789-09", celular: null, telefone1: "x", telefone2: null, email: "naotem@x.com" }), CHAVES);
    assert.equal(l.doc_enc, null);
    assert.equal(l.tel_enc, null);
    assert.equal(l.tel_hash, null);
    assert.equal(l.tel_hashes_outros, null);
    assert.equal(l.email_enc, null);
    assert.equal(l.hash_key_id, null);
    assert.ok(l.nome_enc);
    // LIV: cédula e +593.
    const liv = pii.linhaPii("liv", "EC", PESSOA({ doc: "1710034065", celular: "0987654321", telefone1: null, telefone2: null }), CHAVES);
    assert.equal(pii.decifrar(AES_TESTE, pii.aadPii("liv", "101", "doc"), liv.doc_enc), "1710034065");
    assert.equal(pii.decifrar(AES_TESTE, pii.aadPii("liv", "101", "tel"), liv.tel_enc), "+593987654321");
  });
});

// ── Agendador: passada da PII ────────────────────────────────────────────────
/** Automo FALSO: pessoas por id de cliente; estadias vazias. */
function automoFalso(pessoas) {
  const chamadas = [];
  return {
    chamadas,
    async query() {
      return [{ tem_ordem: true, pode_tabela: false, pode_pacotes: false }];
    },
    async queryWithParams(slug, sql, params) {
      if (sql.includes("WITH RECURSIVE fin")) return [];
      if (sql.includes("p.versao")) {
        const ids = new Set(params[0].map(String));
        const tipo = sql.includes("p.nome") ? "dados" : "versoes";
        chamadas.push({ slug, tipo, n: ids.size });
        return pessoas
          .filter((p) => ids.has(p.id_cliente))
          .map((p) => (tipo === "dados" ? { ...p } : { id_cliente: p.id_cliente, id_pessoa: p.id_pessoa, versao: p.versao }));
      }
      return [];
    },
  };
}

/** Captura TODO o log do Nest durante o teste. */
function capturarLog() {
  const linhas = [];
  const grava = (...a) => linhas.push(a.map(String).join(" "));
  Logger.overrideLogger({ log: grava, error: grava, warn: grava, debug: grava, verbose: grava, fatal: grava });
  return linhas;
}
after(() => Logger.overrideLogger(false));

const ms = (iso) => Date.parse(iso);
const NOITE = ms("2026-12-04T02:30:00-03:00");

function cenario(pessoas, extra) {
  const pool = automoFalso(pessoas);
  const d = new dst.DestinoMemoria();
  const p = new pd.DestinoPiiMemoria();
  p.clientesRaw.set("altana", pessoas.map((x) => x.id_cliente));
  const s = new CrmEtlService(pool, d, config({ CRM_ETL_UNIDADES: "altana", ...extra }), p);
  return { pool, d, p, s };
}

describe("passada da PII", () => {
  const pessoas = () => [
    PESSOA(),
    PESSOA({ id_cliente: "102", id_pessoa: "9002", versao: 1, nome: "Pessoa Ficticia Gama", doc: null, email: null }),
    PESSOA({ id_cliente: "103", id_pessoa: null, versao: null, nome: null, doc: null, celular: null, telefone1: null, telefone2: null, email: null }),
    PESSOA({ id_cliente: "104", id_pessoa: "9004", versao: 2, nome: "Pessoa Ficticia Delta" }), // excluída por cliente
    PESSOA({ id_cliente: "105", id_pessoa: "9005", versao: 5, nome: "Pessoa Ficticia Epsilon", doc: "529.982.247-25" }), // excluída por doc_hash
  ];

  test("1ª noite: completa, sem quem não tem pessoa nem os excluídos (LGPD); log só com contagens", async () => {
    const log = capturarLog();
    const { p, s } = cenario(pessoas());
    p.exclusoesLgpd.push({ unidade: "altana", id_cliente: "104", doc_hash: null });
    p.exclusoesLgpd.push({ unidade: null, id_cliente: null, doc_hash: pii.hmacHex(HMAC_TESTE, "BR:52998224725") });
    s.relogio = () => NOITE;
    p.relogio = () => NOITE;
    await s.ciclo(NOITE);
    assert.deepEqual([...p.linhas.keys()].sort(), ["altana|101", "altana|102"]);
    const run = p.runs.at(-1);
    assert.equal(run.status, "ok");
    assert.equal(run.modo, "completa");
    assert.deepEqual(run.contagens, {
      pii_linhas: 2, com_doc: 1, com_tel: 2, com_email: 1, excluidos_lgpd: 2, sem_mudanca: 0, sem_pessoa: 1,
    });
    // Nenhum valor pessoal (nem cifrado, nem hash) em log.
    const tudo = log.join("\n");
    assert.match(tudo, /crm_pii\.ok unidade=altana modo=completa/);
    const proibidos = [
      "Ficticia", "11144477735", "111.444.777", "98765", "3456", "example.com", "52998224725",
      ...[...p.linhas.values()].flatMap((l) => [l.nome_enc, l.doc_enc, l.tel_enc, l.email_enc, l.tel_hash, l.email_hash]).filter(Boolean),
    ];
    for (const v of proibidos) assert.ok(!tudo.includes(v), `log contém valor pessoal: ${v.slice(0, 6)}…`);
  });

  test("incremental: só quem é novo, mudou de versão ou está com outra chave; uma vez por noite", async () => {
    const lista = pessoas().slice(0, 2);
    const { p, s, pool } = cenario(lista);
    s.relogio = () => NOITE;
    p.relogio = () => NOITE;
    await s.ciclo(NOITE);
    const antes = p.linhas.get("altana|101").nome_enc;

    const noite2 = NOITE + 86400_000;
    s.relogio = () => noite2;
    p.relogio = () => noite2;
    lista[1].versao = 2; // editado no Automo
    lista.push(PESSOA({ id_cliente: "106", id_pessoa: "9006", versao: 1, nome: "Pessoa Ficticia Zeta" }));
    p.clientesRaw.set("altana", lista.map((x) => x.id_cliente));
    pool.chamadas.length = 0;
    await s.ciclo(noite2);
    let run = p.runs.at(-1);
    assert.equal(run.modo, "incremental");
    assert.equal(run.contagens.pii_linhas, 2); // 102 (versão) + 106 (novo)
    assert.equal(run.contagens.sem_mudanca, 1);
    assert.equal(p.linhas.get("altana|101").nome_enc, antes, "quem não mudou não é regravado");
    assert.deepEqual(pool.chamadas.map((c) => [c.tipo, c.n]), [["versoes", 3], ["dados", 2]]);
    // 2º ciclo na mesma noite: nada.
    const n = p.runs.length;
    await s.ciclo(noite2 + 600_000);
    assert.equal(p.runs.length, n);
  });

  test("troca de chave AES regrava; 7 dias depois, semanal regrava tudo", async () => {
    const lista = pessoas().slice(0, 2);
    const { p, s } = cenario(lista);
    s.relogio = () => NOITE;
    p.relogio = () => NOITE;
    await s.ciclo(NOITE);

    const nova = crypto.randomBytes(32).toString("base64");
    const noite2 = NOITE + 86400_000;
    const s2 = new CrmEtlService(automoFalso(lista), new dst.DestinoMemoria(), config({ CRM_ETL_UNIDADES: "altana", CRM_PII_KEYS: `p2:${nova}` }), p);
    s2.relogio = () => noite2;
    p.relogio = () => noite2;
    await s2.ciclo(noite2);
    assert.equal(p.runs.at(-1).modo, "incremental");
    assert.equal(p.runs.at(-1).contagens.pii_linhas, 2);
    assert.ok([...p.linhas.values()].every((l) => l.key_id === "p2"));

    const semana = NOITE + 7 * 86400_000;
    const s3 = new CrmEtlService(automoFalso(lista), new dst.DestinoMemoria(), config({ CRM_ETL_UNIDADES: "altana", CRM_PII_KEYS: `p2:${nova}` }), p);
    s3.relogio = () => semana;
    p.relogio = () => semana;
    await s3.ciclo(semana);
    assert.equal(p.runs.at(-1).modo, "semanal");
    assert.equal(p.runs.at(-1).contagens.pii_linhas, 2);
    assert.equal(p.runs.at(-1).contagens.sem_mudanca, 0);
  });

  test("sem as tabelas da M1: não roda, não grava, avisa uma vez e tenta na noite seguinte", async () => {
    const log = capturarLog();
    const { p, s } = cenario(pessoas());
    p.existe = false;
    s.relogio = () => NOITE;
    await s.ciclo(NOITE);
    await s.ciclo(NOITE + 600_000);
    assert.equal(p.runs.length, 0);
    assert.equal(p.linhas.size, 0);
    assert.equal(log.filter((l) => l.includes("M1 do CRM")).length, 1);
  });

  test("falha no meio: erro só com o código, sem linha ok; a próxima tentativa completa", async () => {
    const log = capturarLog();
    const muitos = Array.from({ length: 7 }, (_, i) => PESSOA({ id_cliente: String(200 + i), id_pessoa: String(9200 + i) }));
    const { p, s } = cenario(muitos);
    const lote = require("../lhg-api/dist/crm-etl/crm-etl.service.js");
    assert.equal(lote.CRM_PII_LOTE_LEITURA, 5000);
    p.falharNoLote = 1;
    s.relogio = () => NOITE;
    p.relogio = () => NOITE;
    await s.ciclo(NOITE);
    assert.deepEqual(p.runs.map((r) => [r.modo, r.status, r.erro]), [["completa", "erro", "Error"]]);
    assert.ok(log.some((l) => /crm_pii\.erro unidade=altana modo=completa erro=Error(\s|$)/.test(l)));
    await s.ciclo(NOITE + 600_000);
    assert.deepEqual(p.runs.map((r) => [r.modo, r.status]), [["completa", "erro"], ["completa", "ok"]]);
    assert.equal(p.linhas.size, 7);
  });

  test("PII desligada: o ETL das estadias roda igual e nada de PII é lido", async () => {
    const { p, s, pool, d } = (() => {
      const pool = automoFalso(pessoas());
      const d = new dst.DestinoMemoria();
      const p = new pd.DestinoPiiMemoria();
      const s = new CrmEtlService(pool, d, config({ CRM_ETL_UNIDADES: "altana", CRM_PII_KEYS: "" }), p);
      return { p, s, pool, d };
    })();
    s.relogio = () => NOITE;
    await s.ciclo(NOITE);
    assert.ok(d.runs.length > 0);
    assert.equal(p.runs.length, 0);
    assert.equal(pool.chamadas.length, 0);
  });
});

// ── Gravador Pg (só com TEST_DATABASE_URL; no CI, o Postgres do job) ─────────
describe("destino Pg da PII", { skip: !process.env.TEST_DATABASE_URL && "sem TEST_DATABASE_URL" }, () => {
  const schema = `crm_pii_teste_${crypto.randomBytes(4).toString("hex")}`;
  let pg;
  let d;
  after(async () => {
    if (!pg) return;
    await d?.fechar();
    const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await c.connect();
    await c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await c.query(`DROP ROLE IF EXISTS ${papel}`);
    await c.end();
  });
  // Papel com os MESMOS grants da M1 para o crm_etl_lhg: SELECT só em
  // unidade, id_cliente, origem_versao e key_id (não lê cifrados nem hashes).
  const papel = `crm_pii_job_${crypto.randomBytes(4).toString("hex")}`;
  const senhaTeste = crypto.randomBytes(16).toString("hex"); // só deste banco descartável

  test("com os grants da M1: universo, estado, exclusões, substituição com text[] e pii_runs", async () => {
    pg = require("pg");
    const c = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await c.connect();
    await c.query(raw.ddlRaw(schema));
    await c.query(pd.ddlPiiTeste(schema));
    await c.query(`CREATE ROLE ${papel} LOGIN PASSWORD '${senhaTeste}'`);
    await c.query(`GRANT USAGE ON SCHEMA ${schema} TO ${papel}`);
    await c.query(`GRANT SELECT (unidade, id_cliente, origem_versao, key_id), INSERT, UPDATE, DELETE ON ${schema}.clientes_pii TO ${papel}`);
    await c.query(`GRANT SELECT, INSERT, UPDATE ON ${schema}.pii_runs TO ${papel}`);
    await c.query(`GRANT SELECT ON ${schema}.clientes, ${schema}.lgpd_exclusoes TO ${papel}`);
    const u = new URL(process.env.TEST_DATABASE_URL);
    u.username = papel;
    u.password = senhaTeste;
    d = new pd.DestinoPiiPg(u.toString(), schema);
    // O papel de fato não lê os cifrados.
    const cj = new pg.Client({ connectionString: u.toString() });
    await cj.connect();
    await assert.rejects(cj.query(`SELECT nome_enc FROM ${schema}.clientes_pii`), /permission denied/);
    await cj.end();
    assert.equal(await d.pronto(), true);
    await c.query(`INSERT INTO ${schema}.clientes (unidade, id_cliente, tem_telefone, tem_email) VALUES ('altana', 101, true, true), ('altana', 102, false, false), ('tout', 900, false, false)`);
    assert.deepEqual((await d.universo("altana")).sort(), ["101", "102"]);
    await c.query(`INSERT INTO ${schema}.lgpd_exclusoes (unidade, id_cliente) VALUES ('altana', 102)`);
    await c.query(`INSERT INTO ${schema}.lgpd_exclusoes (doc_hash) VALUES ('${"a".repeat(64)}')`);
    await c.query(`INSERT INTO ${schema}.lgpd_exclusoes (unidade, doc_hash) VALUES ('tout', '${"b".repeat(64)}')`);
    const ex = await d.exclusoes("altana");
    assert.deepEqual([...ex.clientes], ["102"]);
    assert.deepEqual([...ex.docHashes], ["a".repeat(64)]);

    const l = pii.linhaPii("altana", "BR", PESSOA(), CHAVES);
    const exec = { id: crypto.randomUUID(), unidade: "altana", modo: "completa", iniciadoEm: new Date(), versaoJob: "abc1234" };
    await d.gravarLinhas("altana", [l]);
    await d.gravarLinhas("altana", [{ ...l, origem_versao: 4 }]); // substitui a linha
    await d.registrarOk(exec, pii.contagensPiiVazias());
    const est = await d.estado("altana");
    assert.deepEqual(est.get("101"), { versao: 4, keyId: "p1" });
    const [linha] = (await c.query(`SELECT * FROM ${schema}.clientes_pii`)).rows;
    assert.deepEqual(linha.tel_hashes_outros, l.tel_hashes_outros);
    assert.equal(pii.decifrar(AES_TESTE, pii.aadPii("altana", "101", "nome"), linha.nome_enc), "Pessoa Ficticia Beta");
    assert.ok((await d.ultimaCompletaOk("altana")) instanceof Date);
    // A barreira da M1 recusa texto em claro.
    await assert.rejects(d.gravarLinhas("altana", [{ ...l, nome_enc: "Pessoa Ficticia" }]));
    await d.registrarErro({ ...exec, id: crypto.randomUUID(), modo: "incremental" }, "Error:42501");
    const runs = (await c.query(`SELECT modo, status, erro, versao_job FROM ${schema}.pii_runs ORDER BY terminado_em`)).rows;
    assert.deepEqual(runs.map((r) => [r.modo, r.status, r.erro, r.versao_job]), [
      ["completa", "ok", null, "abc1234"],
      ["incremental", "erro", "Error:42501", "abc1234"],
    ]);
    await c.end();
  });
});
