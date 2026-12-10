// Fatura sintética no layout do BTG (dados inventados): título com o mês,
// vencimento sem ano, resumo com total e blocos com cabeçalhos próprios —
// inclusive o de créditos, que não tem "Tipo de compra".

import * as XLSX from 'xlsx';
import { lerExtrato, lerExtratoArquivo } from './index';
import { abrirPlanilhaCifrada } from './planilhaCifrada';
import { cifrarAgile, cifrarStandard } from './planilhaCifradaSintetica';

type Linha = (string | number | Date | null)[];
const d = (iso: string) => new Date(`${iso}T00:00:00`);

function faturaBtg(formato: 'xlsx' | 'ods'): Buffer {
  const aoa: Linha[] = [
    ['Fatura Cartão de Crédito', null, null, null, null, 'Outubro/2026'],
    ['Fatura Atual', null, null, null, 'Resumo'],
    ['Período de Compras', null, '29/08 até 28/09', null, 'Lançamentos Nacionais', null, 300.5],
    ['Vencimento', null, '05/10', null, 'Lançamentos internacionais', null, 0],
    [null, null, null, null, 'Total da Fatura', null, 1486.82],
    ['Total de créditos recebidos', null, null, -1000],
    ['Data', 'Descrição', null, 'Valor', 'Código de autorização', 'Final Cartão'],
    [d('2026-09-05'), 'Credito Por Parcelamento', null, -1000, '361538', '4321'],
    ['Pagamentos feitos pelo cliente', null, null, -200],
    ['Data', 'Descrição', null, 'Valor'],
    [d('2026-09-05'), 'Pagamento de fatura', null, -200],
    ['Total de compras e despesas', null, null, 300.5],
    ['Data', 'Descrição', null, 'Valor', 'Tipo de compra', 'Código de autorização', 'Final Cartão'],
    [d('2026-05-25'), 'LOJA*MOVEIS  CASA (5/6)', null, 129, 'Parcela sem juros', 'AB12CD', '4321'],
    [d('2026-08-06'), 'FARMACIA SOL (2/4)', null, 79.97, 'Parcela sem juros', 'ZZ99XX', '4321'],
    [d('2026-09-20'), 'PADARIA SOL', null, 18.5, 'Compra à vista', 'K1L2M3', '4321'],
    [d('2026-09-21'), 'IOF COMPRA INTERNACIONAL', null, 3.03, 'Compra à vista', 'Q9W8E7', '9999'],
  ];
  const livro = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(livro, XLSX.utils.aoa_to_sheet(aoa, { cellDates: true }), 'Titular');
  return XLSX.write(livro, { type: 'buffer', bookType: formato });
}

describe.each(['xlsx', 'ods'] as const)('lerExtrato: fatura do cartão BTG (.%s)', (formato) => {
  const lido = lerExtrato(faturaBtg(formato));

  it('reconhece a fatura, monta o vencimento com o ano do título e lê o total', () => {
    expect(lido.formato).toBe('btg_fatura');
    expect(lido.fatura).toEqual({ vencimento: '2026-10-05', totalCentavos: 148682 });
    expect(lido.conta).toEqual({ banco: '208', finalConta: '4321' });
  });

  it('lê os três blocos, cada um com as suas colunas', () => {
    expect(lido.linhas).toHaveLength(6);
    expect(lido.ilegiveis).toHaveLength(0);
    const credito = lido.linhas.find((l) => l.descricao === 'Credito Por Parcelamento')!;
    expect(credito).toMatchObject({ valorCentavos: 100000, fitid: '361538:0:c', tipoBanco: null });
    expect(lido.linhas.find((l) => l.descricao === 'Pagamento de fatura')).toMatchObject({ valorCentavos: 20000, fitid: null });
  });

  it('parcela: data original, número tirado da descrição e código no fitid', () => {
    expect(lido.linhas.find((l) => l.descricao === 'LOJA*MOVEIS CASA')).toMatchObject({
      dataLancamento: '2026-05-25',
      valorCentavos: -12900,
      parcelaNumero: 5,
      parcelaTotal: 6,
      tipoBanco: 'Parcela sem juros',
      fitid: 'AB12CD:5:d',
    });
  });

  it('a mesma compra na fatura seguinte tem outro fitid e outra chave', () => {
    const atual = lido.linhas.find((l) => l.parcelaNumero === 5)!;
    expect(atual.chaveNatural).toContain('|p5/6');
    expect(atual.fitid).not.toBe('AB12CD:6:d');
  });

  it('compra à vista sem parcela', () => {
    expect(lido.linhas.find((l) => l.descricao === 'PADARIA SOL')).toMatchObject({ parcelaNumero: null, fitid: 'K1L2M3:0:d', valorCentavos: -1850 });
  });
});

describe('fatura com senha', () => {
  it('explica que o arquivo tem senha e como resolver', () => {
    // .xlsx criptografado é um contêiner OLE com EncryptionInfo; o SheetJS
    // recusa com "password-protected". Simulamos com um OLE que não é .xls.
    const { CFB } = require('xlsx');
    const cfb = CFB.utils.cfb_new();
    CFB.utils.cfb_add(cfb, '/EncryptionInfo', Buffer.from([4, 0, 4, 0]));
    CFB.utils.cfb_add(cfb, '/EncryptedPackage', Buffer.alloc(64));
    const bytes = Buffer.from(CFB.write(cfb, { type: 'buffer' }));
    expect(() => lerExtrato(bytes)).toThrow(/protegido por senha/);
  });
});

describe.each([
  ['Agile (a do BTG)', (b: Buffer, s: string) => cifrarAgile(b, s, 1000)],
  ['Standard', cifrarStandard],
] as const)('fatura com senha, formato %s, na importação', (_nome, cifrar) => {
  const cifrada = cifrar(faturaBtg('xlsx'), 'Senha!123');

  it('sem senha, pede a senha com o mesmo código do PDF', async () => {
    await expect(lerExtratoArquivo(cifrada)).rejects.toMatchObject({ codigo: 'pdf_com_senha', message: expect.stringContaining('arquivo está protegido') });
  });

  it('com a senha errada, diz que não abriu', async () => {
    await expect(lerExtratoArquivo(cifrada, { senha: 'outra' })).rejects.toMatchObject({ codigo: 'senha_incorreta' });
  });

  it('com a senha certa, lê a fatura como a sem senha', async () => {
    const lido = await lerExtratoArquivo(cifrada, { senha: 'Senha!123' });
    expect(lido.formato).toBe('btg_fatura');
    expect(lido.fatura).toEqual({ vencimento: '2026-10-05', totalCentavos: 148682 });
    expect(lido.linhas).toHaveLength(lerExtrato(faturaBtg('xlsx')).linhas.length);
  });
});

it('planilha protegida maior que um segmento (4 KB) abre inteira', () => {
  const grande = Buffer.from(Array.from({ length: 10000 }, (_, i) => i % 251));
  expect(abrirPlanilhaCifrada(cifrarAgile(grande, 'x', 10), 'x').equals(grande)).toBe(true);
  expect(abrirPlanilhaCifrada(cifrarStandard(grande, 'x'), 'x').equals(grande)).toBe(true);
});
