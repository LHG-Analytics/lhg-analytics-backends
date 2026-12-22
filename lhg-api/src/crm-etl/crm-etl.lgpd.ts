/**
 * Exclusões LGPD no ETL do CRM: quem pediu exclusão não tem os dados
 * regravados. O conjunto de uma unidade é a UNIÃO de:
 *  (a) raw.lgpd_exclusoes: por id_cliente (linhas da unidade) e por doc_hash
 *      (da unidade ou com unidade nula);
 *  (b) raw.clientes.excluido_lgpd_em preenchido (coluna que pode não existir em
 *      ambiente antigo: 42703 = ignora esta fonte).
 * Nada aqui loga dado pessoal.
 */
import { Logger } from '@nestjs/common';
import { ExclusoesPii } from './crm-etl.pii';

export type ExcluidosLgpd = ExclusoesPii;

export const excluidosVazio = (): ExcluidosLgpd => ({ clientes: new Set(), docHashes: new Set() });

/** O cliente (ou o doc_hash calculado na hora, com a chave atual) está excluído? */
export function estaExcluido(idCliente: string | null | undefined, docHash: string | null | undefined, ex: ExcluidosLgpd): boolean {
  if (idCliente != null && ex.clientes.has(String(idCliente))) return true;
  return !!docHash && ex.docHashes.has(docHash);
}

/** Qualquer coisa com `query(sql, params)` do pg (Pool ou cliente). */
export interface ConsultaPg {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, any>[] }>;
}

const logger = new Logger('CrmEtlLgpd');

/** Lê o conjunto de excluídos da unidade no destino (a) + (b). Erro em (a) propaga (fail-closed). */
export async function lerExcluidosPg(db: ConsultaPg, schema: string, unidade: string): Promise<ExcluidosLgpd> {
  const ex = excluidosVazio();
  const r = await db.query(
    `SELECT id_cliente::text AS id, doc_hash FROM "${schema}"."lgpd_exclusoes"
     WHERE unidade = $1 OR (unidade IS NULL AND doc_hash IS NOT NULL)`,
    [unidade],
  );
  for (const x of r.rows) {
    if (x.doc_hash) ex.docHashes.add(x.doc_hash as string);
    else if (x.id) ex.clientes.add(x.id as string);
  }
  try {
    const c = await db.query(
      `SELECT id_cliente::text AS id FROM "${schema}"."clientes" WHERE unidade = $1 AND excluido_lgpd_em IS NOT NULL`,
      [unidade],
    );
    for (const x of c.rows) ex.clientes.add(x.id as string);
  } catch (e) {
    if ((e as { code?: string }).code !== '42703') throw e;
    logger.warn(`crm_etl.lgpd coluna excluido_lgpd_em ausente (fonte ignorada) unidade=${unidade}`);
  }
  return ex;
}
