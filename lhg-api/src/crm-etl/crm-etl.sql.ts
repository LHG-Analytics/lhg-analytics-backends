/**
 * Consultas do job do CRM nas réplicas do Automo (só leitura, pelos MESMOS
 * pools do lhg-api). Uma ESTADIA = a locação FINALIZADA no fim da cadeia de
 * troca de suíte; as pernas TRANSFERIDA da cadeia não têm valor nem venda (tudo
 * passa para a última), mas podem ter clientes e reservas ligados — por isso
 * pessoas e reservas são lidas pela cadeia inteira. A chave da estadia é a RAIZ
 * da cadeia (a mesma do NPS).
 *
 * A janela é por CHECK-OUT (datafinaldaocupacao, que tem índice): $1 ≤ fim < $2,
 * em texto local do Automo (sem fuso). Nenhuma consulta usa o now() do banco.
 */

/** Estadias com check-out na janela. `cats` = ids de categoria da unidade (inteiros do registry). */
export const sqlEstadias = (cats: number[]) => `
WITH RECURSIVE fin AS (
  SELECT la.id_apartamentostate AS id, la.id_locacaoorigem AS origem,
         la.datainicialdaocupacao AS ini, la.datafinaldaocupacao AS fim,
         COALESCE(la.valortotalpermanencia, 0)::numeric(15,2) AS perm,
         COALESCE(la.valortotalocupadicional, 0)::numeric(15,2) AS ocup,
         COALESCE(la.desconto, 0)::numeric(15,2) AS descv,
         COALESCE(la.gorjeta, 0)::numeric(15,2) AS gorjeta,
         la.tipodescontolocacao AS tipo_desc, la.numerodeocupantes AS ocupantes,
         ca.id AS categoria_id, ca.descricao AS categoria, a.numero AS suite,
         aps.id_funcionarioinicio AS funcionario
  FROM locacaoapartamento la
  JOIN apartamentostate aps ON aps.id = la.id_apartamentostate
  JOIN apartamento a ON a.id = aps.id_apartamento
  JOIN categoriaapartamento ca ON ca.id = a.id_categoriaapartamento
  WHERE ca.id IN (${cats.map((c) => Number(c)).join(',')})
    AND la.fimocupacaotipo = 'FINALIZADA'
    AND la.datafinaldaocupacao >= $1::timestamp AND la.datafinaldaocupacao < $2::timestamp
), sobe AS (
  SELECT f.id AS final, f.id AS atual, f.origem, 0 AS n FROM fin f
  UNION ALL
  SELECT s.final, l.id_apartamentostate, l.id_locacaoorigem, s.n + 1
  FROM sobe s JOIN locacaoapartamento l ON l.id_apartamentostate = s.origem
  WHERE s.n < 30
), cad AS (
  SELECT final, array_agg(atual ORDER BY n DESC) AS cadeia FROM sobe GROUP BY final
), pag AS (
  SELECT nl.id_originado AS id,
         array_agg(DISTINCT mp.nome) FILTER (WHERE NOT nl.depositolocacao) AS meios,
         array_agg(DISTINCT mp.nome) FILTER (WHERE nl.depositolocacao) AS meios_dep
  FROM novo_lancamento nl JOIN fin ON fin.id = nl.id_originado
  JOIN meiopagamento mp ON mp.id = nl.id_meiopagamento
  WHERE nl.dataexclusao IS NULL AND nl.valor > 0
  GROUP BY 1
)
SELECT fin.id::text AS id_locacao, cad.cadeia[1]::text AS raiz, cad.cadeia::text[] AS cadeia,
       to_char(r.datainicialdaocupacao, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS chegada,
       to_char(fin.ini, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS ini,
       to_char(fin.fim, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS fim,
       fin.perm::text AS perm, fin.ocup::text AS ocup, fin.descv::text AS descv, fin.gorjeta::text AS gorjeta,
       fin.tipo_desc, fin.ocupantes, fin.categoria_id, fin.categoria, fin.suite::text AS suite,
       fin.funcionario, pag.meios, pag.meios_dep
FROM fin
JOIN cad ON cad.final = fin.id
JOIN locacaoapartamento r ON r.id_apartamentostate = cad.cadeia[1]
LEFT JOIN pag ON pag.id = fin.id
ORDER BY fin.fim, fin.id`;

