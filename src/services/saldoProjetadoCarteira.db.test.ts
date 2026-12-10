// A carteira de dinheiro vivo na projeção (entrega 6), contra um Postgres de verdade, sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest saldoProjetadoCarteira

import { Client, types } from 'pg';

types.setTypeParser(1700, (v) => parseFloat(v));

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

const db = new Client({ connectionString: URL });
jest.mock('../db', () => ({
  __esModule: true,
  default: { query: (sql: string, params?: unknown[]) => db.query(sql, params as any[]) },
}));

import { calcularSaldoProjetado } from './saldoProjetado';

const dia = (deslocamento: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + deslocamento);
  return d.toISOString().slice(0, 10);
};

descrever('projeção com a carteira (banco real)', () => {
  let ana: number;
  let carteira: number;
  let casa: number;

  beforeAll(() => db.connect());
  afterAll(() => db.end());
  beforeEach(async () => {
    await db.query('BEGIN');
    ana = (await db.query(`INSERT INTO pessoas (nome) VALUES ('Ana carteira') RETURNING id`)).rows[0].id;
    casa = (await db.query(`INSERT INTO casas (nome, moeda) VALUES ('Casa Ana', 'BRL') RETURNING id`)).rows[0].id;
    carteira = (
      await db.query(
        `INSERT INTO cartoes_contas (nome, tipo, titular_id, saldo_base, saldo_base_data, saldo_base_em) VALUES ('Carteira', 'dinheiro', $1, 200, $2, now() - interval '2 days') RETURNING id`,
        [ana, dia(-2)]
      )
    ).rows[0].id;
  });
  afterEach(() => db.query('ROLLBACK'));

  const gasto = async (valor: number, data: string) => {
    const id = (
      await db.query(
        `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, cartao_conta_id, descricao)
         VALUES ($1, $2, $2, (SELECT id FROM categorias LIMIT 1), $3, 'JAN-50', 1, $4, 'Feira') RETURNING id`,
        [casa, ana, data, carteira]
      )
    ).rows[0].id;
    await db.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, $2, $3)`, [id, valor, data]);
  };

  const daCarteira = async (comCarteira: boolean) => {
    const r = await calcularSaldoProjetado(ana, { fusoHorario: 'UTC', comCarteira });
    return r.contas.find((c) => c.conta.id === carteira);
  };

  it('parte do valor de hoje (o que já saiu desconta) e projeta o gasto de amanhã', async () => {
    await gasto(50, dia(-1)); // já aconteceu: entra no valor de hoje
    await gasto(30, dia(1)); // ainda vai sair: é evento
    const c = (await daCarteira(true))!;
    expect(c.conta.tipo).toBe('dinheiro');
    expect(c.saldo_base).toBe(150);
    expect(c.saldo_base_data).toBe(dia(0));
    expect(c.eventos.map((e) => [e.data, e.valor])).toEqual([[dia(1), -30]]);
    expect(c.saldo_projetado).toBe(120);
  });

  it('app que não conhece a carteira não a vê na projeção', async () => {
    expect(await daCarteira(false)).toBeUndefined();
  });

  it('sem valor informado, projeta só os fluxos e não inventa saldo', async () => {
    await db.query('UPDATE cartoes_contas SET saldo_base = NULL, saldo_base_data = NULL, saldo_base_em = NULL WHERE id = $1', [carteira]);
    await gasto(30, dia(1));
    const c = (await daCarteira(true))!;
    expect(c.sem_saldo_base).toBe(true);
    expect(c.saldo_projetado).toBeNull();
    expect(c.eventos).toHaveLength(1);
  });

  it('a carteira de outra pessoa não entra', async () => {
    const bia = (await db.query(`INSERT INTO pessoas (nome) VALUES ('Bia carteira') RETURNING id`)).rows[0].id;
    const r = await calcularSaldoProjetado(bia, { fusoHorario: 'UTC', comCarteira: true });
    expect(r.contas.find((c) => c.conta.id === carteira)).toBeUndefined();
  });
});
