// Compra paga por mais de um meio (banco real, numa transação desfeita no fim).
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest compraEmGrupo

import { Client, types } from 'pg';

types.setTypeParser(1700, (v) => parseFloat(v));

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

const mockDb = new Client({ connectionString: URL });
jest.mock('../db', () => {
  const query = (sql: string, params?: unknown[]) =>
    /^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(sql) ? Promise.resolve({ rows: [] }) : mockDb.query(sql, params as any[]);
  return { __esModule: true, default: { query, connect: async () => ({ query, release: () => undefined }) } };
});

import { cancelarGrupo, criarGrupo, dividirEmParcelas, ErroGrupo, lerGrupo } from './compraEmGrupo';
import { confirmarAcerto } from './relatorioAcerto';

describe('dividirEmParcelas', () => {
  it('a primeira parcela absorve os centavos', () => {
    expect(dividirEmParcelas(10000, 3)).toEqual([33.34, 33.33, 33.33]);
    expect(dividirEmParcelas(5000, 1)).toEqual([50]);
  });
});

descrever('compra paga por mais de um meio (banco real)', () => {
  let ana: number;
  let bia: number;
  let casaId: number;
  let categoria: number;
  let debito: number;
  let cartao: number;
  let contaDaBia: number;

  const um = async (sql: string, params: unknown[]) => (await mockDb.query(sql, params as any[])).rows[0];
  const cliente = mockDb as any;

  const corpo = (extra: Record<string, unknown> = {}) => ({
    casa_id: casaId, pessoa_id: ana, categoria_id: categoria, descricao: 'Mercado', data: '2026-07-05', competencia: 'JUL-26',
    total: 100,
    meios: [{ cartao_conta_id: debito, valor: 60 }, { cartao_conta_id: cartao, valor: 40, total_parcelas: 3 }],
    ...extra,
  });
  const quantas = async () => (await um('SELECT count(*)::int AS n FROM compras WHERE casa_id = $1', [casaId])).n;

  beforeAll(() => mockDb.connect());
  afterAll(() => mockDb.end());
  beforeEach(async () => {
    await mockDb.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    ana = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Ana ${sufixo}`])).id;
    bia = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Bia ${sufixo}`])).id;
    debito = (await um(
      `INSERT INTO cartoes_contas (nome, tipo, titular_id, saldo_base, saldo_base_data) VALUES ('Conta', 'debito', $1, 1000, '2026-06-30') RETURNING id`, [ana]
    )).id;
    cartao = (await um(
      `INSERT INTO cartoes_contas (nome, tipo, titular_id, conta_debito_id, dia_fechamento, dia_vencimento)
       VALUES ('Cartão', 'credito', $1, $2, 1, 10) RETURNING id`, [ana, debito]
    )).id;
    contaDaBia = (await um(
      `INSERT INTO cartoes_contas (nome, tipo, titular_id, saldo_base, saldo_base_data) VALUES ('Conta Bia', 'debito', $1, 1000, '2026-06-30') RETURNING id`, [bia]
    )).id;
    casaId = (await um('INSERT INTO casas (nome) VALUES ($1) RETURNING id', [`Casa ${sufixo}`])).id;
    await mockDb.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($1, $3, 'membro')`, [casaId, ana, bia]);
    await mockDb.query(
      `INSERT INTO percentuais_custeio (casa_id, pessoa_id, competencia, percentual) VALUES ($1, $2, 'JUL-26', 50), ($1, $3, 'JUL-26', 50)`, [casaId, ana, bia]
    );
    categoria = (await um('INSERT INTO categorias (nome) VALUES ($1) RETURNING id', [`Compras ${sufixo}`])).id;
  });
  afterEach(() => mockDb.query('ROLLBACK'));

  it('cria uma despesa por meio, no mesmo grupo, com as parcelas certas', async () => {
    const r = await criarGrupo(cliente, ana, corpo());
    expect(r.partes).toHaveLength(2);
    expect(new Set(r.partes.map((p: any) => p.grupo_id)).size).toBe(1);
    const grupo = (await lerGrupo(cliente, ana, r.grupo_id))!;
    expect(grupo.total).toBe(100);
    expect(grupo.partes.map((p) => p.valor)).toEqual([60, 40]);
    expect(grupo.partes[1].parcelas.map((p) => p.valor)).toEqual([13.34, 13.33, 13.33]);
    const faturas = await mockDb.query('SELECT count(*)::int AS n FROM parcelas WHERE compra_id = $1 AND fatura_id IS NOT NULL', [grupo.partes[1].id]);
    expect(faturas.rows[0].n).toBe(3);
  });

  it('aceita o valor de cada parcela, desde que feche com o meio', async () => {
    const r = await criarGrupo(cliente, ana, corpo({
      meios: [{ cartao_conta_id: debito, valor: 60 }, { cartao_conta_id: cartao, valor: 40, total_parcelas: 3, parcelas: [13.33, 13.33, 13.34] }],
    }));
    const grupo = (await lerGrupo(cliente, ana, r.grupo_id))!;
    expect(grupo.partes[1].parcelas.map((p) => p.valor)).toEqual([13.33, 13.33, 13.34]);
    await expect(criarGrupo(cliente, ana, corpo({
      meios: [{ cartao_conta_id: debito, valor: 60 }, { cartao_conta_id: cartao, valor: 40, total_parcelas: 2, parcelas: [10, 10] }],
    }))).rejects.toMatchObject({ status: 400 });
  });

  it.each([
    ['a soma dos meios não fecha com o total', { total: 99 }],
    ['um só meio', { meios: [{ cartao_conta_id: 0, valor: 100 }] }],
    ['meio sem valor', { meios: [{ cartao_conta_id: 1, valor: 0 }, { cartao_conta_id: 2, valor: 100 }] }],
    ['outra moeda', { moeda_original: 'USD' }],
  ])('recusa: %s', async (_nome, extra) => {
    await expect(criarGrupo(cliente, ana, corpo(extra))).rejects.toBeInstanceOf(ErroGrupo);
    expect(await quantas()).toBe(0);
  });

  it('recusa a mesma conta em dois meios, sem gravar nada', async () => {
    await mockDb.query('SAVEPOINT s');
    await expect(criarGrupo(cliente, ana, corpo({
      meios: [{ cartao_conta_id: debito, valor: 60 }, { cartao_conta_id: debito, valor: 40 }],
    }))).rejects.toMatchObject({ status: 400 });
    await mockDb.query('ROLLBACK TO s');
    expect(await quantas()).toBe(0);
  });

  it('recusa conta de outra pessoa que a Ana não alcança, sem gravar nada', async () => {
    await mockDb.query('SAVEPOINT s');
    await expect(criarGrupo(cliente, ana, corpo({
      meios: [{ cartao_conta_id: debito, valor: 60 }, { cartao_conta_id: contaDaBia, valor: 40 }],
    }))).rejects.toMatchObject({ status: 400 });
    await mockDb.query('ROLLBACK TO s');
    expect(await quantas()).toBe(0);
  });

  it('só as partes ativas contam; a marca some quando sobra uma', async () => {
    const r = await criarGrupo(cliente, ana, corpo());
    const [a, b] = r.partes;
    await mockDb.query("UPDATE compras SET status = 'cancelada' WHERE id = $1", [b.id]);
    const grupo = (await lerGrupo(cliente, ana, r.grupo_id))!;
    expect(grupo.partes.map((p) => p.id)).toEqual([a.id]);
    expect(grupo.total).toBe(60);
  });

  it('quem não é da casa não enxerga o conjunto', async () => {
    const r = await criarGrupo(cliente, ana, corpo());
    const fora = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Fora ${Date.now()}`])).id;
    expect(await lerGrupo(cliente, fora, r.grupo_id)).toBeNull();
  });

  it('excluir o conjunto antes do acerto apaga as partes', async () => {
    const r = await criarGrupo(cliente, ana, corpo());
    expect(await cancelarGrupo(cliente, ana, r.grupo_id)).toEqual({ partes: 2, estornadas: 0 });
    expect(await quantas()).toBe(0);
  });

  it('excluir o conjunto depois do acerto gera um estorno por parte', async () => {
    const r = await criarGrupo(cliente, ana, corpo());
    await confirmarAcerto(casaId, ana, `teste-grupo-${Date.now()}`);
    expect(await cancelarGrupo(cliente, ana, r.grupo_id)).toEqual({ partes: 2, estornadas: 2 });
    const { rows } = await mockDb.query('SELECT DISTINCT origem_id FROM acerto_ajustes WHERE casa_id = $1', [casaId]);
    expect(rows.map((x) => x.origem_id).sort()).toEqual(r.partes.map((p: any) => p.id).sort());
  });

  it('não exclui o conjunto de quem não pode', async () => {
    const r = await criarGrupo(cliente, ana, corpo());
    await expect(cancelarGrupo(cliente, bia, r.grupo_id)).rejects.toMatchObject({ status: 403 });
  });
});