/**
 * A unidade tem col_locacaoapartamento_cliente.ordem (a Altana não tem), lê
 * periodo_cobrado e lê as 3 tabelas de pacote da reserva? (to_regclass: tabela
 * ausente vira false, sem erro.)
 */
export const SQL_CAPACIDADES = `
SELECT EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_name = 'col_locacaoapartamento_cliente' AND column_name = 'ordem') AS tem_ordem,
       has_table_privilege('periodo_cobrado', 'SELECT') AS pode_tabela,
       coalesce(has_table_privilege(to_regclass('pacotesprodutosutilizados_reserva'), 'SELECT')
            AND has_table_privilege(to_regclass('pacotedeprodutos_utilizado'), 'SELECT')
            AND has_table_privilege(to_regclass('pacotedeprodutos'), 'SELECT'), false) AS pode_pacotes`;

/**
 * Pacotes ligados às reservas $1 (1 linha por pacote usado, inclusive os
 * excluídos: o CRM filtra por excluido_em). Sem dado pessoal. O valor VENDIDO
 * não está aqui: vem dos itens da estadia (saidaestoqueitem.id_pacoteprodutoutilizado).
 */
export const SQL_PACOTES_RESERVA = `
SELECT u.id::text AS id_pacote_uso, pr.reserva_id::text AS id_reserva,
       u.id_origem::text AS pacote_id, p.nome AS pacote,
       to_char(u.data, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS usado,
       to_char(u.dataexclusao, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS excluido,
       p.valor::numeric(15,2)::text AS valor_catalogo
FROM pacotesprodutosutilizados_reserva pr
JOIN pacotedeprodutos_utilizado u ON u.id = pr.pacotes_produto_utilizado_id
LEFT JOIN pacotedeprodutos p ON p.id_produto = u.id_origem
WHERE pr.reserva_id = ANY($1::int[])
ORDER BY u.id`;

/**
 * Dia e mês do aniversário (F4): só com ano plausível (1920–2010); fora disso,
 * NULL. A data inteira não sai do banco (o ano já vem em ano_nascimento).
 */
export const NASC_ANO_MIN = 1920;
export const NASC_ANO_MAX = 2010;
const anoOk = `EXTRACT(YEAR FROM p.nascimento) BETWEEN ${NASC_ANO_MIN} AND ${NASC_ANO_MAX}`;
export const COLUNAS_DIA_MES = `CASE WHEN ${anoOk} THEN EXTRACT(MONTH FROM p.nascimento)::int END AS mes_nascimento,
       CASE WHEN ${anoOk} THEN EXTRACT(DAY FROM p.nascimento)::int END AS dia_nascimento`;

/**
 * Sincronização diária do aniversário: TODOS os clientes da unidade com dia e
 * mês válidos (o destino só atualiza quem já está em raw.clientes e limpa quem
 * perdeu a data). Só id + dia + mês saem do banco.
 */
export const SQL_NASCIMENTOS = `
SELECT cl.id::text AS id_cliente, ${COLUNAS_DIA_MES}
FROM cliente cl
JOIN pessoapapel pp ON pp.id = cl.id
JOIN pessoa p ON p.id = pp.id_pessoa
WHERE p.nascimento IS NOT NULL AND ${anoOk}`;

/**
 * Colaboradores (F4: exclusão das campanhas): funcionario.id = pessoapapel.id
 * (papel FUNCIONARIO) → pessoa. Ativo = sem dataexclusao no funcionário nem no
 * papel (funcionario.demissao quase nunca é preenchida). Documento e contatos
 * saem do banco só para virar HMAC em memória; o nome nem é lido.
 */
export const SQL_COLABORADORES = `
SELECT f.id::text AS id_colaborador, p.identificador AS doc,
       p.celular, p.telefone1, p.telefone2, p.email,
       (f.dataexclusao IS NULL AND pp.dataexclusao IS NULL) AS ativo,
       to_char(COALESCE(f.dataexclusao, pp.dataexclusao), 'YYYY-MM-DD') AS desligado_em
FROM funcionario f
JOIN pessoapapel pp ON pp.id = f.id
JOIN pessoa p ON p.id = pp.id_pessoa
ORDER BY f.id`;

/**
 * Pessoas ligadas a qualquer locação da cadeia ($1 = ids). O documento e os
 * contatos saem do banco só para virar hash/booleano em memória.
 */
