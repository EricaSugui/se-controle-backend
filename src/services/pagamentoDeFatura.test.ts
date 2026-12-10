import { cartoesPeloNome, situacaoDe } from './pagamentoDeFatura';

// nomes como os cartões costumam ser cadastrados; descrições no formato dos extratos
const CARTOES = [
  { id: 1, nome: 'Itaú Uniclass' },
  { id: 2, nome: 'Itaú PDA' },
  { id: 3, nome: 'Itaú Signature antigo' },
  { id: 4, nome: 'BTG' },
  { id: 5, nome: 'Mercado Pago' },
];
const achados = (descricao: string, cartoes = CARTOES) => [...cartoesPeloNome(descricao, cartoes)];

describe('cartoesPeloNome', () => {
  it('acha o cartão pelo nome cortado pelo extrato', () => {
    expect(achados('FATURA PAGA Itau Uniclas')).toEqual([1]);
  });

  it('acha pela sigla ("Pão de Açúcar" → PDA)', () => {
    expect(achados('FATURA PAGA Pão de Açúca')).toEqual([2]);
    expect(achados('FATURA PAGA PÃO DE AÇÚCA')).toEqual([2]);
  });

  it('acha o BTG no rótulo longo e o Mercado Pago no Pix', () => {
    expect(achados('Pagamento de fatura do cartão Fatura do cartão BTG Pactual')).toEqual([4]);
    expect(achados('PIX QRS MERCADO PAG06/11')).toEqual([5]);
  });

  it('palavra comum a vários cartões não aponta nenhum', () => {
    expect(achados('PAG BOLETO ITAU UNIBANCO HOLDING S.A.')).toEqual([]);
    expect(achados('PAG ENTR PARC cartão')).toEqual([]);
    expect(achados('PAG BOLETO MIDWAY')).toEqual([]);
  });

  it('com um cartão só do banco, o nome do banco basta', () => {
    expect(achados('PAG BOLETO ITAU UNIBANCO HOLDING S.A.', [{ id: 1, nome: 'Itaú Uniclass' }, { id: 4, nome: 'BTG' }])).toEqual([1]);
  });
});

describe('situacaoDe', () => {
  it('aberta, em parte, paga, a mais', () => {
    expect(situacaoDe(1000, 0, 0, 0)).toEqual({ situacao: 'aberta', falta: 1000, sobra: 0 });
    expect(situacaoDe(1000, 400, 0, 0)).toEqual({ situacao: 'paga_em_parte', falta: 600, sobra: 0 });
    expect(situacaoDe(1000, 400.05, 0, 599.9)).toMatchObject({ situacao: 'parcelada' });
    expect(situacaoDe(1000, 999.95, 0, 0)).toEqual({ situacao: 'paga', falta: 0, sobra: 0 });
    expect(situacaoDe(1000, 1200, 0, 0)).toEqual({ situacao: 'paga_a_mais', falta: 0, sobra: 200 });
  });

  it('parcelada: pagamentos + entrada + financiado cobrem o total', () => {
    expect(situacaoDe(1000, 100, 86.64, 813.36)).toMatchObject({ situacao: 'parcelada', falta: 0 });
    // só a entrada e o financiado, sem pagamento
    expect(situacaoDe(920.59, 0, 86.64, 833.95)).toMatchObject({ situacao: 'parcelada' });
    // financiado que não cobre: ainda falta
    expect(situacaoDe(1000, 0, 0, 500)).toMatchObject({ situacao: 'aberta', falta: 500 });
  });
});
