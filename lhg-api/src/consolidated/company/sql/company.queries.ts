/**
 * Queries SQL para cálculo de KPIs unificados
 * Cada query é parametrizada para aceitar datas e IDs de categorias
 *
 * IMPORTANTE: O dia operacional começa às 06:00:00 e termina às 05:59:59 do dia seguinte
 * Exemplo: Dia 01/01/2025 = 01/01/2025 06:00:00 até 02/01/2025 05:59:59
 */

import { UnitKey, UNIT_CONFIGS } from '../../database/database.interfaces';
import { QueryUtilsService } from '@lhg/utils';
import { sqlComTaxa, TaxasDia } from '../../utils/cambio';

/**
 * Formata data DD/MM/YYYY para YYYY-MM-DD usando QueryUtilsService
 */
export function formatDateForSQL(dateStr: string): string {
  return QueryUtilsService.formatDateStrToSQLDate(dateStr);
}

/**
 * Calcula os timestamps de início e fim considerando o corte das 6h
 * startDate 06:00:00 até endDate+1 05:59:59 usando QueryUtilsService
 */
export function getDateRangeWithCutoff(
  startDate: string,
  endDate: string,
): { startTimestamp: string; endTimestamp: string } {
  const formattedStart = QueryUtilsService.formatDateStrToSQLDate(startDate);
  const formattedEnd = QueryUtilsService.formatDateStrToSQLDate(endDate);

  // Calcula D+1 usando QueryUtilsService
  const nextDay = QueryUtilsService.getNextDay(formattedEnd);

  return {
    startTimestamp: QueryUtilsService.createSQLTimestamp(
      formattedStart,
      '06:00:00',
    ),
    endTimestamp: QueryUtilsService.createSQLTimestamp(nextDay, '05:59:59'),
  };
}

/**
 * Obtém os IDs de categorias formatados para SQL IN clause usando QueryUtilsService
 */
export function getCategoryIds(unit: UnitKey): string {
  return QueryUtilsService.sanitizeIdList(
    UNIT_CONFIGS[unit].suiteConfig.categoryIds,
  );
}

/**
 * Conta as suítes ATIVAS da unidade direto no banco.
 *
 * Existe porque o UNIT_CONFIGS carrega um totalSuites FIXO, que silenciosamente
 * fica desatualizado sempre que a unidade mexe no inventário de apartamentos.
 * Aconteceu de verdade: em ago/2026 o Garavelo excluiu 22 apês e o consolidado
 * seguiu dividindo por 80 em vez de 58 — giro/revpar/ocupação saíam ~27%
 * subestimados. A visão por unidade nunca teve o problema porque sempre contou
 * no banco; agora o consolidado faz o mesmo.
 */
export function getSuiteCountSQL(unit: UnitKey): string {
  const categoryIds = getCategoryIds(unit);
  return `
    SELECT COUNT(*)::int AS total_suites
    FROM apartamento a
    WHERE a.id_categoriaapartamento IN (${categoryIds})
      AND a.dataexclusao IS NULL
  `;
}

/**
 * Query para BigNumbers - totais do período
 */
