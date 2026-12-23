/**
 * Configuração do job do CRM (Automo → schema `raw` do Supabase do CRM).
 *
 * Tudo vem do ambiente; sem CRM_ETL_DATABASE_URL ou sem a chave do HMAC o job
 * fica DESLIGADO (o lhg-api sobe normalmente). O repo é público: nenhum valor
 * aqui, nos testes ou em log.
 *
 *   CRM_ETL_DATABASE_URL     conexão com o Supabase do CRM (role de gravação só no schema raw)
 *   CRM_ETL_SCHEMA           schema de destino (padrão raw; o teste isolado usa outro)
 *   CRM_DOC_HMAC_KEYS        "keyId:segredo" (segredo ≥ 32); a 1ª é a ATUAL, as demais só para rotação
 *   CRM_ETL_UNIDADES         slugs separados por vírgula (padrão: as 6 LHG)
 *   CRM_ETL_BACKFILL_DESDE   início do histórico (padrão 2024-01-01)
 *   CRM_ETL_JANELA           horário em que o job roda, hora de São Paulo (padrão 02-06)
 *   CRM_ETL_REPROCESSAR_DIAS cada execução relê estes dias antes da marca d'água (padrão 7)
 *   CRM_ETL_RECARGA_RESERVAS_DESDE  opcional (YYYY-MM-DD): na janela, relê SÓ raw.reservas criadas ou
 *                            com início desde esta data, uma vez por processo e unidade, sem linha em
 *                            etl_runs (não mexe na marca d'água). Para colunas novas; depois, remover.
 *                            Espera a coluna cupom_codigo e a view raw.cupons_campanha com códigos.
 *   CRM_ETL_RESERVAS_INTERVALO_MIN  carga INTRADIA só de raw.reservas, FORA da janela: a cada N minutos
 *                            (padrão 30; 0 = desligada; aceita 15 a 240; inválido = desligada, sem
 *                            desligar o ETL). Relê as reservas criadas ou com início nos últimos 2 dias
 *                            e as com início nos próximos 90 (pega cancelamento e no-show). Sem etl_runs.
 *   CRM_ETL_DB_CA            certificado raiz do Supabase (prod-ca-2021.crt), em PEM — com "\n"
 *                            no lugar das quebras de linha, ou em base64. Com ele, a conexão com o
 *                            CRM VERIFICA o certificado do servidor; sem ele, só criptografa.
 *   CRM_PII_KEYS             "keyId:base64(32 bytes)" — AES-256-GCM da identidade (raw.clientes_pii);
 *                            sem ela, SÓ a PII fica desligada (o ETL das estadias segue igual)
 *   CRM_PII_UNIDADES         slugs em que a PII roda, explícito (ex.: altana); sem ele, PII desligada
 */
import { lerChavePii } from './crm-etl.pii';

export const UNIDADES_LHG = ['lush_ipiranga', 'lush_lapa', 'tout', 'andar_de_cima', 'liv', 'altana'] as const;

export const CRM_MIN_SEGREDO = 32;
const ID_CHAVE = /^[A-Za-z0-9_-]{1,32}$/;
const SCHEMA = /^[a-z_][a-z0-9_]{0,62}$/;

export interface CrmEtlConfig {
  ativo: boolean;
  /** Por que está desligado (sem valores). */
  motivo: string | null;
  urlDestino: string;
  schema: string;
  /** Chave ATUAL do doc_hash. */
  chave: { id: string; segredo: string } | null;
  unidades: string[];
  backfillDesde: string;
  /** [início, fim) em horas de São Paulo; o fim pode passar da meia-noite (ex.: 22-04). */
  janela: [number, number];
  reprocessarDias: number;
  /** Recarga só de raw.reservas desde esta data (YYYY-MM-DD); null = não há (inválida também não liga). */
  recargaReservasDesde: string | null;
  /** Minutos entre as cargas intradia de raw.reservas (null = desligada). */
  reservasIntervaloMin: number | null;
  /** Certificado raiz (PEM) para verificar o servidor do CRM; null = só criptografa. */
  ca: string | null;
  /** Identidade cifrada (raw.clientes_pii): chave AES e unidades; null = PII desligada. */
  pii: { chave: { id: string; chave: Buffer }; unidades: string[] } | null;
  /** Por que a PII está desligada (sem valores). */
  piiMotivo: string | null;
}

/** PEM a partir da env: aceita "\n" (literal) no lugar das quebras de linha ou o arquivo em base64. */
export function lerCa(bruto: string | undefined): string | null | 'invalida' {
  const v = (bruto ?? '').trim();
  if (!v) return null;
  let pem = v.replace(/\\n/g, '\n');
  if (!pem.includes('-----BEGIN CERTIFICATE-----')) pem = Buffer.from(v, 'base64').toString('utf8');
  return /-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(pem) ? pem.trim() + '\n' : 'invalida';
}

