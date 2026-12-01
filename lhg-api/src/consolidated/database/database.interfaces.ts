/**
 * Interfaces para conexões multi-tenant com bancos de dados das unidades
 */
import { TENANTS } from '../../tenant/tenant.registry';

export type UnitKey =
  | 'lush_ipiranga'
  | 'lush_lapa'
  | 'tout'
  | 'andar_de_cima'
  | 'liv'
  | 'altana'
  | 'getan_garavelo'
  | 'getan_pq_oeste'
  | 'getan_independencia'
  | 'getan_novo_mundo'
  | 'getan_vera_cruz'
  | 'getan_grid';

export interface UnitDatabaseConfig {
  key: UnitKey;
  name: string;
  connectionString: string;
  envVar: string;
}

export interface QueryResult<T = any> {
  rows: T[];
  rowCount: number;
}

export interface UnitQueryResult<T = any> {
  unit: UnitKey;
  unitName: string;
  success: boolean;
  data?: T;
  error?: string;
}

/**
 * Categorias de suíte: SEMPRE as do tenant registry (fonte única). Antes havia
 * uma cópia aqui e ela divergiu (Lush Lapa sem as SUBLIME até 10/2026).
 */
function idsDoRegistry(slug: UnitKey): number[] {
  const t = TENANTS[slug];
  if (!t) throw new Error(`consolidado: unidade ${slug} fora do tenant registry`);
  return t.suiteCategoryIds;
}

// Configuração das categorias de suítes por unidade
export interface UnitSuiteConfig {
  categoryIds: number[];
  categoryNames: string[];
  totalSuites: number;
}

// Configuração completa das unidades
export const UNIT_CONFIGS: Record<
  UnitKey,
  { name: string; envVar: string; suiteConfig: UnitSuiteConfig }