export function getBigNumbersSQL(
  unit: UnitKey,
  startDate: string,
  endDate: string,
  /** Taxas do LIV (USD→BRL por dia comercial); sem elas, na moeda da unidade. */
  fx?: TaxasDia,
): string {
  const brl = (expr: string, col: string) => sqlComTaxa(expr, col, fx);
  const categoryIds = getCategoryIds(unit);
  const { startTimestamp, endTimestamp } = getDateRangeWithCutoff(
    startDate,
    endDate,
  );

  return `
    WITH receita_consumo AS (
      SELECT
        la.id_apartamentostate as id_locacao,
        COALESCE(SUM(
          CAST(sei.precovenda AS DECIMAL(15,4)) * CAST(sei.quantidade AS DECIMAL(15,4))
        ), 0) as valor_consumo_bruto
      FROM locacaoapartamento la
      INNER JOIN apartamentostate aps ON la.id_apartamentostate = aps.id
      INNER JOIN apartamento a ON aps.id_apartamento = a.id
      INNER JOIN categoriaapartamento ca_apt ON a.id_categoriaapartamento = ca_apt.id
      INNER JOIN vendalocacao vl ON la.id_apartamentostate = vl.id_locacaoapartamento
      INNER JOIN saidaestoque se ON vl.id_saidaestoque = se.id
      INNER JOIN saidaestoqueitem sei ON se.id = sei.id_saidaestoque
      WHERE la.datainicialdaocupacao >= '${startTimestamp}'
        AND la.datainicialdaocupacao <= '${endTimestamp}'
        AND la.fimocupacaotipo = 'FINALIZADA'
        AND sei.cancelado IS NULL
        AND ca_apt.id IN (${categoryIds})
      GROUP BY la.id_apartamentostate, vl.id_locacaoapartamento
    )
    SELECT
      COUNT(*) as total_rentals,
      COALESCE(SUM(${brl(`
        COALESCE(CAST(la.valortotalpermanencia AS DECIMAL(15,4)), 0) +
        COALESCE(CAST(la.valortotalocupadicional AS DECIMAL(15,4)), 0) +
        COALESCE(rc.valor_consumo_bruto, 0) -
        COALESCE(CAST(la.desconto AS DECIMAL(15,4)), 0)`, 'la.datainicialdaocupacao')}
      ), 0) as total_all_value,
      COALESCE(SUM(${brl(`
        COALESCE(CAST(la.valortotalpermanencia AS DECIMAL(15,4)), 0) +
        COALESCE(CAST(la.valortotalocupadicional AS DECIMAL(15,4)), 0) -
        COALESCE(CAST(la.desconto AS DECIMAL(15,4)), 0)`, 'la.datainicialdaocupacao')}
      ), 0) as total_rental_revenue,
      COALESCE(SUM(
        EXTRACT(EPOCH FROM la.datafinaldaocupacao - la.datainicialdaocupacao)
      ), 0) as total_occupied_time,
      COALESCE(SUM(${brl('CAST(la.gorjeta AS DECIMAL(15,4))', 'la.datainicialdaocupacao')}), 0) as total_tips
    FROM locacaoapartamento la
    INNER JOIN apartamentostate aps ON la.id_apartamentostate = aps.id
    INNER JOIN apartamento a ON aps.id_apartamento = a.id
    INNER JOIN categoriaapartamento ca_apt ON a.id_categoriaapartamento = ca_apt.id
    LEFT JOIN receita_consumo rc ON la.id_apartamentostate = rc.id_locacao
    WHERE la.datainicialdaocupacao >= '${startTimestamp}'
      AND la.datainicialdaocupacao <= '${endTimestamp}'
      AND la.fimocupacaotipo = 'FINALIZADA'
      AND ca_apt.id IN (${categoryIds})
  `;
}

/**
 * Query para Revenue por data
 * CORRIGIDO: Inclui locação + consumo + vendas diretas (igual ao lush_ipiranga)
 * Sem filtro de categoria, pois o individual também não filtra
 */
