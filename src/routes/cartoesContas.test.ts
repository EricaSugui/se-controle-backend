jest.mock('../db', () => ({
  __esModule: true,
  default: { query: jest.fn(), connect: jest.fn() },
}));

jest.mock('../middleware/auth', () => ({
  autenticar: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import pool from '../db';
import router from './cartoesContas';

// Quem gerencia a conta além do titular (plano do P4a, seção 6.1).

type Handler = (req: unknown, res: any, next: jest.Mock) => Promise<void> | void;

function handler(path: string, metodo: 'get' | 'post' | 'put' | 'patch'): Handler {
  const layer = (router as any).stack.find((item: any) => item.route?.path === path && item.route.methods[metodo]);
  if (!layer) throw new Error(`Rota não encontrada: ${metodo} ${path}`);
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
const ERICA = 1;
const MARCELO = 2;
const conta = { nome: 'Itaú', tipo: 'debito' };

let client: { query: jest.Mock; release: jest.Mock };
beforeEach(() => {
  query.mockReset();
  client = { query: jest.fn().mockResolvedValue({ rows: [{ id: 10 }] }), release: jest.fn() };
  connect.mockReset().mockResolvedValue(client);
});

const sqlDoClient = () => client.query.mock.calls.map((c) => String(c[0]).trim().split(/\s+/).slice(0, 3).join(' '));

async function chamar(path: string, metodo: 'get' | 'post' | 'put' | 'patch', req: Record<string, unknown>) {
  const res = criarRes();
  const next = jest.fn();
  await handler(path, metodo)({ usuario: { id: ERICA }, params: {}, query: {}, header: () => undefined, ...req }, res, next);
  if (next.mock.calls.length) throw next.mock.calls[0][0];
  return res;
}

describe('POST /cartoes-contas', () => {
  it('quem cadastra para outra pessoa passa a gerenciar a conta', async () => {
    query.mockResolvedValueOnce({ rows: [{ pode: true }] }); // admin de casa com o titular
    const res = await chamar('/', 'post', { body: { ...conta, titular_id: MARCELO } });
    expect(res.status).toHaveBeenCalledWith(201);
    const insert = client.query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO cartao_conta_gestores'));
    expect(insert![1]).toEqual([10, [ERICA], ERICA]);
    expect(sqlDoClient()[0]).toBe('BEGIN');
    expect(sqlDoClient().slice(-1)[0]).toBe('COMMIT');
  });

  it('quem cadastra para outra pessoa não escolhe a lista de quem gerencia', async () => {
    query.mockResolvedValueOnce({ rows: [{ pode: true }] });
    const res = await chamar('/', 'post', { body: { ...conta, titular_id: MARCELO, gestores_ids: [3] } });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(connect).not.toHaveBeenCalled();
  });

  it('titular escolhe quem gerencia: precisa ter login e casa em comum', async () => {
    query.mockResolvedValueOnce({ rows: [] }); // MARCELO não passa na validação
    const res = await chamar('/', 'post', { body: { ...conta, titular_id: ERICA, gestores_ids: [MARCELO] } });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(query.mock.calls[0][0]).toContain('supabase_user_id IS NOT NULL');
  });

  it('titular cria com quem gerencia', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: MARCELO }] });
    const res = await chamar('/', 'post', { body: { ...conta, titular_id: ERICA, gestores_ids: [MARCELO, MARCELO] } });
    expect(res.status).toHaveBeenCalledWith(201);
    const insert = client.query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO cartao_conta_gestores'));
    expect(insert![1]).toEqual([10, [MARCELO], ERICA]);
  });

  it('titular sozinho: nenhuma linha de quem gerencia', async () => {
    const res = await chamar('/', 'post', { body: { ...conta, titular_id: ERICA } });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(client.query.mock.calls.some((c) => String(c[0]).includes('INSERT INTO cartao_conta_gestores'))).toBe(false);
  });

  it('gestores_ids precisa ser lista de ids', async () => {
    const res = await chamar('/', 'post', { body: { ...conta, titular_id: ERICA, gestores_ids: 'x' } });
    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe('PUT /cartoes-contas/:id', () => {
  const papel = (titular_id: number, gerencia: boolean) => ({ rows: [{ titular_id, gerencia }] });

  it('quem gerencia edita a conta', async () => {
    query.mockResolvedValueOnce(papel(MARCELO, true));
    query.mockResolvedValueOnce({ rows: [{ moeda: 'BRL' }] });
    const res = await chamar('/:id', 'put', { params: { id: '10' }, body: { ...conta, titular_id: MARCELO, saldo_base: 9.19, saldo_base_data: '2026-08-31' } });
    expect(res.json).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
    expect(client.query.mock.calls.some((c) => String(c[0]).includes('UPDATE cartoes_contas'))).toBe(true);
    expect(client.query.mock.calls.some((c) => String(c[0]).includes('INSERT INTO cartao_conta_gestores'))).toBe(false);
  });

  it('quem gerencia não troca o titular', async () => {
    query.mockResolvedValueOnce(papel(MARCELO, true));
    const res = await chamar('/:id', 'put', { params: { id: '10' }, body: { ...conta, titular_id: ERICA } });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(connect).not.toHaveBeenCalled();
  });

  it('quem gerencia não mexe na lista de quem gerencia', async () => {
    query.mockResolvedValueOnce(papel(MARCELO, true));
    const res = await chamar('/:id', 'put', { params: { id: '10' }, body: { ...conta, titular_id: MARCELO, gestores_ids: [] } });
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('titular retira quem gerencia', async () => {
    query.mockResolvedValueOnce(papel(MARCELO, false));
    query.mockResolvedValueOnce({ rows: [{ moeda: 'BRL' }] });
    await chamar('/:id', 'put', { usuario: { id: MARCELO }, params: { id: '10' }, body: { ...conta, titular_id: MARCELO, gestores_ids: [] } });
    const del = client.query.mock.calls.find((c) => String(c[0]).includes('DELETE FROM cartao_conta_gestores WHERE cartao_conta_id = $1 AND NOT'));
    expect(del![1]).toEqual([10, []]);
  });

  it('titular só passa a conta para quem é de uma casa em que ele é admin', async () => {
    query.mockResolvedValueOnce(papel(ERICA, false));
    query.mockResolvedValueOnce({ rows: [{ pode: false }] });
    const res = await chamar('/:id', 'put', { params: { id: '10' }, body: { ...conta, titular_id: 99 } });
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('quem não é titular nem gerencia recebe 403', async () => {
    query.mockResolvedValueOnce(papel(MARCELO, false));
    const res = await chamar('/:id', 'put', { params: { id: '10' }, body: { ...conta, titular_id: MARCELO } });
    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('ativar e desativar', () => {
  it('continuam só com o titular', async () => {
    query.mockResolvedValueOnce({ rows: [{ titular_id: MARCELO, gerencia: true }] });
    const res = await chamar('/:id/desativar', 'patch', { params: { id: '10' } });
    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('GET /cartoes-contas', () => {
  it('lista também as contas que a pessoa gerencia, com papel e quem gerencia', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    await chamar('/', 'get', {});
    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain('LEFT JOIN cartao_conta_gestores g');
    expect(sql).toContain('OR g.pessoa_id IS NOT NULL');
    expect(sql).toContain('AS papel');
    expect(sql).toContain('AS gestores');
    expect(sql).toContain("cc.moeda = 'BRL'"); // sem a capacidade, só as contas em reais
  });
});

describe('moeda da conta', () => {
  const comCapacidade = { header: (n: string) => (n.toLowerCase() === 'x-app-suporta' ? 'conta-com-moeda' : undefined) };

  it('POST: app novo cria conta em dólar', async () => {
    query.mockResolvedValueOnce({ rows: [{ pode: true }] });
    const res = await chamar('/', 'post', { ...comCapacidade, body: { ...conta, titular_id: ERICA, moeda: 'USD' } });
    expect(res.status).toHaveBeenCalledWith(201);
    const insert = client.query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO cartoes_contas'));
    expect(insert![1].at(-1)).toBe('USD');
  });

  it('POST: app antigo não escolhe moeda, a conta fica em reais', async () => {
    const res = await chamar('/', 'post', { body: { ...conta, titular_id: ERICA, moeda: 'USD' } });
    expect(res.status).toHaveBeenCalledWith(201);
    const insert = client.query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO cartoes_contas'));
    expect(insert![1].at(-1)).toBe('BRL');
  });

  it('POST: moeda desconhecida é recusada', async () => {
    const res = await chamar('/', 'post', { ...comCapacidade, body: { ...conta, titular_id: ERICA, moeda: 'XXX' } });
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('PUT: trocar a moeda de conta com lançamentos é recusado', async () => {
    query.mockResolvedValueOnce({ rows: [{ titular_id: ERICA, gerencia: false }] }); // papel
    query.mockResolvedValueOnce({ rows: [{ moeda: 'BRL' }] }); // moeda atual
    query.mockResolvedValueOnce({ rows: [{ tem: true }] }); // tem lançamentos
    const res = await chamar('/:id', 'put', { ...comCapacidade, params: { id: '10' }, body: { ...conta, titular_id: ERICA, moeda: 'USD' } });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(connect).not.toHaveBeenCalled();
  });

  it('PUT: app antigo reenvia o corpo sem moeda e a moeda se mantém', async () => {
    query.mockResolvedValueOnce({ rows: [{ titular_id: ERICA, gerencia: false }] });
    query.mockResolvedValueOnce({ rows: [{ moeda: 'USD' }] });
    await chamar('/:id', 'put', { params: { id: '10' }, body: { ...conta, titular_id: ERICA, moeda: 'BRL' } });
    const update = client.query.mock.calls.find((c) => String(c[0]).includes('UPDATE cartoes_contas'));
    expect(update![1]).toContain('USD');
  });
});
