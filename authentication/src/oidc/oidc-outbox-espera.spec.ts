import { esperaSeg, TIMEOUT_MS } from './oidc-outbox';

describe('fila de avisos de logout: esperas e prazo', () => {
  it('primeiras novas tentativas curtas (cliente acordando), depois minutos até 1 h', () => {
    expect([1, 2, 3, 4].map(esperaSeg)).toEqual([5, 10, 30, 60]);
    expect([5, 6, 7, 8].map(esperaSeg)).toEqual([120, 240, 480, 960]);
    expect(esperaSeg(30)).toBe(3600);
    expect(esperaSeg(0)).toBe(5);
  });

  it('prazo de cada envio tolera a partida a frio da Vercel (10 s)', () => {
    expect(TIMEOUT_MS).toBe(10000);
  });
});
