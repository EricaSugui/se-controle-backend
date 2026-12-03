// Pedaços de texto com posição no layout do extrato de conta do Itaú em PDF
// (dados inventados).

import { ehItauPdf, lerItauPdf } from './itauPdf';
import { parearEntreFormatos } from './entreFormatos';
import { ehPagamentoDeFatura } from './revisao';
import type { ItemPdf } from './pdf';

const i = (pagina: number, x: number, y: number, texto: string): ItemPdf => ({ pagina, x, y, texto });
const cabecalho = (p: number, y: number) => [i(p, 40, y, 'Data'), i(p, 100, y, 'Lançamentos'), i(p, 256, y, 'Descrição'), i(p, 416, y, 'Valor (R$)'), i(p, 500, y, 'Saldo (R$)')];

const ITENS: ItemPdf[] = [
  i(1, 418, 795, 'FULANA DE TAL'), i(1, 340, 780, 'CPF: 000.000.000-00'), i(1, 429, 780, 'agência: 1234'), i(1, 491, 780, 'conta: 98765-4'),
  i(1, 40, 537, 'Extrato conta corrente'),
  i(1, 40, 513, 'Período de visualização: 03/11/2026 até 03/12/2026'),
  i(1, 40, 453, 'Lançamentos futuros'), i(1, 40, 423, 'Saídas futuras'), ...cabecalho(1, 390),
  i(1, 40, 363, '07/12/2026'), i(1, 436, 363, '-16,00'), i(1, 100, 362, 'MENSALIDADE'), i(1, 256, 362, 'PLANO FUTURO'),
  i(1, 40, 290, 'Lançamentos'), ...cabecalho(1, 256),
  // descrição quebrada em três linhas, abaixo da data
  i(1, 40, 228, '02/12/2026'), i(1, 435, 228, '-1.413,32'), i(1, 100, 227, 'PAGAMENTO DE PIX QR'), i(1, 256, 227, 'LOJA SOL INSTITUICAO DE'),
  i(1, 100, 212, 'CODE'), i(1, 256, 212, 'PAGAMENTO'), i(1, 256, 197, 'LTDA'),
  // linha só de saldo
  i(1, 40, 180, '01/12/2026'), i(1, 511, 179, '1.032,28'),
  i(1, 40, 150, '01/12/2026'), i(1, 100, 149, 'RENDIMENTOS'), i(1, 256, 149, 'REND PAGO APLIC AUT'), i(1, 447, 149, '0,01'), i(1, 256, 133, 'MAIS'),
  ...cabecalho(2, 783),
  i(2, 40, 756, '08/11/2026'), i(2, 435, 756, '-366,72'), i(2, 100, 755, 'PAGAMENTO DE FATURA'), i(2, 256, 755, 'FATURA PAGA CARTAO X'),
  i(2, 40, 556, 'Posição consolidada'), i(2, 40, 494, 'saldo disponível'), i(2, 505, 494, 'R$ -40,39'),
];

describe('extrato de conta do Itaú em PDF', () => {
  const lido = lerItauPdf(ITENS);

  it('reconhece e traz período e só o final da conta', () => {
    expect(ehItauPdf(ITENS)).toBe(true);
    expect(lido.formato).toBe('itau_pdf');
    expect(lido.periodo).toEqual({ inicio: '2026-11-03', fim: '2026-12-03' });
    expect(lido.conta).toEqual({ banco: '0341', finalConta: '7654' });
    expect(JSON.stringify(lido)).not.toContain('000.000.000-00');
  });

  it('lê os lançamentos; futuros, saldos e posição consolidada ficam de fora', () => {
    expect(lido.ilegiveis).toEqual([]);
    expect(lido.totalSaldos).toBe(1);
    expect(lido.linhas.map((l) => [l.dataLancamento, l.valorCentavos, l.acao, l.descricao])).toEqual([
      ['2026-12-02', -141332, 'Pagamento de pix qr code', 'LOJA SOL INSTITUICAO DE PAGAMENTO LTDA'],
      ['2026-12-01', 1, 'Rendimentos', 'REND PAGO APLIC AUT MAIS'],
      ['2026-11-08', -36672, 'Pagamento de fatura', 'FATURA PAGA CARTAO X'],
    ]);
    expect(lido.linhas[0].contraparte).toBe(lido.linhas[0].descricao);
    expect(ehPagamentoDeFatura(lido.linhas[2])).toBe(true);
  });
});

describe('parearEntreFormatos', () => {
  const c = (id: number, texto: string, centavos = -3500) => ({ id, data: '2026-11-25', centavos, texto });
  const l = (indice: number, texto: string, centavos = -3500) => ({ indice, data: '2026-11-25', centavos, texto });

  it('mesmo dia e valor: o nome decide quem é quem, em qualquer ordem', () => {
    const pares = parearEntreFormatos([l(0, 'MARIA SOUZA'), l(1, 'JOAO PEREIRA')], [c(10, 'PIX TRANSF JOAO PE25/11'), c(11, 'PIX TRANSF MARIA S25/11')]);
    expect([pares.get(0), pares.get(1)]).toEqual([11, 10]);
  });

  it('um só candidato: fica com a linha do nome parecido, e a outra é nova', () => {
    const pares = parearEntreFormatos([l(0, 'MARIA SOUZA'), l(1, 'JOAO PEREIRA')], [c(10, 'Joao Pereira')]);
    expect(pares.get(1)).toBe(10);
    expect(pares.has(0)).toBe(false);
  });

  it('sem nome em comum, data e valor bastam; valor ou data diferentes não pareiam', () => {
    expect(parearEntreFormatos([l(0, 'ABC')], [c(10, 'XYZ')]).get(0)).toBe(10);
    expect(parearEntreFormatos([l(0, 'ABC', -100)], [c(10, 'ABC')]).size).toBe(0);
  });
});
