// App instalado na tela de início (iPhone e iPad), pela rota /auth/me, contra um Postgres de verdade
// (o DEV local, com a migration 058), sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest appInstalado
import type { AddressInfo } from 'net';
import { Client } from 'pg';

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
    req.usuario = { id: quemChama, fuso_horario: 'America/Sao_Paulo' };
    next();
  },
  adminSistema: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import app from '../app';
import { esquecerEstadoDaManutencao } from '../services/manutencao';
import { hojeNoFuso } from '../utils/fuso';

descrever('app instalado na tela de início (banco real)', () => {
  let servidor: ReturnType<typeof app.listen>;
  const um = async (sql: string, params: unknown[] = []) => (await db.query(sql, params as any[])).rows[0];
  const me = async (instalado?: string) => {
    const { port } = servidor.address() as AddressInfo;
    const r = await fetch(`http://127.0.0.1:${port}/auth/me`, { headers: instalado ? { 'X-App-Instalado': instalado } : {} });
    return { status: r.status, corpo: (await r.json()) as any };
  };
  const aberturas = async () =>
    (await db.query('SELECT aparelho, ultimo_dia::text AS dia FROM aberturas_app_instalado WHERE pessoa_id = $1 ORDER BY aparelho', [quemChama])).rows;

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
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    quemChama = (await um(`INSERT INTO pessoas (nome, supabase_user_id, pais_residencia) VALUES ($1, gen_random_uuid(), 'BR') RETURNING id`, [`Ana ${sufixo}`])).id;
    esquecerEstadoDaManutencao();
  });
  afterEach(async () => {
    await db.query('ROLLBACK');
    esquecerEstadoDaManutencao();
  });

  it('pelo navegador, não grava nada e diz que não há app instalado', async () => {
    const { status, corpo } = await me();
    expect(status).toBe(200);
    expect(corpo.app_instalado).toEqual({ iphone: null, ipad: null });
    expect(await aberturas()).toEqual([]);
  });

  it('pelo app instalado, anota o dia por tipo de aparelho e devolve as datas', async () => {
    const hoje = hojeNoFuso('America/Sao_Paulo');
    await me('iphone');
    await me('iphone');
    const { corpo } = await me('IPad');
    expect(await aberturas()).toEqual([{ aparelho: 'ipad', dia: hoje }, { aparelho: 'iphone', dia: hoje }]);
    expect(corpo.app_instalado).toEqual({ iphone: hoje, ipad: hoje });
  });

  it('atualiza o dia antigo e ignora cabeçalho desconhecido', async () => {
    await db.query(`INSERT INTO aberturas_app_instalado (pessoa_id, aparelho, ultimo_dia) VALUES ($1, 'iphone', '2026-01-02')`, [quemChama]);
    await me('android');
    expect(await aberturas()).toEqual([{ aparelho: 'iphone', dia: '2026-01-02' }]);
    const { corpo } = await me('iphone');
    expect(corpo.app_instalado.iphone).toBe(hojeNoFuso('America/Sao_Paulo'));
  });

  it('durante a manutenção, não grava, mas ainda devolve o que já sabia', async () => {
    await db.query(`INSERT INTO aberturas_app_instalado (pessoa_id, aparelho, ultimo_dia) VALUES ($1, 'ipad', '2026-01-02')`, [quemChama]);
    await db.query('UPDATE manutencao SET ativa = true');
    esquecerEstadoDaManutencao();
    const { status, corpo } = await me('iphone');
    expect(status).toBe(200);
    expect(await aberturas()).toEqual([{ aparelho: 'ipad', dia: '2026-01-02' }]);
    expect(corpo.app_instalado).toEqual({ iphone: null, ipad: '2026-01-02' });
  });
});
