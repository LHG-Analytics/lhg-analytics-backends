/**
 * A3: motivo para o CRM tirar o item do consumo real (Top itens, mix de
 * consumo). O item continua no raw e no valor da estadia; só ganha o rótulo.
 * Valores = o CHECK de raw.itens_consumo.motivo_exclusao no CRM.
 *
 * O Automo não tem flag para isso: a classificação vem do tipo de produto e da
 * descrição, levantada nas 6 unidades em 29/11/2026 (itens desde 2025):
 *   - danificado: reembolso de dano/perda (TAXA DE REEMBOLSO …, copo quebrado,
 *     chave perdida, mau uso, alagamento; no LIV, em espanhol: copas rotas,
 *     sábanas manchadas, alfombra mojada, daño/dañado);
 *   - complemento: ajuste de tarifa (COMPLEMENTO DE TARIFA, a R$ 1 × quantidade;
 *     ajuste de app de entrega) e acessório servido sem custo (copo, talher,
 *     taça, prato, saca-rolhas… a preço zero);
 *   - taxa: caução, empréstimo, estacionamento, taxa de piscina/arrumação e
 *     roupa de cama/banho extra cobrada.
 * Pacotes, decoração, terapia e café da manhã (ADICIONAIS) são consumo real.
 */
export const MOTIVOS_EXCLUSAO = ['taxa', 'complemento', 'danificado'] as const;
export type MotivoExclusao = (typeof MOTIVOS_EXCLUSAO)[number];

/** Maiúsculas e sem acento (o LIV grava DAÑO / DANO). */
const norm = (s: string | null) =>
  (s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .trim();

const DANIFICADO_TIPO = /^TAXAS? DE REEM/;
const DANIFICADO = new RegExp(
  [
    'TAXA DE REEM', // TAXA DE REEMBOLSO …, TAXA DE REEMOLSO (grafia da Altana), TAXA DE REEMB …
    'QUEBRA', // COPO QUEBRADO, COPO TULIPA QUEBRA
    'PERDIDA', // CHAVE PERDIDA
    '^CHAVE OU CHAVEIRO$',
    'MAU USO',
    'ALAGAMENTO',
    'REPARACAO',
    '^DANO ',
    'DANADO', // PORTON DAÑADO
    '^COPAS ROTAS$',
    'MANCHADAS', // SABANAS / TOALLAS MANCHADAS
    'MOJADA', // ALFOMBRA MOJADA
  ].join('|'),
);
const COMPLEMENTO = /^COMPLEMENTO DE TARIFA|AJUSTE APP DE ENTREGA|APP DE ENTREGA AJUSTE/;
/** Acessório servido sem custo: só a preço zero, nestes tipos. */
const ACESSORIO_TIPO = /^(ITENS EXTRAS|DIVERSOS)$/;
const ACESSORIO = /^PORCION DE LIMON$/;
const UTENSILIO = /^(COPO|TALHER|PRATO|TACA|COLHER|SACA ROLHA)/;
const TAXA_TIPO = /^(CAUCAO|EMPRESTIMO)$/;
const TAXA = /^CAUCAO|EMPRESTI?MO|ESTACIONAMENTO|TAXA DE PISCINA|TAXA ARRUMACAO/;
/** Roupa de cama/banho extra cobrada (tipo ITENS EXTRAS, preço > 0). */
const ROUPA_EXTRA = /TOALHA|LENCOL|ROUPAO|EDREDOM|CHINELO|TRAVESSEIRO/;

export function motivoExclusao(
  tipo: string | null,
  produto: string | null,
  precoCentavos: number,
): MotivoExclusao | null {
  const t = norm(tipo);
  const p = norm(produto);
  if (DANIFICADO_TIPO.test(t) || DANIFICADO.test(p)) return 'danificado';
  if (COMPLEMENTO.test(p)) return 'complemento';
  // Utensílio grátis é complemento em todas as unidades (a Tout o chama de EMPRESTIMO).
  if (precoCentavos === 0 && UTENSILIO.test(p)) return 'complemento';
  // Caução/empréstimo antes do acessório grátis: a Lapa lança CAUCAO CONTROLE DE TV
  // em ITENS EXTRAS a preço zero.
  if (TAXA_TIPO.test(t) || TAXA.test(p)) return 'taxa';
  if (precoCentavos === 0 && (ACESSORIO_TIPO.test(t) || ACESSORIO.test(p))) return 'complemento';
  if (t === 'ITENS EXTRAS' && precoCentavos > 0 && ROUPA_EXTRA.test(p)) return 'taxa';
  return null;
}
