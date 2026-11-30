import { lerMoedaOriginal, lerMoedaOriginalContrato } from './moedaOriginal';

describe('lerMoedaOriginal (compra)', () => {
  it('omitido mantém; null limpa', () => {
    expect(lerMoedaOriginal({}, 1)).toBe('manter');
    expect(lerMoedaOriginal({ moeda_original: null }, 3)).toBe('limpar');
  });

  it('válido: estimada guarda a fonte da sugestão; confirmada sem fonte vira manual', () => {
    expect(lerMoedaOriginal({ moeda_original: 'USD', valor_original: 20, conversao: 'estimada', conversao_fonte: 'ptax' }, 1)).toEqual({
      moeda_original: 'USD', valor_original: 20, conversao: 'estimada', conversao_fonte: 'ptax',
    });
    expect(lerMoedaOriginal({ moeda_original: 'EUR', valor_original: 9.5, conversao: 'confirmada' }, 1)).toMatchObject({ conversao_fonte: 'manual' });
  });

  it.each([
    [{ moeda_original: 'BRL', valor_original: 1, conversao: 'estimada' }, /moeda_original/],
    [{ moeda_original: 'USD', valor_original: 0, conversao: 'estimada' }, /valor_original/],
    [{ moeda_original: 'USD', valor_original: '20', conversao: 'estimada' }, /valor_original/],
    [{ moeda_original: 'USD', valor_original: 20, conversao: 'talvez' }, /conversao/],
    [{ moeda_original: 'USD', valor_original: 20, conversao: 'estimada', conversao_fonte: 'chute' }, /conversao_fonte/],
  ])('recusa %p', (corpo, erro) => {
    expect((lerMoedaOriginal(corpo, 1) as { erro: string }).erro).toMatch(erro);
  });

  it('só à vista', () => {
    expect((lerMoedaOriginal({ moeda_original: 'USD', valor_original: 20, conversao: 'estimada' }, 3) as { erro: string }).erro).toMatch(/à vista/);
  });
});

describe('lerMoedaOriginalContrato (despesa fixa)', () => {
  it('omitido, null e válido', () => {
    expect(lerMoedaOriginalContrato({})).toBe('manter');
    expect(lerMoedaOriginalContrato({ moeda_original: null })).toBe('limpar');
    expect(lerMoedaOriginalContrato({ moeda_original: 'USD', valor_original_referencia: 20 })).toEqual({ moeda_original: 'USD', valor_original_referencia: 20 });
  });
  it('recusa sem valor de referência', () => {
    expect((lerMoedaOriginalContrato({ moeda_original: 'USD' }) as { erro: string }).erro).toMatch(/valor_original_referencia/);
  });
});
