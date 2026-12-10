// Pedaços de texto com posição no layout da fatura do cartão Itaú em PDF
// (dados inventados): lançamentos na coluna da esquerda, encargos na direita.

import { ehItauFaturaPdf, lerItauFaturaPdf, normalizarItauFaturaPdf } from './itauFaturaPdf';
import { ehMercadoPagoPdf } from './mercadoPagoPdf';
import { chaveParaParear, formatosParceiros } from './entreFormatos';
import type { ItemPdf } from './pdf';

const i = (pagina: number, x: number, y: number, texto: string): ItemPdf => ({ pagina, x, y, texto });
const linha = (y: number, data: string, nome: string, valor: string) => [i(2, 133, y, data), i(2, 161, y, nome), i(2, 310, y, valor)];

const ITENS: ItemPdf[] = [
  i(1, 96, 611, '4002.XXXX.XXXX.4321'), i(1, 233, 668, 'Vencimento: 06/12/2026'), i(1, 243, 661, 'Emissão: 29/11/2026'),
  i(1, 365, 654, 'Total desta fatura'), i(1, 534, 654, '348,84'),
  i(1, 45, 84, 'RUA DAS FLORES 10'),
  i(2, 133, 719, 'Pagamentos efetuados'), ...linha(699, '08/11', 'Pagamento via conta', '-366,72'),
  i(2, 133, 687, 'Total dos pagamentos'), i(2, 306, 687, '-366,72'),
  i(2, 133, 660, 'Lançamentos: compras e saques'), i(2, 133, 649, 'FULANA'),
  i(2, 133, 639, 'DATA'), i(2, 161, 639, 'ESTABELECIMENTO'),
  ...linha(630, '17/11', 'LOJA SOL', '66,93'), i(2, 161, 620, 'outros CIDADE'),
  ...linha(611, '20/11', 'FARMACIA LUA 01/03', '70,78'),
  i(2, 133, 564, 'Lançamentos: produtos e serviços'),
  ...linha(544, '08/09', 'PARCELA DE REF 03/04', '199,79'), i(2, 161, 535, 'Principal (R$ 156,82) + Juros (R$ 42,97)'),
  i(2, 133, 496, 'Total dos lançamentos atuais'), i(2, 308, 496, '337,50'),
  i(2, 133, 469, 'Compras parceladas - próximas faturas'), ...linha(440, '20/11', 'FARMACIA LUA 02/03', '70,76'),
  // coluna da direita
  i(2, 351, 650, 'Encargos cobrados nesta fatura'),
  i(2, 351, 639, 'Juros do rotativo'), i(2, 490, 639, '17,00 %'), i(2, 535, 639, '3,77'),
  i(2, 351, 618, 'Multa por atraso'), i(2, 494, 618, '2,00 %'), i(2, 536, 618, '7,57'),
  i(2, 351, 608, 'IOF de financiamento'), i(2, 447, 608, '(0,38'), i(2, 534, 608, '0,00'),
  i(2, 351, 596, 'Total de encargos em R$'), i(2, 532, 596, '11,34'),
];

describe('fatura do cartão Itaú em PDF', () => {
  const lido = lerItauFaturaPdf(ITENS);

  it('reconhece, com vencimento, total e só o final do cartão', () => {
    expect(ehItauFaturaPdf(ITENS)).toBe(true);
    expect(ehMercadoPagoPdf(ITENS)).toBe(false);
    expect(lido.formato).toBe('itau_fatura_pdf');
    expect(lido.conta).toEqual({ banco: '0341', finalConta: '4321' });
    expect(lido.fatura).toEqual({ vencimento: '2026-12-06', totalCentavos: 34884 });
    expect(JSON.stringify(lido)).not.toContain('FLORES');
  });

  it('pagamento, compras, parcela, serviços e encargos; as próximas faturas ficam de fora', () => {
    expect(lido.ilegiveis).toEqual([]);
    expect(lido.linhas.map((l) => [l.dataLancamento, l.valorCentavos, l.descricao, l.parcelaNumero ?? null])).toEqual([
      ['2026-11-08', 36672, 'Pagamento via conta', null],
      ['2026-11-17', -6693, 'LOJA SOL', null],
      ['2026-11-20', -7078, 'FARMACIA LUA', 1],
      ['2026-09-08', -19979, 'PARCELA DE REF', 3],
      ['2026-11-29', -377, 'Juros do rotativo', null],
      ['2026-11-29', -757, 'Multa por atraso', null],
    ]);
  });

  it('avisa quando o lido não fecha com os totais da própria fatura', () => {
    const semUma = lerItauFaturaPdf(ITENS.filter((p) => !(p.pagina === 2 && p.y === 630)));
    expect(semUma.ilegiveis[0].motivo).toMatch(/não fecha/);
  });

  it('pareia com a planilha pela data, valor e parcela', () => {
    expect(formatosParceiros('itau_fatura_pdf', '0341')).toEqual(['itau_fatura']);
    expect(formatosParceiros('itau_fatura', '0341')).toEqual(['itau_fatura_pdf']);
    expect(chaveParaParear('2026-11-20', 1)).not.toBe(chaveParaParear('2026-11-20', 2));
  });
});