export function getRevenueByDateSQL(
  unit: UnitKey,
  startDate: string,
  endDate: string,
  /** Taxas do LIV (USD→BRL por dia comercial); sem elas, na moeda da unidade. */
  fx?: TaxasDia,
): string {
  const brl = (expr: string, col: string) => sqlComTaxa(expr, col, fx);
  const { startTimestamp, endTimestamp } = getDateRangeWithCutoff(
    startDate,
    endDate,
  );

  return `
    WITH receita_consumo_por_data AS (
      -- Calcula receita de consumo agrupada por data do dia de ocupação
      SELECT
        CASE
          WHEN EXTRACT(HOUR FROM la.datainicialdaocupacao) >= 6 THEN DATE(la.datainicialdaocupacao)
          ELSE DATE(la.datainicialdaocupacao - INTERVAL '1 day')
        END as date,
        COALESCE(SUM(${brl(`
          CAST(sei.precovenda AS DECIMAL(15,4)) * CAST(sei.quantidade AS DECIMAL(15,4))`, 'la.datainicialdaocupacao')}
        ), 0) as valor_consumo_bruto
      FROM locacaoapartamento la
      INNER JOIN apartamentostate aps ON la.id_apartamentostate = aps.id
      INNER JOIN apartamento a ON aps.id_apartamento = a.id
      INNER JOIN vendalocacao vl ON la.id_apartamentostate = vl.id_locacaoapartamento
      INNER JOIN saidaestoque se ON vl.id_saidaestoque = se.id
      INNER JOIN saidaestoqueitem sei ON se.id = sei.id_saidaestoque
      WHERE la.datainicialdaocupacao >= '${startTimestamp}'
        AND la.datainicialdaocupacao <= '${endTimestamp}'
        AND la.fimocupacaotipo = 'FINALIZADA'
        AND sei.cancelado IS NULL
      GROUP BY CASE
        WHEN EXTRACT(HOUR FROM la.datainicialdaocupacao) >= 6 THEN DATE(la.datainicialdaocupacao)
        ELSE DATE(la.datainicialdaocupacao - INTERVAL '1 day')
      END
    ),
    receita_locacao_por_data AS (
      -- Calcula receita de locação (valorliquidolocacao) por data
      SELECT
        CASE
          WHEN EXTRACT(HOUR FROM la.datainicialdaocupacao) >= 6 THEN DATE(la.datainicialdaocupacao)
          ELSE DATE(la.datainicialdaocupacao - INTERVAL '1 day')
        END as date,
        COALESCE(SUM(${brl('CAST(la.valorliquidolocacao AS DECIMAL)', 'la.datainicialdaocupacao')}), 0) as daily_revenue
      FROM locacaoapartamento la
      INNER JOIN apartamentostate aps ON la.id_apartamentostate = aps.id
      WHERE la.datainicialdaocupacao >= '${startTimestamp}'
        AND la.datainicialdaocupacao <= '${endTimestamp}'
        AND la.fimocupacaotipo = 'FINALIZADA'
      GROUP BY CASE
        WHEN EXTRACT(HOUR FROM la.datainicialdaocupacao) >= 6 THEN DATE(la.datainicialdaocupacao)
        ELSE DATE(la.datainicialdaocupacao - INTERVAL '1 day')
      END
    ),
    vendas_diretas_por_data AS (
      -- Calcula receita de vendas diretas por data (usando datasaidaitem)
      SELECT
        CASE
          WHEN EXTRACT(HOUR FROM sei.datasaidaitem) >= 6 THEN DATE(sei.datasaidaitem)
          ELSE DATE(sei.datasaidaitem - INTERVAL '1 day')
        END as date,
        COALESCE(SUM(${brl(`
          (CAST(sei.precovenda AS DECIMAL(15,4)) * CAST(sei.quantidade AS DECIMAL(15,4))) -
          COALESCE((CAST(v.desconto AS DECIMAL(15,4)) /
            NULLIF((SELECT COUNT(*) FROM saidaestoqueitem sei2
                    WHERE sei2.id_saidaestoque = se.id
                    AND sei2.cancelado IS NULL), 0)
          ), 0)`, 'sei.datasaidaitem')}
        ), 0) as daily_sale_direct
      FROM saidaestoque se
      INNER JOIN vendadireta vd ON se.id = vd.id_saidaestoque
      INNER JOIN saidaestoqueitem sei ON se.id = sei.id_saidaestoque
      LEFT JOIN venda v ON se.id = v.id_saidaestoque
      WHERE vd.venda_completa = true
        AND sei.cancelado IS NULL
        AND sei.datasaidaitem >= '${startTimestamp}'
        AND sei.datasaidaitem <= '${endTimestamp}'
      GROUP BY CASE
        WHEN EXTRACT(HOUR FROM sei.datasaidaitem) >= 6 THEN DATE(sei.datasaidaitem)
        ELSE DATE(sei.datasaidaitem - INTERVAL '1 day')
      END
    )
    -- Combina tudo: locação + consumo + venda direta
    SELECT
      COALESCE(rl.date, rc.date, vd.date) as date,
      COALESCE(rl.daily_revenue, 0) + COALESCE(rc.valor_consumo_bruto, 0) + COALESCE(vd.daily_sale_direct, 0) as daily_revenue
    FROM receita_locacao_por_data rl
    FULL OUTER JOIN receita_consumo_por_data rc ON rl.date = rc.date
    FULL OUTER JOIN vendas_diretas_por_data vd ON COALESCE(rl.date, rc.date) = vd.date
    ORDER BY date
  `;
}

/**
 * Query para Rentals (locações) por data
 */
