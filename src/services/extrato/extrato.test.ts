// Fixtures sintéticas no formato do Itaú. Os dados são inventados; nunca
// derivar fixtures de extratos reais.

import { lerExtrato, FormatoNaoReconhecido } from './index';
import { extrairDataOriginal, normalizarDescricao, valorEmCentavos, decodificar } from './normalizar';

const OFX_ITAU = `OFXHEADER:100
DATA:OFXSGML
VERSION:102
SECURITY:NONE
ENCODING:USASCII
CHARSET:1252
COMPRESSION:NONE
OLDFILEUID:NONE
NEWFILEUID:NONE

<OFX>
<BANKMSGSRSV1>
<STMTTRNRS>
<STMTRS>
<CURDEF>BRL
<BANKACCTFROM>
<BANKID>0341
<ACCTID>99990001234
<ACCTTYPE>CHECKING
</BANKACCTFROM>
<BANKTRANLIST>
<DTSTART>20260801100000[-03:EST]
<DTEND>20260815100000[-03:EST]

<STMTTRN>
<TRNTYPE>CREDIT
<DTPOSTED>20260815100000[-03:EST]
<TRNAMT>1500.00
<FITID>2026-08-15-001
<CHECKNUM>2026-08-15-001
<MEMO>SALDO TOTAL DISPONÍVEL DI
</STMTTRN>

<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20260813100000[-03:EST]
<TRNAMT>-42.50
<FITID>aaaaaaaa-0000-4000-8000-000000000001
<CHECKNUM>aaaaaaaa-0000-4000-8000-000000000001
<MEMO>PIX QRS PADARIA SOL12 08
</STMTTRN>

<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20260810100000[-03:EST]
<TRNAMT>-88.10
<FITID>aaaaaaaa-0000-4000-8000-000000000002
<CHECKNUM>aaaaaaaa-0000-4000-8000-000000000002
<MEMO>INT  AGUA CIDADE 1234567
</STMTTRN>

<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20260805100000[-03:EST]
<TRNAMT>-7.00
<FITID>aaaaaaaa-0000-4000-8000-000000000003
<CHECKNUM>aaaaaaaa-0000-4000-8000-000000000003
<MEMO>CAFE ESQUINA
</STMTTRN>

<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20260805100000[-03:EST]
<TRNAMT>-7.00
<FITID>aaaaaaaa-0000-4000-8000-000000000004
<CHECKNUM>aaaaaaaa-0000-4000-8000-000000000004
<MEMO>CAFE ESQUINA
</STMTTRN>

<STMTTRN>
<TRNTYPE>CREDIT
<DTPOSTED>20260801100000[-03:EST]
<TRNAMT>3000.00
<FITID>aaaaaaaa-0000-4000-8000-000000000005
<CHECKNUM>aaaaaaaa-0000-4000-8000-000000000005
<MEMO>PAGTO SALARIO
</STMTTRN>

<STMTTRN>
<TRNTYPE>CREDIT
<DTPOSTED>20260731100000[-03:EST]
<TRNAMT>200.00
<FITID>2026-07-31-001
<CHECKNUM>2026-07-31-001
<MEMO>SALDO ANTERIOR
</STMTTRN>

</BANKTRANLIST>
<LEDGERBAL>
<BALAMT>1500.00
<DTASOF>20260815100000[-03:EST]
</LEDGERBAL>
</STMTRS>
</STMTTRNRS>
</BANKMSGSRSV1>
</OFX>
`;

const TXT_ITAU = `CLIENTE;FULANA DE TAL
DOCUMENTO;00000000000000
AGÊNCIA;9999
CONTA;0001234-5
PERÍODO;2026-08-01;2026-08-15
EMISSÃO;2026-08-16T10:00:00-03:00

[LANÇAMENTOS RECENTES]
DATA;AÇÃO;IMPACTO;DESCRIÇÃO;TIPO;VALOR ASSINADO;SALDO
2026-08-15;;;SALDO TOTAL DISPONÍVEL DIA;;1.500,00;1.500,00
2026-08-13;Pagamento de Pix QR Code;PADARIA SOL LTDA;PIX QRS PADARIA SOL12/08;PIX;-42,50;
2026-08-10;Pagamento de boleto;AGUA CIDADE SOC ABAST;INT /AGUA CIDADE 1234567;CONTA_CORRENTE;-88,10;
2026-08-05;Compra débito;Cafe Esquina;CAFE ESQUINA;COMPRA_NACIONAL;-7,00;
2026-08-05;Compra débito;Cafe Esquina;CAFE ESQUINA;COMPRA_NACIONAL;-7,00;
2026-08-01;Entrada;PAGTO SALARIO;PAGTO SALARIO;CONTA_CORRENTE;3.000,00;
2026-07-31;;;SALDO ANTERIOR;;200,00;200,00

[LANÇAMENTOS FUTUROS]
DATA;AÇÃO;TIPO
2026-08-30;Entrada;CONTA_CORRENTE

[POSIÇÃO CONSOLIDADA]
SALDO;1.500,00

[LIMITES]
LIMITE;0,00
`;

