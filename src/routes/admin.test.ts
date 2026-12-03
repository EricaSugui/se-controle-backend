jest.mock('../db', () => ({ __esModule: true, default: { query: jest.fn() } }));
jest.mock('../config/supabase', () => ({ getSupabaseUser: jest.fn() }));

import fs from 'fs';
import path from 'path';
import pool from '../db';
import { adminSistema, autenticar } from '../middleware/auth';
import router from './admin';

const consulta = pool.query as jest.Mock;

function handler(caminho: string, metodo: 'get' | 'post' | 'put' | 'delete') {
  const layer = (router as any).stack.find((i: any) => i.route?.path === caminho && i.route.methods[metodo]);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
function criarRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.end = jest.fn().mockReturnValue(res);
  return res;
}
async function chamar(caminho: string, metodo: 'get' | 'post' | 'put' | 'delete', req: object) {
  const res = criarRes();
  await handler(caminho, metodo)({ params: {}, body: {}, usuario: { id: 9 }, ...req }, res, jest.fn());
  return res;
}

describe('painel de administradora', () => {
  beforeEach(() => consulta.mockReset().mockResolvedValue({ rows: [] }));

  it('todas as rotas passam por autenticar e adminSistema antes', () => {
    const stack = (router as any).stack;
    expect(stack.slice(0, 2).map((l: any) => l.handle)).toEqual([autenticar, adminSistema]);
  });

  // quem administra não vê dado financeiro nem arquivo de ninguém
  it('só consulta as tabelas do painel (e o nome de quem fez a mudança)', () => {
    const fontes = ['admin.ts', '../services/painel/grupos.ts'].map((f) => fs.readFileSync(path.join(__dirname, f), 'utf8'));
    const tabelas = new Set(fontes.flatMap((f) => [...f.matchAll(/\b(?:FROM|JOIN|INTO|UPDATE)\s+([a-z_]+)/g)].map((m) => m[1])));
    expect([...tabelas].sort()).toEqual(['grupo_membros', 'grupo_recursos', 'grupos', 'pessoas', 'usos_de_recurso']);
    expect(fontes.join('')).not.toMatch(/comprovantes\/servico|resumoFinanceiro|armazenamento/);
  });

  it('inclui no grupo guardando o e-mail em minúsculas e quem incluiu', async () => {
    consulta.mockResolvedValue({ rows: [{ id: 1 }] });
    const res = await chamar('/grupos/:id/membros', 'post', { params: { id: '1' }, body: { email: '  Fulana@Exemplo.test ' } });
    expect(consulta.mock.calls[1][1]).toEqual([1, 'fulana@exemplo.test', 9]);
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it.each(['', 'sem-arroba', 'a@b', 'a@b.com, c@d.com', '*'])('recusa o e-mail "%s" sem tocar no banco', async (email) => {
    const res = await chamar('/grupos/:id/membros', 'post', { params: { id: '1' }, body: { email } });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(consulta).not.toHaveBeenCalled();
  });

  it('grupo inexistente ou excluído: 404', async () => {
    const res = await chamar('/grupos/:id/membros', 'post', { params: { id: '5' }, body: { email: 'fulana@exemplo.test' } });
    expect(res.status).toHaveBeenCalledWith(404);
    expect(consulta).toHaveBeenCalledTimes(1);
  });

  it('nome repetido: 409; nome vazio: 400', async () => {
    expect((await chamar('/grupos', 'post', { body: { nome: 'VIP' } })).status).toHaveBeenCalledWith(409);
    expect((await chamar('/grupos', 'post', { body: { nome: '   ' } })).status).toHaveBeenCalledWith(400);
  });

  it.each([
    ['outro_recurso', { ligado: true }],
    ['leitura_nota', { ligado: 'sim' }],
  ])('recusa o pedido de recurso %s %j', async (recurso, body) => {
    const res = await chamar('/grupos/:id/recursos/:recurso', 'put', { params: { id: '1', recurso }, body });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(consulta).not.toHaveBeenCalled();
  });
});