export function getRentalsByDateSQL(
  unit: UnitKey,
  startDate: string,
  endDate: string,
): string {
  const categoryIds = getCategoryIds(unit);
  const { startTimestamp, endTimestamp } = getDateRangeWithCutoff(
    startDate,
    endDate,
  );

  return `
    SELECT
      CASE
        WHEN EXTRACT(HOUR FROM la.datainicialdaocupacao) >= 6 THEN DATE(la.datainicialdaocupacao)
        ELSE DATE(la.datainicialdaocupacao - INTERVAL '1 day')
      END as date,
      COUNT(*) as total_rentals
    FROM locacaoapartamento la
    INNER JOIN apartamentostate aps ON la.id_apartamentostate = aps.id
    INNER JOIN apartamento a ON aps.id_apartamento = a.id
    INNER JOIN categoriaapartamento ca ON a.id_categoriaapartamento = ca.id
    WHERE la.datainicialdaocupacao >= '${startTimestamp}'
      AND la.datainicialdaocupacao <= '${endTimestamp}'
      AND la.fimocupacaotipo = 'FINALIZADA'
      AND ca.id IN (${categoryIds})
    GROUP BY CASE
      WHEN EXTRACT(HOUR FROM la.datainicialdaocupacao) >= 6 THEN DATE(la.datainicialdaocupacao)
      ELSE DATE(la.datainicialdaocupacao - INTERVAL '1 day')
    END
    ORDER BY date
  `;
}

/**
 * Query para TRevPAR por data (inclui gorjetas)
 * CORRIGIDO: Usa valorliquidolocacao + gorjeta igual ao individual
 * Sem filtro de categoria, pois o individual também não filtra
 * Retorna total_revenue (soma), divisão por suítes feita no processamento
 */
export function getTrevparByDateSQL(
  unit: UnitKey,
  startDate: string,
  endDate: string,
  /** Taxas do LIV (USD→BRL por dia comercial); sem elas, na moeda da unidade. */
  fx?: TaxasDia,
): string {
  const brl = (expr: string, col: string) => sqlComTaxa(expr, col, fx);
  const { startTimestamp, endTimestamp } = getDateRangeWithCutoff(
    startDate,
    endDate,
  );

  return `
    WITH receita_consumo_locacao AS (
      -- Calcula receita de consumo por locação
      SELECT
        la.id_apartamentostate as id_locacao,
        COALESCE(SUM(
          CAST(sei.precovenda AS DECIMAL(15,4)) * CAST(sei.quantidade AS DECIMAL(15,4))
        ), 0) as valor_consumo_bruto
      FROM locacaoapartamento la
      INNER JOIN apartamentostate aps ON la.id_apartamentostate = aps.id
      INNER JOIN apartamento a ON aps.id_apartamento = a.id
      INNER JOIN categoriaapartamento ca_apt ON a.id_categoriaapartamento = ca_apt.id
      INNER JOIN vendalocacao vl ON la.id_apartamentostate = vl.id_locacaoapartamento
      INNER JOIN saidaestoque se ON vl.id_saidaestoque = se.id
      INNER JOIN saidaestoqueitem sei ON se.id = sei.id_saidaestoque
      WHERE la.datainicialdaocupacao >= '${startTimestamp}'
        AND la.datainicialdaocupacao <= '${endTimestamp}'
        AND la.fimocupacaotipo = 'FINALIZADA'
        AND sei.cancelado IS NULL
      GROUP BY la.id_apartamentostate
    )
    SELECT
      CASE
        WHEN EXTRACT(HOUR FROM la.datainicialdaocupacao) >= 6 THEN DATE(la.datainicialdaocupacao)
        ELSE DATE(la.datainicialdaocupacao - INTERVAL '1 day')
      END as date,
      COALESCE(SUM(${brl(`
        COALESCE(CAST(la.valortotalpermanencia AS DECIMAL(15,4)), 0) +
        COALESCE(CAST(la.valortotalocupadicional AS DECIMAL(15,4)), 0) +
        COALESCE(rc.valor_consumo_bruto, 0) -
        COALESCE(CAST(la.desconto AS DECIMAL(15,4)), 0) +
        COALESCE(CAST(la.gorjeta AS DECIMAL(15,4)), 0)`, 'la.datainicialdaocupacao')}
      ), 0) as total_revenue
    FROM locacaoapartamento la
    INNER JOIN apartamentostate aps ON la.id_apartamentostate = aps.id
    INNER JOIN apartamento a ON aps.id_apartamento = a.id
    INNER JOIN categoriaapartamento ca ON a.id_categoriaapartamento = ca.id
    LEFT JOIN receita_consumo_locacao rc ON la.id_apartamentostate = rc.id_locacao
    WHERE la.datainicialdaocupacao >= '${startTimestamp}'
      AND la.datainicialdaocupacao <= '${endTimestamp}'
      AND la.fimocupacaotipo = 'FINALIZADA'
    GROUP BY CASE
      WHEN EXTRACT(HOUR FROM la.datainicialdaocupacao) >= 6 THEN DATE(la.datainicialdaocupacao)
      ELSE DATE(la.datainicialdaocupacao - INTERVAL '1 day')
    END
    ORDER BY date
  `;
}

