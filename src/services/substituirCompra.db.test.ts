// Substituir: a despesa já acertada vira uma nova com o valor corrigido.
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest substituirCompra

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

import { confirmarAcerto, obterAcerto } from './relatorioAcerto';
import { ErroSubstituicao, substituirCompra } from './substituirCompra';

descrever('substituir despesa acertada (banco real)', () => {
  let ana: number;
  let casaId: number;
  let compraId: number;
  let semAcertoId: number;
  let comprovanteId: number;

  const um = async (sql: string, params: unknown[]) => (await mockDb.query(sql, params as any[])).rows[0];
  const cliente = mockDb as any;

  beforeAll(() => mockDb.connect());
  afterAll(() => mockDb.end());
  beforeEach(async () => {
    await mockDb.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    ana = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Ana ${sufixo}`])).id;
    const bia = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Bia ${sufixo}`])).id;
    const contaId = (await um(
      `INSERT INTO cartoes_contas (nome, tipo, titular_id, saldo_base, saldo_base_data) VALUES ('Conta', 'debito', $1, 1000, '2026-06-30') RETURNING id`,
      [ana]
    )).id;
    casaId = (await um('INSERT INTO casas (nome) VALUES ($1) RETURNING id', [`Casa ${sufixo}`])).id;
    await mockDb.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($1, $3, 'membro')`, [casaId, ana, bia]);
    await mockDb.query(
      `INSERT INTO percentuais_custeio (casa_id, pessoa_id, competencia, percentual) VALUES ($1, $2, 'JUL-26', 50), ($1, $3, 'JUL-26', 50)`,
      [casaId, ana, bia]
    );
    const categoria = (await um('INSERT INTO categorias (nome) VALUES ($1) RETURNING id', [`Compras ${sufixo}`])).id;
    const compra = async () => (await um(
      `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, cartao_conta_id, descricao)
       VALUES ($1, $2, $2, $3, '2026-07-05', 'JUL-26', 1, $4, 'Loja') RETURNING id`,
      [casaId, ana, categoria, contaId]
    )).id;
    compraId = await compra();
    await mockDb.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, 100, '2026-07-05')`, [compraId]);
    comprovanteId = (await um(
      `INSERT INTO comprovantes (casa_id, compra_id, enviado_por_id, chave_arquivo, tipo_conteudo, tamanho_bytes, sha256, etiquetas)
       VALUES ($1, $2, $3, $4, 'image/jpeg', 10, $5, '{saude}') RETURNING id`,
      [casaId, compraId, ana, `teste/${sufixo}`, sufixo.padEnd(64, '1')]
    )).id;
    await confirmarAcerto(casaId, ana, `teste-${sufixo}`);
    // lançada depois do acerto: ainda não acertada
    semAcertoId = await compra();
    await mockDb.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, 50, '2026-07-06')`, [semAcertoId]);
  });
  afterEach(() => mockDb.query('ROLLBACK'));

  it('cancela a antiga, cria a nova com o valor certo e leva o comprovante', async () => {
    const nova = await substituirCompra(cliente, ana, compraId, 80);
    expect(nova.substitui_compra_id).toBe(compraId);
    expect(nova.descricao).toBe('Loja');
    expect((await um('SELECT status FROM compras WHERE id = $1', [compraId])).status).toBe('cancelada');
    expect((await um('SELECT valor FROM parcelas WHERE compra_id = $1', [nova.id])).valor).toBe(80);
    const comp = await um('SELECT compra_id, etiquetas FROM comprovantes WHERE id = $1', [comprovanteId]);
    expect(comp.compra_id).toBe(nova.id);
    expect(comp.etiquetas).toEqual(['saude']);
    const ajustes = await um('SELECT count(*)::int AS n FROM acerto_ajustes WHERE origem_id = $1', [compraId]);
    expect(ajustes.n).toBeGreaterThan(0);
  });

  it('o acerto seguinte mostra o par como uma despesa que mudou de valor', async () => {
    const nova = await substituirCompra(cliente, ana, compraId, 80);
    await mockDb.query("UPDATE compras SET status = 'cancelada' WHERE id = $1", [semAcertoId]);
    const seguinte = await confirmarAcerto(casaId, ana, `teste-seguinte-${Date.now()}`);
    const { periodo } = await obterAcerto(casaId, seguinte.id);
    expect(periodo.mudancas).toEqual([
      expect.objectContaining({ descricao: 'Loja', valor_anterior: 100, valor: 80 }),
    ]);
    expect(periodo.despesas.map((d: { origem_id: number | null }) => d.origem_id)).not.toContain(nova.id);
  });

  it('não substitui duas vezes a mesma despesa', async () => {
    await substituirCompra(cliente, ana, compraId, 80);
    await mockDb.query('SAVEPOINT s');
    await expect(substituirCompra(cliente, ana, compraId, 90)).rejects.toMatchObject({ status: 409 });
    await mockDb.query('ROLLBACK TO s');
  });

  it('despesa parcelada não se substitui', async () => {
    await mockDb.query('UPDATE compras SET total_parcelas = 3 WHERE id = $1', [compraId]);
    await expect(substituirCompra(cliente, ana, compraId, 80)).rejects.toMatchObject({ status: 400 });
  });

  it('despesa ainda não acertada: manda editar direto', async () => {
    await expect(substituirCompra(cliente, ana, semAcertoId, 60)).rejects.toBeInstanceOf(ErroSubstituicao);
    await expect(substituirCompra(cliente, ana, semAcertoId, 60)).rejects.toMatchObject({ status: 409 });
  });
});
