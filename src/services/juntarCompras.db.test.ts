// Juntar despesas já lançadas num conjunto (banco real, numa transação desfeita no fim).
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest juntarCompras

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

import { criarGrupo, lerGrupo } from './compraEmGrupo';
import { juntarCompras, previaDeJuntar } from './juntarCompras';
import { confirmarAcerto } from './relatorioAcerto';

descrever('juntar despesas já lançadas (banco real)', () => {
  let ana: number;
  let bia: number;
  let casaId: number;
  let catA: number;
  let catB: number;
  let debito: number;
  let cartao: number;
  let outra: number;

  const um = async (sql: string, params: unknown[]) => (await mockDb.query(sql, params as any[])).rows[0];
  const cliente = mockDb as any;

  async function despesa(conta: number, valor: number, extra: { categoria?: number; descricao?: string; data?: string; competencia?: string } = {}) {
    const data = extra.data ?? '2026-07-05';
    const id = (await um(
      `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, descricao, data, competencia, total_parcelas, cartao_conta_id)
       VALUES ($1, $2, $2, $3, $4, $5, $6, 1, $7) RETURNING id`,
      [casaId, ana, extra.categoria ?? catA, extra.descricao ?? 'Mercado', data, extra.competencia ?? 'JUL-26', conta]
    )).id;
    await mockDb.query(
      conta === cartao
        ? 'INSERT INTO parcelas (compra_id, numero_parcela, valor, fatura_id) SELECT $1, 1, $2, f.id FROM faturas f WHERE f.cartao_conta_id = $3 LIMIT 1'
        : "INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, $2, $3::date)",
      conta === cartao ? [id, valor, cartao] : [id, valor, data]
    );
    return id as number;
  }

  beforeAll(() => mockDb.connect());
  afterAll(() => mockDb.end());
  beforeEach(async () => {
    await mockDb.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    ana = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Ana ${sufixo}`])).id;
    bia = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Bia ${sufixo}`])).id;
    debito = (await um("INSERT INTO cartoes_contas (nome, tipo, titular_id, saldo_base, saldo_base_data) VALUES ('Conta', 'debito', $1, 1000, '2026-06-30') RETURNING id", [ana])).id;
    outra = (await um("INSERT INTO cartoes_contas (nome, tipo, titular_id, saldo_base, saldo_base_data) VALUES ('Flash', 'debito', $1, 1000, '2026-06-30') RETURNING id", [ana])).id;
    cartao = (await um("INSERT INTO cartoes_contas (nome, tipo, titular_id, conta_debito_id, dia_fechamento, dia_vencimento) VALUES ('Cartão', 'credito', $1, $2, 1, 10) RETURNING id", [ana, debito])).id;
    await mockDb.query("INSERT INTO faturas (cartao_conta_id, mes_referencia, data_fechamento, data_vencimento) VALUES ($1, 'JUL-26', '2026-07-01', '2026-07-10')", [cartao]);
    casaId = (await um('INSERT INTO casas (nome) VALUES ($1) RETURNING id', [`Casa ${sufixo}`])).id;
    await mockDb.query("INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($1, $3, 'membro')", [casaId, ana, bia]);
    await mockDb.query(
      "INSERT INTO percentuais_custeio (casa_id, pessoa_id, competencia, percentual) VALUES ($1, $2, 'JUL-26', 50), ($1, $3, 'JUL-26', 50), ($1, $2, 'AGO-26', 50), ($1, $3, 'AGO-26', 50)",
      [casaId, ana, bia]
    );
    catA = (await um('INSERT INTO categorias (nome) VALUES ($1) RETURNING id', [`A ${sufixo}`])).id;
    catB = (await um('INSERT INTO categorias (nome) VALUES ($1) RETURNING id', [`B ${sufixo}`])).id;
  });
  afterEach(() => mockDb.query('ROLLBACK'));

  it('a prévia mostra o que muda nas que entram, sem gravar nada', async () => {
    const a = await despesa(debito, 60);
    const b = await despesa(outra, 40, { categoria: catB, descricao: 'Feira', data: '2026-08-02', competencia: 'AGO-26' });
    const previa = await previaDeJuntar(cliente, ana, [a, b], a);
    expect(previa.mudancas.map((m) => [m.compra_id, m.campo]).sort()).toEqual(
      [[b, 'categoria_nome'], [b, 'competencia'], [b, 'data'], [b, 'descricao']].sort()
    );
    const depois = await um('SELECT grupo_id, descricao FROM compras WHERE id = $1', [b]);
    expect(depois).toEqual({ grupo_id: null, descricao: 'Feira' });
  });

  it('junta: a que entra herda os dados da principal e as parcelas seguem a nova data', async () => {
    const a = await despesa(debito, 60);
    const b = await despesa(cartao, 40, { categoria: catB, descricao: 'Feira', data: '2026-08-02', competencia: 'AGO-26' });
    const r = await juntarCompras(cliente, ana, [a, b], a);
    const grupo = (await lerGrupo(cliente, ana, r.grupo_id))!;
    expect(grupo.partes.map((p) => p.valor)).toEqual([60, 40]);
    expect(grupo.total).toBe(100);
    const parte = await um('SELECT categoria_id, descricao, data::text AS data, competencia FROM compras WHERE id = $1', [b]);
    expect(parte).toEqual({ categoria_id: catA, descricao: 'Mercado', data: '2026-07-05', competencia: 'JUL-26' });
    const parcela = await um('SELECT valor, fatura_id FROM parcelas WHERE compra_id = $1', [b]);
    expect(parcela.valor).toBe(40);
    expect(parcela.fatura_id).not.toBeNull();
  });

  it('o rateio da principal vale para a que entra', async () => {
    const a = await despesa(debito, 60);
    const b = await despesa(outra, 40);
    await mockDb.query('INSERT INTO compra_pagadores (compra_id, pessoa_id, percentual) VALUES ($1, $2, 70), ($1, $3, 30)', [a, ana, bia]);
    await juntarCompras(cliente, ana, [a, b], a);
    const { rows } = await mockDb.query('SELECT pessoa_id, percentual FROM compra_pagadores WHERE compra_id = $1 ORDER BY pessoa_id', [b]);
    expect(rows.map((r) => [r.pessoa_id, Number(r.percentual)])).toEqual([[ana, 70], [bia, 30]].sort((x, y) => x[0] - y[0]));
  });

  it('uma terceira entra num conjunto que já existe, pela principal dele', async () => {
    const r = await criarGrupo(cliente, ana, {
      casa_id: casaId, pessoa_id: ana, categoria_id: catA, descricao: 'Mercado', data: '2026-07-05', competencia: 'JUL-26',
      total: 100, meios: [{ cartao_conta_id: debito, valor: 60 }, { cartao_conta_id: outra, valor: 40 }],
    });
    const c = await despesa(cartao, 25);
    await expect(juntarCompras(cliente, ana, [c, r.partes[0].id], c)).rejects.toMatchObject({ status: 400 });
    await juntarCompras(cliente, ana, [c, r.partes[0].id], r.partes[0].id);
    expect((await lerGrupo(cliente, ana, r.grupo_id))!.partes).toHaveLength(3);
  });

  it('recusa: acertada, mesma conta, quarto meio, de outra casa e quem não pode', async () => {
    const a = await despesa(debito, 60);
    const b = await despesa(outra, 40);
    const mesmaConta = await despesa(debito, 10);
    await expect(juntarCompras(cliente, ana, [a, mesmaConta], a)).rejects.toMatchObject({ status: 400 });
    await expect(juntarCompras(cliente, bia, [a, b], a)).rejects.toMatchObject({ status: 403 });
    await expect(juntarCompras(cliente, ana, [a, a], a)).rejects.toMatchObject({ status: 400 });
    await confirmarAcerto(casaId, ana, `teste-juntar-${Date.now()}`);
    await expect(juntarCompras(cliente, ana, [a, b], a)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('já entrou num acerto') });
  });

  it('não junta quatro meios', async () => {
    const r = await criarGrupo(cliente, ana, {
      casa_id: casaId, pessoa_id: ana, categoria_id: catA, descricao: 'Mercado', data: '2026-07-05', competencia: 'JUL-26',
      total: 100, meios: [{ cartao_conta_id: debito, valor: 40 }, { cartao_conta_id: outra, valor: 30 }, { cartao_conta_id: cartao, valor: 30 }],
    });
    const extra = (await um("INSERT INTO cartoes_contas (nome, tipo, titular_id, saldo_base, saldo_base_data) VALUES ('Quarta', 'debito', $1, 1, '2026-06-30') RETURNING id", [ana])).id;
    const d = await despesa(extra, 5);
    await expect(juntarCompras(cliente, ana, [d, r.partes[0].id], r.partes[0].id)).rejects.toMatchObject({ status: 400, message: expect.stringContaining('no máximo') });
  });
});
