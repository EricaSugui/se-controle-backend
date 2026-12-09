// Rotas da compra paga por mais de um meio (HTTP real, banco real, sempre em ROLLBACK):
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest comprasGrupos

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

const KEY = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

descrever('compra paga por dois meios, pelas rotas (banco real)', () => {
  let servidor: ReturnType<typeof app.listen>;
  let ana: number;
  let casa: number;
  let corpo: Record<string, unknown>;

  const um = async (sql: string, params: unknown[] = []) => (await db.query(sql, params as any[])).rows[0];
  const chamar = async (metodo: string, caminho: string, body?: unknown, chave?: string) => {
    const { port } = servidor.address() as AddressInfo;
    const r = await fetch(`http://127.0.0.1:${port}${caminho}`, {
      method: metodo,
      headers: { 'Content-Type': 'application/json', ...(chave ? { 'Idempotency-Key': chave } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, corpo: (await r.json().catch(() => null)) as any };
  };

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
    ana = (await um(`INSERT INTO pessoas (nome, supabase_user_id, pais_residencia) VALUES ($1, gen_random_uuid(), 'BR') RETURNING id`, [`Ana ${sufixo}`])).id;
    casa = (await um(`INSERT INTO casas (nome, moeda) VALUES ($1, 'BRL') RETURNING id`, [`Casa ${sufixo}`])).id;
    await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin')`, [casa, ana]);
    const categoria = (await um('SELECT id FROM categorias LIMIT 1')).id;
    const a = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Flash', 'debito', $1) RETURNING id`, [ana])).id;
    const b = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Banco', 'debito', $1) RETURNING id`, [ana])).id;
    quemChama = ana;
    corpo = {
      casa_id: casa, pessoa_id: ana, categoria_id: categoria, descricao: 'Mercado', data: '2026-11-10', competencia: 'NOV-26',
      total: 150, meios: [{ cartao_conta_id: a, valor: 100 }, { cartao_conta_id: b, valor: 50 }],
    };
  });
  afterEach(() => db.query('ROLLBACK'));

  const contar = async () => (await um('SELECT count(*)::int AS n FROM compras WHERE casa_id = $1', [casa])).n;

  it('cria, lê e exclui o conjunto; o reenvio com a mesma chave não duplica', async () => {
    const primeira = await chamar('POST', '/compras/grupos', corpo, KEY(1));
    const segunda = await chamar('POST', '/compras/grupos', corpo, KEY(1));
    expect(primeira.status).toBe(201);
    expect(segunda.corpo.grupo_id).toBe(primeira.corpo.grupo_id);
    expect(await contar()).toBe(2);

    const lido = await chamar('GET', `/compras/grupos/${primeira.corpo.grupo_id}`);
    expect(lido.status).toBe(200);
    expect(lido.corpo.total).toBe(150);
    expect(lido.corpo.partes).toHaveLength(2);

    const parte = await chamar('GET', `/compras/${lido.corpo.partes[0].id}`);
    expect(parte.corpo).toMatchObject({ grupo_partes: 2, grupo_posicao: 1 });
    expect(parte.corpo.partes_do_grupo).toHaveLength(2);

    const lista = await chamar('GET', '/compras?competencia=NOV-26');
    expect(lista.corpo.filter((c: any) => c.grupo_id === primeira.corpo.grupo_id).map((c: any) => [c.grupo_partes, c.grupo_posicao, c.valor_total]).sort((x: number[], y: number[]) => x[1] - y[1])).toEqual([[2, 1, 100], [2, 2, 50]]);
    const caixa = await chamar('GET', '/compras/caixa?de=2026-11-01&ate=2026-11-30');
    expect(caixa.corpo.every((c: any) => c.grupo_id === primeira.corpo.grupo_id && c.grupo_partes === 2)).toBe(true);

    expect((await chamar('DELETE', `/compras/grupos/${primeira.corpo.grupo_id}`)).status).toBe(204);
    expect(await contar()).toBe(0);
    expect((await chamar('GET', `/compras/grupos/${primeira.corpo.grupo_id}`)).status).toBe(404);
  });

  it('mesma chave com outro conteúdo é recusada, e total errado é 400 sem gravar', async () => {
    await chamar('POST', '/compras/grupos', corpo, KEY(2));
    expect((await chamar('POST', '/compras/grupos', { ...corpo, descricao: 'Outra' }, KEY(2))).status).toBe(422);
    expect((await chamar('POST', '/compras/grupos', { ...corpo, total: 10 }, KEY(3))).status).toBe(400);
    expect(await contar()).toBe(2);
  });

  it('a despesa de um meio só segue sem marca', async () => {
    const r = await chamar('POST', '/compras', { casa_id: casa, pessoa_id: ana, categoria_id: corpo.categoria_id, data: '2026-11-10', competencia: 'NOV-26', valor_parcela: 10 });
    const lida = await chamar('GET', `/compras/${r.corpo.id}`);
    expect(lida.corpo.grupo_id).toBeNull();
    expect(lida.corpo.partes_do_grupo).toBeNull();
  });

  it('id que não é UUID é 400', async () => {
    expect((await chamar('GET', '/compras/grupos/abc')).status).toBe(400);
  });

  it('edita o conjunto pela rota e aplica a decisão fiscal a todas as partes', async () => {
    const criada = await chamar('POST', '/compras/grupos', corpo, KEY(4));
    const [a, b] = criada.corpo.partes;
    const meios = corpo.meios as { cartao_conta_id: number }[];
    const depois = await chamar('PUT', `/compras/grupos/${criada.corpo.grupo_id}`, {
      ...corpo, descricao: 'Feira', total: 130,
      meios: [{ id: a.id, cartao_conta_id: meios[0].cartao_conta_id, valor: 80 }, { id: b.id, cartao_conta_id: meios[1].cartao_conta_id, valor: 50, total_parcelas: 2 }],
    });
    expect(depois.status).toBe(200);
    const lido = await chamar('GET', `/compras/grupos/${criada.corpo.grupo_id}`);
    expect(lido.corpo).toMatchObject({ descricao: 'Feira', total: 130 });

    const fiscal = await chamar('PUT', `/compras/grupos/${criada.corpo.grupo_id}/fiscal`, { fiscal_status: 'nao_dedutivel' });
    expect(fiscal.status).toBe(200);
    const marcas = await db.query('SELECT fiscal_status FROM compras WHERE grupo_id = $1', [criada.corpo.grupo_id]);
    expect(marcas.rows.map((r) => r.fiscal_status)).toEqual(['nao_dedutivel', 'nao_dedutivel']);
    expect((await chamar('PUT', `/compras/grupos/${criada.corpo.grupo_id}/fiscal`, {})).status).toBe(400);
    expect((await chamar('PUT', '/compras/grupos/20000000-0000-4000-8000-0000000000ff', { ...corpo })).status).toBe(404);
  });

  it('junta duas despesas já lançadas pela rota, com prévia', async () => {
    const meios = corpo.meios as { cartao_conta_id: number }[];
    const nova = async (conta: number, descricao: string) => (await chamar('POST', '/compras', {
      casa_id: casa, pessoa_id: ana, categoria_id: corpo.categoria_id, descricao, cartao_conta_id: conta,
      data: '2026-11-10', competencia: 'NOV-26', valor_parcela: 10,
    })).corpo.id as number;
    const a = await nova(meios[0].cartao_conta_id, 'Mercado');
    const b = await nova(meios[1].cartao_conta_id, 'Feira');
    const previa = await chamar('GET', `/compras/grupos/juntar/previa?ids=${a},${b}&principal=${a}`);
    expect(previa.status).toBe(200);
    expect(previa.corpo.mudancas.map((m: any) => m.campo)).toEqual(['descricao']);
    const r = await chamar('POST', '/compras/grupos/juntar', { compra_ids: [a, b], principal_id: a }, KEY(5));
    const de_novo = await chamar('POST', '/compras/grupos/juntar', { compra_ids: [a, b], principal_id: a }, KEY(5));
    expect(r.status).toBe(200);
    expect(de_novo.corpo.grupo_id).toBe(r.corpo.grupo_id);
    expect((await chamar('GET', `/compras/grupos/${r.corpo.grupo_id}`)).corpo.partes).toHaveLength(2);
    expect((await chamar('POST', '/compras/grupos/juntar', { compra_ids: [a], principal_id: a })).status).toBe(400);
  });
});
