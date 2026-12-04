// Estorno no acerto e na exclusão. Esses serviços usam o pool; aqui o pool é um
// cliente só, dentro de uma transação desfeita no fim (os BEGIN/COMMIT deles
// são ignorados).
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest estornoAcerto.db

import { Client } from 'pg';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

const mockDb = new Client({ connectionString: URL });
jest.mock('../db', () => {
  const query = (sql: string, params?: unknown[]) =>
    /^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(sql) ? Promise.resolve({ rows: [] }) : mockDb.query(sql, params as any[]);
  return { __esModule: true, default: { query, connect: async () => ({ query, release: () => undefined }) } };
});

import { calcularAcerto } from './acertoContas';
import { cancelarCompra } from './relatorioAcerto';
import { registrarEstorno } from './estorno';

descrever('estorno no acerto (banco real)', () => {
  let ana: number;
  let bia: number;
  let casaId: number;
  let compraId: number;

  const um = async (sql: string, params: unknown[]) => (await mockDb.query(sql, params as any[])).rows[0];

  beforeAll(() => mockDb.connect());
  afterAll(() => mockDb.end());
  beforeEach(async () => {
    await mockDb.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    ana = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Ana ${sufixo}`])).id;
    bia = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Bia ${sufixo}`])).id;
    const conta = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Conta', 'debito', $1) RETURNING id`, [ana])).id;
    casaId = (await um('INSERT INTO casas (nome) VALUES ($1) RETURNING id', [`Casa ${sufixo}`])).id;
    await mockDb.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($1, $3, 'membro')`, [casaId, ana, bia]);
    await mockDb.query(
      `INSERT INTO percentuais_custeio (casa_id, pessoa_id, competencia, percentual) VALUES ($1, $2, 'JUL-26', 50), ($1, $3, 'JUL-26', 50)`,
      [casaId, ana, bia]
    );
    const categoria = (await um('INSERT INTO categorias (nome) VALUES ($1) RETURNING id', [`Compras ${sufixo}`])).id;
    compraId = (await um(
      `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, cartao_conta_id, descricao)
       VALUES ($1, $2, $2, $3, '2026-07-05', 'JUL-26', 1, $4, 'Loja') RETURNING id`,
      [casaId, ana, categoria, conta]
    )).id;
    await mockDb.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, 100.01, '2026-07-05')`, [compraId]);
  });
  afterEach(() => mockDb.query('ROLLBACK'));

  const deveBia = async () => (await calcularAcerto(casaId))!.saldos.find((s) => s.pessoa_id === bia)!;

  it('o estorno abate a parte de cada um', async () => {
    expect((await deveBia()).devido).toBeCloseTo(50, 1);
    await registrarEstorno(mockDb, ana, { compraId, centavos: 10001, data: '2026-09-10' });
    expect((await deveBia()).devido).toBeCloseTo(0, 2);
  });

  it('despesa com estorno não é excluída; o estorno sim, e depois a despesa', async () => {
    const estorno = await registrarEstorno(mockDb, ana, { compraId, centavos: 2000, data: '2026-09-10' });
    await expect(cancelarCompra(compraId, ana)).rejects.toMatchObject({ status: 409 });
    await cancelarCompra(estorno.id, ana);
    await cancelarCompra(compraId, ana);
    expect((await mockDb.query('SELECT 1 FROM compras WHERE id = ANY($1)', [[compraId, estorno.id]])).rows).toHaveLength(0);
  });
});
