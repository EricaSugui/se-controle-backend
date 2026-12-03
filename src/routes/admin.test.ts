jest.mock('../db', () => ({ __esModule: true, default: { query: jest.fn() } }));
jest.mock('../config/supabase', () => ({ getSupabaseUser: jest.fn() }));

import fs from 'fs';
import path from 'path';
import pool from '../db';
import { adminSistema, autenticar } from '../middleware/auth';
import router from './admin';

const consulta = pool.query as jest.Mock;

function handler(caminho: string, metodo: 'get' | 'post' | 'delete') {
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

describe('painel de administradora', () => {
  beforeEach(() => consulta.mockReset());

  it('todas as rotas passam por autenticar e adminSistema antes', () => {
    const stack = (router as any).stack;
    expect(stack.slice(0, 2).map((l: any) => l.handle)).toEqual([autenticar, adminSistema]);
  });

  // quem administra não vê dado financeiro nem arquivo de ninguém
  it('só consulta as tabelas do painel (e o nome de quem liberou)', () => {
    const fontes = ['admin.ts', '../services/painel/liberacoes.ts'].map((f) => fs.readFileSync(path.join(__dirname, f), 'utf8'));
    const tabelas = new Set(fontes.flatMap((f) => [...f.matchAll(/\b(?:FROM|JOIN|INTO|UPDATE)\s+([a-z_]+)/g)].map((m) => m[1])));
    expect([...tabelas].sort()).toEqual(['liberacoes', 'pessoas', 'usos_de_recurso']);
    expect(fontes.join('')).not.toMatch(/comprovantes\/servico|resumoFinanceiro|armazenamento/);
  });

  it('libera guardando o e-mail em minúsculas e quem liberou', async () => {
    consulta.mockResolvedValue({ rows: [{ id: 1, email: 'fulana@exemplo.test' }] });
    const res = criarRes();
    await handler('/leitura-da-nota/liberacoes', 'post')({ body: { email: '  Fulana@Exemplo.test ' }, usuario: { id: 9 } }, res, jest.fn());
    expect(consulta.mock.calls[0][1]).toEqual(['leitura_nota', 'fulana@exemplo.test', 9]);
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it.each(['', 'sem-arroba', 'a@b', 'a@b.com, c@d.com', '*'])('recusa o e-mail "%s" sem tocar no banco', async (email) => {
    const res = criarRes();
    await handler('/leitura-da-nota/liberacoes', 'post')({ body: { email }, usuario: { id: 9 } }, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400);
    expect(consulta).not.toHaveBeenCalled();
  });

  it('e-mail já liberado: 409', async () => {
    consulta.mockResolvedValue({ rows: [] });
    const res = criarRes();
    await handler('/leitura-da-nota/liberacoes', 'post')({ body: { email: 'fulana@exemplo.test' }, usuario: { id: 9 } }, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(409);
  });

  it('revogar o que não está ativo: 404', async () => {
    consulta.mockResolvedValue({ rows: [] });
    const res = criarRes();
    await handler('/leitura-da-nota/liberacoes/:id', 'delete')({ params: { id: '3' }, usuario: { id: 9 } }, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(404);
  });
});