export const sqlPessoas = (temOrdem: boolean) => `
SELECT x.id_locacaoapartamento::text AS loc, x.id_cliente::text AS id_cliente,
       ${temOrdem ? 'x.ordem' : 'NULL::bigint'} AS ordem,
       pp.id_pessoa::text AS id_pessoa, p.identificador AS doc,
       p.celular, p.telefone1, p.telefone2, p.email,
       nullif(upper(trim(p.sexo)), '') AS sexo,
       -- Só para o gênero pelo 1º nome (A1), em memória: NUNCA vai para o raw.
       split_part(trim(p.nome), ' ', 1) AS primeiro_nome,
       EXTRACT(YEAR FROM p.nascimento)::int AS ano_nascimento,
       ${COLUNAS_DIA_MES},
       to_char(cl.datacadastro AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS cadastro_em
FROM col_locacaoapartamento_cliente x
JOIN cliente cl ON cl.id = x.id_cliente
LEFT JOIN pessoapapel pp ON pp.id = cl.id
LEFT JOIN pessoa p ON p.id = pp.id_pessoa
WHERE x.id_locacaoapartamento = ANY($1::int[])
ORDER BY x.id_locacaoapartamento, ${temOrdem ? 'x.ordem NULLS LAST,' : ''} x.id_cliente`;

/** Itens vendidos (não cancelados) nas locações $1. */
export const SQL_ITENS = `
SELECT vl.id_locacaoapartamento::text AS loc, sei.id::text AS id_item,
       sei.id_saidaestoqueitempai::text AS id_item_pai, sei.id_pacoteprodutoutilizado::text AS id_pacote,
       p.id::text AS produto_id, p.descricao AS produto, tp.descricao AS tipo,
       sei.quantidade::text AS quantidade, COALESCE(sei.precovenda, 0)::numeric(15,2)::text AS preco,
       to_char(sei.datasaidaitem, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS lancado
FROM vendalocacao vl
JOIN saidaestoqueitem sei ON sei.id_saidaestoque = vl.id_saidaestoque AND sei.cancelado IS NULL
JOIN produtoestoque pe ON pe.id = sei.id_produtoestoque
JOIN produto p ON p.id = pe.id_produto
LEFT JOIN tipoproduto tp ON tp.id = p.id_tipoproduto
WHERE vl.id_locacaoapartamento = ANY($1::int[])
ORDER BY vl.id_locacaoapartamento, sei.id`;

/** Marcador do cupom que o site grava na observação: no início ou depois de "|". */
const CUPOM_MARCADOR = String.raw`(?i)(?:^|\|)\s*CUPO[MN]\s*:`;
/** "CUPOM: <código> (<descrição>)" ou "CUPON:", às vezes com "*" após o código; o grupo é o código. */
const CUPOM_CODIGO = String.raw`(?i)(?:^|\|)\s*CUPO[MN]\s*:\s*([A-Za-z0-9_-]{2,40})(?=\s*(?:\(|\*|$))`;
/** Marcador presente com código ilegível: nunca é um código válido (vira OUTRO_CUPOM). */
export const CUPOM_ILEGIVEL = '?';
/**
 * Código do cupom (colunas de reserva com o alias r). Só reserva do site
 * (origem 4) com desconto; sem marcador, NULL. A extração é feita aqui, na
 * réplica: o texto da observação nunca sai do Automo. O código ainda é bruto:
 * o que não está nas campanhas vira OUTRO_CUPOM antes de gravar (transformar).
 */
export const CUPOM_SQL = `CASE WHEN r.id_tipoorigemreserva = 4 AND r.desconto_reserva > 0 AND r.observacao ~ '${CUPOM_MARCADOR}'
            THEN COALESCE(upper(substring(r.observacao from '${CUPOM_CODIGO}')), '${CUPOM_ILEGIVEL}') END`;

/**
 * Reservas: as ligadas às locações $1, as com início na janela ($2 ≤ início < $3),
 * para pegar também canceladas e no-show (que não viram locação), e as CRIADAS
 * na janela ($2 ≤ dataatendimento < $3), para as futuras entrarem antes do check-in.
 * desconto_reserva e valor_deposito em R$: o % do cupom do site é
 * desconto / (valor_deposito + desconto); o valorcontratado NÃO inclui o pacote.
 * Categoria reservada: a da reserva (id_categoriareserva, quase sempre vazia) ou
 * a ATUAL da suíte reservada.
 * cupom_codigo: ver CUPOM_SQL (só o código sai da réplica).
 * programada_guia e valor_pago_site seguem o dashboard de Reservas
 * (bookings-canais.sql.ts): Guia agendado × imediato e, no site (origem 4), o
 * valor PAGO = lançamento RESERVA "cabeça" (sem id_contapagarreceber).
 */
