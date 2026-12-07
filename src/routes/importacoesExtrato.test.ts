jest.mock('../db', () => ({
  __esModule: true,
  default: { query: jest.fn(), connect: jest.fn() },
}));

jest.mock('../middleware/auth', () => ({
  autenticar: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

jest.mock('../services/extrato/importar', () => ({
  importarExtrato: jest.fn(),
}));

import pool from '../db';
import { importarExtrato } from '../services/extrato/importar';
import router, { TAMANHO_MAXIMO } from './importacoesExtrato';

type Handler = (req: unknown, res: any, next: jest.Mock) => Promise<void> | void;

function handler(path: string, metodo: 'get' | 'post'): Handler {
  const layer = (router as any).stack.find((item: any) => item.route?.path === path && item.route.methods[metodo]);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

function criarRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

const query = pool.query as jest.Mock;
const connect = pool.connect as jest.Mock;
const importar = importarExtrato as jest.Mock;
const usuario = { id: 7 };

const OFX = `OFXHEADER:100
<OFX><BANKTRANLIST>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20260805100000[-03:EST]
<TRNAMT>-7.00
<FITID>f1
<MEMO>CAFE ESQUINA
</STMTTRN>
</BANKTRANLIST></OFX>`;
const base64 = (t: string) => Buffer.from(t, 'utf-8').toString('base64');

const conta = (extra: Record<string, unknown> = {}) => ({
  rows: [{ id: 3, nome: 'Itaú', tipo: 'debito', titular_id: 7, ativo: true, moeda: 'BRL', gerencia: false, ...extra }],
});

describe('POST /importacoes-extrato', () => {
  const post = handler('/', 'post');
  let client: { query: jest.Mock; release: jest.Mock };

  beforeEach(() => {
    query.mockReset();
    importar.mockReset();
    connect.mockReset();
    client = { query: jest.fn().mockResolvedValue({}), release: jest.fn() };
    connect.mockResolvedValue(client);
  });

  async function enviar(body: unknown) {
    const res = criarRes();
    const next = jest.fn();
    await post({ body, usuario }, res, next);
    return { res, next };
  }

  // TXT do Itaú com o nome no cabeçalho
  const TXT = 'CLIENTE;FULANA SOUZA\nCONTA;0001234-5\n\n[LANÇAMENTOS RECENTES]\nDATA;AÇÃO;IMPACTO;DESCRIÇÃO;TIPO;VALOR ASSINADO;SALDO\n2026-08-05;Pix enviado;CAFE;PIX CAFE05/08;PIX;-7,00;\n';

  it('nome do arquivo diferente do titular: pergunta antes de gravar', async () => {
    query.mockResolvedValueOnce(conta()).mockResolvedValueOnce({ rows: [{ nome: 'Beltrano Lima' }] });
    const { res } = await enviar({ cartao_conta_id: 3, conteudo_base64: base64(TXT) });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ codigo: 'titular_diferente', erro: expect.stringContaining('Beltrano') }));
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('FULANA');
    expect(importar).not.toHaveBeenCalled();
  });

  it('nome que confere, ou confirmado pela pessoa, importa', async () => {
    importar.mockResolvedValue({ importacao: {}, avisos: [] });
    query.mockResolvedValueOnce(conta()).mockResolvedValueOnce({ rows: [{ nome: 'Fulana' }] });
    expect((await enviar({ cartao_conta_id: 3, conteudo_base64: base64(TXT) })).res.status).toHaveBeenCalledWith(201);
    query.mockResolvedValueOnce(conta());
    expect((await enviar({ cartao_conta_id: 3, conteudo_base64: base64(TXT), confirmar_titular: true })).res.status).toHaveBeenCalledWith(201);
    expect(importar).toHaveBeenCalledTimes(2);
  });

  it('exige conta e conteúdo', async () => {
    const { res } = await enviar({ cartao_conta_id: 3 });
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('recusa base64 inválido', async () => {
    const { res } = await enviar({ cartao_conta_id: 3, conteudo_base64: '###' });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ erro: 'conteudo_base64 inválido' });
  });

  it('recusa arquivo acima de 1 MB', async () => {
    const grande = Buffer.alloc(TAMANHO_MAXIMO + 1, 65).toString('base64');
    const { res } = await enviar({ cartao_conta_id: 3, conteudo_base64: grande });
    expect(res.status).toHaveBeenCalledWith(413);
    expect(query).not.toHaveBeenCalled();
  });

  it('404 para quem não é titular nem gerencia a conta', async () => {
    query.mockResolvedValueOnce(conta({ titular_id: 99, gerencia: false }));
    const { res } = await enviar({ cartao_conta_id: 3, conteudo_base64: base64(OFX) });
    expect(res.status).toHaveBeenCalledWith(404);
    expect(importar).not.toHaveBeenCalled();
  });

  it('404 para conta que não existe', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const { res } = await enviar({ cartao_conta_id: 3, conteudo_base64: base64(OFX) });
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('só aceita conta corrente', async () => {
    query.mockResolvedValueOnce(conta({ tipo: 'credito' }));
    const { res } = await enviar({ cartao_conta_id: 3, conteudo_base64: base64(OFX) });
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('formato desconhecido devolve 400 com código e mensagem que orienta', async () => {
    query.mockResolvedValueOnce(conta());
    const { res } = await enviar({ cartao_conta_id: 3, conteudo_base64: base64('isto não é extrato') });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0]).toMatchObject({ codigo: 'formato_nao_reconhecido' });
    expect(connect).not.toHaveBeenCalled();
  });

  it('quem gerencia importa; grava numa transação e devolve 201', async () => {
    query.mockResolvedValueOnce(conta({ titular_id: 99, gerencia: true }));
    importar.mockResolvedValueOnce({ importacao: { id: 1 }, avisos: [] });
    const { res } = await enviar({ cartao_conta_id: 3, nome_arquivo: 'x.ofx', conteudo_base64: base64(OFX) });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(client.query.mock.calls.map((c) => c[0])).toEqual(['BEGIN', 'COMMIT']);
    expect(importar.mock.calls[0][1]).toMatchObject({ pessoaId: 7, cartaoContaId: 3 });
    expect(importar.mock.calls[0][1].lido.linhas).toHaveLength(1);
  });

  it('desfaz a transação se a gravação falhar', async () => {
    query.mockResolvedValueOnce(conta());
    importar.mockRejectedValueOnce(new Error('falhou'));
    const { next } = await enviar({ cartao_conta_id: 3, conteudo_base64: base64(OFX) });
    expect(client.query.mock.calls.map((c) => c[0])).toEqual(['BEGIN', 'ROLLBACK']);
    expect(client.release).toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.any(Error));
  });

  it('aceita o prefixo data: que o navegador às vezes inclui', async () => {
    query.mockResolvedValueOnce(conta());
    importar.mockResolvedValueOnce({ importacao: { id: 1 }, avisos: [] });
    const { res } = await enviar({ cartao_conta_id: 3, conteudo_base64: `data:application/x-ofx;base64,${base64(OFX)}` });
    expect(res.status).toHaveBeenCalledWith(201);
  });
});

describe('GET /importacoes-extrato', () => {
  it('lista só lotes de contas em que a pessoa é titular ou gerencia', async () => {
    query.mockReset().mockResolvedValueOnce({ rows: [{ id: 1, pendentes: 3 }] });
    const res = criarRes();
    await handler('/', 'get')({ usuario }, res, jest.fn());
    expect(query.mock.calls[0][0]).toContain('cc.titular_id = $1');
    expect(query.mock.calls[0][0]).toContain('cartao_conta_gestores');
    expect(query.mock.calls[0][1]).toEqual([7]);
    expect(res.json).toHaveBeenCalledWith([{ id: 1, pendentes: 3 }]);
  });
});

describe('POST /importacoes-extrato: PDF com senha', () => {
  const post = handler('/', 'post');
  const extrato = require('../services/extrato');
  const pdf = Buffer.from('%PDF-1.7\n').toString('base64');

  beforeEach(() => {
    query.mockReset();
    query.mockResolvedValue(conta({ tipo: 'credito' }));
  });
  afterEach(() => jest.restoreAllMocks());

  it('PDF que pede senha: 400 com código, para a tela pedir a senha', async () => {
    jest.spyOn(extrato, 'lerExtratoArquivo').mockRejectedValueOnce(new extrato.PdfComSenha('pdf_com_senha'));
    const res = criarRes();
    await post({ body: { cartao_conta_id: 3, conteudo_base64: pdf }, usuario }, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0]).toMatchObject({ codigo: 'pdf_com_senha' });
  });

  it('repassa a senha à leitura e diferencia senha errada', async () => {
    const spy = jest.spyOn(extrato, 'lerExtratoArquivo').mockRejectedValueOnce(new extrato.PdfComSenha('senha_incorreta'));
    const res = criarRes();
    await post({ body: { cartao_conta_id: 3, conteudo_base64: pdf, senha: 'segredo' }, usuario }, res, jest.fn());
    expect(spy.mock.calls[0][1]).toEqual({ senha: 'segredo' });
    expect(res.json.mock.calls[0][0]).toMatchObject({ codigo: 'senha_incorreta' });
  });

  it('recusa senha que não é texto', async () => {
    const res = criarRes();
    await post({ body: { cartao_conta_id: 3, conteudo_base64: pdf, senha: 123 }, usuario }, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400);
  });
});
