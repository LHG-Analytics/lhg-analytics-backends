/**
 * A leitura do coletor numa réplica do Automo: UMA consulta por unidade.
 *
 * - abertos: a linha de apartamentostatehistorico com fim IS NULL de cada
 *   suíte (exatamente uma por apartamento) = o estado atual.
 * - eventos: as linhas do histórico com id > marca (as transições desde a
 *   última leitura, sem perder trocas de menos de 30 s) e as que estavam
 *   abertas na leitura anterior (pendentes), para pegar o fim delas.
 * - id_estadia: a raiz da cadeia de troca de suíte (id_locacaoorigem), a
 *   mesma chave do raw do CRM e do NPS; só para LOCADO e CONFERENCIA.
 * - em_curso: as locações abertas (suíte em LOCADO/CONFERENCIA e locação sem
 *   fimocupacaotipo) com o cliente TITULAR — a mesma regra do raw do CRM:
 *   1ª perna da cadeia primeiro, depois a coluna ordem (onde existe), depois
 *   id_cliente. Só ids internos. ids_acompanhantes = os demais clientes da
 *   mesma estadia (todas as pernas da troca), sem o titular.
 * - fechadas: das locações em curso na leitura anterior, as que já
 *   terminaram (tipo e hora do fim).
 * - status do WAL: a réplica está em dia de fato (recebido = aplicado)?
 *
 * Datas saem como TEXTO local do Automo (sem fuso); o fuso da unidade é
 * aplicado em JS. Os ids entram no texto só depois de validados como inteiros.
 * Nenhum dado pessoal: sem nome, documento, contato, observação ou funcionário.
 */
import { SUITE_STATUS_LOTE_EVENTOS } from './suite-status.config';

const FMT = `'YYYY-MM-DD"T"HH24:MI:SS.MS'`;

function inteiros(xs: readonly number[], nome: string): string {
  for (const x of xs) {
    if (!Number.isSafeInteger(x) || x < 0)
      throw new Error(`suite_status: ${nome} com valor não inteiro`);
  }
  return xs.join(',');
}

const COLUNAS = (alias: string) => `
    a.id AS id_apartamento, a.numero::text AS suite, ca.id AS categoria_id, ca.descricao AS categoria,
    ${alias}.id AS id_historico, ${alias}.id_apartamentostate, ${alias}.estado,
    to_char(${alias}.inicio, ${FMT}) AS inicio, to_char(${alias}.fim, ${FMT}) AS fim`;

/** Os estados em que o apartamentostate É a locação (a mesma do raw do CRM). */
export const ESTADOS_DE_LOCACAO = ['LOCADO', 'CONFERENCIA'] as const;

/** A coluna ordem existe? (Altana e LIV não têm; o ETL faz a mesma checagem.) */
export const SQL_TEM_ORDEM = `
SELECT EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_name = 'col_locacaoapartamento_cliente' AND column_name = 'ordem') AS tem_ordem`;

export interface ParametrosLeitura {
  categorias: readonly number[];
  /** Maior id_historico já gravado (null = 1ª vez: os eventos começam pelos abertos). */
  marca: number | null;
  /** Ids do histórico abertos na leitura anterior (para pegar o fim). */
  pendentes: readonly number[];
  /** Locações em curso na leitura anterior (para pegar o fim). */
  pendentesLocacao: readonly number[];
  /** col_locacaoapartamento_cliente tem a coluna ordem nesta unidade? */
  temOrdem: boolean;
  /**
   * Reservas (SUITE_STATUS_RESERVAS). Ausente/null = a consulta fica
   * EXATAMENTE como antes (sem a coluna reservas).
   */
  reservas?: ParametrosReservas | null;
}

export interface ParametrosReservas {
  /** Janela de entrada prevista, hora LOCAL da unidade ('AAAA-MM-DD HH:MM:SS'). */
  desde: string;
  ate: string;
  /** Reservas acompanhadas na leitura anterior (pega a última versão se saírem da janela). */
  pendentes: readonly number[];
}

