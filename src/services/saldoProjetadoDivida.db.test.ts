// Parcelas e quitações de empréstimo do banco na projeção da conta, contra um Postgres de verdade (DEV com a
// migration 048), sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest saldoProjetadoDivida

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
import { sincronizarJuros } from './jurosDeDivida';

descrever('projeção com empréstimo do banco (banco real)', () => {
  let ana: number;
  let conta: number;

  beforeAll(() => db.connect());
  afterAll(() => db.end());
  beforeEach(async () => {
    await db.query('BEGIN');
    ana = (await db.query(`INSERT INTO pessoas (nome) VALUES ('Ana teste') RETURNING id`)).rows[0].id;
    conta = (
      await db.query(
        `INSERT INTO cartoes_contas (nome, tipo, titular_id, saldo_base, saldo_base_data) VALUES ('Conta Ana', 'debito', $1, 5000, '2999-01-01') RETURNING id`,
        [ana]
      )
    ).rows[0].id;
  });
  afterEach(() => db.query('ROLLBACK'));

  const emprestimo = async (tipo = 'banco') => {
    const id = (
      await db.query(
        `INSERT INTO dividas (pessoa_id, tipo, descricao, principal, parcelas, valor_parcela, primeiro_vencimento, cartao_conta_id)
         VALUES ($1, $2, 'Empréstimo', 1000, 4, 270, '2999-02-05', $3) RETURNING id`,
        [ana, tipo, tipo === 'banco' ? conta : null]
      )
    ).rows[0].id as number;
    for (let n = 1; n <= 4; n++) {
      await db.query(
        `INSERT INTO divida_parcelas (divida_id, numero, vencimento, valor, principal, juros) VALUES ($1, $2, ($3::date + ($2 - 1) * interval '1 month')::date, 270, 250, 20)`,
        [id, n, '2999-02-05']
      );
    }
    return id;
  };

  const eventos = async (ate: string) => {
    const r = await calcularSaldoProjetado(ana, { ate, fusoHorario: 'America/Sao_Paulo' });
    return r.contas.find((c) => c.conta.id === conta)!;
  };

  it('cada parcela em vigor sai da conta no vencimento, pelo valor cheio', async () => {
    await emprestimo();
    const c = await eventos('2999-04-30');
    const parcelas = c.eventos.filter((e) => e.tipo === 'parcela_divida');
    expect(parcelas.map((e) => e.data)).toEqual(['2999-02-05', '2999-03-05', '2999-04-05']);
    expect(parcelas.every((e) => e.valor === -270)).toBe(true);
    expect(c.saldo_projetado).toBe(5000 - 270 * 3);
  });

  it('o consignado não passa pela conta: não entra na projeção', async () => {
    await emprestimo('consignado');
    const c = await eventos('2999-04-30');
    expect(c.eventos.filter((e) => e.tipo === 'parcela_divida')).toEqual([]);
  });

  it('parcela já com o juro lançado na conta entra só pelo principal (sem contar o juro duas vezes)', async () => {
    const id = await emprestimo();
    await db.query(`UPDATE divida_parcelas SET paga_manual = true WHERE divida_id = $1 AND numero = 1`, [id]);
    await sincronizarJuros(db, ana, '2999-01-10');
    const c = await eventos('2999-02-28');
    const soma = c.eventos.filter((e) => e.data === '2999-02-05').reduce((a, e) => a + e.valor, 0);
    expect(soma).toBe(-270); // 250 do principal + 20 do juro (despesa na conta)
    expect(c.eventos.find((e) => e.tipo === 'parcela_divida')!.valor).toBe(-250);
  });

  it('a quitação antecipada sai da conta no dia e as parcelas encerradas deixam de sair', async () => {
    const id = await emprestimo();
    const q = (
      await db.query(
        `INSERT INTO divida_antecipacoes (divida_id, data, valor_pago, total, principal_antes, principal_depois, juros, economia)
         VALUES ($1, '2999-02-20', 800, true, 750, 0, 50, 280) RETURNING id`,
        [id]
      )
    ).rows[0].id;
    await db.query(`UPDATE divida_parcelas SET encerrada_por_id = $1 WHERE divida_id = $2 AND numero > 1`, [q, id]);
    const c = await eventos('2999-04-30');
    expect(c.eventos.filter((e) => e.tipo === 'parcela_divida').map((e) => e.data)).toEqual(['2999-02-05']);
    expect(c.eventos.find((e) => e.tipo === 'quitacao_divida')).toMatchObject({ data: '2999-02-20', valor: -800 });
  });
});
