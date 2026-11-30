import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import express = require('express');
import * as request from 'supertest';
import { FONTES_DO_OIDC, PASTA_DAS_FONTES, rotaDasFontes } from './oidc-fontes';
import { cspDoOidc } from './oidc-pages';

describe('fontes da marca no login central (/oidc/fontes)', () => {
  const app = (pasta?: string, avisos: string[] = []) => {
    const a = express();
    a.use(
      '/oidc/fontes',
      rotaDasFontes((m) => avisos.push(m), pasta),
    );
    return a;
  };

  it('os arquivos e as licenças OFL estão no repositório', () => {
    for (const nome of [
      ...FONTES_DO_OIDC,
      'OFL-Anton.txt',
      'OFL-Archivo.txt',
    ]) {
      expect(fs.existsSync(path.join(PASTA_DAS_FONTES, nome))).toBe(true);
    }
  });

  it('serve as duas fontes como font/woff2, com cache e nosniff', async () => {
    for (const nome of FONTES_DO_OIDC) {
      const r = await request(app()).get(`/oidc/fontes/${nome}`).buffer(true);
      expect(r.status).toBe(200);
      expect(r.headers['content-type']).toBe('font/woff2');
      expect(r.headers['cache-control']).toBe('public, max-age=604800');
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(Number(r.headers['content-length'])).toBe(
        fs.statSync(path.join(PASTA_DAS_FONTES, nome)).size,
      );
    }
  });

  it('só os nomes fixos: outro nome ou caminho com ../ → 404', async () => {
    for (const url of [
      '/oidc/fontes/nao-existe.woff2',
      '/oidc/fontes/OFL-Anton.txt',
      '/oidc/fontes/../oidc-fontes.ts',
      '/oidc/fontes/%2e%2e%2foidc-fontes.ts',
      '/oidc/fontes/',
    ]) {
      expect((await request(app()).get(url)).status).toBe(404);
    }
  });

  it('pasta sem as fontes: avisa e responde 404 (a página usa a fonte do sistema)', async () => {
    const vazia = fs.mkdtempSync(path.join(os.tmpdir(), 'fontes-'));
    const avisos: string[] = [];
    const r = await request(app(vazia, avisos)).get(
      '/oidc/fontes/anton-latin.woff2',
    );
    expect(r.status).toBe(404);
    expect(avisos).toHaveLength(FONTES_DO_OIDC.length);
    fs.rmSync(vazia, { recursive: true, force: true });
  });

  it("CSP do /oidc: font-src só 'self', sem unsafe-inline", () => {
    const csp = cspDoOidc(['https://sistema.exemplo.invalid']);
    expect(csp).toMatch(/(^|; )font-src 'self'(;|$)/);
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toContain('unsafe-inline');
  });
});