export function lerConfigCrmEtl(env: NodeJS.ProcessEnv = process.env): CrmEtlConfig {
  const urlDestino = (env.CRM_ETL_DATABASE_URL ?? '').trim();
  const schema = (env.CRM_ETL_SCHEMA ?? 'raw').trim();
  const chaves = (env.CRM_DOC_HMAC_KEYS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => s.split(':'));
  const primeira = chaves[0];
  const chave =
    primeira && primeira.length === 2 && ID_CHAVE.test(primeira[0]) && primeira[1].length >= CRM_MIN_SEGREDO
      ? { id: primeira[0], segredo: primeira[1] }
      : null;

  const unidades = (env.CRM_ETL_UNIDADES ?? UNIDADES_LHG.join(','))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const backfillDesde = (env.CRM_ETL_BACKFILL_DESDE ?? '2024-01-01').trim();
  const [ji, jf] = (env.CRM_ETL_JANELA ?? '02-06').split('-').map((s) => Number(s));
  const reprocessarDias = Number(env.CRM_ETL_REPROCESSAR_DIAS ?? 7);
  const recarga = (env.CRM_ETL_RECARGA_RESERVAS_DESDE ?? '').trim();
  // Inválida não desliga o ETL: só a recarga fica de fora.
  const recargaReservasDesde = /^\d{4}-\d{2}-\d{2}$/.test(recarga) ? recarga : null;
  const intervaloTxt = (env.CRM_ETL_RESERVAS_INTERVALO_MIN ?? '30').trim();
  // Inválido (ou 0) só desliga a carga intradia, não o ETL.
  const intervalo = /^\d+$/.test(intervaloTxt) ? Number(intervaloTxt) : NaN;
  const reservasIntervaloMin = intervalo >= 15 && intervalo <= 240 ? intervalo : null;
  const ca = lerCa(env.CRM_ETL_DB_CA);

  let motivo: string | null = null;
  if (!urlDestino) motivo = 'sem CRM_ETL_DATABASE_URL';
  else if (!chave) motivo = 'CRM_DOC_HMAC_KEYS ausente ou inválida';
  else if (!SCHEMA.test(schema)) motivo = 'CRM_ETL_SCHEMA inválido';
  else if (unidades.some((u) => !(UNIDADES_LHG as readonly string[]).includes(u))) motivo = 'CRM_ETL_UNIDADES com unidade fora das 6 LHG';
  else if (!/^\d{4}-\d{2}-\d{2}$/.test(backfillDesde)) motivo = 'CRM_ETL_BACKFILL_DESDE inválido';
  else if (![ji, jf].every((h) => Number.isInteger(h) && h >= 0 && h <= 24) || ji === jf) motivo = 'CRM_ETL_JANELA inválida';
  else if (!Number.isInteger(reprocessarDias) || reprocessarDias < 0 || reprocessarDias > 31)
    motivo = 'CRM_ETL_REPROCESSAR_DIAS inválido (0 a 31)';
  // Certificado informado mas ilegível: não liga sem verificar (falha fechada).
  else if (ca === 'invalida') motivo = 'CRM_ETL_DB_CA inválida (PEM com \\n ou base64)';

  const chavePii = lerChavePii(env.CRM_PII_KEYS);
  const unidadesPii = (env.CRM_PII_UNIDADES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  let piiMotivo: string | null = null;
  if (motivo) piiMotivo = 'ETL desligado';
  else if (chavePii === null) piiMotivo = 'sem CRM_PII_KEYS';
  else if (chavePii === 'invalida') piiMotivo = 'CRM_PII_KEYS inválida (keyId:base64 de 32 bytes)';
  else if (!unidadesPii.length) piiMotivo = 'sem CRM_PII_UNIDADES';
  else if (unidadesPii.some((u) => !unidades.includes(u))) piiMotivo = 'CRM_PII_UNIDADES fora de CRM_ETL_UNIDADES';

  return {
    ativo: motivo === null,
    motivo,
    urlDestino,
    schema,
    chave,
    unidades,
    backfillDesde,
    janela: [ji, jf],
    reprocessarDias,
    recargaReservasDesde,
    reservasIntervaloMin,
    ca: ca === 'invalida' ? null : ca,
    pii: piiMotivo === null && chavePii && chavePii !== 'invalida' ? { chave: chavePii, unidades: unidadesPii } : null,
    piiMotivo,
  };
}

/** A hora (0-23, São Paulo) está dentro da janela [início, fim)? Aceita janela que vira a meia-noite. */
export function dentroDaJanela(hora: number, [ini, fim]: [number, number]): boolean {
  return ini < fim ? hora >= ini && hora < fim : hora >= ini || hora < fim;
}
