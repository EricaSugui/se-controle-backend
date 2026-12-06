// Despesa excluída depois de entrar num acerto: ela não é apagada (o acerto
// guarda o registro), mas tem que sumir de listas, totais e projeções, como a
// excluída de verdade. Esses serviços usam o pool; aqui o pool é um cliente só,
// dentro de uma transação desfeita no fim.
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest compraCancelada

import { Client, types } from 'pg';

// como no pool de verdade (src/db.ts): numeric vira número
types.setTypeParser(1700, (v) => parseFloat(v));

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

const mockDb = new Client({ connectionString: URL });
jest.mock('../db', () => {
  const query = (sql: string, params?: unknown[]) =>
    /^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(sql) ? Promise.resolve({ rows: [] }) : mockDb.query(sql, params as any[]);
  return { __esModule: true, default: { query, connect: async () => ({ query, release: () => undefined }) } };
});

import compras from '../routes/compras';
import { calcularAcerto } from './acertoContas';
import { conferirSaldo } from './conferenciaSaldo';
import { calcularStatusDespesasFixas } from './despesasFixasStatus';
import { cancelarCompra, confirmarAcerto } from './relatorioAcerto';
import { calcularRelatorioGastos } from './relatorioGastos';
import { calcularResumo } from './resumoFinanceiro';
import { calcularSaldoProjetado } from './saldoProjetado';