const bytes = (texto: string) => Buffer.from(texto, 'utf-8');

describe('valorEmCentavos', () => {
  it.each([
    ['1.234,56', 123456],
    ['-13,14', -1314],
    ['-13.14', -1314],
    ['3000.00', 300000],
    ['1234.5', 123450],
    ['1,234.56', 123456],
    ['7', 700],
    ['+0,99', 99],
  ])('%s → %d', (texto, esperado) => {
    expect(valorEmCentavos(texto)).toBe(esperado);
  });

  it.each(['', 'abc', '12a', '-'])('rejeita %p', (texto) => {
    expect(valorEmCentavos(texto)).toBeNull();
  });
});

describe('extrairDataOriginal', () => {
  it('lê a data do fim da descrição do Pix, com barra ou espaço', () => {
    expect(extrairDataOriginal('PIX QRS PADARIA SOL12/08', '2026-08-13')).toBe('2026-08-12');
    expect(extrairDataOriginal('PIX QRS PADARIA SOL12 08', '2026-08-13')).toBe('2026-08-12');
  });

  it('volta para o ano anterior na virada', () => {
    expect(extrairDataOriginal('PIX TRANSF FULANA31/12', '2027-01-02')).toBe('2026-12-31');
  });

  it('ignora números que não são data perto do lançamento', () => {
    expect(extrairDataOriginal('INT /AGUA CIDADE 1234567', '2026-08-10')).toBeNull();
    expect(extrairDataOriginal('MENSAL CLUBE AGO/26', '2026-08-10')).toBeNull();
    expect(extrairDataOriginal('PIX TRANSF FULANA01/06', '2026-08-10')).toBeNull();
    expect(extrairDataOriginal('PIX TRANSF FULANA20/08', '2026-08-10')).toBeNull();
  });
});

describe('normalizarDescricao', () => {
  it('iguala as formas do OFX e do TXT', () => {
    expect(normalizarDescricao('INT /AGUA CIDADE 1234567')).toBe(normalizarDescricao('INT  AGUA CIDADE 1234567'));
    expect(normalizarDescricao('PIX TRANSF SECR. D31/08')).toBe(normalizarDescricao('PIX TRANSF SECR  D31 08'));
    expect(normalizarDescricao('Fatura Paga Pão de Açúcar')).toBe('FATURA PAGA PAO DE ACUCAR');
    expect(normalizarDescricao('Fatura Paga Pão de Açúcar Ltda')).toBe('FATURA PAGA PAO DE ACUCAR');
  });

  it('corta em 25 caracteres, como o OFX do Itaú', () => {
    const longa = 'PAGAMENTO DE BOLETO EMPRESA MUITO GRANDE';
    expect(normalizarDescricao(longa)).toBe('PAGAMENTO DE BOLETO EMPRE');
  });
});

describe('decodificar', () => {
  it('lê UTF-8 mesmo com cabeçalho dizendo 1252', () => {
    expect(decodificar(bytes('CHARSET:1252\nDISPONÍVEL'))).toContain('DISPONÍVEL');
  });

  it('cai para Windows-1252 quando os bytes não são UTF-8', () => {
    expect(decodificar(Buffer.from('AÇÃO;DESCRIÇÃO', 'latin1'))).toBe('AÇÃO;DESCRIÇÃO');
  });

  it('remove o BOM', () => {
    expect(decodificar(Buffer.from('﻿OFXHEADER:100', 'utf-8'))).toBe('OFXHEADER:100');
  });
});