// Variante do PDF em que o texto sai com espaços soltos no meio das palavras e dos números (dados inventados):
// parcelamento da fatura anterior com crédito, IOF e a primeira parcela (principal + juros).
describe('fatura do cartão Itaú em PDF com espaços soltos no texto', () => {
  const linha = (y: number, data: string, nome: string, valor: string, x = 142) => [i(2, x, y, data), i(2, x + 27, y, nome), i(2, x + 179, y, valor)];
  const ESPACADOS: ItemPdf[] = [
    i(1, 96, 611, '4002 .XXXX.XXXX.4321'), i(1, 233, 668, 'Vencimento: 13/10/20 26'), i(1, 243, 661, 'Emissão: 04/10/2026'),
    i(1, 365, 654, 'Total desta fatura'), i(1, 534, 654, '1.219,8 4'), i(1, 45, 654, 'Titul ar'), i(1, 90, 654, 'FULANA DE TAL'),
    i(2, 142, 714, 'Pa ga me nt os e fet u ad o s'), ...linha(693, '10/09', 'Pagamento via conta', '-86,64'),
    i(2, 142, 681, 'Total dos pagamen tos'), i(2, 318, 681, '-86,64'),
    i(2, 142, 655, 'La nça me nt os : co m pr as e sa qu es'),
    ...linha(623, '14/ 10', 'LOJA ARCO 12/1 2', '37,00'), ...linha(605, '11/1 1', 'CURSO XYZ 11/12', '14 5,85'),
    i(2, 142, 474, 'Lan çamen tos no cartão'), i(2, 318, 474, '182 ,85'),
    i(2, 142, 449, 'La nça me nt os : pr o du to s e serv iç o s'),
    ...linha(428, '10/09', 'IOF REFINA NCIAMENT O DE', '8,63'),
    ...linha(408, '10/09', 'PAR CELA DE REF 01/04', '277 ,88'), i(2, 169, 399, 'Prin cipal (R$ 174 ,47) + Juro s (R$ 103,41)'),
    ...linha(388, '10/09', 'CREDITO PO R PARCELAM ENT', '-833,95'),
    i(2, 361, 712, 'Tot al dos lançam ent os atuais'), i(2, 536, 712, '-364 ,59'),
    i(2, 361, 687, 'Co m pr as pa rce la das - pr ó xi ma s fat u ra s'), i(2, 361, 666, '11/ 11'), i(2, 388, 666, 'CURSO XYZ 12/1 2'), i(2, 540, 666, '14 5,85'),
  ];

  it('reconhece e lê as linhas: pagamento, compras, IOF, parcela e crédito do parcelamento', () => {
    expect(ehItauFaturaPdf(ESPACADOS)).toBe(true);
    const lido = lerItauFaturaPdf(ESPACADOS);
    expect(lido.ilegiveis).toEqual([]);
    expect(lido.conta).toEqual({ banco: '0341', finalConta: '4321' });
    expect(lido.fatura).toEqual({ vencimento: '2026-10-13', totalCentavos: 121984 });
    expect(lido.linhas.map((l) => [l.dataLancamento, l.valorCentavos, l.descricao, l.parcelaNumero ?? null, l.parcelaTotal ?? null])).toEqual([
      ['2026-09-10', 8664, 'Pagamento via conta', null, null],
      ['2025-10-14', -3700, 'LOJA ARCO', 12, 12],
      ['2025-11-11', -14585, 'CURSO XYZ', 11, 12],
      ['2026-09-10', -863, 'IOF REFINANCIAMENTO DE', null, null],
      ['2026-09-10', -27788, 'PARCELA DE REF', 1, 4],
      ['2026-09-10', 83395, 'CREDITO POR PARCELAMENT', null, null],
    ]);
  });

  it('as próximas faturas continuam de fora', () => {
    expect(lerItauFaturaPdf(ESPACADOS).linhas.some((l) => l.descricao === 'CURSO XYZ' && l.parcelaNumero === 12 && l.dataLancamento > '2026-01-01')).toBe(false);
  });

  it('um PDF sem espaços soltos passa pela normalização sem mudar', () => {
    expect(normalizarItauFaturaPdf(ITENS)).toBe(ITENS);
  });
});
