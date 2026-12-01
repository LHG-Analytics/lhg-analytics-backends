/**
 * Identidade cifrada do cliente → raw.clientes_pii (contrato
 * contrato-raw-clientes-pii-v1, 01/12/2026). Tudo aqui é PURO (sem banco):
 * normalização, AES-256-GCM e HMAC.
 *
 * - Cada campo vai CIFRADO (AES-256-GCM, iv aleatório de 12 bytes,
 *   base64(iv ‖ cifrado ‖ tag16)), com AAD = 'unidade|id_cliente|campo'.
 * - Telefone e e-mail também viram HMAC-SHA256 (hex) com a MESMA chave do
 *   doc_hash e prefixo de tipo ('TEL:', 'EMAIL:'), para a busca digitada.
 * - Nada daqui vai para log: o job só registra contagens.
 * - Nunca entram: observação, RG, endereço/CEP, data de nascimento.
 */
import * as crypto from 'crypto';
import { normalizarDocumento } from './crm-etl.doc';

export type Pais = 'BR' | 'EC';

/** `CRM_PII_KEYS` = "keyId:base64(32 bytes)[,…]"; a 1ª cifra. Inválida → null. */
export function lerChavePii(bruto: string | undefined): { id: string; chave: Buffer } | null | 'invalida' {
  const v = (bruto ?? '').trim();
  if (!v) return null;
  const [primeira] = v.split(',').map((s) => s.trim());
  const i = primeira.indexOf(':');
  if (i < 1) return 'invalida';
  const id = primeira.slice(0, i);
  const b64 = primeira.slice(i + 1);
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(id) || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return 'invalida';
  const chave = Buffer.from(b64, 'base64');
  return chave.length === 32 ? { id, chave } : 'invalida';
}

// ── Normalização ─────────────────────────────────────────────────────────────

/** Sem espaços nas pontas nem repetidos; caixa original. Vazio → null. */
export function normalizarNome(bruto: unknown): string | null {
  if (typeof bruto !== 'string') return null;
  const n = bruto.replace(/\s+/g, ' ').trim();
  return n || null;
}

const todosIguais = (d: string) => /^(\d)\1*$/.test(d);

/**
 * Telefone → E.164, ou null.
 * Brasil: tira o 0 de operadora (0 + 2 dígitos da operadora, ou só o 0) e o 55;
 * DDD 11-99 sem 0; 11 dígitos exigem o 9 depois do DDD; 10 dígitos com o 3º
 * dígito 2-5 = fixo; 6-9 = celular antigo (insere o 9).
 * LIV (Equador): 9 dígitos, ou 10 com 0 na frente, ou 593 + 9 → +593.
 */
export function normalizarTelefone(bruto: unknown, pais: Pais): string | null {
  if (typeof bruto !== 'string' && typeof bruto !== 'number') return null;
  let d = String(bruto).replace(/\D/g, '');
  if (!d) return null;

  if (pais === 'EC') {
    if (d.length === 12 && d.startsWith('593')) d = d.slice(3);
    else if (d.length === 10 && d.startsWith('0')) d = d.slice(1);
    if (d.length !== 9 || d.startsWith('0') || todosIguais(d)) return null;
    return `+593${d}`;
  }

  const comZero = d.startsWith('0');
  d = d.replace(/^0+/, '');
  if ((d.length === 12 || d.length === 13) && d.startsWith('55')) d = d.slice(2);
  else if (comZero && (d.length === 12 || d.length === 13)) d = d.slice(2); // código da operadora
  if (d.length !== 10 && d.length !== 11) return null;
  if (d[0] === '0' || d[1] === '0') return null; // DDD 11-99, sem 0
  const numero = d.slice(2);
  if (d.length === 11) {
    if (numero[0] !== '9') return null;
  } else if ('2345'.includes(numero[0])) {
    // fixo: fica como está
  } else if ('6789'.includes(numero[0])) {
    d = `${d.slice(0, 2)}9${numero}`; // celular antigo, sem o 9
  } else {
    return null;
  }
  // Repetido: o número todo igual (o 9 do celular não conta: 99999-9999 e 9 8888-8888).
  if (todosIguais(d.slice(2)) || (d.length === 11 && todosIguais(d.slice(3)))) return null;
  return `+55${d}`;
}