const LOCAL = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/**
 * Reservas com entrada prevista na janela (e as já acompanhadas), nas
 * categorias da unidade ou sem suíte. Só ids e horários: sem observação,
 * justificativa nem dado pessoal. tipo_origem_reserva é o canal.
 */
function sqlReservas(r: ParametrosReservas, cats: string): string {
  if (!LOCAL.test(r.desde) || !LOCAL.test(r.ate))
    throw new Error('suite_status: janela de reservas inválida');
  const pend = r.pendentes.length
    ? ` OR r.id IN (${inteiros(r.pendentes, 'pendentesReserva')})`
    : '';
  return `(SELECT COALESCE(json_agg(v ORDER BY v.id_reserva), '[]'::json) FROM (
     SELECT r.id AS id_reserva, r.versao, a.id AS id_apartamento_reservado, ca.id AS categoria_id,
            to_char(r.datainicio, ${FMT}) AS inicio_previsto, to_char(r.encerramento_previsto, ${FMT}) AS fim_previsto,
            left(r.periodocontratado, 40) AS periodo, left(COALESCE(o.tipo_origem, 'DESCONHECIDA'), 40) AS origem,
            r.id_cliente, left(r.id_reservaexterna, 80) AS id_reserva_externa,
            to_char(r.cancelada, ${FMT}) AS cancelada_em, COALESCE(r.no_show, false) AS no_show,
            r.id_locacaoapartamento AS id_locacao, to_char(r.dataatendimento, ${FMT}) AS criada_em
     FROM reserva r
     LEFT JOIN apartamento a ON a.id = r.id_apartamentoreserva
     LEFT JOIN categoriaapartamento ca ON ca.id = a.id_categoriaapartamento
     LEFT JOIN tipo_origem_reserva o ON o.id = r.id_tipoorigemreserva
     WHERE r.datainicio IS NOT NULL
       AND (a.id IS NULL OR ca.id IN (${cats}))
       AND ((r.datainicio >= '${r.desde}'::timestamp AND r.datainicio < '${r.ate}'::timestamp)${pend})) v)`;
}