/**
 * Query para Revpar por data
 * Revpar = SOMENTE receita de locação (permanencia + ocupadicional - desconto) / total de suítes
 * NÃO inclui consumo, vendas diretas ou gorjetas
 *
 * IMPORTANTE: Retorna daily_rental_revenue (BRUTO) para permitir consolidação multi-unidade
 * A divisão por suítes é feita no TypeScript após somar todas as unidades
 */
export function getRevparByDateSQL(
  unit: UnitKey,
  startDate: string,
  endDate: string,
  /** Taxas do LIV (USD→BRL por dia comercial); sem elas, na moeda da unidade. */
  fx?: TaxasDia,
): string {
  const brl = (expr: string, col: string) => sqlComTaxa(expr, col, fx);
  const { startTimestamp, endTimestamp } = getDateRangeWithCutoff(
    startDate,
    endDate,
  );

  return `
    SELECT
      CASE
        WHEN EXTRACT(HOUR FROM la.datainicialdaocupacao) >= 6 THEN DATE(la.datainicialdaocupacao)
        ELSE DATE(la.datainicialdaocupacao - INTERVAL '1 day')
      END as date,
      COALESCE(SUM(${brl(`
        COALESCE(CAST(la.valortotalpermanencia AS DECIMAL(15,4)), 0) +
        COALESCE(CAST(la.valortotalocupadicional AS DECIMAL(15,4)), 0) -
        COALESCE(CAST(la.desconto AS DECIMAL(15,4)), 0)`, 'la.datainicialdaocupacao')}
      ), 0) as daily_rental_revenue
    FROM locacaoapartamento la
    INNER JOIN apartamentostate aps ON la.id_apartamentostate = aps.id
    WHERE la.datainicialdaocupacao >= '${startTimestamp}'
      AND la.datainicialdaocupacao <= '${endTimestamp}'
      AND la.fimocupacaotipo = 'FINALIZADA'
    GROUP BY CASE
      WHEN EXTRACT(HOUR FROM la.datainicialdaocupacao) >= 6 THEN DATE(la.datainicialdaocupacao)
      ELSE DATE(la.datainicialdaocupacao - INTERVAL '1 day')
    END
    ORDER BY date
  `;
}

/**
 * Query para Taxa de Ocupação por data
 *
 * IMPORTANTE: Retorna total_occupied_seconds (BRUTO) para permitir consolidação multi-unidade
 * O cálculo da taxa de ocupação é feito no TypeScript após somar todas as unidades
 */
export function getOccupancyRateByDateSQL(
  unit: UnitKey,
  startDate: string,
  endDate: string,
): string {
  const categoryIds = getCategoryIds(unit);
  const { startTimestamp, endTimestamp } = getDateRangeWithCutoff(
    startDate,
    endDate,
  );

  return `
    WITH rentals AS (
      SELECT
        la.datainicialdaocupacao AS ci,
        la.datafinaldaocupacao AS co
      FROM locacaoapartamento la
      INNER JOIN apartamentostate aps ON la.id_apartamentostate = aps.id
      INNER JOIN apartamento a ON aps.id_apartamento = a.id
      INNER JOIN categoriaapartamento ca ON a.id_categoriaapartamento = ca.id
      WHERE la.datainicialdaocupacao >= '${startTimestamp}'
        AND la.datainicialdaocupacao <= '${endTimestamp}'
        AND la.fimocupacaotipo = 'FINALIZADA'
        AND ca.id IN (${categoryIds})
    )
    -- Fatia cada locação pelos DIAS CONTÁBEIS que ela atravessa (06:00 até 05:59
    -- do dia seguinte). Antes a duração INTEIRA ia para o dia do check-in, o que
    -- inflava esse dia e subcontava o seguinte. Igual ao company.service.ts.
    SELECT
      (win)::date as date,
      COALESCE(SUM(
        GREATEST(
          EXTRACT(EPOCH FROM (LEAST(r.co, win + INTERVAL '1 day') - GREATEST(r.ci, win))),
          0
        )
      ), 0) as total_occupied_seconds
    FROM rentals r
    CROSS JOIN LATERAL generate_series(
      date_trunc('day', r.ci - INTERVAL '6 hours') + INTERVAL '6 hours',
      date_trunc('day', r.co - INTERVAL '6 hours') + INTERVAL '6 hours',
      INTERVAL '1 day'
    ) AS win
    GROUP BY (win)::date
    ORDER BY date
  `;
}

