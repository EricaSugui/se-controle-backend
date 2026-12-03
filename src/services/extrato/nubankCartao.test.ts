// CSV da fatura do cartão Nubank (dados inventados).

import { lerExtrato } from './index';
import { FORMATOS_FATURA } from './tipos';

const CSV = Buffer.from(
  'date,title,amount\n' +
    '2026-08-21,Loja Sol - Parcela 1/6,"130,00"\n' +
    '2026-08-07,Pagamento recebido,"- 2.891,04"\n' +
    '2026-08-03,"Padaria, a Lua","12,50"\n' +
    '2026-08-02,Sem valor,\n',
  'utf-8'
);

describe('fatura do cartão Nubank em CSV', () => {
  const lido = lerExtrato(CSV);

  it('é reconhecida como fatura, sem vencimento nem total (o arquivo não traz)', () => {
    expect(lido.formato).toBe('nubank_cartao_csv');
    expect(FORMATOS_FATURA).toContain(lido.formato);
    expect(lido.fatura).toEqual({ vencimento: null, totalCentavos: null });
  });

  it('compra é saída e o pagamento é entrada; a parcela sai da descrição', () => {
    expect(lido.linhas.map((l) => [l.dataLancamento, l.valorCentavos, l.descricao, l.parcelaNumero ?? null, l.parcelaTotal ?? null])).toEqual([
      ['2026-08-21', -13000, 'Loja Sol', 1, 6],
      ['2026-08-07', 289104, 'Pagamento recebido', null, null],
      ['2026-08-03', -1250, 'Padaria, a Lua', null, null],
    ]);
    expect(lido.ilegiveis).toHaveLength(1);
  });
});