> = {
  lush_ipiranga: {
    name: 'Lush Ipiranga',
    envVar: 'DATABASE_URL_LOCAL_IPIRANGA',
    suiteConfig: {
      categoryIds: idsDoRegistry('lush_ipiranga'),
      categoryNames: [
        'LUSH',
        'LUSH POP',
        'LUSH HIDRO',
        'LUSH LOUNGE',
        'LUSH SPA',
        'LUSH CINE',
        'LUSH SPLASH',
        'LUSH SPA SPLASH',
        'CASA LUSH',
      ],
      totalSuites: 61,
    },
  },
  lush_lapa: {
    name: 'Lush Lapa',
    envVar: 'DATABASE_URL_LOCAL_LAPA',
    suiteConfig: {
      // SUBLIME(13) e SPA SUBLIME(14) entraram em operação em jun/2026 e faltavam
      // aqui — o consolidado ignorava as 4 suítes E toda a receita delas (232
      // locações / R$ 233.984 nos 12 meses até set/2026, e crescendo: 95 locações
      // só em setembro). O backend POR UNIDADE sempre usou as 8 categorias.
      categoryIds: idsDoRegistry('lush_lapa'),
      categoryNames: [
        'LUSH',
        'LUSH HIDRO',
        'LUSH LOUNGE HIDRO',
        'LUSH SPA',
        'LUSH SPLASH',
        'LUSH SPA SPLASH',
        'LUSH SUBLIME',
        'LUSH SPA SUBLIME',
      ],
      totalSuites: 43,
    },
  },
  tout: {
    name: 'Tout',
    envVar: 'DATABASE_URL_LOCAL_TOUT',
    suiteConfig: {
      categoryIds: idsDoRegistry('tout'),
      categoryNames: ['A', 'HIDRO', 'RELAX', 'SUBLIME', 'CLUB', 'GLAM'],
      totalSuites: 55,
    },
  },
  andar_de_cima: {
    name: 'Andar de Cima',
    envVar: 'DATABASE_URL_LOCAL_ANDAR_DE_CIMA',
    suiteConfig: {
      categoryIds: idsDoRegistry('andar_de_cima'),
      categoryNames: [
        'POP',
        'POP COPAN',
        'LOVE',
        'ESPUMA',
        'ESPUMA LOUNGE',
        'ESPUMA COPAN',
        'CUBO',
      ],
      totalSuites: 28,
    },
  },
  liv: {
    name: 'Liv',
    envVar: 'DATABASE_URL_LOCAL_LIV',
    suiteConfig: {
      categoryIds: idsDoRegistry('liv'),
      categoryNames: [
        'HIDRO + SAUNA',
        'HIDRO SEXY',
        'LOUNGE ACQUA',
        'VIP',
        'HIDRO PROMO',
        'LOUNGE',
        'LOUNGE-HIDRO',
        'DIAMOND',
        'LOUNGE SPA',
        'LOUNGE SPA 50 SOMBRAS',
      ],
      totalSuites: 61,
    },
  },
  altana: {
    name: 'Altana',
    envVar: 'DATABASE_URL_LOCAL_ALTANA',
    suiteConfig: {
      categoryIds: idsDoRegistry('altana'),
      categoryNames: [
        'PANORAMICA 1',
        'PANORAMICA 2',
        'PREMIUM',
        'TEMATICA 1',
        'TEMATICA 2',
        'PRATA',
        'OURO',
        'PLATINA',
        'SPA',
        'MASTER',
        'ESPECIAL',
        'TEMATICA',
        'ALT',
      ],
      totalSuites: 63,
    },
  },
  getan_garavelo: {
    name: 'Getan Garavelo',
    envVar: 'DATABASE_URL_LOCAL_GETAN_GARAVELO',
    suiteConfig: {
      categoryIds: idsDoRegistry('getan_garavelo'),
      categoryNames: [
        'LUXO',
        'GETE',
        'LUXO ESPECIAL',
        'MASTER GETE',
        'SUPER LUXO',
        'SUPER LUXO C/ TETO',
      ],
      // 58 desde ago/2026: 22 apês foram excluídos no AUTOMO (18 do LUXO, que caiu
      // de 25 para 7; 3 do MASTER GETE; 1 do LUXO ESPECIAL). Estava 80 aqui, o que
      // inflava o denominador do CONSOLIDADO em 27% (giro/revpar/ocupação saíam
      // subestimados). A visão por unidade nunca teve o problema — ela conta as
      // suítes direto no banco.
      totalSuites: 58,
    },
  },
  getan_pq_oeste: {
    name: 'Getan Parque Oeste',
    envVar: 'DATABASE_URL_LOCAL_GETAN_PQ_OESTE',
    suiteConfig: {
      categoryIds: idsDoRegistry('getan_pq_oeste'),
      categoryNames: ['LUXO', 'GETE', 'SUPER LUXO'],
      // 44 desde 23/08/2026: os apês 45 e 46 (LUXO) foram excluídos no AUTOMO.
      // Só o CONSOLIDADO usa este número fixo — a visão por unidade conta as
      // suítes direto no banco (com dataexclusao IS NULL), então já estava certa.
      totalSuites: 44,
    },
  },
  getan_independencia: {
    name: 'Getan Independência',
    envVar: 'DATABASE_URL_LOCAL_GETAN_INDEPENDENCIA',
    suiteConfig: {
      categoryIds: idsDoRegistry('getan_independencia'),
      categoryNames: [
        'LUXO ESPECIAL',
        'LUXO',
        'MASTER GETE',
        'SUPER LUXO ESPECIAL',
      ],
      totalSuites: 47,
    },
  },
  getan_novo_mundo: {
    name: 'Getan Novo Mundo',
    envVar: 'DATABASE_URL_LOCAL_GETAN_NOVO_MUNDO',
    suiteConfig: {
      categoryIds: idsDoRegistry('getan_novo_mundo'),
      categoryNames: ['LUXO', 'SUPER LUXO', 'MASTER GETE'],
      totalSuites: 53,
    },
  },
  getan_vera_cruz: {
    name: 'Getan Vera Cruz',
    envVar: 'DATABASE_URL_LOCAL_GETAN_VERA_CRUZ',
    suiteConfig: {
      categoryIds: idsDoRegistry('getan_vera_cruz'),
      categoryNames: [
        'MASTER POLE',
        'LUXO',
        'LUXO ESPECIAL',
        'MASTER GETE',
        'SUPER LUXO',
        'SUPER LUXO ESPECIAL',
      ],
      totalSuites: 47,
    },
  },
  getan_grid: {
    name: 'Getan Grid',
    envVar: 'DATABASE_URL_LOCAL_GETAN_GRID',
    suiteConfig: {
      categoryIds: idsDoRegistry('getan_grid'),
      categoryNames: ['GRID', 'LUXO', 'SUPER LUXO'],
      totalSuites: 47,
    },
  },
};
