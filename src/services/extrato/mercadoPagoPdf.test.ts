// Pedaços de texto com posição, como a pdf.js devolve, no layout da fatura
// do Mercado Pago (dados inventados). A extração do PDF em si (pdf.ts) é
// conferida contra arquivos reais, fora do Jest (a pdf.js é ESM).

import { anoDaData, ehMercadoPagoPdf, lerMercadoPagoPdf } from './mercadoPagoPdf';
import { atribuirChaves } from './normalizar';
import type { ItemPdf } from './pdf';

const i = (pagina: number, x: number, y: number, texto: string): ItemPdf => ({ pagina, x, y, texto });
const cabecalho = (p: number, y: number) => [i(p, 42, y, 'Data'), i(p, 94, y, 'Movimentações'), i(p, 498, y, 'Valor em R$')];

const ITENS: ItemPdf[] = [
  // página 1: resumo (com "Total: R$" de oferta em outra página, que não vale)
  i(1, 441, 776, 'Vencimento: 01/12/2026'),
  i(1, 32, 362, 'Resumo da fatura'),
  i(1, 335, 209, 'Total'),
  i(1, 481, 209, 'R$ 340,30'),
  // página 2: movimentações na fatura e início do cartão 3171
  i(2, 435, 776, 'Vencimento: 01/12/2026'),
  i(2, 42, 686, 'Movimentações na fatura'),
  ...cabecalho(2, 644),
  i(2, 42, 605, '07/11'), i(2, 94, 605, 'Pagamento da fatura de novembro/2026'), i(2, 506, 605, 'R$ 500,00'),
  // descrição quebrada em duas linhas, acima e abaixo da data
  i(2, 94, 574, 'Valor parcelado de compra'), i(2, 42, 573, '10/11'), i(2, 514, 573, 'R$ 90,00'), i(2, 94, 563, 'LOJA*CASA'),
  i(2, 42, 530, '10/11'), i(2, 94, 530, 'Compra parcelada de LOJA*CASA'), i(2, 399, 530, 'Parcela 1 de 3'), i(2, 515, 530, 'R$ 30,00'),
  i(2, 42, 348, '27/11'), i(2, 94, 348, 'Juros do rotativo'), i(2, 516, 348, 'R$ 10,30'),
  i(2, 42, 202, 'Cartão Visa [************3171]'),
  ...cabecalho(2, 160),
  i(2, 42, 121, '25/09'), i(2, 94, 121, 'ML*ROUPAS'), i(2, 393, 121, 'Parcela 3 de 10'), i(2, 513, 121, 'R$ 50,00'),
  // página 3: continua o cartão 3171 e vem o 0173
  i(3, 435, 776, 'Vencimento: 01/12/2026'),
  i(3, 42, 729, 'Cartão Visa [************3171]'),
  ...cabecalho(3, 687),
  i(3, 42, 648, '01/03'), i(3, 94, 648, 'ML*MOVEIS'), i(3, 393, 648, 'Parcela 9 de 10'), i(3, 514, 648, 'R$ 100,00'),
  i(3, 42, 616, '30/10'), i(3, 94, 616, 'LOJA*CASA'), i(3, 511, 616, 'R$ 90,00'),
  i(3, 40, 268, 'Total'), i(3, 504, 268, 'R$ 240,00'),
  i(3, 42, 222, 'Cartão Visa [************0173]'),
  ...cabecalho(3, 180),
  i(3, 42, 141, '23/11'), i(3, 94, 141, 'PADARIA SOL'), i(3, 512, 141, 'R$ 150,00'),
  // página de oferta de parcelamento: "Total: R$" que não é da fatura
  i(7, 300, 400, 'Total: R$ 7.000,65'),
];

describe('anoDaData', () => {
  const venc = new Date(Date.UTC(2026, 11, 1));
  it('sem parcela: o ano do vencimento, ou o anterior se cair depois dele', () => {
    expect(anoDaData(23, 11, venc, null)).toBe('2026-11-23');
    expect(anoDaData(15, 12, venc, null)).toBe('2025-12-15');
  });
  it('com parcela: perto de N meses antes do vencimento', () => {
    expect(anoDaData(1, 3, venc, 9)).toBe('2026-03-01');
    expect(anoDaData(28, 10, new Date(Date.UTC(2027, 0, 5)), 21)).toBe('2025-10-28');
  });
});

describe('lerMercadoPagoPdf', () => {
  expect(ehMercadoPagoPdf(ITENS)).toBe(true);
  const lido = lerMercadoPagoPdf(ITENS);
  const por = (d: string) => lido.linhas.find((l) => l.descricao === d)!;

  it('vencimento e o total do resumo (não o da oferta)', () => {
    expect(lido.formato).toBe('mercadopago_pdf');
    expect(lido.fatura).toEqual({ vencimento: '2026-12-01', totalCentavos: 34030 });
  });

  it('lê os três blocos, nos dois cartões, sem ilegíveis', () => {
    expect(lido.ilegiveis).toEqual([]);
    expect(lido.linhas).toHaveLength(8);
    expect(lido.conta.finalConta).toBe('3171');
    expect(por('PADARIA SOL').tipoBanco).toBe('Cartão final 0173');
    expect(por('Juros do rotativo').tipoBanco).toBe('Movimentação na fatura');
  });

  it('remonta a descrição quebrada em duas linhas', () => {
    expect(por('Valor parcelado de compra LOJA*CASA')).toBeDefined();
  });

  it('crédito pela descrição (o PDF não traz sinal); compra é saída', () => {
    expect(por('Pagamento da fatura de novembro/2026').valorCentavos).toBe(50000);
    expect(por('Valor parcelado de compra LOJA*CASA').valorCentavos).toBe(9000);
    expect(por('Compra parcelada de LOJA*CASA')).toMatchObject({ valorCentavos: -3000, parcelaNumero: 1, parcelaTotal: 3 });
  });

  it('parcela com o ano da compra original', () => {
    expect(por('ML*MOVEIS')).toMatchObject({ dataLancamento: '2026-03-01', parcelaNumero: 9, parcelaTotal: 10, valorCentavos: -10000 });
    expect(por('ML*ROUPAS').dataLancamento).toBe('2026-09-25');
  });

  it('soma de saídas e de créditos', () => {
    const saidas = -lido.linhas.filter((l) => l.valorCentavos < 0).reduce((s, l) => s + l.valorCentavos, 0);
    const creditos = lido.linhas.filter((l) => l.valorCentavos > 0).reduce((s, l) => s + l.valorCentavos, 0);
    expect(saidas).toBe(3000 + 1030 + 5000 + 10000 + 9000 + 15000);
    expect(creditos).toBe(50000 + 9000);
  });

  it('chaves distintas e iguais numa cópia do mesmo PDF', () => {
    const chaves = atribuirChaves(lido.linhas).map((l) => l.chaveNatural);
    expect(new Set(chaves).size).toBe(8);
    expect(atribuirChaves(lerMercadoPagoPdf([...ITENS].reverse()).linhas).map((l) => l.chaveNatural).sort()).toEqual([...chaves].sort());
  });
});
