// Idempotência de POST /compras e POST /receitas, pelas rotas, contra um
// Postgres de verdade (o DEV local, com a migration 039), sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest idempotenciaLancamentos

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

const KEY = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

descrever('idempotência dos lançamentos (banco real)', () => {
  let servidor: ReturnType<typeof app.listen>;
  let ana: number;
  let bia: number;
  let casa: number;
  let categoria: number;
  let pix: number;
  let banco: number;

  const um = async (sql: string, params: unknown[] = []) => (await db.query(sql, params as any[])).rows[0];
  const pedir = async (caminho: string, corpo: unknown, chave?: string) => {
    const { port } = servidor.address() as AddressInfo;
    const r = await fetch(`http://127.0.0.1:${port}${caminho}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(chave ? { 'Idempotency-Key': chave } : {}) },
      body: JSON.stringify(corpo),
    });
    return { status: r.status, corpo: (await r.json().catch(() => null)) as any };
  };
  const contar = async (tabela: 'compras' | 'receitas') =>
    (await um(`SELECT count(*)::int AS n FROM ${tabela} WHERE casa_id = $1`, [casa])).n;

  const despesa = (extra: Record<string, unknown> = {}) => ({
    casa_id: casa, pessoa_id: ana, categoria_id: categoria, forma_pagamento_id: pix, cartao_conta_id: banco,
    data: '2026-11-10', competencia: 'NOV-26', valor_parcela: 10, total_parcelas: 3, ...extra,
  });
  const receita = (extra: Record<string, unknown> = {}) => ({ casa_id: casa, pessoa_id: ana, valor_liquido: 100, data: '2026-11-10', ...extra });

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
    const comLogin = async (nome: string) =>
      (await um(`INSERT INTO pessoas (nome, supabase_user_id, pais_residencia) VALUES ($1, gen_random_uuid(), 'BR') RETURNING id`, [`${nome} ${sufixo}`])).id;
    ana = await comLogin('Ana');
    bia = await comLogin('Bia');
    casa = (await um(`INSERT INTO casas (nome, moeda) VALUES ($1, 'BRL') RETURNING id`, [`Casa ${sufixo}`])).id;
    await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($1, $3, 'membro')`, [casa, ana, bia]);
    categoria = (await um('SELECT id FROM categorias LIMIT 1')).id;
    pix = (await um(`SELECT id FROM formas_pagamento WHERE nome = 'PIX'`)).id;
    banco = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Banco', 'debito', $1) RETURNING id`, [ana])).id;
    quemChama = ana;
  });
  afterEach(() => db.query('ROLLBACK'));

  it('despesa: o reenvio devolve a mesma resposta e grava uma só (com as parcelas)', async () => {
    const primeira = await pedir('/compras', despesa(), KEY(1));
    const segunda = await pedir('/compras', despesa(), KEY(1));
    expect(primeira.status).toBe(201);
    expect(segunda.status).toBe(201);
    expect(segunda.corpo).toEqual(primeira.corpo);
    expect(await contar('compras')).toBe(1);
    expect((await um('SELECT count(*)::int AS n FROM parcelas WHERE compra_id = $1', [primeira.corpo.id])).n).toBe(3);
  });

  it('despesa: a ordem dos campos no corpo não importa', async () => {
    const corpo = despesa();
    const invertido = Object.fromEntries(Object.entries(corpo).reverse());
    await pedir('/compras', corpo, KEY(2));
    expect((await pedir('/compras', invertido, KEY(2))).status).toBe(201);
    expect(await contar('compras')).toBe(1);
  });

  it('despesa: a mesma chave com outro valor é recusada (422) e nada é gravado', async () => {
    await pedir('/compras', despesa(), KEY(3));
    const r = await pedir('/compras', despesa({ valor_parcela: 99 }), KEY(3));
    expect(r.status).toBe(422);
    expect(await contar('compras')).toBe(1);
  });

  it('despesa: lançamento recusado não consome a chave', async () => {
    const ruim = await pedir('/compras', despesa({ valor_parcela: undefined }), KEY(4));
    expect(ruim.status).toBe(400);
    const boa = await pedir('/compras', despesa(), KEY(4));
    expect(boa.status).toBe(201);
    expect(await contar('compras')).toBe(1);
  });

  it('despesa: sem a chave, cada envio grava (como antes)', async () => {
    await pedir('/compras', despesa());
    await pedir('/compras', despesa());
    expect(await contar('compras')).toBe(2);
  });

  it('despesa: chave que não é UUID é 400', async () => {
    expect((await pedir('/compras', despesa(), 'abc')).status).toBe(400);
    expect(await contar('compras')).toBe(0);
  });

  it('despesa: a mesma chave de outra pessoa é independente', async () => {
    await pedir('/compras', despesa(), KEY(5));
    quemChama = bia;
    const daBia = await pedir('/compras', despesa({ pessoa_id: bia, cartao_conta_id: undefined, forma_pagamento_id: undefined }), KEY(5));
    expect(daBia.status).toBe(201);
    expect(await contar('compras')).toBe(2);
  });

  it('receita: o reenvio devolve a mesma resposta e grava uma só', async () => {
    const primeira = await pedir('/receitas', receita(), KEY(6));
    const segunda = await pedir('/receitas', receita(), KEY(6));
    expect(primeira.status).toBe(201);
    expect(segunda.corpo).toEqual(primeira.corpo);
    expect(await contar('receitas')).toBe(1);
  });

  it('receita: outro conteúdo com a mesma chave é 422; sem chave grava normalmente', async () => {
    await pedir('/receitas', receita(), KEY(7));
    expect((await pedir('/receitas', receita({ valor_liquido: 5 }), KEY(7))).status).toBe(422);
    await pedir('/receitas', receita());
    await pedir('/receitas', receita());
    expect(await contar('receitas')).toBe(3);
  });

  it('a mesma chave em despesa e em receita não se confunde (rota entra no resumo)', async () => {
    await pedir('/compras', despesa(), KEY(8));
    expect((await pedir('/receitas', receita(), KEY(8))).status).toBe(422);
  });

  // ── entrega 3: pagamento de acerto, saque/depósito e estorno ─────────────
  const pagamento = (extra: Record<string, unknown> = {}) => ({ de_pessoa_id: bia, para_pessoa_id: ana, valor: 50, data: '2026-11-10', ...extra });
  const contarPagamentos = async () => (await um('SELECT count(*)::int AS n FROM acerto_pagamentos WHERE casa_id = $1', [casa])).n;

  it('pagamento de acerto: o reenvio devolve o mesmo e grava um só; outro valor é 422', async () => {
    const caminho = `/casas/${casa}/acerto/pagamentos`;
    const primeira = await pedir(caminho, pagamento(), KEY(10));
    const segunda = await pedir(caminho, pagamento(), KEY(10));
    expect(primeira.status).toBe(201);
    expect(segunda.corpo).toEqual(primeira.corpo);
    expect((await pedir(caminho, pagamento({ valor: 51 }), KEY(10))).status).toBe(422);
    expect(await contarPagamentos()).toBe(1);
    await pedir(caminho, pagamento());
    await pedir(caminho, pagamento());
    expect(await contarPagamentos()).toBe(3);
  });

  it('pagamento de acerto: pedido recusado não consome a chave', async () => {
    const caminho = `/casas/${casa}/acerto/pagamentos`;
    expect((await pedir(caminho, pagamento({ valor: -1 }), KEY(11))).status).toBe(400);
    expect((await pedir(caminho, pagamento(), KEY(11))).status).toBe(201);
    expect(await contarPagamentos()).toBe(1);
  });

  it('saque: o reenvio não registra duas vezes', async () => {
    const { port } = servidor.address() as AddressInfo;
    await fetch(`http://127.0.0.1:${port}/auth/me`); // cria a carteira
    const carteira = (await um(`SELECT id FROM cartoes_contas WHERE titular_id = $1 AND tipo = 'dinheiro' AND moeda = 'BRL'`, [ana])).id;
    const saque = { conta_origem_id: banco, conta_destino_id: carteira, valor: 30, data: '2026-11-10' };
    const primeira = await pedir('/transferencias', saque, KEY(12));
    const segunda = await pedir('/transferencias', saque, KEY(12));
    expect(primeira.status).toBe(201);
    expect(segunda.corpo).toEqual(primeira.corpo);
    expect((await um('SELECT count(*)::int AS n FROM transferencias WHERE criada_por_id = $1', [ana])).n).toBe(1);
    expect((await pedir('/transferencias', { ...saque, valor: 31 }, KEY(12))).status).toBe(422);
  });

  it('estorno: o reenvio não registra o valor duas vezes; sem chave, dois parciais iguais passam', async () => {
    const compra = (await pedir('/compras', despesa({ total_parcelas: 1, valor_parcela: 100 }))).corpo;
    const estorno = { valor: 5, data: '2026-11-12' };
    const primeira = await pedir(`/compras/${compra.id}/estornos`, estorno, KEY(13));
    const segunda = await pedir(`/compras/${compra.id}/estornos`, estorno, KEY(13));
    expect(primeira.status).toBe(201);
    expect(segunda.corpo).toEqual(primeira.corpo);
    const estornos = async () => (await um('SELECT count(*)::int AS n FROM compras WHERE estorno_de_id = $1', [compra.id])).n;
    expect(await estornos()).toBe(1);
    await pedir(`/compras/${compra.id}/estornos`, estorno);
    expect(await estornos()).toBe(2);
  });


  // ── entrega 4: contas e receitas recorrentes, metas ─────────────────────
  const despesaFixa = () => ({
    casa_id: casa, categoria_id: categoria, descricao: 'Aluguel', tipo_valor: 'fixo', valor_referencia: 1000,
    periodicidade: 'mensal', dia_esperado: 5, vigente_desde: '2026-01-01',
  });
  const origem = async () => (await um('SELECT id FROM origens_receita LIMIT 1')).id;

  it('despesa fixa: o reenvio grava um contrato só', async () => {
    const primeira = await pedir('/despesas-fixas', despesaFixa(), KEY(30));
    const segunda = await pedir('/despesas-fixas', despesaFixa(), KEY(30));
    expect(primeira.status).toBe(201);
    expect(segunda.corpo).toEqual(primeira.corpo);
    expect((await um('SELECT count(*)::int AS n FROM despesas_fixas WHERE casa_id = $1', [casa])).n).toBe(1);
    expect((await pedir('/despesas-fixas', { ...despesaFixa(), valor_referencia: 1001 }, KEY(30))).status).toBe(422);
  });

  it('receita fixa: o reenvio grava um contrato só', async () => {
    const corpo = { casa_id: casa, origem_id: await origem(), descricao: 'Salário', tipo_confiabilidade: 'fixa', valor_esperado: 5000, periodicidade: 'mensal', dia_esperado_recebimento: 5, vigente_desde: '2026-01-01' };
    const primeira = await pedir('/receitas-fixas', corpo, KEY(31));
    const segunda = await pedir('/receitas-fixas', corpo, KEY(31));
    expect(primeira.status).toBe(201);
    expect(segunda.corpo).toEqual(primeira.corpo);
    expect((await um('SELECT count(*)::int AS n FROM receitas_fixas WHERE casa_id = $1', [casa])).n).toBe(1);
  });

  it('meta: o reenvio grava uma só', async () => {
    const corpo = { objetivo: 'Viagem', meta: 1000, valor_atual: 100, casa_id: casa };
    const primeira = await pedir('/metas', corpo, KEY(32));
    const segunda = await pedir('/metas', corpo, KEY(32));
    expect(primeira.status).toBe(201);
    expect(segunda.corpo).toEqual(primeira.corpo);
    expect((await um('SELECT count(*)::int AS n FROM metas WHERE casa_id = $1', [casa])).n).toBe(1);
  });
});
