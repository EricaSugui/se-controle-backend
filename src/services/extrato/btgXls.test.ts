// Fixture sintética no layout do relatório do BTG (dados inventados):
// cabeçalho pessoal, títulos repetidos na segunda página, "Saldo Diário" no
// meio e rodapé. Colunas nas mesmas posições do arquivo real (B, C, D, G, K).

import * as XLSX from 'xlsx';
import { lerExtrato, FormatoNaoReconhecido } from './index';
import { limparNomeArquivo } from './normalizar';

type Linha = (string | number | null)[];

// B=1 C=2 D=3 G=6 H=7 J=9 K=10
function linha(celulas: Record<number, string | number>): Linha {
  const l: Linha = new Array(15).fill(null);
  for (const [coluna, valor] of Object.entries(celulas)) l[Number(coluna)] = valor;
  return l;
}

const cabecalho = (): Linha[] => [
  linha({ 1: 'Extrato de conta corrente' }),
  linha({ 1: 'Cliente:', 2: 'FULANA DE TAL' }),
  linha({ 1: 'CPF:', 2: '000.000.000-00' }),
  linha({ 1: 'Agência:', 2: '20' }),
  linha({ 1: 'Conta:', 2: '123456-7' }),
  linha({ 1: 'Período do ', 2: '01/08/2026 a 15/09/2026' }),
  linha({ 1: 'Lançamentos', 7: 'Saldo atual:', 9: -10.5 }),
  linha({ 1: 'Data e hora', 2: 'Categoria', 3: 'Transação', 6: 'Descrição', 10: 'Valor' }),
];

function planilhaBtg(): Buffer {
  const linhas: Linha[] = [
    ...cabecalho(),
    linha({ 1: '05/08/2026 09:12', 2: 'Transferência', 3: 'Pix recebido', 6: 'Fulana de Tal', 10: 500 }),
    linha({ 1: '05/08/2026 18:40', 2: 'Contas', 3: 'Pagamento de fatura do cartão', 6: 'Fatura do cartão', 10: -320.45 }),
    linha({ 1: '05/08/2026 23:59', 6: 'Saldo Diário', 10: 179.55 }),
    linha({ 1: '10/08/2026 00:00', 2: 'Impostos e Tributos', 3: 'IOF limite da conta', 6: 'BTG Pactual', 10: -0.29 }),
    linha({ 1: '10/08/2026 00:00', 2: 'Crédito e Financiamento', 3: 'Juros - limite da conta', 6: 'BTG Pactual', 10: -1.37 }),
    linha({ 1: '10/08/2026 23:59', 6: 'Saldo Diário', 10: 177.89 }),
    ...cabecalho(),
    linha({ 1: '12/09/2026 14:03', 2: 'Transferência', 3: 'Pix enviado', 6: 'Padaria Sol', 10: -12 }),
    linha({ 1: '12/09/2026 14:03', 2: 'Transferência', 3: 'Pix enviado', 6: 'Padaria Sol', 10: -12 }),
    linha({ 1: '12/09/2026 15:00', 2: 'Transferência', 3: 'Pix enviado', 6: 'Padaria Sol', 10: 'abc' }),
    linha({ 1: '12/09/2026 23:59', 6: 'Saldo Diário', 10: 153.89 }),
    linha({ 5: 'Ouvidoria: 0000-000-0000 ou contato@exemplo.com' }),
    linha({ 5: '©Banco Exemplo S.A - CNPJ 00.000.000/0000-00' }),
  ];
  const livro = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(livro, XLSX.utils.aoa_to_sheet(linhas), 'Extrato');
  return XLSX.write(livro, { type: 'buffer', bookType: 'xls' });
}

describe('lerExtrato: Excel do BTG', () => {
  const arquivo = planilhaBtg();
  const lido = lerExtrato(arquivo);

  it('reconhece o .xls binário, o período e a conta (só o final)', () => {
    expect(arquivo.subarray(0, 4).toString('hex')).toBe('d0cf11e0');
    expect(lido.formato).toBe('btg_xls');
    expect(lido.periodo).toEqual({ inicio: '2026-08-01', fim: '2026-09-15' });
    expect(lido.conta).toEqual({ banco: '208', finalConta: '4567' });
  });

  it('ignora cabeçalho repetido, saldos diários e rodapé', () => {
    expect(lido.totalSaldos).toBe(3);
    expect(lido.linhas).toHaveLength(6);
    const tudo = JSON.stringify(lido);
    expect(tudo).not.toContain('FULANA DE TAL');
    expect(tudo).not.toContain('000.000.000-00');
    expect(tudo).not.toContain('Ouvidoria');
  });

  it('lê hora, transação, favorecido, categoria e valor em centavos', () => {
    expect(lido.linhas[1]).toMatchObject({
      dataLancamento: '2026-08-05',
      horaLancamento: '18:40',
      valorCentavos: -32045,
      descricao: 'Pagamento de fatura do cartão Fatura do cartão',
      acao: 'Pagamento de fatura do cartão',
      contraparte: 'Fatura do cartão',
      tipoBanco: 'Contas',
      fitid: null,
      dataOriginal: null,
    });
  });

  it('arredonda o resíduo de ponto flutuante', () => {
    expect(lido.linhas[2].valorCentavos).toBe(-29);
  });

  it('usa a hora na chave e o ordinal para linhas idênticas', () => {
    const [iof, juros] = [lido.linhas[2], lido.linhas[3]];
    expect(iof.chaveNatural.startsWith('2026-08-10 00:00|')).toBe(true);
    expect(iof.chaveNatural).not.toBe(juros.chaveNatural);
    const pix = lido.linhas.filter((l) => l.contraparte === 'Padaria Sol');
    expect(pix.map((l) => l.ordinal)).toEqual([1, 2]);
  });

  it('manda para ilegíveis a linha com valor inválido', () => {
    expect(lido.ilegiveis).toHaveLength(1);
    expect(lido.ilegiveis[0].motivo).toBe('Sem valor legível');
  });

  it('recusa .xls que não tem a tabela do extrato', () => {
    const livro = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(livro, XLSX.utils.aoa_to_sheet([['Nome', 'Idade'], ['A', 1]]), 'Planilha');
    expect(() => lerExtrato(XLSX.write(livro, { type: 'buffer', bookType: 'xls' }))).toThrow(FormatoNaoReconhecido);
  });
});

describe('limparNomeArquivo', () => {
  it('remove o CPF do nome, com ou sem pontuação', () => {
    expect(limparNomeArquivo('Extrato_2026-08-01_a_2026-11-27_00000000000.xls')).toBe('Extrato_2026-08-01_a_2026-11-27_….xls');
    expect(limparNomeArquivo('extrato 000.000.000-00.xls')).toBe('extrato ….xls');
  });

  it('mantém datas e nomes comuns', () => {
    expect(limparNomeArquivo('extrato-2026-08-01.ofx')).toBe('extrato-2026-08-01.ofx');
    expect(limparNomeArquivo('8e545693-19b0-3b88.ofx')).toBe('8e545693-19b0-3b88.ofx');
  });
});