export function sqlLeitura(p: ParametrosLeitura): string {
  if (!p.categorias.length)
    throw new Error('suite_status: unidade sem categorias');
  const cats = inteiros(p.categorias, 'categorias');
  let filtroEventos = 'FALSE';
  if (p.marca !== null) {
    filtroEventos = `h.id > ${inteiros([p.marca], 'marca')}`;
    if (p.pendentes.length)
      filtroEventos += ` OR h.id IN (${inteiros(p.pendentes, 'pendentes')})`;
  }
  const loc = ESTADOS_DE_LOCACAO.map(e => `'${e}'`).join(',');
  const fechadas = p.pendentesLocacao.length
    ? `(SELECT COALESCE(json_agg(z ORDER BY z.id_locacao), '[]'::json) FROM (
       SELECT la.id_apartamentostate AS id_locacao, la.fimocupacaotipo AS tipo_fim,
              to_char(la.datafinaldaocupacao, ${FMT}) AS fim
       FROM locacaoapartamento la
       WHERE la.id_apartamentostate IN (${inteiros(p.pendentesLocacao, 'pendentesLocacao')})
         AND la.fimocupacaotipo IS NOT NULL) z)`
    : `'[]'::json`;
  return `
WITH RECURSIVE ab AS (
  SELECT ${COLUNAS('h')}
  FROM apartamento a
  JOIN categoriaapartamento ca ON ca.id = a.id_categoriaapartamento
  JOIN apartamentostatehistorico h ON h.id_apartamento = a.id AND h.fim IS NULL
  WHERE a.dataexclusao IS NULL AND ca.id IN (${cats})
), ev AS (
  SELECT ${COLUNAS('h')}
  FROM apartamentostatehistorico h
  JOIN apartamento a ON a.id = h.id_apartamento
  JOIN categoriaapartamento ca ON ca.id = a.id_categoriaapartamento
  WHERE ca.id IN (${cats}) AND (${filtroEventos})
  ORDER BY h.id
  LIMIT ${SUITE_STATUS_LOTE_EVENTOS}
), loc AS (
  SELECT DISTINCT id_apartamentostate AS id
  FROM (SELECT id_apartamentostate, estado FROM ab UNION ALL SELECT id_apartamentostate, estado FROM ev) x
  WHERE estado IN (${loc})
), sobe AS (
  SELECT l.id AS loc, la.id_apartamentostate AS atual, la.id_locacaoorigem AS origem, 0 AS n
  FROM loc l JOIN locacaoapartamento la ON la.id_apartamentostate = l.id
  UNION ALL
  SELECT s.loc, la.id_apartamentostate, la.id_locacaoorigem, s.n + 1
  FROM sobe s JOIN locacaoapartamento la ON la.id_apartamentostate = s.origem
  WHERE s.n < 30
), raiz AS (
  SELECT DISTINCT ON (loc) loc, atual AS id_estadia FROM sobe ORDER BY loc, n DESC
), tit AS (
  SELECT DISTINCT ON (s.loc) s.loc, x.id_cliente
  FROM sobe s JOIN col_locacaoapartamento_cliente x ON x.id_locacaoapartamento = s.atual
  ORDER BY s.loc, s.n DESC, ${p.temOrdem ? 'x.ordem NULLS LAST, ' : ''}x.id_cliente
)
SELECT
  pg_is_in_recovery() AS em_recuperacao,
  (pg_last_wal_receive_lsn() IS NOT DISTINCT FROM pg_last_wal_replay_lsn()) AS wal_em_dia,
  to_char(pg_last_xact_replay_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS replay_em,
  EXTRACT(EPOCH FROM now() - pg_last_xact_replay_timestamp())::int AS atraso_s,
  (SELECT COALESCE(json_agg(x ORDER BY x.id_apartamento), '[]'::json)
     FROM (SELECT ab.*, r.id_estadia FROM ab LEFT JOIN raiz r ON r.loc = ab.id_apartamentostate AND ab.estado IN (${loc})) x) AS abertos,
  (SELECT COALESCE(json_agg(y ORDER BY y.id_historico), '[]'::json)
     FROM (SELECT ev.*, r.id_estadia FROM ev LEFT JOIN raiz r ON r.loc = ev.id_apartamentostate AND ev.estado IN (${loc})) y) AS eventos,
  (SELECT COALESCE(json_agg(w ORDER BY w.id_locacao), '[]'::json) FROM (
     SELECT ab.id_apartamentostate AS id_locacao, r.id_estadia, ab.id_apartamento, t.id_cliente,
            to_char(la.datainicialdaocupacao, ${FMT}) AS inicio,
            ARRAY(SELECT DISTINCT x.id_cliente
                  FROM sobe s2 JOIN col_locacaoapartamento_cliente x ON x.id_locacaoapartamento = s2.atual
                  WHERE s2.loc = ab.id_apartamentostate AND x.id_cliente IS NOT NULL
                    AND x.id_cliente IS DISTINCT FROM t.id_cliente
                  ORDER BY 1) AS ids_acompanhantes
     FROM ab
     JOIN locacaoapartamento la ON la.id_apartamentostate = ab.id_apartamentostate AND la.fimocupacaotipo IS NULL
     LEFT JOIN raiz r ON r.loc = ab.id_apartamentostate
     LEFT JOIN tit t ON t.loc = ab.id_apartamentostate
     WHERE ab.estado IN (${loc})) w) AS em_curso,
  ${fechadas} AS fechadas${p.reservas ? `,\n  ${sqlReservas(p.reservas, cats)} AS reservas` : ''}`;
}
