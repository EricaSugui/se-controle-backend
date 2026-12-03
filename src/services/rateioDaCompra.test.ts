import { lerPagadores } from './rateioDaCompra';
import { partesDoRateioProprio } from './resumoFinanceiro';

describe('quem paga a despesa', () => {
  it('omitido mantém; null ou lista vazia voltam ao padrão da casa', () => {
    expect(lerPagadores({})).toBe('manter');
    expect(lerPagadores({ pagadores: null })).toEqual([]);
    expect(lerPagadores({ pagadores: [] })).toEqual([]);
  });

  it('uma pessoa paga tudo; várias precisam somar 100', () => {
    expect(lerPagadores({ pagadores: [{ pessoa_id: 3 }] })).toEqual([{ pessoa_id: 3, percentual: 100 }]);
    expect(lerPagadores({ pagadores: [{ pessoa_id: 3, percentual: 33.33 }, { pessoa_id: 4, percentual: 66.67 }] })).toHaveLength(2);
    for (const pagadores of [
      [{ pessoa_id: 3, percentual: 40 }],
      [{ pessoa_id: 3, percentual: 50 }, { pessoa_id: 4, percentual: 40 }],
      [{ pessoa_id: 3, percentual: 50 }, { pessoa_id: 3, percentual: 50 }],
      [{ pessoa_id: 3, percentual: 100 }, { pessoa_id: 4, percentual: 0 }],
      [{ pessoa_id: 'x' }],
    ]) {
      expect(lerPagadores({ pagadores })).toHaveProperty('erro');
    }
    expect(lerPagadores({ pagadores: 'mae' })).toHaveProperty('erro');
  });
});

describe('minha parte nas despesas com rateio próprio', () => {
  const linha = (compra_id: number, valor: number, pessoa_id: number, percentual: number | null) => ({ casa_id: 1, compra_id, valor, pessoa_id, percentual });

  it('tira do bolo da casa e soma só o que é meu', () => {
    const linhas = [linha(10, 200, 7, 100), linha(11, 100, 7, 30), linha(11, 100, 8, 70)];
    expect(partesDoRateioProprio(linhas, 8).get(1)).toEqual({ total: 300, minha: 70 });
    expect(partesDoRateioProprio(linhas, 7).get(1)).toEqual({ total: 300, minha: 230 });
    expect(partesDoRateioProprio(linhas, 9).get(1)).toEqual({ total: 300, minha: 0 });
  });

  it('sem percentual, divide como o acerto', () => {
    expect(partesDoRateioProprio([linha(12, 90, 7, null), linha(12, 90, 8, null)], 7).get(1)).toEqual({ total: 90, minha: 45 });
  });
});
