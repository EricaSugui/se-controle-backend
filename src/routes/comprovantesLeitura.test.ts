jest.mock('../db', () => ({ __esModule: true, default: { query: jest.fn(), connect: jest.fn() } }));
jest.mock('../middleware/auth', () => ({ autenticar: (_req: unknown, _res: unknown, next: () => void) => next() }));
jest.mock('../services/comprovantes/servico', () => ({ ...jest.requireActual('../services/comprovantes/servico'), lerNota: jest.fn() }));

import router from './comprovantes';
import pool from '../db';
import { lerNota } from '../services/comprovantes/servico';

function handler(path: string, metodo: 'get' | 'post') {
  const layer = (router as any).stack.find((i: any) => i.route?.path === path && i.route.methods[metodo]);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
function criarRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

describe('leitura da nota só para quem foi liberado', () => {
  const antes = { ...process.env };
  beforeEach(() => {
    process.env.AZURE_DI_ENDPOINT = 'https://exemplo.test/';
    process.env.AZURE_DI_KEY = 'chave-de-teste';
    process.env.AZURE_DI_LIBERADOS = 'fulana@exemplo.test';
    (lerNota as jest.Mock).mockReset().mockResolvedValue({ id: 1 });
    // fora de qualquer grupo, salvo quando o teste disser
    (pool.query as jest.Mock).mockReset().mockResolvedValue({ rows: [] });
  });
  afterAll(() => {
    process.env = antes;
  });

  it.each([
    ['fulana@exemplo.test', true],
    ['cicrana@exemplo.test', false],
  ])('GET /recursos para %s: %s', async (emailDoLogin, esperado) => {
    const res = criarRes();
    await handler('/recursos', 'get')({ emailDoLogin }, res, jest.fn());
    expect(res.json).toHaveBeenCalledWith({ envio: false, leitura: esperado });
  });

  it('o e-mail do cadastro não vale: só o do login', async () => {
    const res = criarRes();
    await handler('/recursos', 'get')({ usuario: { id: 7, email: 'fulana@exemplo.test' }, emailDoLogin: 'cicrana@exemplo.test' }, res, jest.fn());
    expect(res.json).toHaveBeenCalledWith({ envio: false, leitura: false });
  });

  it('envio de comprovante: fora do grupo, 403; no grupo, aparece em /recursos', async () => {
    const res = criarRes();
    await handler('/', 'post')({ body: {}, usuario: { id: 7 }, emailDoLogin: 'cicrana@exemplo.test' }, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0]).toMatchObject({ codigo: 'envio_nao_liberado' });
    (pool.query as jest.Mock).mockResolvedValue({ rows: [{}] });
    const liberado = criarRes();
    await handler('/recursos', 'get')({ emailDoLogin: 'cicrana@exemplo.test' }, liberado, jest.fn());
    expect(liberado.json).toHaveBeenCalledWith({ envio: true, leitura: true });
  });

  it('quem não foi liberado recebe 403 e nada vai para a leitura', async () => {
    const res = criarRes();
    await handler('/:id/ler', 'post')({ params: { id: '1' }, usuario: { id: 7 }, emailDoLogin: 'cicrana@exemplo.test' }, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0]).toMatchObject({ codigo: 'leitura_nao_liberada' });
    expect(lerNota).not.toHaveBeenCalled();
  });

  it('quem está num grupo com a leitura também lê, e o uso é contado sem pessoa nem arquivo', async () => {
    (pool.query as jest.Mock).mockResolvedValue({ rows: [{}] });
    const res = criarRes();
    await handler('/:id/ler', 'post')({ params: { id: '1' }, usuario: { id: 7 }, emailDoLogin: 'cicrana@exemplo.test' }, res, jest.fn());
    expect(res.json).toHaveBeenCalledWith({ id: 1 });
    expect((pool.query as jest.Mock).mock.calls.slice(-1)[0]).toEqual(['INSERT INTO usos_de_recurso (recurso) VALUES ($1)', ['leitura_nota']]);
  });

  it('quem foi liberado lê', async () => {
    const res = criarRes();
    await handler('/:id/ler', 'post')({ params: { id: '1' }, usuario: { id: 7 }, emailDoLogin: 'fulana@exemplo.test' }, res, jest.fn());
    expect(lerNota).toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ id: 1 });
  });
});