describe('lerExtrato: OFX do Itaú', () => {
  const lido = lerExtrato(bytes(OFX_ITAU));

  it('reconhece o formato, o período e a conta (só o final)', () => {
    expect(lido.formato).toBe('ofx');
    expect(lido.periodo).toEqual({ inicio: '2026-08-01', fim: '2026-08-15' });
    expect(lido.conta).toEqual({ banco: '0341', finalConta: '1234' });
  });

  it('descarta as linhas de saldo', () => {
    expect(lido.totalSaldos).toBe(2);
    expect(lido.linhas.map((l) => l.descricao)).not.toContain('SALDO ANTERIOR');
    expect(lido.linhas).toHaveLength(5);
  });

  it('lê valor com sinal, FITID, tipo e data original', () => {
    const padaria = lido.linhas[0];
    expect(padaria).toMatchObject({
      dataLancamento: '2026-08-13',
      dataOriginal: '2026-08-12',
      valorCentavos: -4250,
      fitid: 'aaaaaaaa-0000-4000-8000-000000000001',
      tipoBanco: 'DEBIT',
      acao: null,
    });
    expect(padaria.linhaOriginal).toContain('<MEMO>PIX QRS PADARIA SOL12 08');
  });

  it('separa linhas idênticas pelo ordinal', () => {
    const cafes = lido.linhas.filter((l) => l.descricao === 'CAFE ESQUINA');
    expect(cafes.map((l) => l.ordinal)).toEqual([1, 2]);
    expect(new Set(cafes.map((l) => l.chaveNatural)).size).toBe(2);
  });

  it('manda para ilegíveis a transação sem valor, sem descartar em silêncio', () => {
    const quebrado = OFX_ITAU.replace('<TRNAMT>-88.10', '<TRNAMT>abc');
    const r = lerExtrato(bytes(quebrado));
    expect(r.linhas).toHaveLength(4);
    expect(r.ilegiveis).toHaveLength(1);
    expect(r.ilegiveis[0].motivo).toBe('Sem valor legível');
    expect(r.ilegiveis[0].texto).toContain('AGUA CIDADE');
  });

  it('lê OFX com tags de fechamento (2.x) e NAME no lugar de MEMO', () => {
    const xml = `<?xml version="1.0"?><?OFX OFXHEADER="200"?><OFX><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20260803</DTPOSTED><TRNAMT>-10,00</TRNAMT><FITID>x1</FITID><NAME>Loja &amp; Cia</NAME></STMTTRN>
</BANKTRANLIST></OFX>`;
    const r = lerExtrato(bytes(xml));
    expect(r.linhas).toHaveLength(1);
    expect(r.linhas[0]).toMatchObject({ descricao: 'Loja & Cia', valorCentavos: -1000, contraparte: null });
  });
});

describe('lerExtrato: TXT do Itaú', () => {
  const lido = lerExtrato(bytes(TXT_ITAU));

  it('lê só os lançamentos recentes, sem saldos nem futuros', () => {
    expect(lido.formato).toBe('itau_txt');
    expect(lido.periodo).toEqual({ inicio: '2026-08-01', fim: '2026-08-15' });
    expect(lido.totalSaldos).toBe(2);
    expect(lido.linhas).toHaveLength(5);
    expect(lido.ilegiveis).toHaveLength(0);
  });

  it('não guarda nada do cabeçalho pessoal', () => {
    const { titular, ...semTitular } = lido;
    expect(titular).toBe('FULANA DE TAL');
    const tudo = JSON.stringify(semTitular);
    expect(tudo).not.toContain('FULANA DE TAL');
    expect(tudo).not.toContain('00000000000000');
    expect(lido.conta).toEqual({ banco: '0341', finalConta: '2345' });
  });

  it('traz ação, favorecido e tipo do banco', () => {
    expect(lido.linhas[0]).toMatchObject({
      dataLancamento: '2026-08-13',
      dataOriginal: '2026-08-12',
      valorCentavos: -4250,
      acao: 'Pagamento de Pix QR Code',
      contraparte: 'PADARIA SOL LTDA',
      tipoBanco: 'PIX',
      fitid: null,
    });
  });
});

describe('mesma linha em formatos e períodos diferentes', () => {
  it('OFX e TXT do mesmo período geram as mesmas chaves', () => {
    const ofx = lerExtrato(bytes(OFX_ITAU)).linhas.map((l) => l.chaveNatural);
    const txt = lerExtrato(bytes(TXT_ITAU)).linhas.map((l) => l.chaveNatural);
    expect(new Set(ofx)).toEqual(new Set(txt));
  });

  it('período parcial gera um subconjunto das chaves do completo', () => {
    const completo = lerExtrato(bytes(TXT_ITAU)).linhas.map((l) => l.chaveNatural);
    const parcial = TXT_ITAU.split('\n')
      .filter((l) => !l.startsWith('2026-08-1') && !l.startsWith('2026-08-0') || l.startsWith('2026-08-05'))
      .join('\n');
    const chavesParcial = lerExtrato(bytes(parcial)).linhas.map((l) => l.chaveNatural);
    expect(chavesParcial).toHaveLength(2);
    expect(chavesParcial.every((c) => completo.includes(c))).toBe(true);
  });
});

describe('formato desconhecido', () => {
  it('recusa com mensagem que orienta', () => {
    expect(() => lerExtrato(bytes('Data,Valor\n2026-08-01,10'))).toThrow(FormatoNaoReconhecido);
    expect(() => lerExtrato(bytes('qualquer coisa'))).toThrow(/faturas dos cartões Itaú e BTG/);
  });
});