export const SQL_RESERVAS = `
SELECT r.id::text AS id_reserva, r.id_locacaoapartamento::text AS loc, r.id_cliente::text AS id_cliente,
       o.tipo_origem AS canal,
       to_char(r.dataatendimento, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS criada,
       to_char(r.datainicio, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS inicio,
       to_char(r.cancelada, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS cancelada,
       COALESCE(r.no_show, false) AS no_show,
       r.periodocontratado AS periodo, r.valorcontratado::numeric(15,2)::text AS valor,
       r.qtd_hospedes, p.identificador AS doc,
       COALESCE(r.reserva_programada_guia, false) AS programada_guia,
       CASE WHEN r.id_tipoorigemreserva = 4 THEN (
         SELECT SUM(nl.valor) FROM novo_lancamento nl
         WHERE nl.id_originado = r.id AND nl.tipolancamento = 'RESERVA'
           AND nl.id_contapagarreceber IS NULL AND nl.dataexclusao IS NULL
       )::numeric(15,2)::text END AS valor_pago_site,
       r.desconto_reserva::numeric(15,2)::text AS desconto_reserva,
       r.valor_deposito::numeric(15,2)::text AS valor_deposito,
       ${CUPOM_SQL} AS cupom_codigo,
       cr.id AS categoria_reservada_id, cr.descricao AS categoria_reservada
FROM reserva r
LEFT JOIN tipo_origem_reserva o ON o.id = r.id_tipoorigemreserva
LEFT JOIN apartamento ar ON ar.id = r.id_apartamentoreserva
LEFT JOIN categoriaapartamento cr ON cr.id = COALESCE(r.id_categoriareserva, ar.id_categoriaapartamento)
LEFT JOIN pessoapapel pp ON pp.id = r.id_cliente
LEFT JOIN pessoa p ON p.id = pp.id_pessoa
WHERE r.id IN (
  SELECT id FROM reserva WHERE id_locacaoapartamento = ANY($1::int[])
  UNION
  SELECT id FROM reserva WHERE datainicio >= $2::timestamp AND datainicio < $3::timestamp
  UNION
  SELECT id FROM reserva WHERE dataatendimento >= $2::timestamp AND dataatendimento < $3::timestamp
)
ORDER BY r.id`;

/** Tabela de preço da 1ª cobrança de cada locação $1 (só se a unidade dá SELECT em periodo_cobrado). */
export const SQL_TABELA_PRECO = `
SELECT DISTINCT ON (pc.id_locacaoapartamento) pc.id_locacaoapartamento::text AS loc, tp.nome AS tabela
FROM periodo_cobrado pc
LEFT JOIN precolocacao pl ON pl.id = pc.id_precolocacao
LEFT JOIN tabelaprecolocacao tp ON tp.id = pl.id_tabeladelocacao
WHERE pc.id_locacaoapartamento = ANY($1::int[])
ORDER BY pc.id_locacaoapartamento, pc.inicio, pc.id`;

/**
 * PII (raw.clientes_pii): versão da pessoa de cada cliente $1 — barato, para
 * pular quem não mudou. pessoa.versao sobe a cada edição no Automo (não há
 * data de alteração).
 */
export const SQL_PII_VERSOES = `
SELECT cl.id::text AS id_cliente, pp.id_pessoa::text AS id_pessoa, p.versao
FROM cliente cl
LEFT JOIN pessoapapel pp ON pp.id = cl.id
LEFT JOIN pessoa p ON p.id = pp.id_pessoa
WHERE cl.id = ANY($1::int[])`;

/**
 * PII: identidade dos clientes $1, SÓ em memória (vira cifrado/HMAC). Nunca lê
 * observação, RG, endereço/CEP nem data de nascimento.
 */
export const SQL_PII_DADOS = `
SELECT cl.id::text AS id_cliente, pp.id_pessoa::text AS id_pessoa, p.versao,
       p.nome, p.identificador AS doc, p.celular, p.telefone1, p.telefone2, p.email
FROM cliente cl
LEFT JOIN pessoapapel pp ON pp.id = cl.id
LEFT JOIN pessoa p ON p.id = pp.id_pessoa
WHERE cl.id = ANY($1::int[])`;
