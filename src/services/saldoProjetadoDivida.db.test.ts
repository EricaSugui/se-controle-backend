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
  describe('parcelamento de fatura', () => {
    // cartão que fecha no dia 20 e vence no 28 do mesmo mês, pago pela conta
    beforeEach(() => db.query("UPDATE cartoes_contas SET saldo_base_data = '2049-12-01' WHERE id = $1", [conta]));
    const cartaoComFatura = async () => {
      const cartao = (
        await db.query(
          `INSERT INTO cartoes_contas (nome, tipo, titular_id, dia_fechamento, dia_vencimento, conta_debito_id) VALUES ('Cartão Ana', 'credito', $1, 20, 28, $2) RETURNING id`,
          [ana, conta]
        )
      ).rows[0].id as number;
      const fatura = (
        await db.query(
          `INSERT INTO faturas (cartao_conta_id, mes_referencia, data_fechamento, data_vencimento) VALUES ($1, 'JAN-50', '2050-01-20', '2050-01-28') RETURNING id`,
          [cartao]
        )
      ).rows[0].id as number;
      const casa = (await db.query(`INSERT INTO casas (nome, moeda) VALUES ('Casa Ana', 'BRL') RETURNING id`)).rows[0].id;
      const compra = (
        await db.query(
          `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, cartao_conta_id, descricao)
           VALUES ($1, $2, $2, (SELECT id FROM categorias LIMIT 1), '2050-01-10', 'JAN-50', 1, $3, 'Compras') RETURNING id`,
          [casa, ana, cartao]
        )
      ).rows[0].id;
      await db.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, fatura_id) VALUES ($1, 1, 1000, $2)`, [compra, fatura]);
      return { cartao, fatura };
    };

    it('as parcelas entram na fatura do mês, a entrada sai da conta no dia e a fatura parcelada sai pelo que não foi parcelado', async () => {
      const { cartao, fatura } = await cartaoComFatura();
      const id = (
        await db.query(
          `INSERT INTO dividas (pessoa_id, tipo, descricao, principal, parcelas, valor_parcela, primeiro_vencimento, cartao_conta_id, fatura_id, entrada, entrada_data)
           VALUES ($1, 'fatura', 'Parcelamento', 900, 2, 480, '2050-02-05', $2, $3, 100, '2050-01-10') RETURNING id`,
          [ana, cartao, fatura]
        )
      ).rows[0].id as number;
      for (let n = 1; n <= 2; n++) {
        await db.query(
          `INSERT INTO divida_parcelas (divida_id, numero, vencimento, valor, principal, juros) VALUES ($1, $2, ($3::date + ($2 - 1) * interval '1 month')::date, 480, 450, 30)`,
          [id, n, '2050-02-05']
        );
      }
      const c = await eventos('2050-03-31');
      // a fatura de janeiro (1000) foi toda parcelada (900 + entrada 100): não sai da conta
      expect(c.eventos.find((e) => e.tipo === 'fatura')).toBeUndefined();
      const porData = c.eventos.filter((e) => e.tipo === 'parcela_divida').map((e) => [e.data, e.valor]);
      expect(porData).toEqual([['2050-01-10', -100], ['2050-02-28', -480], ['2050-03-28', -480]]);
    });

    it('sem a fatura escolhida, nada é abatido', async () => {
      const { cartao } = await cartaoComFatura();
      const id = (
        await db.query(
          `INSERT INTO dividas (pessoa_id, tipo, descricao, principal, parcelas, valor_parcela, primeiro_vencimento, cartao_conta_id)
           VALUES ($1, 'fatura', 'Parcelamento', 900, 1, 950, '2050-02-05', $2) RETURNING id`,
          [ana, cartao]
        )
      ).rows[0].id as number;
      await db.query(`INSERT INTO divida_parcelas (divida_id, numero, vencimento, valor, principal, juros) VALUES ($1, 1, '2050-02-05', 950, 900, 50)`, [id]);
      const c = await eventos('2050-03-31');
      expect(c.eventos.find((e) => e.tipo === 'fatura')).toMatchObject({ valor: -1000 });
    });
  });
});