descrever('despesa excluída depois do acerto (banco real)', () => {
  let ana: number;
  let bia: number;
  let casaId: number;
  let contaId: number;
  let cartaoId: number;
  let faturaId: number;
  let fixaId: number;
  let noDebito: number;
  let noCartao: number;
  let movimentoId: number;
  let comprovanteId: number;

  const um = async (sql: string, params: unknown[]) => (await mockDb.query(sql, params as any[])).rows[0];

  beforeAll(() => mockDb.connect());
  afterAll(() => mockDb.end());
  beforeEach(async () => {
    await mockDb.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    ana = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Ana ${sufixo}`])).id;
    bia = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Bia ${sufixo}`])).id;
    contaId = (await um(
      `INSERT INTO cartoes_contas (nome, tipo, titular_id, saldo_base, saldo_base_data) VALUES ('Conta', 'debito', $1, 1000, '2026-06-30') RETURNING id`,
      [ana]
    )).id;
    cartaoId = (await um(
      `INSERT INTO cartoes_contas (nome, tipo, titular_id, conta_debito_id, dia_fechamento, dia_vencimento)
       VALUES ('Cartão', 'credito', $1, $2, 1, 10) RETURNING id`,
      [ana, contaId]
    )).id;
    faturaId = (await um(
      `INSERT INTO faturas (cartao_conta_id, mes_referencia, data_fechamento, data_vencimento)
       VALUES ($1, 'JUL-26', '2026-07-01', '2026-07-10') RETURNING id`,
      [cartaoId]
    )).id;
    casaId = (await um('INSERT INTO casas (nome) VALUES ($1) RETURNING id', [`Casa ${sufixo}`])).id;
    await mockDb.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($1, $3, 'membro')`, [casaId, ana, bia]);
    await mockDb.query(
      `INSERT INTO percentuais_custeio (casa_id, pessoa_id, competencia, percentual) VALUES ($1, $2, 'JUL-26', 50), ($1, $3, 'JUL-26', 50)`,
      [casaId, ana, bia]
    );
    const categoria = (await um('INSERT INTO categorias (nome) VALUES ($1) RETURNING id', [`Compras ${sufixo}`])).id;
    fixaId = (await um(
      `INSERT INTO despesas_fixas (casa_id, categoria_id, descricao, tipo_valor, valor_referencia, periodicidade, dia_esperado, vigente_desde, vigente_ate)
       VALUES ($1, $2, 'Mensalidade', 'fixo', 100, 'mensal', 5, '2026-07-01', '2026-07-31') RETURNING id`,
      [casaId, categoria]
    )).id;
    const compra = async (meio: number, fixa: number | null) => (await um(
      `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, cartao_conta_id, descricao,
                            despesa_fixa_id, competencia_referencia)
       VALUES ($1, $2, $2, $3, '2026-07-05', 'JUL-26', 1, $4, 'Loja', $5, $6) RETURNING id`,
      [casaId, ana, categoria, meio, fixa, fixa ? 'JUL-26' : null]
    )).id;
    noDebito = await compra(contaId, fixaId);
    noCartao = await compra(cartaoId, null);
    await mockDb.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, 100, '2026-07-05')`, [noDebito]);
    await mockDb.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, fatura_id) VALUES ($1, 1, 60, $2)`, [noCartao, faturaId]);
    const lote = (await um(
      `INSERT INTO importacoes_extrato (cartao_conta_id, importado_por_id, banco, formato, periodo_inicio, periodo_fim)
       VALUES ($1, $2, 'itau', 'ofx', '2026-07-01', '2026-07-31') RETURNING id`,
      [contaId, ana]
    )).id;
    movimentoId = (await um(
      `INSERT INTO movimentos_bancarios (cartao_conta_id, chave_natural, data_lancamento, valor, descricao, chave_memoria, linha_original,
                                         primeira_importacao_id, compra_id, compra_parcela, decidido_por_id, decidido_em)
       VALUES ($1, $2, '2026-07-05', -100, 'LOJA', 'LOJA', 'LOJA', $3, $4, 1, $5, now()) RETURNING id`,
      [contaId, sufixo, lote, noDebito, ana]
    )).id;
    comprovanteId = (await um(
      `INSERT INTO comprovantes (casa_id, compra_id, enviado_por_id, chave_arquivo, tipo_conteudo, tamanho_bytes, sha256)
       VALUES ($1, $2, $3, $4, 'image/jpeg', 10, $5) RETURNING id`,
      [casaId, noDebito, ana, `teste/${sufixo}`, sufixo.padEnd(64, '1')]
    )).id;

    await confirmarAcerto(casaId, ana, `teste-${sufixo}`);
    expect(await cancelarCompra(noDebito, ana)).toEqual({ estornada: true });
    expect(await cancelarCompra(noCartao, ana)).toEqual({ estornada: true });
  });
  afterEach(() => mockDb.query('ROLLBACK'));

  // chama a rota sem subir o servidor: o último handler é o que consulta
  const rota = async (caminho: string, query: Record<string, string>) => {
    const camada = (compras as any).stack.find((c: any) => c.route?.path === caminho && c.route.methods.get);
    let corpo: any;
    const res = { json: (x: unknown) => (corpo = x), status: () => res };
    await camada.route.stack.at(-1).handle({ query, params: {}, usuario: { id: ana } }, res, (e: unknown) => { throw e; });
    return corpo as any[];
  };

  it('o acerto não conta a despesa nem estorna duas vezes', async () => {
    const acerto = (await calcularAcerto(casaId))!;
    for (const saldo of acerto.saldos) expect(saldo.saldo).toBe(0);
  });

  it('o acerto mostra a excluída à parte, até o próximo ser confirmado', async () => {
    const antes = (await calcularAcerto(casaId))!.despesas_canceladas;
    expect(antes.map((d) => [d.descricao, d.valor]).sort()).toEqual([['Loja', 100], ['Loja', 60]].sort());
    await confirmarAcerto(casaId, ana, `depois-${casaId}`);
    expect((await calcularAcerto(casaId))!.despesas_canceladas).toEqual([]);
  });

  it('some da lista e da visão de caixa', async () => {
    expect(await rota('/', {})).toEqual([]);
    expect(await rota('/caixa', { de: '2026-07-01', ate: '2026-07-31' })).toEqual([]);
  });

  it('não entra no total do mês nem no relatório de gastos', async () => {
    for (const eixo of ['caixa', 'competencia'] as const) {
      const resumo = await calcularResumo('JUL-26', ana, eixo, casaId, true, mockDb);
      expect(resumo.casas[0].gastos_total).toBe(0);
      expect((await calcularRelatorioGastos(casaId, 'JUL-26', 'JUL-26', eixo)).linhas).toEqual([]);
    }
  });

  it('não sai do saldo projetado nem da conferência, no débito e na fatura', async () => {
    const projetado = await calcularSaldoProjetado(ana, { ate: '2026-07-31' });
    const eventos = projetado.contas.find((c) => c.conta.id === contaId)!.eventos.filter((e) => e.tipo !== 'despesa_esperada');
    expect(eventos).toEqual([]);
    const conferencia = (await conferirSaldo(mockDb, contaId, { data: '2026-07-31', centavos: 100000 }, '2026-12-04'))!;
    expect(conferencia.saldo_tenencia).toBe(1000);
  });

  it('a despesa fixa volta a ficar em aberto', async () => {
    const itens = await calcularStatusDespesasFixas(ana, { competencia: 'JUL-26' });
    expect(itens.find((i) => i.despesa_fixa_id === fixaId)!.lancamentos).toBe(0);
  });

  it('solta a linha do extrato e o comprovante, como na exclusão', async () => {
    expect((await um('SELECT compra_id FROM movimentos_bancarios WHERE id = $1', [movimentoId])).compra_id).toBeNull();
    expect((await um('SELECT compra_id FROM comprovantes WHERE id = $1', [comprovanteId])).compra_id).toBeNull();
  });

  // P6: a linha pode ter várias despesas ligadas
  it('com duas despesas na mesma linha, cancelar uma solta só o vínculo dela', async () => {
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const categoria = (await um('SELECT categoria_id FROM compras WHERE id = $1', [noDebito])).categoria_id;
    const nova = async () => {
      const id = (await um(
        `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, cartao_conta_id, descricao)
         VALUES ($1, $2, $2, $3, '2026-07-06', 'JUL-26', 1, $4, 'Mercado Livre') RETURNING id`,
        [casaId, ana, categoria, contaId]
      )).id;
      await mockDb.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, 50, '2026-07-06')`, [id]);
      return id;
    };
    const a = await nova();
    const b = await nova();
    const lote = (await um('SELECT primeira_importacao_id AS id FROM movimentos_bancarios WHERE id = $1', [movimentoId])).id;
    const linha = (await um(
      `INSERT INTO movimentos_bancarios (cartao_conta_id, chave_natural, data_lancamento, valor, descricao, chave_memoria, linha_original,
                                         primeira_importacao_id, decidido_por_id, decidido_em)
       VALUES ($1, $2, '2026-07-06', -100, 'ML', 'ML', 'ML', $3, $4, now()) RETURNING id`,
      [contaId, `dupla-${sufixo}`, lote, ana]
    )).id;
    await mockDb.query('INSERT INTO movimento_compras (movimento_id, compra_id, ordem) VALUES ($1, $2, 1), ($1, $3, 2)', [linha, a, b]);

    await cancelarCompra(a, ana);
    expect((await mockDb.query('SELECT compra_id FROM movimento_compras WHERE movimento_id = $1', [linha])).rows).toEqual([{ compra_id: b }]);
    expect(await um('SELECT compra_id, decidido_por_id FROM movimentos_bancarios WHERE id = $1', [linha])).toEqual({ compra_id: b, decidido_por_id: ana });

    await cancelarCompra(b, ana);
    // sem nenhuma despesa a linha volta a pendente (sem vínculo, nem no espelho)
    expect((await mockDb.query('SELECT 1 FROM movimento_compras WHERE movimento_id = $1', [linha])).rows).toEqual([]);
    expect((await um('SELECT compra_id FROM movimentos_bancarios WHERE id = $1', [linha])).compra_id).toBeNull();
  });
});
