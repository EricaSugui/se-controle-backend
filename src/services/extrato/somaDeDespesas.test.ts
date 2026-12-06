import { combinacoesQueSomam } from './somaDeDespesas';

const item = (chave: string, centavos: number, dias = 0) => ({ chave, centavos, dias });

describe('combinacoesQueSomam', () => {
  it('acha o par que fecha o valor', () => {
    const r = combinacoesQueSomam([item('a', 20000), item('b', 16000), item('c', 5000)], 36000);
    expect(r).toEqual([['a', 'b']]);
  });

  it('acha o trio quando não há par', () => {
    const r = combinacoesQueSomam([item('a', 10000), item('b', 16000), item('c', 10000)], 36000);
    expect(r).toEqual([['a', 'b', 'c']]);
  });

  it('um item sozinho que já fecha o valor não é soma (é candidato comum)', () => {
    expect(combinacoesQueSomam([item('a', 36000)], 36000)).toEqual([]);
  });

  it('par antes de trio; dentro do mesmo tamanho, as datas mais próximas primeiro', () => {
    const r = combinacoesQueSomam(
      [item('a', 10000, 9), item('b', 26000, 9), item('c', 10000, 1), item('d', 26000, 1), item('e', 5000), item('f', 5000), item('g', 26000, 5)],
      36000
    );
    expect(r[0]).toEqual(['c', 'd']);
    expect(r.every((c) => c.length === 2) || r.findIndex((c) => c.length === 3) > r.findIndex((c) => c.length === 2)).toBe(true);
  });

  it('devolve no máximo 3 combinações', () => {
    const itens = [item('a', 100), item('b', 200), item('c', 100), item('d', 200), item('e', 100), item('f', 200)];
    expect(combinacoesQueSomam(itens, 300).length).toBe(3);
  });

  it('sem combinação, lista vazia; valor zero ou itens demais não travam', () => {
    expect(combinacoesQueSomam([item('a', 100), item('b', 200)], 999)).toEqual([]);
    expect(combinacoesQueSomam([], 0)).toEqual([]);
    const muitos = Array.from({ length: 60 }, (_, i) => item(`i${i}`, 1000 + i));
    expect(() => combinacoesQueSomam(muitos, 2501)).not.toThrow();
  });
});
