// Fatura de cartão (P4b) contra um Postgres de verdade (o DEV local). Roda
// só com TESTE_DB_URL, sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest fatura.db

import { Client } from 'pg';
import { faturaItauSintetica, type LinhaFaturaSintetica } from './faturaSintetica';
import { lerExtrato } from './index';
import { importarExtrato } from './importar';
import { desfazerDecisao, listarMovimentos, registrarDecisao } from './revisao';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

const MERCADO_6: LinhaFaturaSintetica = { data: '2026-03-26', descricao: 'MERCADO*ONLINE', valor: 10.05, parcela: 'Parcela 6 de 12' };
const MERCADO_6B: LinhaFaturaSintetica = { data: '2026-03-26', descricao: 'MERCADO*ONLINE', valor: 20.43, parcela: 'Parcela 6 de 12' };
const PAGAMENTO: LinhaFaturaSintetica = { data: '2026-08-25', descricao: 'Pagamento Com Débito em Conta', valor: -1046.36 };
const CANCELAMENTO: LinhaFaturaSintetica = { data: '2026-07-21', descricao: 'Cancelamento Parcial de compra', valor: -100 };
const ANUIDADE: LinhaFaturaSintetica = { data: '2026-09-05', descricao: 'ANUIDADE DIFERENCIADA', valor: 25 };
const PADARIA: LinhaFaturaSintetica = { data: '2026-09-12', descricao: 'PADARIA SOL', valor: 18 };

