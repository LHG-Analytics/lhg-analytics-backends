import * as fs from 'fs';
import * as path from 'path';
import type { NextFunction, Request, Response } from 'express';

/**
 * Fontes do manual da marca (Anton e Archivo, subconjunto latino, SIL OFL;
 * licenças na mesma pasta), servidas pelo próprio login central para o CSP
 * ficar em font-src 'self' (nada externo). `assets/` fica ao lado de `src/`
 * e de `dist/`: o mesmo caminho vale no ts-node, no jest e no build.
 */
export const PASTA_DAS_FONTES = path.resolve(
  __dirname,
  '../../assets/fontes-oidc',
);
/** Só estes nomes: o caminho da requisição nunca vira caminho de arquivo. */
export const FONTES_DO_OIDC = ['anton-latin.woff2', 'archivo-latin.woff2'];

/**
 * GET/HEAD /oidc/fontes/<nome>. Lê os arquivos uma vez na subida; se faltar
 * algum, avisa e responde 404 para ele (as páginas caem na fonte do sistema,
 * o login continua funcionando).
 */
export function rotaDasFontes(
  aviso: (msg: string) => void,
  pasta = PASTA_DAS_FONTES,
) {
  const fontes = new Map<string, Buffer>();
  for (const nome of FONTES_DO_OIDC) {
    try {
      fontes.set(nome, fs.readFileSync(path.join(pasta, nome)));
    } catch {
      aviso(`fonte do login central ausente: ${nome}`);
    }
  }
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const corpo = fontes.get(req.path.replace(/^\//, ''));
    if (!corpo) {
      res.status(404).end();
      return;
    }
    res.setHeader('Content-Type', 'font/woff2');
    res.setHeader('Content-Length', String(corpo.length));
    res.setHeader('Cache-Control', 'public, max-age=604800');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.status(200).end(req.method === 'HEAD' ? undefined : corpo);
  };
}
