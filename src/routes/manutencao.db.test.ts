// Manutenção parcial, pelas rotas, contra um Postgres de verdade (o DEV local, com a
// migration 055), sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest manutencao

import type { AddressInfo } from 'net';
import { Client, types } from 'pg';

types.setTypeParser(1700, (v) => parseFloat(v));

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

const db = new Client({ connectionString: URL });
jest.mock('../db', () => {
  const query = (sql: string, params?: unknown[]) =>
    /^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(sql) ? Promise.resolve({ rows: [] }) : db.query(sql, params as any[]);
  return { __esModule: true, default: { query, connect: async () => ({ query, release: () => undefined }) } };
});

let quemChama = 0;
jest.mock('../middleware/auth', () => ({
  autenticar: (req: any, _res: unknown, next: () => void) => {
    req.usuario = { id: quemChama };
    next();
  },
  adminSistema: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import app from '../app';
import { esquecerEstadoDaManutencao } from '../services/manutencao';

descrever('manutenção parcial (banco real)', () => {
  let servidor: ReturnType<typeof app.listen>;
  let casa: number;

  const um = async (sql: string, params: unknown[] = []) => (await db.query(sql, params as any[])).rows[0];
  const pedir = async (metodo: string, caminho: string, corpo?: unknown) => {
    const { port } = servidor.address() as AddressInfo;
    const r = await fetch(`http://127.0.0.1:${port}${caminho}`, {
      method: metodo,
      headers: { 'Content-Type': 'application/json' },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
    });
    return { status: r.status, corpo: (await r.json().catch(() => null)) as any };
  };
  const ligar = async (mensagem: string | null = null) => {
    await db.query('UPDATE manutencao SET ativa = true, desde = now(), mensagem = $1', [mensagem]);
    esquecerEstadoDaManutencao();
  };
  const despesa = async () =>
    pedir('POST', '/compras', {
      casa_id: casa, pessoa_id: quemChama, categoria_id: (await um('SELECT id FROM categorias LIMIT 1')).id,
      forma_pagamento_id: (await um(`SELECT id FROM formas_pagamento WHERE nome = 'PIX'`)).id,
      data: '2026-11-10', competencia: 'NOV-26', valor_parcela: 10,
    });

  beforeAll(async () => {
    await db.connect();
    servidor = app.listen(0);
  });
  afterAll(async () => {
    servidor.close();
    await db.end();
  });
  beforeEach(async () => {
    await db.query('BEGIN');
    esquecerEstadoDaManutencao();
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    quemChama = (await um(`INSERT INTO pessoas (nome, pais_residencia) VALUES ($1, 'BR') RETURNING id`, [`Ana ${sufixo}`])).id;
    casa = (await um(`INSERT INTO casas (nome, moeda) VALUES ($1, 'BRL') RETURNING id`, [`Casa ${sufixo}`])).id;
    await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin')`, [casa, quemChama]);
  });
  afterEach(async () => {
    await db.query('ROLLBACK');
    esquecerEstadoDaManutencao();
  });

  it('desligada: grava normalmente e a saúde diz que não há manutenção', async () => {
    expect((await despesa()).status).toBe(201);
    expect((await pedir('GET', '/health/manutencao')).corpo).toEqual({ ativa: false, mensagem: null, desde: null });
  });

  it('ligada: recusa a gravação com 503 e o código, e a leitura continua', async () => {
    await ligar('Voltamos às 21h.');
    const recusada = await despesa();
    expect(recusada.status).toBe(503);
    expect(recusada.corpo).toEqual({
      codigo: 'manutencao',
      erro: 'O Tenência está em manutenção: dá para consultar, mas não para lançar ou alterar agora. Voltamos às 21h.',
    });
    expect((await um('SELECT count(*)::int AS n FROM compras WHERE casa_id = $1', [casa])).n).toBe(0);
    expect((await pedir('DELETE', `/casas/${casa}`)).status).toBe(503);
    expect((await pedir('GET', `/compras?casa_id=${casa}&competencia=NOV-26`)).status).toBe(200);

    const saude = (await pedir('GET', '/health/manutencao')).corpo;
    expect(saude.ativa).toBe(true);
    expect(saude.mensagem).toContain('Voltamos às 21h.');
    expect(saude.desde).not.toBeNull();
  });

  it('ligada: /auth/me não cria o espaço pessoal nem a carteira', async () => {
    await ligar();
    expect((await pedir('GET', '/auth/me')).status).toBe(200);
    expect((await um('SELECT count(*)::int AS n FROM casas WHERE dono_pessoa_id = $1', [quemChama])).n).toBe(0);
    expect((await um(`SELECT count(*)::int AS n FROM cartoes_contas WHERE titular_id = $1 AND tipo = 'dinheiro'`, [quemChama])).n).toBe(0);

    await db.query('UPDATE manutencao SET ativa = false');
    esquecerEstadoDaManutencao();
    await pedir('GET', '/auth/me');
    expect((await um('SELECT count(*)::int AS n FROM casas WHERE dono_pessoa_id = $1', [quemChama])).n).toBe(1);
  });
});
