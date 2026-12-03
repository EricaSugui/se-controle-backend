// Pedaços de texto com posição no layout do extrato de conta do Mercado Pago
// (dados inventados). A extração do PDF em si (pdf.ts) é conferida contra
// arquivos reais, fora do Jest (a pdf.js é ESM).

import { ehMercadoPagoContaPdf, lerMercadoPagoContaPdf } from './mercadoPagoContaPdf';
import { ehMercadoPagoPdf } from './mercadoPagoPdf';
import { atribuirChaves, chaveMemoria } from './normalizar';
import type { ItemPdf } from './pdf';

const i = (pagina: number, x: number, y: number, texto: string): ItemPdf => ({ pagina, x, y, texto });

const topo = [
  i(1, 329, 594, 'EXTRATO DE CONTA'),
  i(1, 224, 575, 'CPF/CNPJ:'), i(1, 263, 575, '00000000000'), i(1, 312, 575, 'Agência:'), i(1, 343, 575, '1'), i(1, 349, 575, 'Conta:'), i(1, 373, 575, '12345678901'),
  i(1, 292, 566, 'Periodo:'), i(1, 322, 566, 'De 01-10-2026 al 31-10-2026'),
  i(1, 178, 525, 'Entradas:'), i(1, 212, 525, 'R$ 1.200,01'),
  i(1, 44, 519, 'Saldo inicial:'), i(1, 88, 519, 'R$ 20,00'),
  i(1, 336, 518, 'Saldo final:'), i(1, 374, 518, 'R$ 70,01'),
  i(1, 178, 512, 'Saidas:'), i(1, 204, 512, 'R$ -1.150,00'),
  i(1, 175, 468, 'DETALHE DOS MOVIMENTOS'),
];
const cabecalho = [i(1, 41, 443, 'Data'), i(1, 89, 443, 'Descrição'), i(1, 197, 443, 'ID da operação'), i(1, 312, 443, 'Valor'), i(1, 384, 443, 'Saldo')];
const rodape = (p: number) => [i(p, 32, 72, 'Data de geração: 03-12-2026'), i(p, 32, 57, 'Você tem alguma dúvida?'), i(p, 398, 14, `${p}/2`)];

const ITENS: ItemPdf[] = [
  ...topo,
  ...cabecalho,
  // descrição numa linha só
  i(1, 41, 413, '01-10-2026'), i(1, 89, 413, 'Rendimentos'), i(1, 197, 413, '1750000000001'), i(1, 308, 413, 'R$ 0,01'), i(1, 376, 413, 'R$ 20,01'),
  // descrição quebrada, acima e abaixo da linha da data
  i(1, 89, 387, 'Pix recebido MARIA DA'),
  i(1, 41, 380, '01-10-2026'), i(1, 197, 380, '181000000002'), i(1, 297, 380, 'R$ 1.200,00'), i(1, 366, 380, 'R$ 1.220,01'),
  i(1, 89, 375, 'SILVA SOUZA'),
  i(1, 89, 351, 'Pagamento de fatura Cartão'),
  i(1, 41, 345, '02-10-2026'), i(1, 197, 345, '181000000003'), i(1, 299, 345, 'R$ -1.100,00'), i(1, 376, 345, 'R$ 120,01'),
  i(1, 89, 339, 'de crédito'),
  ...rodape(1),
  // segunda página: a tabela continua sem repetir o cabeçalho
  i(2, 41, 700, '15-10-2026'), i(2, 89, 700, 'Pix enviado JOAO PEREIRA'), i(2, 197, 700, '181000000004'), i(2, 302, 700, 'R$ -50,00'), i(2, 376, 700, 'R$ 70,01'),
  ...rodape(2),
];

describe('extrato de conta do Mercado Pago em PDF', () => {
  const lido = lerMercadoPagoContaPdf(ITENS);
  const por = (fitid: string) => lido.linhas.find((l) => l.fitid?.startsWith(fitid))!;

  it('reconhece o extrato e não o confunde com a fatura', () => {
    expect(ehMercadoPagoContaPdf(ITENS)).toBe(true);
    expect(ehMercadoPagoPdf(ITENS)).toBe(false);
    expect(ehMercadoPagoContaPdf([i(1, 441, 776, 'Vencimento: 01/12/2026')])).toBe(false);
  });

  it('período e só o final da conta (CPF e número completo ficam de fora)', () => {
    expect(lido.formato).toBe('mp_conta_pdf');
    expect(lido.periodo).toEqual({ inicio: '2026-10-01', fim: '2026-10-31' });
    expect(lido.conta).toEqual({ banco: '323', finalConta: '8901' });
    expect(JSON.stringify(lido)).not.toContain('00000000000');
    expect(JSON.stringify(lido)).not.toContain('12345678901');
  });

  it('lê as duas páginas, com sinal, e sem o rodapé', () => {
    expect(lido.ilegiveis).toEqual([]);
    expect(lido.linhas.map((l) => [l.dataLancamento, l.valorCentavos, l.descricao])).toEqual([
      ['2026-10-01', 1, 'Rendimentos'],
      ['2026-10-01', 120000, 'Pix recebido MARIA DA SILVA SOUZA'],
      ['2026-10-02', -110000, 'Pagamento de fatura Cartão de crédito'],
      ['2026-10-15', -5000, 'Pix enviado JOAO PEREIRA'],
    ]);
  });

  it('o ID da operação, com o valor, identifica a linha', () => {
    expect(por('181000000004').fitid).toBe('181000000004:-5000');
  });

  it('separa o tipo e o favorecido; a memória não junta Pix de pessoas diferentes', () => {
    expect(por('181000000002')).toMatchObject({ acao: 'Pix recebido', contraparte: 'MARIA DA SILVA SOUZA' });
    expect(por('181000000003')).toMatchObject({ acao: 'Pagamento de fatura', contraparte: null });
    expect(por('1750000000001')).toMatchObject({ acao: null, contraparte: null });
    expect(chaveMemoria({ descricao: 'Pix enviado JOAO PEREIRA', acao: 'Pix enviado', contraparte: 'JOAO PEREIRA' }, '323')).toBe('PIX ENVIADO JOAO PEREIRA');
  });

  it('avisa quando o que foi lido não fecha com as entradas e saídas do extrato', () => {
    const semUma = lerMercadoPagoContaPdf(ITENS.filter((p) => !(p.pagina === 2 && p.y === 700)));
    expect(semUma.ilegiveis).toHaveLength(1);
    expect(semUma.ilegiveis[0].motivo).toMatch(/não fecha/);
  });

  it('linha sem valor vira ilegível, sem derrubar as outras', () => {
    const quebrado = lerMercadoPagoContaPdf(ITENS.filter((p) => !(p.pagina === 1 && p.y === 413 && p.texto.startsWith('R$'))));
    expect(quebrado.linhas).toHaveLength(3);
    expect(quebrado.ilegiveis.some((l) => /valor/.test(l.motivo))).toBe(true);
  });

  it('as chaves naturais são únicas', () => {
    const chaves = atribuirChaves(lido.linhas).map((l) => l.chaveNatural);
    expect(new Set(chaves).size).toBe(chaves.length);
  });
});
