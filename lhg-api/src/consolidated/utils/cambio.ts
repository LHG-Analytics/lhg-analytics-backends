/**
 * Câmbio USD→BRL do LIV: regras puras, sem rede nem banco.
 *
 * A fonte é a tabela app.cambio_dia do CRM: PTAX de VENDA do BCB, com uma linha
 * por dia CIVIL; fim de semana e feriado repetem a última PTAX publicada. É a
 * MESMA taxa que o CRM usa, para os dois sistemas darem o mesmo número.
 *
 * Regra de conversão, a mesma do CRM: cada registro usa a taxa do seu DIA
 * COMERCIAL, isto é, (horário local da unidade − 6h)::date. Para a locação, o
 * horário é o da ENTRADA. Para a venda direta e a reserva, é o horário do
 * próprio registro. O banco do LIV grava o horário local de Quito, então esse
 * dia sai direto da coluna. A conversão é feita registro a registro, DENTRO do
 * SQL (ver sqlComTaxa): o total do período é a soma dos dias, cada um com a sua
 * taxa.
 */

/** Taxas de [inicio, inicio + taxas.length − 1], um item por dia. */
export interface TaxasDia {
  /** Primeiro dia coberto (YYYY-MM-DD). */
  inicio: string;
  /** taxas[i] = R$ por US$ 1 no dia inicio + i. */
  taxas: number[];
}

export interface LinhaCambio {
  dia: string; // YYYY-MM-DD
  venda: number;
}

/** Quantos dias para trás uma linha que falta pode buscar (a mesma regra do CRM). */
export const CAMBIO_MAX_DIAS_ANTERIOR = 3;

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** YYYY-MM-DD ± n dias, em UTC (sem o deslocamento do fuso do servidor). */
export function somarDias(iso: string, n: number): string {
  if (!ISO.test(iso)) throw new Error(`data inválida: ${iso}`);
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** DD/MM/YYYY → YYYY-MM-DD. */
export function isoDeBr(br: string): string {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(br);
  if (!m) throw new Error(`data inválida: ${br}`);
  return `${m[3]}-${m[2]}-${m[1]}`;
}

/** Dias de diferença (b − a). */
export function diasEntre(a: string, b: string): number {
  return Math.round(
    (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000
  );
}

/**
 * Janela de taxas de um período de consulta, com 1 dia de folga ANTES do
 * início: a reserva e a venda das 00h às 05h59 do primeiro dia são do dia
 * comercial anterior.
 */
export function janelaDoPeriodo(
  inicioIso: string,
  fimIso: string
): { desde: string; ate: string } {
  if (diasEntre(inicioIso, fimIso) < 0) throw new Error('período invertido');
  return { desde: somarDias(inicioIso, -1), ate: fimIso };
}

/**
 * Monta as taxas de [desde, ate] a partir das linhas da tabela (que podem
 * incluir dias anteriores a `desde`, usados como "última taxa anterior").
 *
 * - Dia com linha: usa a linha.
 * - Dia sem linha até `hoje`: usa a última taxa anterior, de no máximo
 *   CAMBIO_MAX_DIAS_ANTERIOR dias antes. Se não houver, dá erro, para não
 *   publicar um número que o CRM não publica.
 * - Dia depois de `hoje`: ainda não tem taxa e também não tem movimento; repete
 *   a última conhecida (não entra em `faltando`).
 */
export function montarTaxas(
  desde: string,
  ate: string,
  linhas: LinhaCambio[],
  hoje: string
): { taxas: TaxasDia; faltando: string[] } {
  const porDia = new Map<string, number>();
  for (const l of linhas) {
    if (!ISO.test(l.dia) || !Number.isFinite(l.venda) || l.venda <= 0) {
      throw new Error(`linha de câmbio inválida (${l.dia})`);
    }
    porDia.set(l.dia, l.venda);
  }
  const anteriores = [...porDia.keys()].filter(d => d < desde).sort();
  let ultima: { dia: string; venda: number } | null = anteriores.length
    ? {
        dia: anteriores[anteriores.length - 1],
        venda: porDia.get(anteriores[anteriores.length - 1])!,
      }
    : null;

  const n = diasEntre(desde, ate) + 1;
  const taxas: number[] = [];
  const faltando: string[] = [];
  for (let i = 0; i < n; i++) {
    const dia = somarDias(desde, i);
    const v = porDia.get(dia);
    if (v !== undefined) {
      ultima = { dia, venda: v };
      taxas.push(v);
      continue;
    }
    if (dia > hoje) {
      if (!ultima) throw new Error(`sem taxa de câmbio até ${dia}`);
      taxas.push(ultima.venda);
      continue;
    }
    if (!ultima || diasEntre(ultima.dia, dia) > CAMBIO_MAX_DIAS_ANTERIOR) {
      throw new Error(
        `sem taxa de câmbio para ${dia} (nem nos ${CAMBIO_MAX_DIAS_ANTERIOR} dias anteriores)`
      );
    }
    faltando.push(dia);
    taxas.push(ultima.venda);
  }
  return { taxas: { inicio: desde, taxas }, faltando };
}

/** Dia comercial (corte das 06h) de uma coluna timestamp, em SQL. */
export const diaComercialSql = (coluna: string) =>
  `DATE(${coluna} - INTERVAL '6 hours')`;

/** Taxa de um dia (YYYY-MM-DD) já carregada; fora da janela, usa a ponta mais próxima. */
export function taxaDoDia(t: TaxasDia, dia: string): number {
  const i = Math.min(Math.max(diasEntre(t.inicio, dia), 0), t.taxas.length - 1);
  return t.taxas[i];
}

/**
 * `expr` multiplicado pela taxa do dia comercial de `colunaData`, registro a
 * registro (usar DENTRO do SUM). Sem taxas (unidade em BRL), devolve `expr`
 * intacto: o SQL das outras unidades não muda em nada.
 *
 * As taxas entram como literal numérico validado (não há texto do usuário). O
 * índice é limitado à janela: um registro na borda nunca vira NULL nem some
 * da soma.
 */
export function sqlComTaxa(
  expr: string,
  colunaData: string,
  t?: TaxasDia
): string {
  if (!t) return expr;
  if (
    !ISO.test(t.inicio) ||
    t.taxas.length === 0 ||
    !t.taxas.every(x => Number.isFinite(x) && x > 0)
  ) {
    throw new Error('taxas de câmbio inválidas');
  }
  const arr = `(ARRAY[${t.taxas.map(x => String(x)).join(',')}]::numeric[])`;
  const idx = `LEAST(GREATEST((${diaComercialSql(colunaData)} - DATE '${t.inicio}') + 1, 1), ${t.taxas.length})`;
  return `((${expr}) * ${arr}[${idx}])`;
}
