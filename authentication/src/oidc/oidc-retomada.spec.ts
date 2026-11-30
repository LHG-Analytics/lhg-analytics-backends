import {
  assinarRetomada,
  avisoValido,
  envioDaTelaDeLogin,
  lerRetomada,
  PassesUsados,
  RETOMADA_TTL_S,
} from './oidc-retomada';

const S = 'segredo-de-teste-com-tamanho-suficiente';
const base = { s: 'sub-1', a: 'pwd' as const, l: false, c: 'cms' };

describe('passe de retomada do login (tela vencida)', () => {
  it('assina e lê de volta, com validade de 2 min', () => {
    const agora = 1_800_000_000_000;
    const r = lerRetomada(assinarRetomada(base, S, agora), S, agora + 1000);
    expect(r).toMatchObject(base);
    expect(r!.e).toBe(agora + RETOMADA_TTL_S * 1000);
    expect(
      lerRetomada(
        assinarRetomada(base, S, agora),
        S,
        agora + RETOMADA_TTL_S * 1000,
      ),
    ).toBeNull();
  });

  it('recusa passe alterado, de outro segredo ou malformado', () => {
    const p = assinarRetomada(base, S);
    const [corpo, mac] = p.split('.');
    const dados = JSON.parse(Buffer.from(corpo, 'base64url').toString());
    const outro = Buffer.from(JSON.stringify({ ...dados, c: 'hub' })).toString(
      'base64url',
    );
    expect(lerRetomada(`${outro}.${mac}`, S)).toBeNull();
    expect(lerRetomada(p, 'outro-segredo')).toBeNull();
    for (const x of [undefined, '', 'abc', 'a.b', 123])
      expect(lerRetomada(x, S)).toBeNull();
  });

  it('cada passe só pode ser usado uma vez', () => {
    const u = new PassesUsados();
    expect(u.usar('j1', Date.now() + 60_000)).toBe(true);
    expect(u.usar('j1', Date.now() + 60_000)).toBe(false);
    expect(u.usar('j2', Date.now() + 60_000)).toBe(true);
  });

  it('só avisos conhecidos vão para a tela', () => {
    for (const a of ['expirado', 'credenciais', 'inativo'])
      expect(avisoValido(a)).toBe(true);
    for (const a of ['', 'x', '<script>', undefined])
      expect(avisoValido(a)).toBe(false);
  });
});

describe('anti login-CSRF da retomada (envioDaTelaDeLogin)', () => {
  const O = ['https://hub.lhgmoteis.com.br'];
  it('aceita o envio da própria tela', () => {
    expect(envioDaTelaDeLogin({ 'sec-fetch-site': 'same-origin' }, O)).toBe(
      true,
    );
    expect(envioDaTelaDeLogin({ origin: O[0] }, O)).toBe(true);
    expect(envioDaTelaDeLogin({ referer: `${O[0]}/entrar?uid=x` }, O)).toBe(
      true,
    );
    expect(
      envioDaTelaDeLogin({ 'sec-fetch-site': 'same-site', origin: O[0] }, O),
    ).toBe(true);
  });
  it('recusa outro site, origem desconhecida e ausência de origem', () => {
    expect(
      envioDaTelaDeLogin({ 'sec-fetch-site': 'cross-site', origin: O[0] }, O),
    ).toBe(false);
    expect(envioDaTelaDeLogin({ 'sec-fetch-site': 'none' }, O)).toBe(false);
    expect(envioDaTelaDeLogin({ origin: 'https://atacante.invalid' }, O)).toBe(
      false,
    );
    expect(
      envioDaTelaDeLogin(
        {
          'sec-fetch-site': 'same-site',
          origin: 'https://outro.lhgmoteis.com.br',
        },
        O,
      ),
    ).toBe(false);
    expect(envioDaTelaDeLogin({ origin: 'null' }, O)).toBe(false);
    expect(envioDaTelaDeLogin({}, O)).toBe(false);
    // sem Sec-Fetch-Site e sem Origin, com Referer de OUTRO site
    expect(
      envioDaTelaDeLogin({ referer: 'https://atacante.invalid/pagina' }, O),
    ).toBe(false);
  });
});
