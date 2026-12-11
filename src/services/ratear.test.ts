import { describe, expect, it } from '@jest/globals';
import { ratear } from './acertoContas';

describe('ratear', () => {
  it('a soma das partes é sempre o valor', () => {
    const partes = ratear(10001, [{ pessoaId: 7, percentual: 33.33 }, { pessoaId: 3, percentual: 66.67 }]);
    expect([...partes.values()].reduce((a, b) => a + b, 0)).toBe(10001);
  });

  it('no empate, o centavo vai para o menor id, qualquer que seja a ordem da lista', () => {
    const ana = { pessoaId: 3, percentual: 50 };
    const bia = { pessoaId: 7, percentual: 50 };
    expect(ratear(10001, [ana, bia])).toEqual(new Map([[3, 5001], [7, 5000]]));
    expect(ratear(10001, [bia, ana])).toEqual(new Map([[7, 5000], [3, 5001]]));
  });

  it('o estorno devolve o centavo para a mesma pessoa, mesmo com a lista em outra ordem', () => {
    const despesa = ratear(10001, [{ pessoaId: 3, percentual: 50 }, { pessoaId: 7, percentual: 50 }]);
    const estorno = ratear(-10001, [{ pessoaId: 7, percentual: 50 }, { pessoaId: 3, percentual: 50 }]);
    for (const id of [3, 7]) expect(despesa.get(id)! + estorno.get(id)!).toBe(0);
  });
});
