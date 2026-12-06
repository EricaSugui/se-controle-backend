jest.mock('../db', () => ({ __esModule: true, default: { query: jest.fn(), connect: jest.fn() } }));
jest.mock('../middleware/auth', () => ({
  autenticar: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
jest.mock('../services/extrato/revisao', () => {
  const real = jest.requireActual('../services/extrato/revisao');
  return {
    ...real,
    registrarDecisao: jest.fn(), desfazerDecisao: jest.fn(),
    ligarDespesaALinha: jest.fn(), soltarDespesaDaLinha: jest.fn(), despesasParaVincular: jest.fn(), sugerirPorSoma: jest.fn(),
  };
});

import {
  desfazerDecisao, despesasParaVincular, ErroDecisao, ehPagamentoDeFatura, ehParaATitular, ehTarifaOuJuros, ligarDespesaALinha, registrarDecisao,
  soltarDespesaDaLinha, sugerirPorSoma,
} from '../services/extrato/revisao';
import router from './movimentosBancarios';

type Handler = (req: unknown, res: any, next: jest.Mock) => Promise<void> | void;
function handler(path: string, metodo: 'put' | 'delete' | 'post' | 'get'): Handler {
  const layer = (router as any).stack.find((i: any) => i.route?.path === path && i.route.methods[metodo]);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
function criarRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
}

const registrar = registrarDecisao as jest.Mock;
const desfazer = desfazerDecisao as jest.Mock;
const usuario = { id: 7 };

describe('PUT /movimentos-bancarios/:id/decisao', () => {
  const put = handler('/:id/decisao', 'put');
  // a rota abre uma transação para o vínculo e a confirmação do valor
  let client: { query: jest.Mock; release: jest.Mock };
  beforeEach(() => {
    registrar.mockReset();
    client = { query: jest.fn().mockResolvedValue({}), release: jest.fn() };
    (require('../db').default.connect as jest.Mock).mockResolvedValue(client);
  });

  it('grava numa transação e desfaz se der erro', async () => {
    registrar.mockRejectedValueOnce(new ErroDecisao(409, 'já vinculado'));
    const res = criarRes();
    await put({ params: { id: '5' }, body: { compra_id: 3 }, usuario }, res, jest.fn());
    expect(client.query.mock.calls.map((c) => c[0])).toEqual(['BEGIN', 'ROLLBACK']);
    expect(client.release).toHaveBeenCalled();
  });

  it.each([
    [{}],
    [{ compra_id: 1, motivo: 'outro' }],
    [{ compra_id: 1, receita_id: 2 }],
  ])('exige exatamente uma decisão: %p', async (body) => {
    const res = criarRes();
    await put({ params: { id: '5' }, body, usuario }, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(registrar).not.toHaveBeenCalled();
  });

  it('recusa id inválido', async () => {
    const res = criarRes();
    await put({ params: { id: 'abc' }, body: { motivo: 'outro' }, usuario }, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('repassa motivo e nota, e devolve os avisos', async () => {
    registrar.mockResolvedValueOnce({ avisos: ['x'] });
    const res = criarRes();
    await put({ params: { id: '5' }, body: { motivo: 'transferencia', nota: 'para a poupança' }, usuario }, res, jest.fn());
    expect(registrar).toHaveBeenCalledWith(expect.anything(), 7, 5, { motivo: 'transferencia', nota: 'para a poupança' });
    expect(res.json).toHaveBeenCalledWith({ id: 5, avisos: ['x'] });
  });

  it('traduz ErroDecisao em status e mensagem', async () => {
    registrar.mockRejectedValueOnce(new ErroDecisao(409, 'já vinculado'));
    const res = criarRes();
    await put({ params: { id: '5' }, body: { compra_id: 3 }, usuario }, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({ erro: 'já vinculado' });
  });
});

describe('DELETE /movimentos-bancarios/:id/decisao', () => {
  it('desfaz e devolve 204', async () => {
    desfazer.mockResolvedValueOnce(undefined);
    const res = criarRes();
    await handler('/:id/decisao', 'delete')({ params: { id: '5' }, usuario }, res, jest.fn());
    expect(desfazer).toHaveBeenCalledWith(expect.anything(), 7, 5);
    expect(res.status).toHaveBeenCalledWith(204);
  });
});

describe('várias despesas para uma linha (P6)', () => {
  const ligar = ligarDespesaALinha as jest.Mock;
  const soltar = soltarDespesaDaLinha as jest.Mock;
  const buscar = despesasParaVincular as jest.Mock;
  let client: { query: jest.Mock; release: jest.Mock };
  beforeEach(() => {
    ligar.mockReset();
    soltar.mockReset();
    buscar.mockReset();
    client = { query: jest.fn().mockResolvedValue({}), release: jest.fn() };
    (require('../db').default.connect as jest.Mock).mockResolvedValue(client);
  });

  describe('POST /:id/vinculos', () => {
    const post = handler('/:id/vinculos', 'post');

    it('liga numa transação e devolve o resumo da linha', async () => {
      const resumo = { vinculos: [], total_ligado: 200, diferenca: 160, avisos: [] };
      ligar.mockResolvedValueOnce(resumo);
      const res = criarRes();
      await post({ params: { id: '5' }, body: { compra_id: 3, parcela: 2 }, usuario }, res, jest.fn());
      expect(ligar).toHaveBeenCalledWith(client, 7, 5, { compra_id: 3, parcela: 2 });
      expect(client.query.mock.calls.map((c) => c[0])).toEqual(['BEGIN', 'COMMIT']);
      expect(res.json).toHaveBeenCalledWith(resumo);
      expect(client.release).toHaveBeenCalled();
    });

    it('sem parcela, liga a despesa inteira', async () => {
      ligar.mockResolvedValueOnce({});
      await post({ params: { id: '5' }, body: { compra_id: 3 }, usuario }, criarRes(), jest.fn());
      expect(ligar).toHaveBeenCalledWith(client, 7, 5, { compra_id: 3, parcela: null });
    });

    it('desfaz a transação e traduz o erro', async () => {
      ligar.mockRejectedValueOnce(new ErroDecisao(409, 'já vinculado'));
      const res = criarRes();
      await post({ params: { id: '5' }, body: { compra_id: 3 }, usuario }, res, jest.fn());
      expect(client.query.mock.calls.map((c) => c[0])).toEqual(['BEGIN', 'ROLLBACK']);
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({ erro: 'já vinculado' });
    });

    it.each([
      [{ params: { id: 'abc' }, body: { compra_id: 3 } }],
      [{ params: { id: '5' }, body: {} }],
      [{ params: { id: '5' }, body: { compra_id: 'x' } }],
    ])('recusa entrada inválida: %p', async (req) => {
      const res = criarRes();
      await post({ ...req, usuario }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(400);
      expect(ligar).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /:id/vinculos/:compraId', () => {
    const del = handler('/:id/vinculos/:compraId', 'delete');

    it('solta a despesa numa transação, com a parcela quando vier', async () => {
      soltar.mockResolvedValueOnce({ vinculos: [], total_ligado: 0, diferenca: 360, avisos: [] });
      const res = criarRes();
      await del({ params: { id: '5', compraId: '3' }, query: { parcela: '2' }, usuario }, res, jest.fn());
      expect(soltar).toHaveBeenCalledWith(client, 7, 5, 3, 2);
      expect(client.query.mock.calls.map((c) => c[0])).toEqual(['BEGIN', 'COMMIT']);
      expect(res.json).toHaveBeenCalled();
    });

    it('sem parcela, solta a despesa inteira', async () => {
      soltar.mockResolvedValueOnce({});
      await del({ params: { id: '5', compraId: '3' }, query: {}, usuario }, criarRes(), jest.fn());
      expect(soltar).toHaveBeenCalledWith(client, 7, 5, 3, null);
    });

    it('recusa ids e parcela inválidos', async () => {
      for (const req of [
        { params: { id: 'x', compraId: '3' }, query: {} },
        { params: { id: '5', compraId: 'x' }, query: {} },
        { params: { id: '5', compraId: '3' }, query: { parcela: 'x' } },
      ]) {
        const res = criarRes();
        await del({ ...req, usuario }, res, jest.fn());
        expect(res.status).toHaveBeenCalledWith(400);
      }
      expect(soltar).not.toHaveBeenCalled();
    });

    it('traduz o 404 de despesa não ligada', async () => {
      soltar.mockRejectedValueOnce(new ErroDecisao(404, 'Esta despesa não está ligada a esta linha.'));
      const res = criarRes();
      await del({ params: { id: '5', compraId: '3' }, query: {}, usuario }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(404);
      expect(client.query.mock.calls.map((c) => c[0])).toEqual(['BEGIN', 'ROLLBACK']);
    });
  });

  describe('GET /:id/despesas-para-vincular', () => {
    const get = handler('/:id/despesas-para-vincular', 'get');

    it('repassa a busca sem espaços sobrando', async () => {
      buscar.mockResolvedValueOnce([{ id: 1 }]);
      const res = criarRes();
      await get({ params: { id: '5' }, query: { busca: '  fone  ' }, usuario }, res, jest.fn());
      expect(buscar).toHaveBeenCalledWith(expect.anything(), 7, 5, 'fone');
      expect(res.json).toHaveBeenCalledWith([{ id: 1 }]);
    });

    it('sem busca, passa nulo', async () => {
      buscar.mockResolvedValueOnce([]);
      await get({ params: { id: '5' }, query: {}, usuario }, criarRes(), jest.fn());
      expect(buscar).toHaveBeenCalledWith(expect.anything(), 7, 5, null);
    });

    it('recusa id inválido e traduz o erro', async () => {
      const res = criarRes();
      await get({ params: { id: 'x' }, query: {}, usuario }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(400);
      buscar.mockRejectedValueOnce(new ErroDecisao(404, 'Movimento não encontrado'));
      const res2 = criarRes();
      await get({ params: { id: '5' }, query: {}, usuario }, res2, jest.fn());
      expect(res2.status).toHaveBeenCalledWith(404);
    });
  });

  describe('GET /:id/combinacoes-por-soma', () => {
    const get = handler('/:id/combinacoes-por-soma', 'get');
    const somar = sugerirPorSoma as jest.Mock;

    it('devolve as combinações', async () => {
      somar.mockResolvedValueOnce([{ total: 360, despesas: [] }]);
      const res = criarRes();
      await get({ params: { id: '5' }, query: {}, usuario }, res, jest.fn());
      expect(somar).toHaveBeenCalledWith(expect.anything(), 7, 5);
      expect(res.json).toHaveBeenCalledWith([{ total: 360, despesas: [] }]);
    });

    it('recusa id inválido e traduz o erro', async () => {
      const res = criarRes();
      await get({ params: { id: 'x' }, query: {}, usuario }, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(400);
      somar.mockRejectedValueOnce(new ErroDecisao(404, 'Movimento não encontrado'));
      const res2 = criarRes();
      await get({ params: { id: '5' }, query: {}, usuario }, res2, jest.fn());
      expect(res2.status).toHaveBeenCalledWith(404);
    });
  });
});

describe('regras de sugestão', () => {
  it('pagamento de fatura pelo rótulo do Itaú, do BTG ou pela descrição', () => {
    expect(ehPagamentoDeFatura({ acao: 'Pagamento de fatura', descricao: 'X' })).toBe(true);
    expect(ehPagamentoDeFatura({ acao: 'Pagamento de fatura do cartão', descricao: 'X' })).toBe(true);
    expect(ehPagamentoDeFatura({ acao: null, descricao: 'FATURA PAGA ITAU UNICLAS' })).toBe(true);
    expect(ehPagamentoDeFatura({ acao: 'Pix enviado', descricao: 'PIX FATURA ESCOLA' })).toBe(false);
  });

  it('transferência para a titular: primeiro e último nome no favorecido', () => {
    expect(ehParaATitular({ contraparte: 'FULANA BELTRANA DE TAL' }, 'Fulana de Tal')).toBe(true);
    expect(ehParaATitular({ contraparte: 'Fulána Tal' }, 'Fulana de Tal')).toBe(true);
    expect(ehParaATitular({ contraparte: 'FULANA SOUZA' }, 'Fulana de Tal')).toBe(false);
    expect(ehParaATitular({ contraparte: 'FULANAS TALITA' }, 'Fulana de Tal')).toBe(false);
    expect(ehParaATitular({ contraparte: null }, 'Fulana de Tal')).toBe(false);
    expect(ehParaATitular({ contraparte: 'FULANA' }, 'Fulana')).toBe(false);
  });

  it('juros, IOF e encargos (rótulo ou categoria do BTG)', () => {
    expect(ehTarifaOuJuros({ acao: 'Juros - limite da conta', tipo_banco: null })).toBe(true);
    expect(ehTarifaOuJuros({ acao: 'IOF limite da conta', tipo_banco: null })).toBe(true);
    expect(ehTarifaOuJuros({ acao: 'Algo', tipo_banco: 'Impostos e Tributos' })).toBe(true);
    expect(ehTarifaOuJuros({ acao: 'Pix enviado', tipo_banco: 'Transferência' })).toBe(false);
    // Itaú: "Pagamento de imposto" com descrição "IOF"
    expect(ehTarifaOuJuros({ acao: 'Pagamento de imposto', tipo_banco: 'CONTA_CORRENTE', descricao: 'IOF' })).toBe(true);
    expect(ehTarifaOuJuros({ acao: null, tipo_banco: 'DEBIT', descricao: 'IOF' })).toBe(true);
    expect(ehTarifaOuJuros({ acao: null, tipo_banco: 'DEBIT', descricao: 'TARIFA PACOTE SERVICOS' })).toBe(true);
    expect(ehTarifaOuJuros({ acao: 'Pix enviado', tipo_banco: 'PIX', descricao: 'PIX TRANSF JUROSA' })).toBe(false);
  });
});