/** O 1º válido (celular > telefone1 > telefone2) e os demais, sem repetir (até 2). */
export function escolherTelefones(brutos: unknown[], pais: Pais): { escolhido: string | null; outros: string[] } {
  const validos: string[] = [];
  for (const b of brutos) {
    const t = normalizarTelefone(b, pais);
    if (t && !validos.includes(t)) validos.push(t);
  }
  return { escolhido: validos[0] ?? null, outros: validos.slice(1, 3) };
}

/** Partes locais de "não tem e-mail" usadas nos balcões. */
export const EMAILS_NAO_TEM_LOCAL: ReadonlySet<string> = new Set([
  'nao', 'naotem', 'naotemail', 'naotememail', 'naopossui', 'naoinformado', 'naoinformou', 'nenhum',
  'sem', 'semail', 'sememail', 'semeemail', 'teste', 'test', 'email', 'x', 'xx', 'xxx', 'a', 'aa', 'aaa',
  'no', 'noemail', 'notiene', 'sincorreo', 'ninguno',
]);
/** Domínios de "não tem e-mail". */
export const EMAILS_NAO_TEM_DOMINIO: ReadonlySet<string> = new Set([
  'naotem.com', 'naotem.com.br', 'sememail.com', 'sememail.com.br', 'nao.com', 'nao.com.br', 'sem.com',
  'teste.com', 'teste.com.br', 'test.com', 'x.com', 'email', 'email.com.br',
]);

/** Minúsculo, sem espaços nas pontas; inválido ou de "não tem" → null. */
export function normalizarEmail(bruto: unknown): string | null {
  if (typeof bruto !== 'string') return null;
  const e = bruto.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s.]{2,}$/.test(e) || e.length > 254) return null;
  const [local, dominio] = e.split('@');
  if (dominio.includes('..') || dominio.startsWith('.') || dominio.startsWith('-')) return null;
  if (EMAILS_NAO_TEM_LOCAL.has(local.replace(/[._-]/g, '')) || EMAILS_NAO_TEM_DOMINIO.has(dominio)) return null;
  return e;
}

// ── Cifra e hash ─────────────────────────────────────────────────────────────

export type CampoPii = 'nome' | 'doc' | 'tel' | 'email';

export const aadPii = (unidade: string, idCliente: string, campo: CampoPii) => `${unidade}|${idCliente}|${campo}`;

/** AES-256-GCM → base64(iv12 ‖ cifrado ‖ tag16). */
export function cifrar(chave: Buffer, aad: string, texto: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', chave, iv);
  c.setAAD(Buffer.from(aad, 'utf8'));
  const cifrado = Buffer.concat([c.update(texto, 'utf8'), c.final()]);
  return Buffer.concat([iv, cifrado, c.getAuthTag()]).toString('base64');
}

/** O inverso (para os testes e para o CRM conferir o formato). */
export function decifrar(chave: Buffer, aad: string, b64: string): string {
  const buf = Buffer.from(b64, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', chave, buf.subarray(0, 12));
  d.setAAD(Buffer.from(aad, 'utf8'));
  d.setAuthTag(buf.subarray(buf.length - 16));
  return Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]).toString('utf8');
}

/** HMAC-SHA256 (hex) com a chave do doc_hash — o segredo em UTF-8, como está. */
export const hmacHex = (segredo: string, mensagem: string) =>
  crypto.createHmac('sha256', segredo).update(mensagem, 'utf8').digest('hex');

export const mensagemTel = (e164: string) => `TEL:${e164}`;
export const mensagemEmail = (email: string) => `EMAIL:${email}`;

// ── Linha do raw.clientes_pii ────────────────────────────────────────────────

/** Uma pessoa lida do Automo (só em memória). */
export interface LinhaPessoaPii {
  id_cliente: string;
  id_pessoa: string | null;
  versao: number | null;
  nome: string | null;
  doc: string | null;
  celular: string | null;
  telefone1: string | null;
  telefone2: string | null;
  email: string | null;
}

