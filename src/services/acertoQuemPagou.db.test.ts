// Quem pagou e a parte de cada pessoa, gravados no snapshot da confirmação e
// lidos de volta. Pool de um cliente só, dentro de uma transação desfeita no fim.
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest acertoQuemPagou.db

import { Client } from 'pg';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

const mockDb = new Client({ connectionString: URL });
jest.mock('../db', () => {
  const query = (sql: string, params?: unknown[]) =>
    /^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(sql) ? Promise.resolve({ rows: [] }) : mockDb.query(sql, params as any[]);
  return { __esModule: true, default: { query, connect: async () => ({ query, release: () => undefined }) } };
});

import { confirmarAcerto, obterAcerto } from './relatorioAcerto';

descrever('quem pagou e partes no relatório (banco real)', () => {
  let ana: number;
  let bia: number;
  let caio: number;
  let contaDaAna: number;
  let casaId: number;
  let categoria: number;

  const um = async (sql: string, params: unknown[]) => (await mockDb.query(sql, params as any[])).rows[0];
  const compra = async (descricao: string, valor: number, lancou: number, conta: number, extra = '') => {
    const id = (await um(
      `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, cartao_conta_id, descricao ${extra ? ', acerto_eixo' : ''})
       VALUES ($1, $2, $2, $3, '2026-07-05', 'JUL-26', 1, $4, $5 ${extra ? ', ' + extra : ''}) RETURNING id`,
      [casaId, lancou, categoria, conta, descricao]
    )).id;
    await mockDb.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, $2, '2026-07-05')`, [id, valor]);
    return id;
  };

  beforeAll(() => mockDb.connect());
  afterAll(() => mockDb.end());
  beforeEach(async () => {
    await mockDb.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    ana = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Ana ${sufixo}`])).id;
    bia = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Bia ${sufixo}`])).id;
    caio = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Caio ${sufixo}`])).id;
    contaDaAna = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Conta', 'debito', $1) RETURNING id`, [ana])).id;
    casaId = (await um('INSERT INTO casas (nome) VALUES ($1) RETURNING id', [`Casa ${sufixo}`])).id;
    await mockDb.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($1, $3, 'membro'), ($1, $4, 'membro')`, [casaId, ana, bia, caio]);
    // combinado do mês: um terço para cada (arredondamento de centavos)
    await mockDb.query(
      `INSERT INTO percentuais_custeio (casa_id, pessoa_id, competencia, percentual) VALUES ($1, $2, 'JUL-26', 33.34), ($1, $3, 'JUL-26', 33.33), ($1, $4, 'JUL-26', 33.33)`,
      [casaId, ana, bia, caio]
    );
    categoria = (await um('INSERT INTO categorias (nome) VALUES ($1) RETURNING id', [`Compras ${sufixo}`])).id;
  });
  afterEach(() => mockDb.query('ROLLBACK'));

  it('grava quem pagou (titular da conta) e as partes; a soma das partes é o valor da despesa', async () => {
    // lançada pelo Caio, mas paga na conta da Ana
    await compra('Mercado', 100.01, caio, contaDaAna);
    const relatorio = await obterAcerto(casaId, (await confirmarAcerto(casaId, ana, 'k1')).id);
    const despesa = relatorio.despesas[0];
    expect(despesa.nome_pessoa).toMatch(/^Caio/);
    expect(despesa.pagou_nome).toMatch(/^Ana/);
    expect(despesa.pagou_pessoa_id).toBe(ana);
    expect(despesa.partes).toHaveLength(3);
    expect(despesa.partes!.reduce((s, x) => s + Math.round(x.valor * 100), 0)).toBe(10001);
    expect(despesa.partes!.find((x) => x.pessoa_id === ana)!.percentual).toBe(33.34);
    // o período (o que a tela e os arquivos mostram) traz os mesmos campos
    expect(relatorio.periodo.despesas[0].partes).toHaveLength(3);
  });

  it('rateio próprio da despesa vale no lugar do combinado do mês', async () => {
    const id = await compra('Presente', 50, ana, contaDaAna);
    await mockDb.query(`INSERT INTO compra_pagadores (compra_id, pessoa_id, percentual) VALUES ($1, $2, 100)`, [id, bia]);
    const despesa = (await obterAcerto(casaId, (await confirmarAcerto(casaId, ana, 'k1')).id)).despesas[0];
    expect(despesa.partes).toEqual([{ pessoa_id: bia, nome: expect.stringMatching(/^Bia/), percentual: 100, valor: 50 }]);
  });

  it('no eixo caixa a parte é sobre o valor total da despesa', async () => {
    await compra('Geladeira', 90, ana, contaDaAna, `'caixa'`);
    const despesa = (await obterAcerto(casaId, (await confirmarAcerto(casaId, ana, 'k1')).id)).despesas[0];
    expect(despesa.partes!.reduce((s, x) => s + x.valor, 0)).toBeCloseTo(90, 2);
  });

  it('acerto antigo (sem pagou nem partes) continua legível', async () => {
    const antigo = (await um(
      `INSERT INTO acertos (casa_id, confirmado_por_id, confirmado_em, moeda, precisao_moeda, nome_casa_snapshot, nome_arquivo_base, idempotency_key)
       VALUES ($1, $2, now(), 'BRL', 2, 'Casa', 'casa', 'antigo') RETURNING id`, [casaId, ana]
    )).id;
    await mockDb.query(
      `INSERT INTO acerto_despesas (acerto_id, origem_id, descricao_snapshot, data, competencia, valor, pessoa_id, nome_pessoa_snapshot, modo_acerto)
       VALUES ($1, NULL, 'Velha', '2026-07-06', 'JUL-26', 20, $2, 'Ana', 'competencia')`, [antigo, ana]
    );
    const despesa = (await obterAcerto(casaId, antigo)).despesas[0];
    expect(despesa.pagou_nome).toBeNull();
    expect(despesa.partes).toEqual([]);
  });
});
