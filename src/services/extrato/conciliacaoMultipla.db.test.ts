// Conciliar uma linha do extrato com várias despesas (P6, 1:N) contra um
// Postgres de verdade (o DEV local). Roda só com TESTE_DB_URL, sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest conciliacaoMultipla.db
//
// Plano: se-controle-workspace, docs/planos/conciliacao-1n.md.

import { Client } from 'pg';
import { lerExtrato } from './index';
import { importarExtrato } from './importar';
import {
  desfazerDecisao, despesasParaVincular, ligarDespesaALinha, listarMovimentos, registrarDecisao, soltarDespesaDaLinha, sugerirPorSoma,
} from './revisao';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

const txt = (linhas: string[]) =>
  Buffer.from(
    `CONTA;0001234-5\nPERÍODO;2026-08-01;2026-08-31\n\n[LANÇAMENTOS RECENTES]\n` +
      `DATA;AÇÃO;IMPACTO;DESCRIÇÃO;TIPO;VALOR ASSINADO;SALDO\n${linhas.join('\n')}\n`,
    'utf-8'
  );

const MERCADO_LIVRE = '2026-08-12;Pagamento de Pix QR Code;MERCADO LIVRE;PIX MERCADO LIVRE 12/08;PIX;-360,00;';
const SALARIO = '2026-08-05;Entrada;PAGTO SALARIO;PAGTO SALARIO;CONTA_CORRENTE;3.000,00;';
const ML = 'PIX MERCADO LIVRE 12/08';

