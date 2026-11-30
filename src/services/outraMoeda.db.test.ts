// P2b-1 contra um Postgres de verdade (o DEV local). Roda só com
// TESTE_DB_URL, sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest outraMoeda.db

import { Client } from 'pg';
import { ultimaCotacaoConfirmada } from './cotacao';
import { lerExtrato } from './extrato';
import { faturaItauSintetica } from './extrato/faturaSintetica';
import { importarExtrato } from './extrato/importar';
import { listarMovimentos, registrarDecisao } from './extrato/revisao';
import { valorEsperadoDaDespesaFixa } from './saldoProjetado';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

descrever('lançar em outra moeda (banco real)', () => {
  const db = new Client({ connectionString: URL });
  let pessoaId: number;
  let casaId: number;
  let categoriaId: number;
  let cartaoId: number;

  beforeAll(() => db.connect());
  afterAll(() => db.end());

  beforeEach(async () => {
    await db.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    pessoaId = (await db.query(`INSERT INTO pessoas (nome) VALUES ($1) RETURNING id`, [`Moeda ${sufixo}`])).rows[0].id;
    casaId = (await db.query(`INSERT INTO casas (nome) VALUES ($1) RETURNING id`, [`Casa ${sufixo}`])).rows[0].id;
    await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin')`, [casaId, pessoaId]);
    categoriaId = (await db.query(`INSERT INTO categorias (nome) VALUES ($1) RETURNING id`, [`Assinaturas ${sufixo}`])).rows[0].id;
    cartaoId = (
      await db.query(
        `INSERT INTO cartoes_contas (nome, tipo, titular_id, dia_fechamento, dia_vencimento) VALUES ('Uniclass', 'credito', $1, 18, 25) RETURNING id`,
        [pessoaId]
      )
    ).rows[0].id;
  });

  afterEach(() => db.query('ROLLBACK'));

  /** Compra à vista em USD (como o POST /compras grava). */
  const compraUsd = async (data: string, usd: number, reais: number, conversao: 'estimada' | 'confirmada', fonte: string | null) => {
    const id = (
      await db.query(
        `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, cartao_conta_id,
                              descricao, moeda_original, valor_original, conversao, conversao_fonte)
         VALUES ($1, $2, $2, $3, $4, 'NOV-26', 1, $5, 'Railway', 'USD', $6, $7, $8) RETURNING id`,
        [casaId, pessoaId, categoriaId, data, cartaoId, usd, conversao, fonte]
      )
    ).rows[0].id;
    await db.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, $2, $3)`, [id, reais, data]);
    return id;
  };

  it('regras do banco: os campos andam juntos e outra moeda é só à vista', async () => {
    await db.query('SAVEPOINT a');
    await expect(
      db.query(
        `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, moeda_original)
         VALUES ($1, $2, $2, $3, '2026-11-10', 'NOV-26', 1, 'USD')`,
        [casaId, pessoaId, categoriaId]
      )
    ).rejects.toThrow(/compras_moeda_original_completa/);
    await db.query('ROLLBACK TO SAVEPOINT a');
    await expect(
      db.query(
        `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, moeda_original, valor_original, conversao)
         VALUES ($1, $2, $2, $3, '2026-11-10', 'NOV-26', 3, 'USD', 20, 'estimada')`,
        [casaId, pessoaId, categoriaId]
      )
    ).rejects.toThrow(/compras_moeda_original_a_vista/);
    await db.query('ROLLBACK TO SAVEPOINT a');
  });

  it('última cotação confirmada da casa (estimadas não contam)', async () => {
    await compraUsd('2026-10-10', 20, 108, 'confirmada', 'fatura');
    await compraUsd('2026-11-10', 20, 120, 'estimada', 'ptax');
    expect(await ultimaCotacaoConfirmada(db, casaId, 'USD')).toEqual({ cotacao: 5.4, fonte: 'ultima_confirmada', data_referencia: '2026-10-10' });
    expect(await ultimaCotacaoConfirmada(db, casaId, 'EUR')).toBeNull();
  });

  it('projeção da despesa fixa em USD: valor original × última cotação confirmada', async () => {
    const df = { valor_referencia: 100, moeda_original: 'USD', valor_original_referencia: 20, casa_id: casaId, pessoa_id: null };
    expect(await valorEsperadoDaDespesaFixa(df, db)).toBe(100); // sem histórico, o valor em reais do contrato
    await compraUsd('2026-11-10', 20, 112.4, 'confirmada', 'fatura');
    expect(await valorEsperadoDaDespesaFixa(df, db)).toBe(112.4);
    expect(await valorEsperadoDaDespesaFixa({ valor_referencia: 50 }, db)).toBe(50);
  });

  describe('confirmação pela fatura importada', () => {
    const fatura = (reais: number, usd: string) =>
      lerExtrato(
        faturaItauSintetica({
          linhas: [{ data: '2026-11-12', descricao: 'Railwayrailway.comus', valor: reais, moeda: `USD ${usd} (cotação R$ 5,64)`, tipo: 'Virtual recorrente' }],
        })
      );
    const importar = async (reais: number, usd: string) =>
      (await importarExtrato(db, { pessoaId, cartaoContaId: cartaoId, nomeArquivo: null, lido: fatura(reais, usd) })).importacao.id;

    it('casa pela moeda e pelo valor original (não pelo valor em reais) e sugere vincular', async () => {
      const estimada = await compraUsd('2026-11-10', 20, 110.86, 'estimada', 'ptax');
      await compraUsd('2026-11-10', 25, 140, 'estimada', 'ptax'); // outro valor em dólar
      const lote = await importar(112.8, '20,00');
      const [linha] = (await listarMovimentos(db, pessoaId, lote, 'todos'))!.movimentos;
      expect(linha).toMatchObject({ moeda_original: 'USD', valor_original: 20 });
      expect(linha.candidatos.map((c: any) => [c.id, c.moeda_original, c.valor_original, c.conversao])).toEqual([[estimada, 'USD', 20, 'estimada']]);
      expect(linha.sugestoes[0]).toMatchObject({ origem: 'candidato', id: estimada });
    });

    it('vincular confirma: a parcela passa ao valor da fatura e a fonte vira fatura', async () => {
      const id = await compraUsd('2026-11-10', 20, 110.86, 'estimada', 'ptax');
      const lote = await importar(112.8, '20,00');
      const [linha] = (await listarMovimentos(db, pessoaId, lote, 'todos'))!.movimentos;
      const { avisos } = await registrarDecisao(db, pessoaId, linha.id, { compra_id: id });
      expect(avisos[0]).toMatch(/Valor confirmado pela fatura: R\$\s?112,80 \(estimado era R\$\s?110,86\)/);
      const compra = (await db.query(`SELECT conversao, conversao_fonte, (SELECT valor FROM parcelas WHERE compra_id = $1) AS valor FROM compras WHERE id = $1`, [id])).rows[0];
      expect(compra).toMatchObject({ conversao: 'confirmada', conversao_fonte: 'fatura', valor: 112.8 });
      // e a próxima sugestão de cotação usa esse valor
      expect((await ultimaCotacaoConfirmada(db, casaId, 'USD'))!.cotacao).toBe(5.64);
    });

    it('compra já confirmada não muda; compra num acerto confirmado também não', async () => {
      const confirmada = await compraUsd('2026-11-10', 20, 111, 'confirmada', 'manual');
      const lote = await importar(112.8, '20,00');
      const [linha] = (await listarMovimentos(db, pessoaId, lote, 'todos'))!.movimentos;
      expect((await registrarDecisao(db, pessoaId, linha.id, { compra_id: confirmada })).avisos).toEqual(['O valor da despesa é diferente do valor do extrato.']);
      expect((await db.query('SELECT valor FROM parcelas WHERE compra_id = $1', [confirmada])).rows[0].valor).toBe(111);
    });
  });
});
