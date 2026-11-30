// P2b-2 (receita em outra moeda) contra um Postgres de verdade (o DEV
// local). Roda só com TESTE_DB_URL, sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest receitaOutraMoeda.db

import { Client } from 'pg';
import { sugerirCotacao, ultimaCotacaoConfirmada } from './cotacao';
import { lerExtrato } from './extrato';
import { importarExtrato } from './extrato/importar';
import { listarMovimentos, registrarDecisao } from './extrato/revisao';
import { valorEsperadoDaReceitaFixa } from './saldoProjetado';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

descrever('receita em outra moeda (banco real)', () => {
  const db = new Client({ connectionString: URL });
  let pessoaId: number;
  let casaId: number;
  let origemId: number;
  let contaId: number;

  beforeAll(() => db.connect());
  afterAll(() => db.end());

  beforeEach(async () => {
    await db.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    pessoaId = (await db.query(`INSERT INTO pessoas (nome) VALUES ($1) RETURNING id`, [`Receita ${sufixo}`])).rows[0].id;
    casaId = (await db.query(`INSERT INTO casas (nome) VALUES ($1) RETURNING id`, [`Casa ${sufixo}`])).rows[0].id;
    await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin')`, [casaId, pessoaId]);
    origemId = (await db.query(`INSERT INTO origens_receita (nome) VALUES ($1) RETURNING id`, [`Freela ${sufixo}`])).rows[0].id;
    contaId = (
      await db.query(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Nubank', 'debito', $1) RETURNING id`, [pessoaId])
    ).rows[0].id;
  });

  afterEach(() => db.query('ROLLBACK'));

  /** Receita em USD (como o POST /receitas grava). */
  const receitaUsd = async (data: string, usd: number, reais: number, conversao: 'estimada' | 'confirmada', fonte: string | null) =>
    (
      await db.query(
        `INSERT INTO receitas (casa_id, pessoa_id, lancado_por_id, origem_id, observacao, valor_liquido, data, competencia,
                               conta_destino_id, moeda_original, valor_original, conversao, conversao_fonte)
         VALUES ($1, $2, $2, $3, 'Cliente lá fora', $4, $5, 'NOV-26', $6, 'USD', $7, $8, $9) RETURNING id`,
        [casaId, pessoaId, origemId, reais, data, contaId, usd, conversao, fonte]
      )
    ).rows[0].id;

  it('regras do banco: os campos andam juntos, na receita e na receita fixa', async () => {
    await db.query('SAVEPOINT a');
    await expect(
      db.query(
        `INSERT INTO receitas (casa_id, pessoa_id, lancado_por_id, valor_liquido, moeda_original) VALUES ($1, $2, $2, 100, 'USD')`,
        [casaId, pessoaId]
      )
    ).rejects.toThrow(/receitas_moeda_original_completa/);
    await db.query('ROLLBACK TO SAVEPOINT a');
    await expect(
      db.query(
        `INSERT INTO receitas_fixas (casa_id, origem_id, descricao, tipo_confiabilidade, periodicidade, dia_esperado_recebimento, vigente_desde, moeda_original)
         VALUES ($1, $2, 'Contrato', 'fixa', 'mensal', 5, '2026-11-01', 'USD')`,
        [casaId, origemId]
      )
    ).rejects.toThrow(/receitas_fixas_moeda_original_completa/);
    await db.query('ROLLBACK TO SAVEPOINT a');
  });

  it('cotação no sentido entrada vem das receitas; a de saída, das compras', async () => {
    await receitaUsd('2026-10-10', 1000, 5300, 'confirmada', 'extrato');
    await receitaUsd('2026-11-10', 1000, 5600, 'estimada', 'ptax');
    expect(await ultimaCotacaoConfirmada(db, casaId, 'USD', 'entrada')).toEqual({ cotacao: 5.3, fonte: 'ultima_confirmada', data_referencia: '2026-10-10' });
    expect(await ultimaCotacaoConfirmada(db, casaId, 'USD', 'saida')).toBeNull();
    // sem receita confirmada, a PTAX de compra (sentido entrada)
    const sentidos: string[] = [];
    const ptax = async (_moeda: string, sentido: 'saida' | 'entrada' = 'saida') => {
      sentidos.push(sentido);
      return { cotacao: 5.5, fonte: 'ptax' as const, data_referencia: '2026-11-27' };
    };
    expect(await sugerirCotacao(db, casaId, 'EUR', { sentido: 'entrada', buscarPtax: ptax })).toMatchObject({ fonte: 'ptax' });
    expect(sentidos).toEqual(['entrada']);
  });

  it('projeção da receita fixa em USD: valor original × última cotação confirmada de receita', async () => {
    const rf = { valor_esperado: 5000, moeda_original: 'USD', valor_original_esperado: 1000, casa_id: casaId, pessoa_id: null };
    expect(await valorEsperadoDaReceitaFixa(rf, db)).toBe(5000); // sem histórico, o valor em reais
    expect(await valorEsperadoDaReceitaFixa({ ...rf, valor_esperado: null }, db)).toBeNull(); // e pode faltar, como hoje
    await receitaUsd('2026-11-10', 1000, 5300, 'confirmada', 'extrato');
    expect(await valorEsperadoDaReceitaFixa(rf, db)).toBe(5300);
    expect(await valorEsperadoDaReceitaFixa({ ...rf, valor_esperado: null }, db)).toBe(5300);
  });

  describe('confirmação pelo extrato importado', () => {
    // o dinheiro de fora chega só em reais: Pix/TED do serviço de câmbio
    const importar = async (reais: string) => {
      const csv = `Data,Valor,Identificador,Descrição\n12/11/2026,${reais},cccccccc-0000-4000-8000-000000000001,Transferência recebida - CAMBIO EXEMPLO\n`;
      const lido = lerExtrato(Buffer.from(csv, 'utf8'));
      return (await importarExtrato(db, { pessoaId, cartaoContaId: contaId, nomeArquivo: null, lido })).importacao.id;
    };

    it('receita estimada vira candidata com valor até 10% diferente; mais longe, não', async () => {
      const perto = await receitaUsd('2026-11-10', 1000, 5543, 'estimada', 'ptax');
      await receitaUsd('2026-11-10', 2000, 11086, 'estimada', 'ptax'); // valor muito diferente
      const lote = await importar('5410.20');
      const [linha] = (await listarMovimentos(db, pessoaId, lote, 'todos'))!.movimentos;
      expect(linha.candidatos.map((c: any) => [c.tipo, c.id, c.moeda_original, c.valor_original, c.conversao])).toEqual([
        ['receita', perto, 'USD', 1000, 'estimada'],
      ]);
      expect(linha.sugestoes[0]).toMatchObject({ origem: 'candidato', tipo: 'receita', id: perto });
    });

    it('vincular confirma: o valor líquido passa ao do extrato e a fonte vira extrato', async () => {
      const id = await receitaUsd('2026-11-10', 1000, 5543, 'estimada', 'ptax');
      const lote = await importar('5410.20');
      const [linha] = (await listarMovimentos(db, pessoaId, lote, 'todos'))!.movimentos;
      const { avisos } = await registrarDecisao(db, pessoaId, linha.id, { receita_id: id });
      expect(avisos[0]).toMatch(/Valor confirmado pelo extrato: R\$\s?5\.410,20 \(estimado era R\$\s?5\.543,00\)/);
      const receita = (await db.query('SELECT valor_liquido, conversao, conversao_fonte FROM receitas WHERE id = $1', [id])).rows[0];
      expect(receita).toMatchObject({ valor_liquido: 5410.2, conversao: 'confirmada', conversao_fonte: 'extrato' });
      expect((await ultimaCotacaoConfirmada(db, casaId, 'USD', 'entrada'))!.cotacao).toBe(5.4102);
    });

    it('receita já confirmada não muda: só avisa a diferença', async () => {
      const id = await receitaUsd('2026-11-10', 1000, 5400, 'confirmada', 'manual');
      const lote = await importar('5410.20');
      const [linha] = (await listarMovimentos(db, pessoaId, lote, 'todos'))!.movimentos;
      expect((await registrarDecisao(db, pessoaId, linha.id, { receita_id: id })).avisos).toEqual(['O valor da receita é diferente do valor do extrato.']);
      expect((await db.query('SELECT valor_liquido FROM receitas WHERE id = $1', [id])).rows[0].valor_liquido).toBe(5400);
    });
  });
});
