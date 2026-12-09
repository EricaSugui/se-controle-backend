// Despesa fora da conta no acerto (sem conta, mês sem combinado, divisão
// inválida): o aviso a lista, a confirmação não a grava no snapshot e a linha
// já presa de um acerto antigo pode ser solta (contada = false). Pool de um
// cliente só, dentro de uma transação desfeita no fim.
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest acertoForaDaConta.db

import { Client } from 'pg';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

const mockDb = new Client({ connectionString: URL });
jest.mock('../db', () => {
  const query = (sql: string, params?: unknown[]) =>
    /^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(sql) ? Promise.resolve({ rows: [] }) : mockDb.query(sql, params as any[]);
  return { __esModule: true, default: { query, connect: async () => ({ query, release: () => undefined }) } };
});

import { calcularAcerto, idsForaDaConta } from './acertoContas';
import { cancelarCompra, confirmarAcerto, obterAcerto } from './relatorioAcerto';

descrever('despesa fora da conta no acerto (banco real)', () => {
  let ana: number;
  let bia: number;
  let conta: number;
  let casaId: number;
  let categoria: number;
  let boa: number;
  let semConta: number;
  let semCombinado: number;
  let divisaoInvalida: number;

  const um = async (sql: string, params: unknown[]) => (await mockDb.query(sql, params as any[])).rows[0];
  const compra = async (competencia: string, data: string, descricao: string, valor: number, contaId: number | null) => {
    const id = (await um(
      `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, cartao_conta_id, descricao)
       VALUES ($1, $2, $2, $3, $4, $5, 1, $6, $7) RETURNING id`,
      [casaId, ana, categoria, data, competencia, contaId, descricao]
    )).id;
    await mockDb.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, $2, $3)`, [id, valor, data]);
    return id;
  };

  beforeAll(() => mockDb.connect());
  afterAll(() => mockDb.end());
  beforeEach(async () => {
    await mockDb.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    ana = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Ana ${sufixo}`])).id;
    bia = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Bia ${sufixo}`])).id;
    conta = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Conta', 'debito', $1) RETURNING id`, [ana])).id;
    casaId = (await um('INSERT INTO casas (nome) VALUES ($1) RETURNING id', [`Casa ${sufixo}`])).id;
    await mockDb.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($1, $3, 'membro')`, [casaId, ana, bia]);
    await mockDb.query(
      `INSERT INTO percentuais_custeio (casa_id, pessoa_id, competencia, percentual) VALUES ($1, $2, 'JUL-26', 50), ($1, $3, 'JUL-26', 50)`,
      [casaId, ana, bia]
    );
    categoria = (await um('INSERT INTO categorias (nome) VALUES ($1) RETURNING id', [`Compras ${sufixo}`])).id;
    boa = await compra('JUL-26', '2026-07-05', 'Mercado', 100, conta);
    semConta = await compra('JUL-26', '2026-07-06', 'Sem conta', 20, null);
    semCombinado = await compra('AGO-26', '2026-08-02', 'Agosto', 30, conta);
    divisaoInvalida = await compra('JUL-26', '2026-07-07', 'Divisão zerada', 40, conta);
    await mockDb.query(`INSERT INTO compra_pagadores (compra_id, pessoa_id, percentual) VALUES ($1, $2, 0)`, [divisaoInvalida, ana]);
  });
  afterEach(() => mockDb.query('ROLLBACK'));

  const noSnapshot = async (acertoId: number) =>
    (await mockDb.query('SELECT origem_id, contada FROM acerto_despesas WHERE acerto_id = $1 ORDER BY origem_id', [acertoId])).rows;

  it('o aviso lista cada despesa fora da conta, com o motivo, a data, a descrição e o valor', async () => {
    const acerto = (await calcularAcerto(casaId))!;
    const doTipo = (tipo: string) => acerto.avisos.find((a) => a.tipo === tipo)?.despesas;
    expect(doTipo('compras_sem_meio')).toEqual([{ compra_id: semConta, data: '2026-07-06', descricao: 'Sem conta', valor: 20, motivo: 'sem_conta' }]);
    expect(doTipo('meses_sem_combinado')).toEqual([{ compra_id: semCombinado, data: '2026-08-02', descricao: 'Agosto', valor: 30, motivo: 'mes_sem_combinado' }]);
    expect(doTipo('rateio_nao_soma_100')).toEqual([{ compra_id: divisaoInvalida, data: '2026-07-07', descricao: 'Divisão zerada', valor: 40, motivo: 'divisao_invalida' }]);
    expect(idsForaDaConta(acerto).sort()).toEqual([semConta, semCombinado, divisaoInvalida].sort());
  });

  it('a confirmação grava só a despesa contada; as de fora seguem livres', async () => {
    const relatorio = await confirmarAcerto(casaId, ana, 'k1');
    expect((await noSnapshot(relatorio.id)).map((r) => r.origem_id)).toEqual([boa]);
    // as de fora não contam como acertadas
    const acertadas = (await mockDb.query('SELECT origem_id FROM acerto_despesas WHERE origem_id = ANY($1)', [[semConta, semCombinado, divisaoInvalida]])).rows;
    expect(acertadas).toEqual([]);
  });

  it('depois de corrigida, a despesa entra no acerto seguinte como nova', async () => {
    const primeiro = await confirmarAcerto(casaId, ana, 'k1');
    await mockDb.query(`UPDATE acertos SET confirmado_em = now() - interval '1 day' WHERE id = $1`, [primeiro.id]);
    await mockDb.query('UPDATE compras SET cartao_conta_id = $2 WHERE id = $1', [semConta, conta]);
    const segundo = await confirmarAcerto(casaId, ana, 'k2');
    expect((await noSnapshot(segundo.id)).map((r) => r.origem_id)).toContain(semConta);
    const periodo = (await obterAcerto(casaId, segundo.id)).periodo;
    expect(periodo.despesas.map((d) => d.descricao)).toEqual(expect.arrayContaining(['Sem conta']));
    expect(periodo.despesas.map((d) => d.descricao)).not.toContain('Mercado');
  });

  it('linha já presa de acerto antigo: solta com contada = false, volta a poder ser excluída', async () => {
    const antigo = (await um(
      `INSERT INTO acertos (casa_id, confirmado_por_id, confirmado_em, moeda, precisao_moeda, nome_casa_snapshot, nome_arquivo_base, idempotency_key)
       VALUES ($1, $2, now() - interval '3 days', 'BRL', 2, 'Casa', 'casa', 'antigo') RETURNING id`, [casaId, ana]
    )).id;
    await mockDb.query(
      `INSERT INTO acerto_despesas (acerto_id, origem_id, descricao_snapshot, data, competencia, valor, pessoa_id, nome_pessoa_snapshot, modo_acerto)
       VALUES ($1, $2, 'Sem conta', '2026-07-06', 'JUL-26', 20, $3, 'Ana', 'competencia')`, [antigo, semConta, ana]
    );
    // presa: sem desembolsador, não se cancela
    await expect(cancelarCompra(semConta, ana)).rejects.toMatchObject({ status: 409 });
    // solta: a linha fica (o relatório antigo não muda) e a despesa se exclui
    await mockDb.query('UPDATE acerto_despesas SET contada = false WHERE origem_id = $1', [semConta]);
    expect(await cancelarCompra(semConta, ana)).toEqual({ estornada: false });
    expect((await noSnapshot(antigo)).map((r) => [r.origem_id, r.contada])).toEqual([[semConta, false]]);
  });
});
