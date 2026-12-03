jest.mock('../db', () => ({
  __esModule: true,
  default: { query: jest.fn(), connect: jest.fn() },
}));

jest.mock('../middleware/auth', () => ({
  autenticar: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import pool from '../db';
import router from './compraPagadores';

// Mudar quem paga muda o acerto: não é para qualquer membro da casa.

const query = pool.query as jest.Mock;

function handler(metodo: 'post' | 'patch' | 'delete', path: string) {
  const layer = (router as any).stack.find((l: any) => l.route?.path === path && l.route.methods[metodo]);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

async function chamar(metodo: 'post' | 'patch' | 'delete', path: string) {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  await handler(metodo, path)({ usuario: { id: 1 }, params: { compraId: '5', pessoaId: '2' }, body: { pessoa_id: 2, percentual: 100 } }, res, jest.fn());
  return res;
}

const CASOS = [['post', '/'], ['patch', '/:pessoaId'], ['delete', '/:pessoaId']] as const;

describe('escrita em /compras/{id}/pagadores', () => {
  beforeEach(() => query.mockReset());

  it.each(CASOS)('%s: membro que não lançou nem administra não muda', async (metodo, path) => {
    query.mockResolvedValueOnce({ rows: [{ pode: false, em_acerto: false }] });
    expect((await chamar(metodo, path)).status).toHaveBeenCalledWith(403);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it.each(CASOS)('%s: compra em acerto confirmado não muda', async (metodo, path) => {
    query.mockResolvedValueOnce({ rows: [{ pode: true, em_acerto: true }] });
    expect((await chamar(metodo, path)).status).toHaveBeenCalledWith(409);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('quem paga precisa ser membro da casa', async () => {
    query.mockResolvedValueOnce({ rows: [{ pode: true, em_acerto: false }] }).mockResolvedValueOnce({ rows: [] });
    expect((await chamar('post', '/')).status).toHaveBeenCalledWith(400);
    expect(query).toHaveBeenCalledTimes(2);
  });
});
