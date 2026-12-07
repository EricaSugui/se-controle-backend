// Conta com moeda, contra um Postgres de verdade (o DEV local), sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest moedaDaConta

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

import { contasParaTransferencia } from './extrato/transferencia';
import { calcularSaldoProjetado } from './saldoProjetado';
import { contaTemLancamentos, erroContaDeOutraMoeda, erroContaDoContrato, erroContasDeMoedasDiferentes, moedaDaConta } from './moedaDaConta';

descrever('conta com moeda (banco real)', () => {
  let ana: number;
  let casaBrl: number;
  let casaUsd: number;
  let contaBrl: number;
  let contaBrl2: number;
  let contaUsd: number;
  let contaUsd2: number;

  const um = async (sql: string, params: unknown[]) => (await db.query(sql, params as any[])).rows[0];
  const conta = async (nome: string, moeda?: string) =>
    (await um(
      `INSERT INTO cartoes_contas (nome, tipo, titular_id, saldo_base, saldo_base_data, moeda)
       VALUES ($1, 'debito', $2, 100, '2026-06-30', COALESCE($3, 'BRL')) RETURNING id`,
      [nome, ana, moeda ?? null]
    )).id;

  beforeAll(() => db.connect());
  afterAll(() => db.end());
  beforeEach(async () => {
    await db.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    ana = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Ana ${sufixo}`])).id;
    casaBrl = (await um(`INSERT INTO casas (nome, moeda) VALUES ($1, 'BRL') RETURNING id`, [`Casa BR ${sufixo}`])).id;
    casaUsd = (await um(`INSERT INTO casas (nome, moeda) VALUES ($1, 'USD') RETURNING id`, [`Casa US ${sufixo}`])).id;
    await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $3, 'admin'), ($2, $3, 'admin')`, [casaBrl, casaUsd, ana]);
    contaBrl = await conta('Conta BR');
    contaBrl2 = await conta('Conta BR 2');
    contaUsd = await conta('Conta US', 'USD');
    contaUsd2 = await conta('Conta US 2', 'USD');
  });
  afterEach(() => db.query('ROLLBACK'));

  it('a conta nasce em reais e guarda a moeda pedida', async () => {
    expect(await moedaDaConta(db, contaBrl)).toBe('BRL');
    expect(await moedaDaConta(db, contaUsd)).toBe('USD');
    expect(await moedaDaConta(db, 0)).toBeNull();
  });

  it('o banco recusa moeda fora da lista', async () => {
    await db.query('SAVEPOINT s');
    await expect(conta('Marte', 'XXX')).rejects.toThrow();
    await db.query('ROLLBACK TO s');
  });

  it('conta e casa de moedas diferentes: erro; iguais ou sem casa: nada', async () => {
    expect(await erroContaDeOutraMoeda(db, contaUsd, casaBrl)).toMatch(/USD.*BRL/);
    expect(await erroContaDeOutraMoeda(db, contaBrl, casaUsd)).toMatch(/BRL.*USD/);
    expect(await erroContaDeOutraMoeda(db, contaUsd, casaUsd)).toBeNull();
    expect(await erroContaDeOutraMoeda(db, contaBrl, casaBrl)).toBeNull();
    expect(await erroContaDeOutraMoeda(db, null, casaBrl)).toBeNull();
    expect(await erroContaDeOutraMoeda(db, contaUsd, undefined)).toBeNull();
  });

  it('contas de moedas diferentes não se misturam', async () => {
    expect(await erroContasDeMoedasDiferentes(db, contaBrl, contaUsd)).toMatch(/moedas diferentes/);
    expect(await erroContasDeMoedasDiferentes(db, contaUsd, contaUsd2)).toBeNull();
  });

  it('o contrato existente guarda a casa que decide a moeda', async () => {
    const cat = (await um('SELECT id FROM categorias LIMIT 1', [])).id;
    const fixa = (await um(
      `INSERT INTO despesas_fixas (casa_id, categoria_id, descricao, tipo_valor, valor_referencia, periodicidade, dia_esperado, vigente_desde)
       VALUES ($1, $2, 'Aluguel', 'fixo', 100, 'mensal', 5, '2026-01-01') RETURNING id`,
      [casaUsd, cat]
    )).id;
    expect(await erroContaDoContrato(db, 'despesas_fixas', fixa, contaBrl)).toMatch(/BRL.*USD/);
    expect(await erroContaDoContrato(db, 'despesas_fixas', fixa, contaUsd)).toBeNull();
    expect(await erroContaDoContrato(db, 'despesas_fixas', fixa, null)).toBeNull();
  });

  it('a conta com despesa deixa de poder trocar de moeda', async () => {
    expect(await contaTemLancamentos(db, contaBrl)).toBe(false);
    const cat = (await um('SELECT id FROM categorias LIMIT 1', [])).id;
    await db.query(
      `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, cartao_conta_id, descricao)
       VALUES ($1, $2, $2, $3, '2026-07-01', 'JUL-26', 1, $4, 'x')`,
      [casaBrl, ana, cat, contaBrl]
    );
    expect(await contaTemLancamentos(db, contaBrl)).toBe(true);
    expect(await contaTemLancamentos(db, contaBrl2)).toBe(false);
  });

  it('transferência só entre contas da mesma moeda', async () => {
    const dasBrl = (await contasParaTransferencia(db, ana, contaBrl)).map((c) => c.id);
    expect(dasBrl).toContain(contaBrl2);
    expect(dasBrl).not.toContain(contaUsd);
    const dasUsd = (await contasParaTransferencia(db, ana, contaUsd)).map((c) => c.id);
    expect(dasUsd).toEqual([contaUsd2]);
  });

  it('saldo projetado em reais deixa de fora a conta em outra moeda', async () => {
    const r: any = await calcularSaldoProjetado(ana, { fusoHorario: 'America/Sao_Paulo' } as any);
    const ids = (r.contas ?? []).map((c: any) => c.conta.id);
    expect(ids).toContain(contaBrl);
    expect(ids).not.toContain(contaUsd);
  });
});
