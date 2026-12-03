// Pedaços de texto com posição no layout da fatura do cartão Nubank em PDF
// (dados inventados).

import { chaveParaParear, formatosParceiros } from './entreFormatos';
import { ehItauFaturaPdf } from './itauFaturaPdf';
import { ehMercadoPagoPdf } from './mercadoPagoPdf';
import { ehNubankFaturaPdf, lerNubankFaturaPdf } from './nubankFaturaPdf';
import type { ItemPdf } from './pdf';
import { FORMATOS_FATURA } from './tipos';

const i = (pagina: number, x: number, y: number, texto: string): ItemPdf => ({ pagina, x, y, texto });
const topo = (p: number) => [i(p, 327, 795, 'FULANA DE TAL'), i(p, 327, 782, 'FATURA 09 JAN 2027'), i(p, 440, 782, 'EMISSÃO E ENVIO 01 JAN 2027')];
const compra = (p: number, y: number, data: string, titulo: string, valor: string, cartao = '•••• 4321') => [
  i(p, 123, y + 1, data), i(p, 172, y, cartao), i(p, 214, y, titulo), i(p, 500, y, valor),
];

const ITENS: ItemPdf[] = [
  i(1, 138, 438, 'Data de vencimento: 09 JAN 2027'),
  ...topo(2),
  i(2, 50, 732, 'RESUMO DA FATURA ATUAL'),
  i(2, 140, 703, 'Fatura anterior'), i(2, 488, 703, 'R$ 1.000,00'),
  i(2, 140, 687, 'Pagamento recebido'), i(2, 482, 687, '−R$ 1.000,00'),
  i(2, 140, 628, 'Total a pagar'), i(2, 459, 628, 'R$ 245,10'),
  i(2, 140, 400, 'Fechamento da próxima fatura'), i(2, 484, 400, '01 FEV 2027'),
  i(2, 50, 120, 'Nu Pagamentos S.A.'),
  ...topo(3),
  i(3, 50, 732, 'TRANSAÇÕES'), i(3, 130, 734, 'DE 01 DEZ A 01 JAN'),
  i(3, 119, 666, 'FULANA DE TAL'), i(3, 492, 666, 'R$ 245,10'),
  ...compra(3, 639, '01 DEZ', 'Loja Sol - Parcela 3/6', 'R$ 130,00'),
  ...compra(3, 617, '30 DEZ', 'Padaria Lua', 'R$ 12,50', '•••• 8765'),
  i(3, 123, 595, '30 DEZ'), i(3, 185, 595, 'Cartão Exemplo'), i(3, 502, 595, 'R$ 19,00'),
  ...compra(3, 573, '31 DEZ', 'Farmacia Mar', 'R$ 90,00'),
  i(3, 123, 551, '01 JAN'), i(3, 185, 550, 'Estorno de "Padaria Lua"'), i(3, 497, 550, '−R$ 6,40'),
  i(3, 201, 535, 'Estorno referente a compra em Padaria Lua, de valor R$ 6,40,'),
  i(3, 119, 304, 'Pagamentos'), i(3, 488, 304, '-R$ 1.000,00'),
  i(3, 123, 278, '08 DEZ'), i(3, 185, 277, 'Pagamento em 08 DEZ'), i(3, 487, 277, '−R$ 1.000,00'),
];

describe('fatura do cartão Nubank em PDF', () => {
  const lido = lerNubankFaturaPdf(ITENS);

  it('reconhece, com vencimento e total; vários cartões, sem final de conta', () => {
    expect(ehNubankFaturaPdf(ITENS)).toBe(true);
    expect(ehMercadoPagoPdf(ITENS)).toBe(false);
    expect(ehItauFaturaPdf(ITENS)).toBe(false);
    expect(lido.formato).toBe('nubank_cartao_pdf');
    expect(FORMATOS_FATURA).toContain(lido.formato);
    expect(lido.conta).toEqual({ banco: '0260', finalConta: null });
    expect(lido.fatura).toEqual({ vencimento: '2027-01-09', totalCentavos: 24510 });
    expect(lido.titular).toBe('FULANA DE TAL');
  });

  it('compras, parcela, lançamento sem cartão, estorno e pagamento; o ano vira em janeiro', () => {
    expect(lido.ilegiveis).toEqual([]);
    expect(lido.linhas.map((l) => [l.dataLancamento, l.valorCentavos, l.descricao, l.parcelaNumero ?? null, l.parcelaTotal ?? null])).toEqual([
      ['2026-12-01', -13000, 'Loja Sol', 3, 6],
      ['2026-12-30', -1250, 'Padaria Lua', null, null],
      ['2026-12-30', -1900, 'Cartão Exemplo', null, null],
      ['2026-12-31', -9000, 'Farmacia Mar', null, null],
      ['2027-01-01', 640, 'Estorno de "Padaria Lua"', null, null],
      ['2026-12-08', 100000, 'Pagamento em 08 DEZ', null, null],
    ]);
  });

  it('avisa quando o lido não fecha com o total da própria fatura', () => {
    const semUma = lerNubankFaturaPdf(ITENS.filter((p) => !(p.pagina === 3 && p.y === 574)));
    expect(semUma.ilegiveis.slice(-1)[0].motivo).toMatch(/não fecha/);
  });

  it('pareia com o CSV pela data, valor e parcela', () => {
    expect(formatosParceiros('nubank_cartao_pdf', '0260')).toEqual(['nubank_cartao_csv']);
    expect(formatosParceiros('nubank_cartao_csv', '0260')).toEqual(['nubank_cartao_pdf']);
    expect(formatosParceiros('nubank_csv', '0260')).toEqual([]);
    expect(chaveParaParear('2026-12-01', 3)).not.toBe(chaveParaParear('2026-12-01', 4));
  });
});