export interface RawClientePii {
  unidade: string;
  id_cliente: string;
  id_pessoa: string | null;
  origem_versao: number | null;
  key_id: string;
  nome_enc: string | null;
  doc_enc: string | null;
  tel_enc: string | null;
  email_enc: string | null;
  tel_hash: string | null;
  tel_hashes_outros: string[] | null;
  email_hash: string | null;
  hash_key_id: string | null;
}

export interface ChavesPii {
  aes: { id: string; chave: Buffer };
  hmac: { id: string; segredo: string };
}

export function linhaPii(unidade: string, pais: Pais, p: LinhaPessoaPii, k: ChavesPii): RawClientePii {
  const aad = (campo: CampoPii) => aadPii(unidade, p.id_cliente, campo);
  const enc = (campo: CampoPii, v: string | null) => (v == null ? null : cifrar(k.aes.chave, aad(campo), v));
  const nome = normalizarNome(p.nome);
  const doc = normalizarDocumento(p.doc, pais);
  const docDigitos = doc ? doc.texto.slice(3) : null; // sem o 'BR:'/'EC:'
  const tel = escolherTelefones([p.celular, p.telefone1, p.telefone2], pais);
  const email = normalizarEmail(p.email);
  const telHash = tel.escolhido ? hmacHex(k.hmac.segredo, mensagemTel(tel.escolhido)) : null;
  const outros = tel.outros.map((t) => hmacHex(k.hmac.segredo, mensagemTel(t)));
  const emailHash = email ? hmacHex(k.hmac.segredo, mensagemEmail(email)) : null;
  const temHash = !!(telHash || emailHash || outros.length);
  return {
    unidade,
    id_cliente: p.id_cliente,
    id_pessoa: p.id_pessoa,
    origem_versao: p.versao,
    key_id: k.aes.id,
    nome_enc: enc('nome', nome),
    doc_enc: enc('doc', docDigitos),
    tel_enc: enc('tel', tel.escolhido),
    email_enc: enc('email', email),
    tel_hash: telHash,
    tel_hashes_outros: outros.length ? outros : null,
    email_hash: emailHash,
    hash_key_id: temHash ? k.hmac.id : null,
  };
}

/** Contagens do raw.pii_runs (nenhum valor pessoal). */
export interface ContagensPii {
  pii_linhas: number;
  com_doc: number;
  com_tel: number;
  com_email: number;
  excluidos_lgpd: number;
  sem_mudanca: number;
  sem_pessoa: number;
}

export const contagensPiiVazias = (): ContagensPii => ({
  pii_linhas: 0,
  com_doc: 0,
  com_tel: 0,
  com_email: 0,
  excluidos_lgpd: 0,
  sem_mudanca: 0,
  sem_pessoa: 0,
});

export type ModoPii = 'completa' | 'incremental' | 'semanal';

/** Releitura completa se a última completa/semanal ok tiver mais que isto. */
export const PII_DIAS_SEMANAL = 7;

/** Qual passada fazer, pela última completa/semanal ok da unidade. */
export function modoPii(ultimaCompletaOk: Date | null, agoraMs: number): ModoPii {
  if (!ultimaCompletaOk) return 'completa';
  return agoraMs - ultimaCompletaOk.getTime() >= PII_DIAS_SEMANAL * 86400_000 ? 'semanal' : 'incremental';
}

/** Exclusões LGPD da unidade: por cliente ou por doc_hash. */
export interface ExclusoesPii {
  clientes: Set<string>;
  docHashes: Set<string>;
}

/** O cliente está excluído? (doc_hash calculado em memória, com a chave do doc_hash) */
export function excluido(p: LinhaPessoaPii, pais: Pais, ex: ExclusoesPii, segredo: string): boolean {
  if (ex.clientes.has(p.id_cliente)) return true;
  if (!ex.docHashes.size) return false;
  const doc = normalizarDocumento(p.doc, pais);
  return !!doc && ex.docHashes.has(hmacHex(segredo, doc.texto));
}
