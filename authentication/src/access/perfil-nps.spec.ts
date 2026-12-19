import {
  claimNps,
  configDoConvite,
  lerPerfilNps,
  mesmoPerfilNps,
  perfilNpsSalvo,
} from './perfil-nps';

describe('perfil do NPS (formato v1 combinado com o NPS)', () => {
  it('aceita admin (unidade null) e gerente/recepção com 1 das 5 unidades de produção', () => {
    expect(lerPerfilNps({ papel: 'admin' })).toEqual({
      papel: 'admin',
      unidade: null,
    });
    expect(lerPerfilNps({ papel: 'admin', unidade: null })).toEqual({
      papel: 'admin',
      unidade: null,
    });
    for (const unidade of [
      'tout',
      'lush-ipiranga',
      'lush-lapa',
      'altana',
      'andar-de-cima',
    ]) {
      expect(lerPerfilNps({ papel: 'recepcao', unidade })).toEqual({
        papel: 'recepcao',
        unidade,
      });
    }
  });

  it.each([
    [null],
    ['gerente'],
    [{ papel: 'dono', unidade: 'tout' }],
    [{ papel: 'gerente' }],
    [{ papel: 'gerente', unidade: 'tout-teste' }],
    [{ papel: 'gerente', unidade: 'lush-ipiranga-teste' }],
    [{ papel: 'admin', unidade: 'tout' }],
    [{ papel: 'gerente', unidade: 'tout', v: 1 }],
    [{ papel: 'GERENTE', unidade: 'tout' }],
  ])('recusa %j com INVALID_NPS_PROFILE', (v) => {
    expect(() => lerPerfilNps(v)).toThrow(
      expect.objectContaining({
        response: expect.objectContaining({ code: 'INVALID_NPS_PROFILE' }),
      }),
    );
  });

  it('claim: { v: 1, papel, unidade }; sem perfil ou fora do formato → undefined (claim ausente)', () => {
    expect(claimNps({ papel: 'gerente', unidade: 'tout' })).toEqual({
      v: 1,
      papel: 'gerente',
      unidade: 'tout',
    });
    expect(claimNps({ papel: 'admin', unidade: null })).toEqual({
      v: 1,
      papel: 'admin',
      unidade: null,
    });
    for (const x of [null, undefined, {}, { papel: 'dono' }, 'gerente']) {
      expect(claimNps(x)).toBeUndefined();
    }
  });

  it('salvo, comparação e convite', () => {
    expect(perfilNpsSalvo({ papel: 'gerente', unidade: 'x' })).toBeNull();
    expect(
      mesmoPerfilNps(
        { papel: 'admin', unidade: null },
        { papel: 'admin', unidade: null },
      ),
    ).toBe(true);
    expect(
      mesmoPerfilNps(
        { papel: 'gerente', unidade: 'tout' },
        { papel: 'gerente', unidade: 'altana' },
      ),
    ).toBe(false);
    expect(mesmoPerfilNps(null, { papel: 'admin', unidade: null })).toBe(false);
    const sc = { nps: { papel: 'gerente', unidade: 'tout' } };
    expect(configDoConvite(sc, 'nps')).toEqual({
      papel: 'gerente',
      unidade: 'tout',
    });
    expect(configDoConvite(sc, 'cms')).toBeUndefined();
    expect(configDoConvite({ nps: { papel: 'x' } }, 'nps')).toBeUndefined();
    expect(configDoConvite(null, 'nps')).toBeUndefined();
  });
});
