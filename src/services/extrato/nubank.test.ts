// Fixtures sintéticas no formato do Nubank (conta). Dados inventados.

import { lerExtrato } from './index';
import { separarDescricaoNubank } from './nubank';

const ID1 = 'bbbbbbbb-0000-4000-8000-000000000001';
const ID2 = 'bbbbbbbb-0000-4000-8000-000000000002';
const ID3 = 'bbbbbbbb-0000-4000-8000-000000000003';

const PIX_ENVIADO = 'Transferência enviada pelo Pix - PADARIA SOL LTDA - 00.000.000/0001-00 - BANCO EXEMPLO (0000) Agência: 1 Conta: 1234-5';
const PIX_RECEBIDO = 'Transferência recebida pelo Pix - FULANA DE TAL - •••.000.000-•• - BANCO EXEMPLO (0000) Agência: 1 Conta: 9876-5';
const RESGATE = 'Transferência Recebida - Resgate, aplicação automática';

const CSV = `Data,Valor,Identificador,Descrição
06/08/2026,1115.00,${ID1},${PIX_RECEBIDO}
07/08/2026,-42.50,${ID2},${PIX_ENVIADO}
08/08/2026,10.00,${ID3},"${RESGATE}"
`;

const OFX = `OFXHEADER:100
DATA:OFXSGML
VERSION:102
SECURITY:NONE
ENCODING:UTF-8
CHARSET:NONE
COMPRESSION:NONE
OLDFILEUID:NONE
NEWFILEUID:NONE
<OFX>
<BANKMSGSRSV1>
<STMTTRNRS>
<STMTRS>
<CURDEF>BRL</CURDEF>
<BANKACCTFROM>
<BANKID>0260</BANKID>
<BRANCHID>1</BRANCHID>
<ACCTID>98765-4</ACCTID>
<ACCTTYPE>CHECKING</ACCTTYPE>
</BANKACCTFROM>
<BANKTRANLIST>
<DTSTART>20260801000000[-3:BRT]</DTSTART>
<DTEND>20260831000000[-3:BRT]</DTEND>
<STMTTRN>
<TRNTYPE>CREDIT</TRNTYPE>
<DTPOSTED>20260806000000[-3:BRT]</DTPOSTED>
<TRNAMT>1115.00</TRNAMT>
<FITID>${ID1}</FITID>
<MEMO>${PIX_RECEBIDO}</MEMO>
</STMTTRN>
<STMTTRN>
<TRNTYPE>DEBIT</TRNTYPE>
<DTPOSTED>20260807000000[-3:BRT]</DTPOSTED>
<TRNAMT>-42.50</TRNAMT>
<FITID>${ID2}</FITID>
<MEMO>${PIX_ENVIADO}</MEMO>
</STMTTRN>
<STMTTRN>
<TRNTYPE>CREDIT</TRNTYPE>
<DTPOSTED>20260808000000[-3:BRT]</DTPOSTED>
<TRNAMT>10.00</TRNAMT>
<FITID>${ID3}</FITID>
<MEMO>${RESGATE}</MEMO>
</STMTTRN>
</BANKTRANLIST>
<LEDGERBAL>
<BALAMT>1082.50</BALAMT>
<DTASOF>20260831000000[-3:BRT]</DTASOF>
</LEDGERBAL>
</STMTRS>
</STMTTRNRS>
</BANKMSGSRSV1>
</OFX>
`;

const bytes = (t: string) => Buffer.from(t, 'utf-8');

describe('separarDescricaoNubank', () => {
  it('separa tipo e favorecido', () => {
    expect(separarDescricaoNubank(PIX_ENVIADO)).toEqual({
      acao: 'Transferência enviada pelo Pix',
      contraparte: 'PADARIA SOL LTDA',
    });
  });

  it('sem " - " não inventa nada', () => {
    expect(separarDescricaoNubank('Pagamento de boleto')).toEqual({ acao: null, contraparte: null });
  });
});

describe('lerExtrato: CSV do Nubank', () => {
  const lido = lerExtrato(bytes(CSV));

  it('reconhece pelo cabeçalho e lê data, valor, identificador e favorecido', () => {
    expect(lido.formato).toBe('nubank_csv');
    expect(lido.linhas).toHaveLength(3);
    expect(lido.linhas[1]).toMatchObject({
      dataLancamento: '2026-08-07',
      valorCentavos: -4250,
      fitid: ID2,
      acao: 'Transferência enviada pelo Pix',
      contraparte: 'PADARIA SOL LTDA',
    });
  });

  it('respeita aspas com vírgula dentro da descrição', () => {
    expect(lido.linhas[2].descricao).toBe(RESGATE);
    expect(lido.linhas[2].contraparte).toBe('Resgate, aplicação automática');
  });

  it('aceita o CSV só com cabeçalho (mês sem movimento)', () => {
    const vazio = lerExtrato(bytes('Data,Valor,Identificador,Descrição\n'));
    expect(vazio.linhas).toHaveLength(0);
    expect(vazio.ilegiveis).toHaveLength(0);
  });

  it('manda para ilegíveis a linha com data inválida', () => {
    const r = lerExtrato(bytes(CSV.replace('07/08/2026', '07-08-2026')));
    expect(r.linhas).toHaveLength(2);
    expect(r.ilegiveis[0].motivo).toBe('Sem data legível');
  });
});

describe('lerExtrato: OFX do Nubank', () => {
  const lido = lerExtrato(bytes(OFX));

  it('lê o OFX com tags fechadas e separa tipo e favorecido', () => {
    expect(lido.formato).toBe('ofx');
    expect(lido.periodo).toEqual({ inicio: '2026-08-01', fim: '2026-08-31' });
    expect(lido.conta).toEqual({ banco: '0260', finalConta: '7654' });
    expect(lido.linhas[0]).toMatchObject({ acao: 'Transferência recebida pelo Pix', contraparte: 'FULANA DE TAL' });
  });

  it('gera as mesmas chaves e IDs que o CSV do mesmo período', () => {
    const csv = lerExtrato(bytes(CSV)).linhas;
    expect(lido.linhas.map((l) => l.chaveNatural)).toEqual(csv.map((l) => l.chaveNatural));
    expect(lido.linhas.map((l) => l.fitid)).toEqual(csv.map((l) => l.fitid));
  });
});