descrever('conciliação de uma linha com várias despesas (banco real)', () => {
  const db = new Client({ connectionString: URL });
  let pessoaId: number;
  let estranhoId: number;
  let contaId: number;
  let casaMaeId: number;
  let casaDelaId: number;
  let categoriaId: number;

  beforeAll(() => db.connect());
  afterAll(() => db.end());

  beforeEach(async () => {
    await db.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    pessoaId = (await db.query(`INSERT INTO pessoas (nome) VALUES ($1) RETURNING id`, [`Fulana ${sufixo} Beltrana`])).rows[0].id;
    estranhoId = (await db.query(`INSERT INTO pessoas (nome) VALUES ($1) RETURNING id`, [`Estranho ${sufixo}`])).rows[0].id;
    contaId = (await db.query(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Itaú', 'debito', $1) RETURNING id`, [pessoaId])).rows[0].id;
    casaMaeId = (await db.query(`INSERT INTO casas (nome) VALUES ($1) RETURNING id`, [`Casa da mãe ${sufixo}`])).rows[0].id;
    casaDelaId = (await db.query(`INSERT INTO casas (nome) VALUES ($1) RETURNING id`, [`Casa dela ${sufixo}`])).rows[0].id;
    for (const casa of [casaMaeId, casaDelaId]) {
      await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin')`, [casa, pessoaId]);
    }
    categoriaId = (await db.query(`INSERT INTO categorias (nome) VALUES ($1) RETURNING id`, [`Compras ${sufixo}`])).rows[0].id;
  });

  afterEach(() => db.query('ROLLBACK'));

  const importar = async (linhas: string[]) =>
    (await importarExtrato(db, { pessoaId, cartaoContaId: contaId, lido: lerExtrato(txt(linhas)) })).importacao.id;

  const compra = async (casa: number, data: string, valor: string, descricao = 'Mercado Livre', cartao: number | null = contaId) => {
    const id = (
      await db.query(
        `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, cartao_conta_id, descricao)
         VALUES ($1, $2, $2, $3, $4, 'ago-26', 1, $5, $6) RETURNING id`,
        [casa, pessoaId, categoriaId, data, cartao, descricao]
      )
    ).rows[0].id;
    await db.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, $2, $3)`, [id, valor, data]);
    return id;
  };

  const revisar = (lote: number, opcoes: { comConciliacaoMultipla?: boolean } = { comConciliacaoMultipla: true }) =>
    listarMovimentos(db, pessoaId, lote, 'todos', opcoes);
  const linha = async (lote: number, descricao: string, opcoes?: { comConciliacaoMultipla?: boolean }) =>
    (await revisar(lote, opcoes))!.movimentos.find((m) => m.descricao === descricao)! as any;

  const espelho = async (movimentoId: number) =>
    (await db.query('SELECT compra_id, compra_parcela FROM movimentos_bancarios WHERE id = $1', [movimentoId])).rows[0];
  const vinculos = async (movimentoId: number) =>
    (await db.query('SELECT compra_id, ordem FROM movimento_compras WHERE movimento_id = $1 ORDER BY ordem', [movimentoId])).rows;

  describe('ligar várias despesas', () => {
    it('as duas despesas das duas casas explicam a linha e a diferença fecha em zero', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00');
      const dela = await compra(casaDelaId, '2026-08-12', '160.00');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);

      const primeiro = await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: mae });
      expect(primeiro).toMatchObject({ total_ligado: 200, diferenca: 160, avisos: [] });
      // resolvida no primeiro vínculo, mesmo com diferença
      expect((await linha(lote, ML)).status).toBe('resolvido');

      const segundo = await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: dela });
      expect(segundo).toMatchObject({ total_ligado: 360, diferenca: 0, avisos: [] });
      expect(segundo.vinculos.map((v: any) => v.compra_id)).toEqual([mae, dela]);

      const decisao = (await linha(lote, ML)).decisao;
      expect(decisao).toMatchObject({ tipo: 'compras', total_ligado: 360, diferenca: 0 });
      expect(decisao.vinculos.map((v: any) => [v.compra_id, v.registro.valor, v.registro.casa_nome.startsWith('Casa da mãe')])).toEqual([
        [mae, 200, true],
        [dela, 160, false],
      ]);
    });

    it('o primeiro vínculo fica espelhado nas colunas antigas, e só ele', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00');
      const dela = await compra(casaDelaId, '2026-08-12', '160.00');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: mae });
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: dela });
      expect(await espelho(ml.id)).toEqual({ compra_id: mae, compra_parcela: null });
      expect((await vinculos(ml.id)).map((v) => v.ordem)).toEqual([1, 2]);
    });

    it('soma maior que a linha avisa e não bloqueia; menor não avisa', async () => {
      const a = await compra(casaMaeId, '2026-08-12', '300.00');
      const b = await compra(casaDelaId, '2026-08-12', '100.00');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      expect((await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: a })).avisos).toEqual([]);
      const r = await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: b });
      expect(r.total_ligado).toBe(400);
      expect(r.diferenca).toBe(-40);
      expect(r.avisos).toEqual([expect.stringMatching(/maior que o valor do extrato/)]);
    });

    it('ligar a mesma despesa duas vezes na mesma linha não duplica', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: mae });
      const de_novo = await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: mae });
      expect(de_novo.vinculos).toHaveLength(1);
      expect(await vinculos(ml.id)).toHaveLength(1);
    });

    it('despesa já ligada a outra linha responde 409', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00');
      const lote = await importar([MERCADO_LIVRE, '2026-08-13;Pagamento de Pix QR Code;OUTRO;PIX OUTRO 13/08;PIX;-200,00;']);
      const ml = await linha(lote, ML);
      const outra = await linha(lote, 'PIX OUTRO 13/08');
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: mae });
      await expect(ligarDespesaALinha(db, pessoaId, outra.id, { compra_id: mae })).rejects.toMatchObject({ status: 409 });
    });

    it('a decisão de sempre também responde 409 para despesa já ligada a outra linha', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00');
      const lote = await importar([MERCADO_LIVRE, '2026-08-13;Pagamento de Pix QR Code;OUTRO;PIX OUTRO 13/08;PIX;-200,00;']);
      await ligarDespesaALinha(db, pessoaId, (await linha(lote, ML)).id, { compra_id: mae });
      const outra = await linha(lote, 'PIX OUTRO 13/08');
      await expect(registrarDecisao(db, pessoaId, outra.id, { compra_id: mae })).rejects.toMatchObject({ status: 409 });
    });

    it('recusa entrada, despesa de casa alheia e quem não importa a conta', async () => {
      const casaAlheia = (await db.query(`INSERT INTO casas (nome) VALUES ($1) RETURNING id`, [`Alheia ${Date.now()}`])).rows[0].id;
      const alheia = await compra(casaAlheia, '2026-08-12', '10.00', 'Alheia', null);
      const mae = await compra(casaMaeId, '2026-08-12', '200.00');
      const lote = await importar([MERCADO_LIVRE, SALARIO]);
      const ml = await linha(lote, ML);
      const salario = await linha(lote, 'PAGTO SALARIO');
      await expect(ligarDespesaALinha(db, pessoaId, salario.id, { compra_id: mae })).rejects.toMatchObject({ status: 400 });
      await expect(ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: alheia })).rejects.toMatchObject({ status: 404 });
      await expect(ligarDespesaALinha(db, estranhoId, ml.id, { compra_id: mae })).rejects.toMatchObject({ status: 404 });
    });

    it('linha com receita ou pagamento de acerto responde 409; com motivo, o vínculo substitui o motivo', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      await registrarDecisao(db, pessoaId, ml.id, { motivo: 'outro', nota: 'saque' });
      const r = await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: mae });
      expect(r.total_ligado).toBe(200);
      const depois = (await db.query('SELECT motivo_sem_lancamento, nota FROM movimentos_bancarios WHERE id = $1', [ml.id])).rows[0];
      expect(depois).toEqual({ motivo_sem_lancamento: null, nota: null });

      const receita = (
        await db.query(
          `INSERT INTO receitas (casa_id, pessoa_id, lancado_por_id, valor_bruto, descontos, valor_liquido, data, competencia, conta_destino_id)
           VALUES ($1, $2, $2, 360, 0, 360, '2026-08-12', 'ago-26', $3) RETURNING id`,
          [casaDelaId, pessoaId, contaId]
        )
      ).rows[0].id;
      await db.query('UPDATE movimentos_bancarios SET receita_id = $2, compra_id = NULL WHERE id = $1', [ml.id, receita]);
      await db.query('DELETE FROM movimento_compras WHERE movimento_id = $1', [ml.id]);
      await expect(ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: mae })).rejects.toMatchObject({ status: 409 });
    });

    it('linha antiga, resolvida só com um vínculo pelo caminho de antes, aceita mais despesas', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00');
      const dela = await compra(casaDelaId, '2026-08-12', '160.00');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      await registrarDecisao(db, pessoaId, ml.id, { compra_id: mae });
      expect(await vinculos(ml.id)).toEqual([{ compra_id: mae, ordem: 1 }]);
      const r = await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: dela });
      expect(r).toMatchObject({ total_ligado: 360, diferenca: 0 });
    });
  });

  describe('soltar e desfazer', () => {
    it('soltar um deixa os outros; soltar o último volta a linha a pendente', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00');
      const dela = await compra(casaDelaId, '2026-08-12', '160.00');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: mae });
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: dela });

      const r = await soltarDespesaDaLinha(db, pessoaId, ml.id, mae);
      expect(r).toMatchObject({ total_ligado: 160, diferenca: 200 });
      // o segundo passa a ser o primeiro e o espelho acompanha
      expect(await espelho(ml.id)).toEqual({ compra_id: dela, compra_parcela: null });
      expect((await linha(lote, ML)).status).toBe('resolvido');

      await soltarDespesaDaLinha(db, pessoaId, ml.id, dela);
      const depois = await linha(lote, ML);
      expect(depois.status).toBe('pendente');
      expect(await espelho(ml.id)).toEqual({ compra_id: null, compra_parcela: null });
      expect((await db.query('SELECT 1 FROM compras WHERE id = ANY($1)', [[mae, dela]])).rows).toHaveLength(2);
    });

    it('soltar o que não está ligado a esta linha responde 404', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      await expect(soltarDespesaDaLinha(db, pessoaId, ml.id, mae)).rejects.toMatchObject({ status: 404 });
    });

    it('desfazer a decisão solta todas, sem apagar as despesas', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00');
      const dela = await compra(casaDelaId, '2026-08-12', '160.00');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: mae });
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: dela });
      await desfazerDecisao(db, pessoaId, ml.id);
      expect(await vinculos(ml.id)).toEqual([]);
      expect((await linha(lote, ML)).status).toBe('pendente');
      expect((await db.query('SELECT 1 FROM compras WHERE id = ANY($1)', [[mae, dela]])).rows).toHaveLength(2);
    });

    it('decidir de novo por cima (compra_id) substitui todos os vínculos pelo novo', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00');
      const dela = await compra(casaDelaId, '2026-08-12', '160.00');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: mae });
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: dela });
      await registrarDecisao(db, pessoaId, ml.id, { compra_id: dela });
      expect(await vinculos(ml.id)).toEqual([{ compra_id: dela, ordem: 1 }]);
      expect(await espelho(ml.id)).toEqual({ compra_id: dela, compra_parcela: null });
    });
  });

  describe('o que acontece com a despesa', () => {
    it('apagar uma das despesas solta só o vínculo dela', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00');
      const dela = await compra(casaDelaId, '2026-08-12', '160.00');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: mae });
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: dela });
      await db.query('DELETE FROM parcelas WHERE compra_id = $1', [mae]);
      await db.query('DELETE FROM compras WHERE id = $1', [mae]);
      expect(await vinculos(ml.id)).toEqual([{ compra_id: dela, ordem: 2 }]);
      expect(await espelho(ml.id)).toEqual({ compra_id: dela, compra_parcela: null });
      expect((await linha(lote, ML)).status).toBe('resolvido');
    });

    it('apagar a única despesa volta a linha a pendente', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '360.00');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: mae });
      await db.query('DELETE FROM parcelas WHERE compra_id = $1', [mae]);
      await db.query('DELETE FROM compras WHERE id = $1', [mae]);
      expect((await linha(lote, ML)).status).toBe('pendente');
    });

    it('reimportar o mesmo período mantém os vínculos', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00');
      const dela = await compra(casaDelaId, '2026-08-12', '160.00');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: mae });
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: dela });
      const de_novo = await importar([MERCADO_LIVRE]);
      const depois = await linha(de_novo, ML);
      expect(depois.id).toBe(ml.id);
      expect(depois.decisao).toMatchObject({ tipo: 'compras', total_ligado: 360 });
    });

    it('despesa ligada a uma linha não é candidata de outra', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00');
      const dela = await compra(casaDelaId, '2026-08-12', '160.00');
      const lote = await importar([MERCADO_LIVRE, '2026-08-12;Pagamento de Pix QR Code;OUTRO;PIX LIVRARIA 12/08;PIX;-160,00;']);
      const ml = await linha(lote, ML);
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: mae });
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: dela });
      // a segunda despesa (R$ 160) tem o valor da outra linha, mas já está em uso
      expect((await linha(lote, 'PIX LIVRARIA 12/08')).candidatos).toEqual([]);
    });
  });

  describe('quem não conhece a conciliação múltipla', () => {
    it('vê só o primeiro vínculo, no formato de antes', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00');
      const dela = await compra(casaDelaId, '2026-08-12', '160.00');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: mae });
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: dela });
      const antigo = (await linha(lote, ML, {})).decisao;
      expect(antigo).toMatchObject({ tipo: 'compra', compra_id: mae, parcela: null });
      expect(antigo.registro.valor).toBe(200);
    });
  });

  describe('buscar despesas para ligar', () => {
    it('traz as de todas as casas, sem as já ligadas, com o valor da diferença primeiro', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00', 'Fone');
      const dela = await compra(casaDelaId, '2026-08-12', '160.00', 'Cabo');
      const outra = await compra(casaDelaId, '2026-08-11', '75.00', 'Capa');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: mae });

      const lista = await despesasParaVincular(db, pessoaId, ml.id, null);
      expect(lista.map((d: any) => d.id)).toEqual([dela, outra]);
      expect(lista[0]).toMatchObject({ valor: 160, valor_igual_a_diferenca: true, parcelas_livres: [1] });
      expect(lista[1].valor_igual_a_diferenca).toBe(false);
    });

    it('sem texto filtra pela janela de 60 dias; com texto, só ordena', async () => {
      const longe = await compra(casaDelaId, '2026-05-01', '50.00', 'Fone antigo');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      expect((await despesasParaVincular(db, pessoaId, ml.id, null)).map((d: any) => d.id)).not.toContain(longe);
      expect((await despesasParaVincular(db, pessoaId, ml.id, 'fone')).map((d: any) => d.id)).toContain(longe);
    });

    it('a busca também acha pelo valor', async () => {
      const certa = await compra(casaDelaId, '2026-05-01', '49.90', 'Sem relação');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      expect((await despesasParaVincular(db, pessoaId, ml.id, '49,90')).map((d: any) => d.id)).toContain(certa);
    });

    it('não oferece despesa de casa alheia nem a quem não importa a conta', async () => {
      const casaAlheia = (await db.query(`INSERT INTO casas (nome) VALUES ($1) RETURNING id`, [`Alheia ${Date.now()}`])).rows[0].id;
      const alheia = await compra(casaAlheia, '2026-08-12', '10.00', 'Alheia', null);
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      expect((await despesasParaVincular(db, pessoaId, ml.id, null)).map((d: any) => d.id)).not.toContain(alheia);
      await expect(despesasParaVincular(db, estranhoId, ml.id, null)).rejects.toMatchObject({ status: 404 });
    });
  });
  describe('sugestão por soma', () => {
    it('acha as duas despesas que somam a linha (as das duas casas)', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00', 'Fone');
      const dela = await compra(casaDelaId, '2026-08-13', '160.00', 'Capa');
      await compra(casaDelaId, '2026-08-13', '35.00', 'Outra');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);

      const s = await sugerirPorSoma(db, pessoaId, ml.id);
      expect(s).toHaveLength(1);
      expect(s[0].total).toBe(360);
      expect(s[0].despesas.map((d: any) => d.id).sort()).toEqual([mae, dela].sort());
      expect(s[0].despesas[0]).toMatchObject({ parcela: null });
    });

    it('já ligada, só considera o que falta; despesa de outra conta ou longe não entra', async () => {
      const mae = await compra(casaMaeId, '2026-08-12', '200.00', 'Fone');
      const a = await compra(casaDelaId, '2026-08-12', '100.00', 'A');
      const b = await compra(casaDelaId, '2026-08-12', '60.00', 'B');
      const outraConta = (await db.query(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('BTG', 'debito', $1) RETURNING id`, [pessoaId])).rows[0].id;
      await compra(casaDelaId, '2026-08-12', '160.00', 'Em outra conta', outraConta);
      await compra(casaDelaId, '2026-05-01', '160.00', 'Longe');
      const lote = await importar([MERCADO_LIVRE]);
      const ml = await linha(lote, ML);
      await ligarDespesaALinha(db, pessoaId, ml.id, { compra_id: mae });

      const s = await sugerirPorSoma(db, pessoaId, ml.id);
      expect(s).toHaveLength(1);
      expect(s[0].total).toBe(160);
      expect(s[0].despesas.map((d: any) => d.id).sort()).toEqual([a, b].sort());
    });

    it('sem combinação, entrada ou linha resolvida por outra decisão: nada', async () => {
      await compra(casaMaeId, '2026-08-12', '200.00');
      const lote = await importar([MERCADO_LIVRE, SALARIO]);
      expect(await sugerirPorSoma(db, pessoaId, (await linha(lote, ML)).id)).toEqual([]);
      await expect(sugerirPorSoma(db, pessoaId, (await linha(lote, 'PAGTO SALARIO')).id)).rejects.toMatchObject({ status: 400 });
      await expect(sugerirPorSoma(db, estranhoId, (await linha(lote, ML)).id)).rejects.toMatchObject({ status: 404 });
    });
  });

});