/**
 * Query para Giro por data (locações por suíte)
 *
 * IMPORTANTE: Retorna total_rentals (BRUTO) para permitir consolidação multi-unidade
 * O cálculo do giro (locações / suítes) é feito no TypeScript após somar todas as unidades
 */
export function getGiroByDateSQL(
  unit: UnitKey,
  startDate: string,
  endDate: string,
): string {
  const categoryIds = getCategoryIds(unit);
  const { startTimestamp, endTimestamp } = getDateRangeWithCutoff(
    startDate,
    endDate,
  );

  return `
    SELECT
      CASE
        WHEN EXTRACT(HOUR FROM la.datainicialdaocupacao) >= 6 THEN DATE(la.datainicialdaocupacao)
        ELSE DATE(la.datainicialdaocupacao - INTERVAL '1 day')
      END as date,
      COUNT(*) as total_rentals
    FROM locacaoapartamento la
    INNER JOIN apartamentostate aps ON la.id_apartamentostate = aps.id
    INNER JOIN apartamento a ON aps.id_apartamento = a.id
    INNER JOIN categoriaapartamento ca ON a.id_categoriaapartamento = ca.id
    WHERE la.datainicialdaocupacao >= '${startTimestamp}'
      AND la.datainicialdaocupacao <= '${endTimestamp}'
      AND la.fimocupacaotipo = 'FINALIZADA'
      AND ca.id IN (${categoryIds})
    GROUP BY CASE
      WHEN EXTRACT(HOUR FROM la.datainicialdaocupacao) >= 6 THEN DATE(la.datainicialdaocupacao)
      ELSE DATE(la.datainicialdaocupacao - INTERVAL '1 day')
    END
    ORDER BY date
  `;
}

/**
 * Query para Vendas Diretas - receita de vendas não vinculadas a locações
 * Igual ao individual: divide desconto proporcionalmente entre itens da venda
 */
export function getSaleDirectSQL(
  unit: UnitKey,
  startDate: string,
  endDate: string,
  /** Taxas do LIV (USD→BRL por dia comercial); sem elas, na moeda da unidade. */
  fx?: TaxasDia,
): string {
  const brl = (expr: string, col: string) => sqlComTaxa(expr, col, fx);
  const { startTimestamp, endTimestamp } = getDateRangeWithCutoff(
    startDate,
    endDate,
  );

  return `
    SELECT
      COALESCE(SUM(receita_item), 0) AS receita_bruta,
      COALESCE(SUM(desconto_proporcional), 0) AS total_descontos,
      COALESCE(SUM(receita_item - desconto_proporcional), 0) AS total_sale_direct,
      COUNT(*) AS total_itens,
      COUNT(DISTINCT venda_id) AS total_vendas_diretas
    FROM (
      SELECT
        se.id as venda_id,
        ${brl('CAST(sei.precovenda AS DECIMAL(15,4)) * CAST(sei.quantidade AS DECIMAL(15,4))', 'sei.datasaidaitem')} as receita_item,
        ${brl(`COALESCE(CAST(v.desconto AS DECIMAL(15,4)), 0) /
          NULLIF((SELECT COUNT(*) FROM saidaestoqueitem sei2
                  WHERE sei2.id_saidaestoque = se.id
                  AND sei2.cancelado IS NULL), 0)`, 'sei.datasaidaitem')} as desconto_proporcional
      FROM saidaestoque se
      INNER JOIN vendadireta vd ON se.id = vd.id_saidaestoque
      INNER JOIN saidaestoqueitem sei ON se.id = sei.id_saidaestoque
      LEFT JOIN venda v ON se.id = v.id_saidaestoque
      WHERE vd.venda_completa = true
        AND sei.cancelado IS NULL
        AND sei.datasaidaitem >= '${startTimestamp}'
        AND sei.datasaidaitem <= '${endTimestamp}'
    ) vendas_diretas_detalhadas
  `;
}
