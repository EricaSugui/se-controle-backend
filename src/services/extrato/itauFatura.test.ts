import { valorEstrangeiro } from './itauFatura';
import { lerExtrato } from './index';
import { faturaItauSintetica } from './faturaSintetica';

const FATURA = faturaItauSintetica({
  vencimento: '2026-09-25',
  total: 1079.93,
  finalCartao: '3040',
  linhas: [
    { data: '2026-09-04', descricao: 'LOJA   *ROUPAS      07', valor: 30, parcela: 'Parcela 1 de 12' },
    { data: '2026-03-26', descricao: 'MERCADO*ONLINE', valor: 10.05, parcela: 'Parcela 6 de 12', tipo: 'Virtual temporário' },
    { data: '2026-03-26', descricao: 'MERCADO*ONLINE', valor: 20.43, parcela: 'Parcela 6 de 12', tipo: 'Virtual temporário' },
    { data: '2026-09-10', descricao: 'APP*STREAMING', valor: 39.9, moeda: 'USD 7,99 \n(cotação R$ 4,99)', tipo: 'Virtual recorrente' },
    { data: '2026-08-25', descricao: 'Pagamento Com Débito em Conta', valor: -1046.36 },
    { data: '2026-09-12', descricao: 'PADARIA SOL', valor: 18 },
  ],
});

describe('lerExtrato: fatura do cartão Itaú (.xlsx)', () => {
  const lido = lerExtrato(FATURA);

  it('reconhece a fatura e lê vencimento, total e final do cartão', () => {
    expect(FATURA.subarray(0, 2).toString()).toBe('PK');
    expect(lido.formato).toBe('itau_fatura');
    expect(lido.fatura).toEqual({ vencimento: '2026-09-25', totalCentavos: 107993 });
    expect(lido.conta).toEqual({ banco: '0341', finalConta: '3040' });
  });

  it('lê os lançamentos e ignora o rodapé, sem marcar como ilegível', () => {
    expect(lido.linhas).toHaveLength(6);
    expect(lido.ilegiveis).toHaveLength(0);
    const { titular, ...semTitular } = lido;
    expect(titular).toBe('FULANA DE TAL');
    expect(JSON.stringify(semTitular)).not.toContain('FULANA DE TAL');
  });

  it('compra é saída (negativa) e crédito é entrada (positivo)', () => {
    expect(lido.linhas.find((l) => l.descricao === 'PADARIA SOL')!.valorCentavos).toBe(-1800);
    expect(lido.linhas.find((l) => l.descricao.startsWith('Pagamento'))!.valorCentavos).toBe(104636);
  });

  it('parcela: data original, número e total, e descrição com espaços colapsados', () => {
    expect(lido.linhas[0]).toMatchObject({
      dataLancamento: '2026-09-04', descricao: 'LOJA *ROUPAS 07', parcelaNumero: 1, parcelaTotal: 12, valorCentavos: -3000,
    });
    expect(lido.linhas[1]).toMatchObject({ dataLancamento: '2026-03-26', parcelaNumero: 6, parcelaTotal: 12, tipoBanco: 'Virtual temporário' });
  });

  it('a parcela entra na chave; mesma compra em outra fatura tem outra chave', () => {
    expect(lido.linhas[1].chaveNatural).toContain('|p6/12');
    const outubro = lerExtrato(
      faturaItauSintetica({ linhas: [{ data: '2026-03-26', descricao: 'MERCADO*ONLINE', valor: 10.05, parcela: 'Parcela 7 de 12' }] })
    );
    expect(outubro.linhas[0].chaveNatural).not.toBe(lido.linhas[1].chaveNatural);
    expect(new Set(lido.linhas.map((l) => l.chaveNatural)).size).toBe(6);
  });

  it('guarda valor em moeda estrangeira e cotação', () => {
    expect(lido.linhas.find((l) => l.descricao === 'APP*STREAMING')!.acao).toBe('USD 7,99 (cotação R$ 4,99)');
  });

  it('período: da compra mais antiga à mais recente listada', () => {
    expect(lido.periodo).toEqual({ inicio: '2026-03-26', fim: '2026-09-12' });
  });
});

describe('valorEstrangeiro', () => {
  it('lê dólar com centavos e iene sem centavos', () => {
    expect(valorEstrangeiro('USD 7,99 (cotação R$ 4,99)')).toEqual({ moedaOriginal: 'USD', valorOriginalCentavos: 799 });
    expect(valorEstrangeiro('JPY 1.500 (cotação R$ 0,04)')).toEqual({ moedaOriginal: 'JPY', valorOriginalCentavos: 150000 });
    expect(valorEstrangeiro('EUR 1234,56')).toEqual({ moedaOriginal: 'EUR', valorOriginalCentavos: 123456 });
  });
  it('ignora reais e texto sem valor', () => {
    expect(valorEstrangeiro('BRL 10,00').moedaOriginal).toBeNull();
    expect(valorEstrangeiro('Virtual recorrente').moedaOriginal).toBeNull();
  });
});