descrever('fatura de cartão (banco real)', () => {
  const db = new Client({ connectionString: URL });
  let pessoaId: number;
  let cartaoId: number;
  let casaId: number;
  let categoriaId: number;

  beforeAll(() => db.connect());
  afterAll(() => db.end());

  beforeEach(async () => {
    await db.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    pessoaId = (await db.query(`INSERT INTO pessoas (nome) VALUES ($1) RETURNING id`, [`Fulana ${sufixo} Tal`])).rows[0].id;
    cartaoId = (
      await db.query(
        `INSERT INTO cartoes_contas (nome, tipo, titular_id, dia_fechamento, dia_vencimento) VALUES ('Uniclass', 'credito', $1, 18, 25) RETURNING id`,
        [pessoaId]
      )
    ).rows[0].id;
    casaId = (await db.query(`INSERT INTO casas (nome) VALUES ($1) RETURNING id`, [`Casa ${sufixo}`])).rows[0].id;
    await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin')`, [casaId, pessoaId]);
    categoriaId = (await db.query(`INSERT INTO categorias (nome) VALUES ($1) RETURNING id`, [`Compras ${sufixo}`])).rows[0].id;
  });

  afterEach(() => db.query('ROLLBACK'));

  const importar = async (linhas: LinhaFaturaSintetica[], extra: { vencimento?: string; total?: number } = {}) =>
    (await importarExtrato(db, { pessoaId, cartaoContaId: cartaoId, nomeArquivo: null, lido: lerExtrato(faturaItauSintetica({ linhas, ...extra })) }))
      .importacao;

  /** Compra parcelada já lançada, com as parcelas nas faturas do cartão (como o POST /compras faria). */
  const compraParcelada = async (data: string, total: number, valores: number[]) => {
    const id = (
      await db.query(
        `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, cartao_conta_id, descricao)
         VALUES ($1, $2, $2, $3, $4, 'mar-26', $5, $6, 'Mercado') RETURNING id`,
        [casaId, pessoaId, categoriaId, data, total, cartaoId]
      )
    ).rows[0].id;
    for (let i = 1; i <= total; i++) {
      const mes = new Date(Date.UTC(2026, 3 + i - 1, 1)); // abril em diante
      const ref = `${['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'][mes.getUTCMonth()]}-${String(mes.getUTCFullYear()).slice(2)}`;
      const venc = `${mes.getUTCFullYear()}-${String(mes.getUTCMonth() + 1).padStart(2, '0')}-25`;
      const fech = `${mes.getUTCFullYear()}-${String(mes.getUTCMonth() + 1).padStart(2, '0')}-18`;
      const fatura = (
        await db.query(
          `INSERT INTO faturas (cartao_conta_id, mes_referencia, data_fechamento, data_vencimento) VALUES ($1, $2, $3, $4)
           ON CONFLICT (cartao_conta_id, mes_referencia) DO UPDATE SET data_vencimento = EXCLUDED.data_vencimento RETURNING id`,
          [cartaoId, ref, fech, venc]
        )
      ).rows[0].id;
      await db.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, fatura_id) VALUES ($1, $2, $3, $4)`, [id, i, valores[i - 1] ?? valores[0], fatura]);
    }
    return id;
  };

  const revisar = async (lote: number) => (await listarMovimentos(db, pessoaId, lote, 'todos'))!;
  const linha = async (lote: number, pred: (m: any) => boolean) => (await revisar(lote)).movimentos.find(pred)!;

  it('importa a fatura com parcela, vencimento e total, e reimportar não duplica', async () => {
    const lote = await importar([MERCADO_6, MERCADO_6B, PADARIA], { vencimento: '2026-09-25', total: 48.48 });
    expect(lote).toMatchObject({ formato: 'itau_fatura', total_novas: 3, fatura_vencimento: '2026-09-25' });
    const m = await linha(lote.id, (x) => x.valor === -10.05);
    expect(m).toMatchObject({ parcela_numero: 6, parcela_total: 12 });
    expect((await importar([MERCADO_6, MERCADO_6B, PADARIA])).total_novas).toBe(0);
    // a mesma compra na fatura seguinte é outra linha
    expect((await importar([{ ...MERCADO_6, parcela: 'Parcela 7 de 12' }])).total_novas).toBe(1);
  });

  it('candidato: a parcela 6 da compra parcelada já lançada, separando as duas compras do mesmo dia', async () => {
    const a = await compraParcelada('2026-03-26', 12, [10.05]);
    const b = await compraParcelada('2026-03-26', 12, [20.43]);
    const lote = await importar([MERCADO_6, MERCADO_6B]);
    const m6 = await linha(lote.id, (x) => x.valor === -10.05);
    expect(m6.candidatos.map((c: any) => [c.id, c.parcela, c.total_parcelas])).toEqual([[a, 6, 12]]);
    expect(m6.sugestoes).toEqual([{ origem: 'candidato', decisao: 'vinculo', tipo: 'compra', id: a, parcela: 6 }]);
    const m6b = await linha(lote.id, (x) => x.valor === -20.43);
    expect(m6b.candidatos.map((c: any) => c.id)).toEqual([b]);
  });

  it('tolera centavos de diferença na 1ª parcela', async () => {
    const id = await compraParcelada('2026-08-05', 5, [34.02, 33.99, 33.99, 33.99, 33.99]);
    const lote = await importar([{ data: '2026-08-05', descricao: 'LOJA', valor: 34.02, parcela: 'Parcela 1 de 5' }]);
    expect((await linha(lote.id, () => true)).candidatos.map((c: any) => c.id)).toEqual([id]);
    const lote2 = await importar([{ data: '2026-08-05', descricao: 'LOJA', valor: 33.99, parcela: 'Parcela 2 de 5' }]);
    expect((await linha(lote2.id, () => true)).candidatos.map((c: any) => c.parcela)).toEqual([2]);
  });

  it('vínculo por parcela: cada fatura liga uma parcela; a mesma parcela duas vezes dá 409', async () => {
    const id = await compraParcelada('2026-03-26', 12, [10.05]);
    const set = await importar([MERCADO_6]);
    const out = await importar([{ ...MERCADO_6, parcela: 'Parcela 7 de 12' }]);
    const m6 = await linha(set.id, () => true);
    const m7 = await linha(out.id, () => true);
    expect(await registrarDecisao(db, pessoaId, m6.id, { compra_id: id, parcela: 6 })).toEqual({ avisos: [] });
    expect(await registrarDecisao(db, pessoaId, m7.id, { compra_id: id, parcela: 7 })).toEqual({ avisos: [] });

    const resolvida = await linha(set.id, () => true);
    expect(resolvida.decisao).toMatchObject({ tipo: 'compra', compra_id: id, parcela: 6, registro: { valor: 10.05, total_parcelas: 12 } });

    await desfazerDecisao(db, pessoaId, m7.id);
    await db.query('SAVEPOINT antes');
    await expect(registrarDecisao(db, pessoaId, m7.id, { compra_id: id, parcela: 6 })).rejects.toMatchObject({ status: 409 });
    await db.query('ROLLBACK TO SAVEPOINT antes');
    await expect(registrarDecisao(db, pessoaId, m7.id, { compra_id: id, parcela: 13 })).rejects.toMatchObject({ status: 400 });
  });

  it('editar a compra (parcelas recriadas) não desfaz o vínculo por parcela', async () => {
    const id = await compraParcelada('2026-03-26', 12, [10.05]);
    const lote = await importar([MERCADO_6]);
    const m6 = await linha(lote.id, () => true);
    await registrarDecisao(db, pessoaId, m6.id, { compra_id: id, parcela: 6 });
    await db.query('DELETE FROM parcelas WHERE compra_id = $1', [id]);
    await db.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) SELECT $1, g, 10.05, '2026-04-25' FROM generate_series(1, 12) g`, [id]);
    expect((await linha(lote.id, () => true)).status).toBe('resolvido');
  });

  it('excluir a compra ligada a uma parcela funciona e devolve a linha para pendente', async () => {
    const id = await compraParcelada('2026-03-26', 12, [10.05]);
    const lote = await importar([MERCADO_6]);
    await registrarDecisao(db, pessoaId, (await linha(lote.id, () => true)).id, { compra_id: id, parcela: 6 });
    await db.query('DELETE FROM compras WHERE id = $1', [id]);
    const depois = await linha(lote.id, () => true);
    expect(depois.status).toBe('pendente');
    expect(depois.decisao).toBeNull();
  });

  it('sugestões da fatura: pagamento, cancelamento e anuidade', async () => {
    await db.query(`INSERT INTO categorias (nome) VALUES ('Impostos e taxas') ON CONFLICT (nome) DO NOTHING`);
    const lote = await importar([PAGAMENTO, CANCELAMENTO, ANUIDADE]);
    const r = await revisar(lote.id);
    const por = (d: string) => r.movimentos.find((m: any) => m.descricao.startsWith(d))!.sugestoes[0];
    expect(por('Pagamento')).toMatchObject({ origem: 'fatura', motivo: 'fatura' });
    expect(por('Cancelamento')).toMatchObject({ origem: 'estorno', motivo: 'estorno' });
    expect(por('ANUIDADE')).toMatchObject({ origem: 'juros', decisao: 'compra' });
  });

  it('candidato de parcela vem antes da memória', async () => {
    const id = await compraParcelada('2026-03-26', 12, [10.05]);
    // memória: da última vez, "MERCADO*ONLINE" virou uma despesa nova
    const antes = await importar([{ data: '2026-02-10', descricao: 'MERCADO*ONLINE', valor: 5 }]);
    const avulsa = (
      await db.query(
        `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, cartao_conta_id)
         VALUES ($1, $2, $2, $3, '2026-02-10', 'fev-26', 1, $4) RETURNING id`,
        [casaId, pessoaId, categoriaId, cartaoId]
      )
    ).rows[0].id;
    await registrarDecisao(db, pessoaId, (await linha(antes.id, () => true)).id, { compra_id: avulsa });
    const lote = await importar([MERCADO_6]);
    expect((await linha(lote.id, () => true)).sugestoes[0]).toMatchObject({ origem: 'candidato', id, parcela: 6 });
  });

  it('conferência: total do banco x total das parcelas da fatura do Tenência no mesmo mês', async () => {
    await compraParcelada('2026-03-26', 12, [10.05]); // parcela 6 cai na fatura de setembro (abril + 5)
    const lote = await importar([MERCADO_6, PADARIA], { vencimento: '2026-09-25', total: 28.05 });
    const { conferencia } = await revisar(lote.id);
    expect(conferencia).toMatchObject({ vencimento: '2026-09-25', total_banco: 28.05, total_tenencia: 10.05, diferenca: 18, mes_referencia: 'set-26' });
  });
});
