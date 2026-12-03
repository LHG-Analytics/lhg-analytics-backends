/**
 * Configuração do coletor do mosaico de suítes (Fase 5 do CRM).
 *
 * DESLIGADO por padrão. Só liga com SUITE_STATUS_LIGADO=true E o destino do
 * CRM configurado: reaproveita CRM_ETL_DATABASE_URL (role crm_etl_lhg, com
 * GRANT no schema ops) e o CRM_ETL_DB_CA do job do CRM, então não há segredo
 * novo.
 *
 *   SUITE_STATUS_LIGADO        true = coleta a cada 30 s; qualquer outro valor = parado
 *   SUITE_STATUS_SCHEMA        schema de destino no Supabase do CRM (padrão ops)
 *   SUITE_STATUS_DATABASE_URL  role próprio no CRM (crm_coletor); sem ela, CRM_ETL_DATABASE_URL
 *   SUITE_STATUS_RESERVAS      true = também lê as reservas (ops.reserva_do_dia); padrão desligado
 *   SUITE_STATUS_UNIDADES      opcional: lista (vírgula) das unidades coletadas, subconjunto
 *                              das 6 LHG; ausente = as 6. Unidade fora da lista = não liga.
 */
import { UNIDADES_LHG, lerCa } from '../crm-etl/crm-etl.config';

/** Intervalo entre leituras de cada unidade. */
export const SUITE_STATUS_INTERVALO_MS = 30_000;
/** Limite de cada consulta na réplica (servidor). */
export const SUITE_STATUS_TIMEOUT_MS = 5_000;
/** Janela das reservas: entrada prevista de agora−12 h a agora+24 h. */
export const RESERVAS_ANTES_MS = 12 * 3600_000;
export const RESERVAS_DEPOIS_MS = 24 * 3600_000;
/** Máximo de linhas de histórico novas por leitura (o resto vem na próxima). */
export const SUITE_STATUS_LOTE_EVENTOS = 2_000;

const SCHEMA = /^[a-z_][a-z0-9_]{0,62}$/;

export interface SuiteStatusConfig {
  ativo: boolean;
  motivo: string | null;
  urlDestino: string;
  schema: string;
  ca: string | null;
  unidades: string[];
  /** SUITE_STATUS_RESERVAS=true: lê e grava as reservas (ops.reserva_do_dia). */
  reservas: boolean;
}

export function lerConfigSuiteStatus(
  env: NodeJS.ProcessEnv = process.env
): SuiteStatusConfig {
  // Um role próprio (se o CRM criar) entra por SUITE_STATUS_DATABASE_URL; sem ela, o do ETL.
  const urlDestino =
    (env.SUITE_STATUS_DATABASE_URL ?? '').trim() ||
    (env.CRM_ETL_DATABASE_URL ?? '').trim();
  const schema = (env.SUITE_STATUS_SCHEMA ?? 'ops').trim();
  const ca = lerCa(env.CRM_ETL_DB_CA);
  const listaUnidades = (env.SUITE_STATUS_UNIDADES ?? '')
    .split(',')
    .map(x => x.trim())
    .filter(Boolean);
  const unidades = listaUnidades.length
    ? [...new Set(listaUnidades)]
    : [...UNIDADES_LHG];

  let motivo: string | null = null;
  if (env.SUITE_STATUS_LIGADO !== 'true')
    motivo = 'SUITE_STATUS_LIGADO não é true';
  else if (!urlDestino)
    motivo = 'sem CRM_ETL_DATABASE_URL (nem SUITE_STATUS_DATABASE_URL)';
  else if (!SCHEMA.test(schema)) motivo = 'SUITE_STATUS_SCHEMA inválido';
  else if (unidades.some(x => !(UNIDADES_LHG as readonly string[]).includes(x)))
    motivo = 'SUITE_STATUS_UNIDADES com unidade fora das 6 LHG';
  // Certificado informado mas ilegível: não liga sem verificar (falha fechada).
  else if (ca === 'invalida')
    motivo = 'CRM_ETL_DB_CA inválida (PEM com \\n ou base64)';

  return {
    ativo: motivo === null,
    motivo,
    urlDestino,
    schema,
    ca: ca === 'invalida' ? null : ca,
    unidades,
    reservas: env.SUITE_STATUS_RESERVAS === 'true',
  };
}
