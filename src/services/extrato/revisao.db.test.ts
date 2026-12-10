// Revisão (sugestões, candidatos, memória e decisão) contra um Postgres de
// verdade (o DEV local). Roda só com TESTE_DB_URL, sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest revisao.db

import { Client } from 'pg';
import { lerExtrato } from './index';
import { importarExtrato } from './importar';
import { desfazerAntecipacao } from '../antecipacaoDivida';
import { desfazerDecisao, listarMovimentos, registrarDecisao } from './revisao';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

const txt = (linhas: string[]) =>
  Buffer.from(
    `CONTA;0001234-5\nPERÍODO;2026-08-01;2026-08-31\n\n[LANÇAMENTOS RECENTES]\n` +
      `DATA;AÇÃO;IMPACTO;DESCRIÇÃO;TIPO;VALOR ASSINADO;SALDO\n${linhas.join('\n')}\n`,
    'utf-8'
  );

const PADARIA = '2026-08-13;Pagamento de Pix QR Code;PADARIA SOL LTDA;PIX QRS PADARIA SOL12/08;PIX;-42,50;';
const FATURA = '2026-08-10;Pagamento de fatura;Fatura Paga Itau;FATURA PAGA ITAU UNICLAS;TEF;-320,00;';
const PARA_MIM = '2026-08-11;Pix enviado;FULANA BELTRANA DE TAL;PIX TRANSF FULANA 11/08;PIX;-100,00;';
const SALARIO = '2026-08-05;Entrada;PAGTO SALARIO;PAGTO SALARIO;CONTA_CORRENTE;3.000,00;';
const ENTRADA = '2026-08-09;Entrada de parcelamento;Cartao;ENTRADA PARCELAMENTO CARTAO;CONTA_CORRENTE;-86,64;';
const SAQUE = '2026-08-12;Saque;Caixa 24h;SAQUE CAIXA 24H;CONTA_CORRENTE;-200,00;';
const IOF = '2026-08-03;IOF limite da conta;BANCO;IOF LIMITE DA CONTA;CONTA_CORRENTE;-0,29;';

descrever('revisão do extrato (banco real)', () => {
  const db = new Client({ connectionString: URL });
  let pessoaId: number;
  let estranhoId: number;
  let contaId: number;
  let casaId: number;
  let categoriaId: number;
  let taxasId: number;

  beforeAll(() => db.connect());
  afterAll(() => db.end());

  beforeEach(async () => {
    await db.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    // primeiro e último nome batem com o favorecido de PARA_MIM
    pessoaId = (await db.query(`INSERT INTO pessoas (nome) VALUES ($1) RETURNING id`, [`Fulana ${sufixo} Beltrana`])).rows[0].id;
    estranhoId = (await db.query(`INSERT INTO pessoas (nome) VALUES ($1) RETURNING id`, [`Estranho ${sufixo}`])).rows[0].id;
    contaId = (await db.query(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Itaú', 'debito', $1) RETURNING id`, [pessoaId])).rows[0].id;
    casaId = (await db.query(`INSERT INTO casas (nome) VALUES ($1) RETURNING id`, [`Casa ${sufixo}`])).rows[0].id;
    await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin')`, [casaId, pessoaId]);
    categoriaId = (await db.query(`INSERT INTO categorias (nome) VALUES ($1) RETURNING id`, [`Alimentação ${sufixo}`])).rows[0].id;
    await db.query(`INSERT INTO categorias (nome) VALUES ('Impostos e taxas') ON CONFLICT (nome) DO NOTHING`);
    taxasId = (await db.query(`SELECT id FROM categorias WHERE nome = 'Impostos e taxas'`)).rows[0].id;
  });

  afterEach(() => db.query('ROLLBACK'));

  const importar = async (linhas: string[]) =>
    (await importarExtrato(db, { pessoaId, cartaoContaId: contaId, lido: lerExtrato(txt(linhas)) })).importacao.id;

  const compra = async (data: string, valor: string, extra: { cartao?: number | null } = {}) => {
    const id = (
      await db.query(
        `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, cartao_conta_id, descricao)
         VALUES ($1, $2, $2, $3, $4, 'ago-26', 1, $5, 'Padaria') RETURNING id`,
        [casaId, pessoaId, categoriaId, data, extra.cartao === undefined ? contaId : extra.cartao]
      )
    ).rows[0].id;
    await db.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, $2, $3)`, [id, valor, data]);
    return id;
  };

  const revisar = (lote: number, filtro: 'todos' | 'pendentes' | 'resolvidos' = 'todos', quem = pessoaId) =>
    listarMovimentos(db, quem, lote, filtro);

  const linha = async (lote: number, descricao: string) => (await revisar(lote))!.movimentos.find((m) => m.descricao === descricao)!;

  it('lista com contagem e filtro', async () => {
    const lote = await importar([PADARIA, SALARIO]);
    const r = await revisar(lote);
    expect(r!.contagem).toEqual({ todos: 2, pendentes: 2, resolvidos: 0 });
    expect(r!.movimentos.map((m) => m.status)).toEqual(['pendente', 'pendente']);
    expect((await revisar(lote, 'resolvidos'))!.movimentos).toHaveLength(0);
  });

  it('quem não importa a conta não vê o lote', async () => {
    const lote = await importar([PADARIA]);
    expect(await revisar(lote, 'todos', estranhoId)).toBeNull();
  });

  it('candidato: mesma conta, mesmo valor, até 3 dias da data real do Pix', async () => {
    const certa = await compra('2026-08-12', '42.50');
    await compra('2026-08-20', '42.50'); // longe demais
    await compra('2026-08-12', '42.51'); // valor diferente
    const lote = await importar([PADARIA]);
    const padaria = await linha(lote, 'PIX QRS PADARIA SOL12/08');
    expect(padaria.candidatos.map((c) => c.id)).toEqual([certa]);
    expect(padaria.candidatos[0]).toMatchObject({ tipo: 'compra', dias_de_diferenca: 0, categoria_nome: expect.stringContaining('Alimentação') });
    expect(padaria.sugestoes).toEqual([{ origem: 'candidato', decisao: 'vinculo', tipo: 'compra', id: certa, parcela: null }]);
  });

  it('casa que não é em reais: a despesa não vira candidata e a decisão é recusada (os leitores são de bancos brasileiros)', async () => {
    const id = await compra('2026-08-12', '42.50');
    const lote = await importar([PADARIA]);
    const padaria = await linha(lote, 'PIX QRS PADARIA SOL12/08');
    expect(padaria.candidatos.map((c) => c.id)).toEqual([id]);
    await db.query(`UPDATE casas SET moeda = 'USD' WHERE id = $1`, [casaId]);
    expect((await linha(lote, 'PIX QRS PADARIA SOL12/08')).candidatos).toEqual([]);
    await expect(registrarDecisao(db, pessoaId, padaria.id, { compra_id: id })).rejects.toMatchObject({ status: 400, message: /só vale para casas em reais/ });
  });

  it('candidato some quando a compra já está vinculada a outra linha', async () => {
    const id = await compra('2026-08-12', '42.50', { cartao: null });
    const lote = await importar([PADARIA]);
    const padaria = await linha(lote, 'PIX QRS PADARIA SOL12/08');
    await registrarDecisao(db, pessoaId, padaria.id, { compra_id: id });
    const r = await revisar(lote);
    expect(r!.movimentos[0].status).toBe('resolvido');
    expect(r!.movimentos[0].decisao).toMatchObject({ tipo: 'compra', compra_id: id, registro: { valor: 42.5 } });
  });

  it('receita candidata para entrada', async () => {
    const receita = (
      await db.query(
        `INSERT INTO receitas (casa_id, pessoa_id, lancado_por_id, valor_liquido, data, conta_destino_id) VALUES ($1, $2, $2, 3000, '2026-08-05', $3) RETURNING id`,
        [casaId, pessoaId, contaId]
      )
    ).rows[0].id;
    const lote = await importar([SALARIO]);
    const salario = await linha(lote, 'PAGTO SALARIO');
    expect(salario.candidatos.map((c) => [c.tipo, c.id])).toEqual([['receita', receita]]);
  });

  it('sugere "não é gasto" para pagamento de fatura e transferência para a titular', async () => {
    const lote = await importar([FATURA, PARA_MIM]);
    expect((await linha(lote, 'FATURA PAGA ITAU UNICLAS')).sugestoes).toEqual([
      { origem: 'fatura', decisao: 'sem_lancamento', motivo: 'fatura', nota: null },
    ]);
    expect((await linha(lote, 'PIX TRANSF FULANA 11/08')).sugestoes[0]).toMatchObject({ origem: 'transferencia', motivo: 'transferencia' });
  });

  it('sugere "não é gasto" para a entrada do parcelamento, debitada da conta corrente', async () => {
    const lote = await importar([ENTRADA]);
    expect((await linha(lote, 'ENTRADA PARCELAMENTO CARTAO')).sugestoes).toEqual([
      { origem: 'fatura', decisao: 'sem_lancamento', motivo: 'fatura', nota: 'Entrada do parcelamento da fatura' },
    ]);
  });

  it('o saque propõe a carteira da titular como a outra conta, e só para app que conhece a carteira', async () => {
    const carteira = (await db.query(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Carteira', 'dinheiro', $1) RETURNING id`, [pessoaId])).rows[0].id;
    const lote = await importar([SAQUE, PADARIA]);
    const com = (await listarMovimentos(db, pessoaId, lote, 'todos', { comCarteira: true }))!.movimentos;
    expect(com.find((m) => m.descricao === 'SAQUE CAIXA 24H')!.sugestoes[0]).toMatchObject({ decisao: 'transferencia', conta_id: carteira });
    // a padaria não é saque: nenhuma proposta de transferência
    expect(com.find((m) => m.descricao.startsWith('PIX QRS PADARIA'))!.sugestoes.some((x) => x.decisao === 'transferencia')).toBe(false);
    const sem = (await listarMovimentos(db, pessoaId, lote, 'todos'))!.movimentos;
    expect(sem.find((m) => m.descricao === 'SAQUE CAIXA 24H')!.sugestoes.some((x) => 'conta_id' in x && x.conta_id === carteira)).toBe(false);
    // decidir cria a transferência para a carteira, sem linha do outro lado
    const l = com.find((m) => m.descricao === 'SAQUE CAIXA 24H')!;
    await registrarDecisao(db, pessoaId, l.id, { transferencia_nova: { conta_id: carteira } });
    expect((await linha(lote, 'SAQUE CAIXA 24H')).status).toBe('resolvido');
    expect((await db.query('SELECT conta_origem_id, conta_destino_id FROM transferencias WHERE conta_destino_id = $1', [carteira])).rows).toHaveLength(1);
  });

  it('sugere despesa em "Impostos e taxas" para IOF e juros', async () => {
    const lote = await importar([IOF]);
    expect((await linha(lote, 'IOF LIMITE DA CONTA')).sugestoes).toEqual([
      { origem: 'juros', decisao: 'compra', preenchimento: { categoria_id: taxasId } },
    ]);
  });

  it('memória: a decisão de agosto vira sugestão em setembro, com o preenchimento', async () => {
    const id = await compra('2026-08-12', '42.50');
    const agosto = await importar([PADARIA]);
    await registrarDecisao(db, pessoaId, (await linha(agosto, 'PIX QRS PADARIA SOL12/08')).id, { compra_id: id });

    const setembro = await importar(['2026-09-14;Pagamento de Pix QR Code;PADARIA SOL LTDA;PIX QRS PADARIA SOL13/09;PIX;-18,00;']);
    const sugestoes = (await linha(setembro, 'PIX QRS PADARIA SOL13/09')).sugestoes;
    expect(sugestoes).toEqual([
      {
        origem: 'memoria',
        decisao: 'compra',
        preenchimento: { casa_id: casaId, categoria_id: categoriaId, pessoa_id: pessoaId, forma_pagamento_id: null, descricao: 'Padaria' },
      },
    ]);
  });

  it('memória com decisões diferentes mostra as alternativas, sem escolher', async () => {
    const lote = await importar([
      '2026-08-01;Pix enviado;PADARIA;PIX QRS PADARIA SOL01/08;PIX;-1,00;',
      '2026-08-02;Pix enviado;PADARIA;PIX QRS PADARIA SOL02/08;PIX;-2,00;',
      '2026-08-03;Pix enviado;PADARIA;PIX QRS PADARIA SOL03/08;PIX;-3,00;',
    ]);
    const r = (await revisar(lote))!.movimentos;
    await registrarDecisao(db, pessoaId, r.find((m) => m.descricao.endsWith('01/08'))!.id, { motivo: 'outro', nota: 'emprestado' });
    await registrarDecisao(db, pessoaId, r.find((m) => m.descricao.endsWith('02/08'))!.id, { motivo: 'estorno' });
    const terceira = (await linha(lote, 'PIX QRS PADARIA SOL03/08')).sugestoes;
    expect(terceira.map((s: any) => s.motivo).sort()).toEqual(['estorno', 'outro']);
  });

  it('decisão: entrada não vira despesa; vínculo duplicado dá 409; valor diferente avisa', async () => {
    const lote = await importar([PADARIA, SALARIO, '2026-08-14;Pix;X;PIX OUTRA PADARIA;PIX;-42,00;']);
    const r = (await revisar(lote))!.movimentos;
    const salario = r.find((m) => m.descricao === 'PAGTO SALARIO')!;
    const padaria = r.find((m) => m.descricao === 'PIX QRS PADARIA SOL12/08')!;
    const outra = r.find((m) => m.descricao === 'PIX OUTRA PADARIA')!;
    const id = await compra('2026-08-12', '42.50');

    await expect(registrarDecisao(db, pessoaId, salario.id, { compra_id: id })).rejects.toMatchObject({ status: 400 });
    expect(await registrarDecisao(db, pessoaId, padaria.id, { compra_id: id })).toEqual({ avisos: [] });
    await db.query('SAVEPOINT antes');
    await expect(registrarDecisao(db, pessoaId, outra.id, { compra_id: id })).rejects.toMatchObject({ status: 409 });
    await db.query('ROLLBACK TO SAVEPOINT antes');

    const outraCompra = await compra('2026-08-14', '40.00');
    expect((await registrarDecisao(db, pessoaId, outra.id, { compra_id: outraCompra })).avisos).toHaveLength(1);
  });

  it('decisão: compra de casa alheia não é encontrada; estranho não decide', async () => {
    const lote = await importar([PADARIA]);
    const padaria = await linha(lote, 'PIX QRS PADARIA SOL12/08');
    const outraCasa = (await db.query(`INSERT INTO casas (nome) VALUES ($1) RETURNING id`, [`Alheia ${Date.now()}`])).rows[0].id;
    const alheia = (
      await db.query(
        `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas) VALUES ($1, $2, $2, $3, '2026-08-12', 'ago-26', 1) RETURNING id`,
        [outraCasa, estranhoId, categoriaId]
      )
    ).rows[0].id;
    await expect(registrarDecisao(db, pessoaId, padaria.id, { compra_id: alheia })).rejects.toMatchObject({ status: 404 });
    await expect(registrarDecisao(db, estranhoId, padaria.id, { motivo: 'outro' })).rejects.toMatchObject({ status: 404 });
  });

  it('desfazer volta a pendente e não apaga a compra', async () => {
    const id = await compra('2026-08-12', '42.50');
    const lote = await importar([PADARIA]);
    const padaria = await linha(lote, 'PIX QRS PADARIA SOL12/08');
    await registrarDecisao(db, pessoaId, padaria.id, { compra_id: id });
    await desfazerDecisao(db, pessoaId, padaria.id);
    const depois = await linha(lote, 'PIX QRS PADARIA SOL12/08');
    expect(depois.status).toBe('pendente');
    expect(depois.candidatos.map((c) => c.id)).toEqual([id]);
    expect((await db.query('SELECT 1 FROM compras WHERE id = $1', [id])).rows).toHaveLength(1);
  });

  describe('crédito de dívida (entrega 2b)', () => {
    const novaDivida = async (dono: number) =>
      (
        await db.query(
          `INSERT INTO dividas (pessoa_id, descricao, principal, parcelas, valor_parcela, primeiro_vencimento)
           VALUES ($1, 'Consignado', 1000, 12, 100, '2999-01-05') RETURNING id`,
          [dono]
        )
      ).rows[0].id as number;

    it('a entrada vira o crédito da dívida: resolve a linha, não é receita e mostra a dívida', async () => {
      const lote = await importar([SALARIO]);
      const dividaId = await novaDivida(pessoaId);
      const entrada = await linha(lote, 'PAGTO SALARIO');
      await registrarDecisao(db, pessoaId, entrada.id, { motivo: 'divida', divida_id: dividaId });
      const depois = await linha(lote, 'PAGTO SALARIO');
      expect(depois.status).toBe('resolvido');
      expect(depois.decisao).toMatchObject({ tipo: 'sem_lancamento', motivo: 'divida', divida_id: dividaId, divida_descricao: 'Consignado' });
      expect((await db.query('SELECT 1 FROM receitas WHERE pessoa_id = $1', [pessoaId])).rows).toHaveLength(0);
    });

    it('desfazer devolve a linha a pendente e solta a dívida', async () => {
      const lote = await importar([SALARIO]);
      const dividaId = await novaDivida(pessoaId);
      const entrada = await linha(lote, 'PAGTO SALARIO');
      await registrarDecisao(db, pessoaId, entrada.id, { motivo: 'divida', divida_id: dividaId });
      await desfazerDecisao(db, pessoaId, entrada.id);
      expect((await linha(lote, 'PAGTO SALARIO')).status).toBe('pendente');
      expect((await db.query('SELECT divida_id FROM movimentos_bancarios WHERE id = $1', [entrada.id])).rows[0].divida_id).toBeNull();
    });

    it('recusa saída, dívida de outra pessoa e dívida que não existe', async () => {
      const lote = await importar([SALARIO, PADARIA]);
      const dividaId = await novaDivida(pessoaId);
      const deOutro = await novaDivida(estranhoId);
      const entrada = await linha(lote, 'PAGTO SALARIO');
      const saida = await linha(lote, 'PIX QRS PADARIA SOL12/08');
      await expect(registrarDecisao(db, pessoaId, saida.id, { motivo: 'divida', divida_id: dividaId })).rejects.toMatchObject({ status: 400 });
      await expect(registrarDecisao(db, pessoaId, entrada.id, { motivo: 'divida', divida_id: deOutro })).rejects.toMatchObject({ status: 404 });
      await expect(registrarDecisao(db, pessoaId, entrada.id, { motivo: 'divida', divida_id: 0 })).rejects.toMatchObject({ status: 400 });
    });

    it('a memória não repete o crédito de dívida sozinha na próxima importação', async () => {
      const lote = await importar([SALARIO]);
      const dividaId = await novaDivida(pessoaId);
      await registrarDecisao(db, pessoaId, (await linha(lote, 'PAGTO SALARIO')).id, { motivo: 'divida', divida_id: dividaId });
      const outroMes = await importar([SALARIO.replace('2026-08-05', '2026-08-06').replace('PAGTO SALARIO;PAGTO SALARIO', 'PAGTO SALARIO;PAGTO SALARIO')]);
      const nova = (await revisar(outroMes))!.movimentos.find((m) => m.status === 'pendente');
      const sugeriu = (nova?.sugestoes ?? []).some((x: any) => x.decisao === 'sem_lancamento' && x.motivo === 'divida');
      expect(sugeriu).toBe(false);
    });
  });

  describe('parcela de dívida (entrega 2c)', () => {
    const PARCELA = '2026-08-12;Débito;BANCO EMPRESTIMO;PARCELA EMPRESTIMO;CONTA_CORRENTE;-100,00;';
    const PARCELA2 = '2026-08-20;Débito;BANCO EMPRESTIMO;PARCELA EMPRESTIMO 2;CONTA_CORRENTE;-100,00;';
    const emprestimo = async (extra: { tipo?: string; conta?: number | null } = {}) => {
      const tipo = extra.tipo ?? 'banco';
      const conta = extra.conta === undefined ? contaId : extra.conta;
      const id = (
        await db.query(
          `INSERT INTO dividas (pessoa_id, tipo, descricao, principal, parcelas, valor_parcela, primeiro_vencimento, cartao_conta_id)
           VALUES ($1, $2, 'Empréstimo', 1000, 12, 100, '2999-01-05', $3) RETURNING id`,
          [pessoaId, tipo, tipo === 'banco' || tipo === 'fatura' ? conta : null]
        )
      ).rows[0].id as number;
      for (let n = 1; n <= 12; n++) {
        await db.query(`INSERT INTO divida_parcelas (divida_id, numero, vencimento, valor, principal, juros) VALUES ($1, $2, '2999-01-05', 100, 90, 10)`, [id, n]);
      }
      return id;
    };
    const estadoDaParcela = async (divida: number, n: number) =>
      (await db.query('SELECT paga_manual FROM divida_parcelas WHERE divida_id = $1 AND numero = $2', [divida, n])).rows[0].paga_manual;

    it('a saída vira a parcela da dívida: resolve a linha e marca a parcela como paga', async () => {
      const lote = await importar([PARCELA]);
      const divida = await emprestimo();
      const l = await linha(lote, 'PARCELA EMPRESTIMO');
      await registrarDecisao(db, pessoaId, l.id, { motivo: 'divida', divida_id: divida, parcela: 3 });
      expect((await linha(lote, 'PARCELA EMPRESTIMO')).decisao).toMatchObject({ tipo: 'sem_lancamento', motivo: 'divida', divida_id: divida, divida_parcela: 3 });
      expect(await estadoDaParcela(divida, 3)).toBe(true);
      // o juro dela vira despesa, mesmo com o vencimento no futuro
      expect((await db.query(`SELECT 1 FROM divida_parcelas WHERE divida_id = $1 AND numero = 3 AND juros_compra_id IS NOT NULL`, [divida])).rows).toHaveLength(1);
    });

    it('desfazer solta a parcela e a despesa de juros dela', async () => {
      const lote = await importar([PARCELA]);
      const divida = await emprestimo();
      const l = await linha(lote, 'PARCELA EMPRESTIMO');
      await registrarDecisao(db, pessoaId, l.id, { motivo: 'divida', divida_id: divida, parcela: 3 });
      await desfazerDecisao(db, pessoaId, l.id);
      expect(await estadoDaParcela(divida, 3)).toBeNull();
      expect((await db.query('SELECT 1 FROM divida_parcelas WHERE divida_id = $1 AND juros_compra_id IS NOT NULL', [divida])).rows).toHaveLength(0);
      expect((await linha(lote, 'PARCELA EMPRESTIMO')).status).toBe('pendente');
    });

    it('trocar a parcela solta a anterior; a mesma parcela não vai para duas linhas', async () => {
      const lote = await importar([PARCELA, PARCELA2]);
      const divida = await emprestimo();
      const a = await linha(lote, 'PARCELA EMPRESTIMO');
      const b = await linha(lote, 'PARCELA EMPRESTIMO 2');
      await registrarDecisao(db, pessoaId, a.id, { motivo: 'divida', divida_id: divida, parcela: 1 });
      await registrarDecisao(db, pessoaId, a.id, { motivo: 'divida', divida_id: divida, parcela: 2 });
      expect(await estadoDaParcela(divida, 1)).toBeNull();
      expect(await estadoDaParcela(divida, 2)).toBe(true);
      await db.query('SAVEPOINT s');
      await expect(registrarDecisao(db, pessoaId, b.id, { motivo: 'divida', divida_id: divida, parcela: 2 })).rejects.toMatchObject({ status: 409 });
      await db.query('ROLLBACK TO SAVEPOINT s');
    });

    it('parcelamento de fatura: a parcela e o crédito se ligam às linhas do mesmo cartão', async () => {
      const lote = await importar([PARCELA, SALARIO]);
      const divida = await emprestimo({ tipo: 'fatura' });
      const saida = await linha(lote, 'PARCELA EMPRESTIMO');
      await registrarDecisao(db, pessoaId, saida.id, { motivo: 'divida', divida_id: divida, parcela: 2 });
      expect(await estadoDaParcela(divida, 2)).toBe(true);
      const entrada = await linha(lote, 'PAGTO SALARIO');
      await registrarDecisao(db, pessoaId, entrada.id, { motivo: 'divida', divida_id: divida });
      expect((await linha(lote, 'PAGTO SALARIO')).status).toBe('resolvido');
    });

    it('a entrada do parcelamento se liga à dívida: não é parcela nem gasto, uma por dívida, e só no parcelamento de fatura', async () => {
      const lote = await importar([PARCELA, PARCELA2]);
      const divida = await emprestimo({ tipo: 'fatura' });
      const a = await linha(lote, 'PARCELA EMPRESTIMO');
      const b = await linha(lote, 'PARCELA EMPRESTIMO 2');
      await registrarDecisao(db, pessoaId, a.id, { motivo: 'divida', divida_id: divida, entrada: true });
      expect((await linha(lote, 'PARCELA EMPRESTIMO')).decisao).toMatchObject({ motivo: 'divida', divida_id: divida, divida_entrada: true, divida_parcela: null });
      expect((await db.query('SELECT 1 FROM divida_parcelas WHERE divida_id = $1 AND paga_manual IS NOT NULL', [divida])).rows).toHaveLength(0);
      await db.query('SAVEPOINT s');
      await expect(registrarDecisao(db, pessoaId, b.id, { motivo: 'divida', divida_id: divida, entrada: true })).rejects.toMatchObject({ status: 409 });
      await db.query('ROLLBACK TO SAVEPOINT s');
      await desfazerDecisao(db, pessoaId, a.id);
      expect((await db.query('SELECT divida_entrada FROM movimentos_bancarios WHERE id = $1', [a.id])).rows[0].divida_entrada).toBe(false);
      const banco = await emprestimo();
      await expect(registrarDecisao(db, pessoaId, a.id, { motivo: 'divida', divida_id: banco, entrada: true })).rejects.toMatchObject({ status: 400 });
    });

    it('a entrada sai da conta corrente: vale numa conta que não é a do cartão e avisa se o valor difere da cadastrada', async () => {
      const lote = await importar([ENTRADA]);
      const cartao = (await db.query(`INSERT INTO cartoes_contas (nome, tipo, titular_id, dia_fechamento, dia_vencimento) VALUES ('Cartão', 'credito', $1, 20, 28) RETURNING id`, [pessoaId])).rows[0].id;
      const divida = await emprestimo({ tipo: 'fatura', conta: cartao });
      await db.query('UPDATE dividas SET entrada = 100, entrada_data = $2 WHERE id = $1', [divida, '2026-08-09']);
      const l = await linha(lote, 'ENTRADA PARCELAMENTO CARTAO');
      const r = await registrarDecisao(db, pessoaId, l.id, { motivo: 'divida', divida_id: divida, entrada: true });
      expect(r.avisos.join(' ')).toMatch(/diferente da entrada/);
      expect((await linha(lote, 'ENTRADA PARCELAMENTO CARTAO')).decisao).toMatchObject({ motivo: 'divida', divida_id: divida, divida_entrada: true });
    });

    it('o crédito do parcelamento é do cartão parcelado, não de outro', async () => {
      const lote = await importar([SALARIO]);
      const outroCartao = (await db.query(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Outro', 'debito', $1) RETURNING id`, [pessoaId])).rows[0].id;
      const divida = await emprestimo({ tipo: 'fatura', conta: outroCartao });
      await expect(registrarDecisao(db, pessoaId, (await linha(lote, 'PAGTO SALARIO')).id, { motivo: 'divida', divida_id: divida })).rejects.toMatchObject({ status: 400 });
    });

    it('avisa se o valor é diferente e recusa consignado, outra conta e parcela inexistente', async () => {
      const lote = await importar([PARCELA]);
      const l = await linha(lote, 'PARCELA EMPRESTIMO');
      const banco = await emprestimo();
      await db.query('UPDATE divida_parcelas SET valor = 150 WHERE divida_id = $1 AND numero = 1', [banco]);
      const r = await registrarDecisao(db, pessoaId, l.id, { motivo: 'divida', divida_id: banco, parcela: 1 });
      expect(r.avisos.join(' ')).toMatch(/diferente do valor da parcela/);
      await desfazerDecisao(db, pessoaId, l.id);

      const folha = await emprestimo({ tipo: 'consignado' });
      await expect(registrarDecisao(db, pessoaId, l.id, { motivo: 'divida', divida_id: folha, parcela: 1 })).rejects.toMatchObject({ status: 400 });
      const outraConta = (await db.query(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Outra', 'debito', $1) RETURNING id`, [pessoaId])).rows[0].id;
      const deOutra = await emprestimo({ conta: outraConta });
      await expect(registrarDecisao(db, pessoaId, l.id, { motivo: 'divida', divida_id: deOutra, parcela: 1 })).rejects.toMatchObject({ status: 400 });
      await expect(registrarDecisao(db, pessoaId, l.id, { motivo: 'divida', divida_id: banco, parcela: 99 })).rejects.toMatchObject({ status: 404 });
      await expect(registrarDecisao(db, pessoaId, l.id, { motivo: 'divida', divida_id: banco })).rejects.toMatchObject({ status: 400 });
    });
  });

  describe('quitação antecipada no extrato (entrega 3b)', () => {
    const QUITACAO = '2026-08-14;Débito;BANCO EMPRESTIMO;QUITACAO EMPRESTIMO;CONTA_CORRENTE;-950,00;';
    const preparar = async (tipo = 'banco') => {
      const divida = (
        await db.query(
          `INSERT INTO dividas (pessoa_id, tipo, descricao, principal, parcelas, valor_parcela, primeiro_vencimento, cartao_conta_id)
           VALUES ($1, $2, 'Empréstimo', 1000, 12, 100, '2999-01-05', $3) RETURNING id`,
          [pessoaId, tipo, tipo === 'banco' ? contaId : null]
        )
      ).rows[0].id as number;
      const q = (
        await db.query(
          `INSERT INTO divida_antecipacoes (divida_id, data, valor_pago, total, principal_antes, principal_depois, juros, economia)
           VALUES ($1, '2026-08-14', 950, true, 900, 0, 50, 250) RETURNING id`,
          [divida]
        )
      ).rows[0].id as number;
      return { divida, q };
    };

    it('a saída se liga à quitação: resolve a linha e mostra a quitação', async () => {
      const lote = await importar([QUITACAO]);
      const { divida, q } = await preparar();
      const l = await linha(lote, 'QUITACAO EMPRESTIMO');
      const r = await registrarDecisao(db, pessoaId, l.id, { motivo: 'divida', divida_id: divida, antecipacao_id: q });
      expect(r.avisos).toEqual([]);
      const depois = await linha(lote, 'QUITACAO EMPRESTIMO');
      expect(depois.status).toBe('resolvido');
      expect(depois.decisao).toMatchObject({ motivo: 'divida', divida_id: divida, divida_antecipacao: q });
    });

    it('avisa se o valor é diferente e solta a quitação ao desfazer', async () => {
      const lote = await importar([QUITACAO]);
      const { divida, q } = await preparar();
      await db.query('UPDATE divida_antecipacoes SET valor_pago = 900 WHERE id = $1', [q]);
      const l = await linha(lote, 'QUITACAO EMPRESTIMO');
      const r = await registrarDecisao(db, pessoaId, l.id, { motivo: 'divida', divida_id: divida, antecipacao_id: q });
      expect(r.avisos.join(' ')).toMatch(/diferente do valor pago na quitação/);
      await desfazerDecisao(db, pessoaId, l.id);
      expect((await db.query('SELECT divida_antecipacao_id FROM movimentos_bancarios WHERE id = $1', [l.id])).rows[0].divida_antecipacao_id).toBeNull();
    });

    it('não deixa desfazer a quitação enquanto ela está ligada a uma linha do extrato', async () => {
      const lote = await importar([QUITACAO]);
      const { divida, q } = await preparar();
      const l = await linha(lote, 'QUITACAO EMPRESTIMO');
      await registrarDecisao(db, pessoaId, l.id, { motivo: 'divida', divida_id: divida, antecipacao_id: q });
      await expect(desfazerAntecipacao(db, pessoaId, divida, q)).rejects.toMatchObject({ status: 409 });
      await desfazerDecisao(db, pessoaId, l.id);
      await desfazerAntecipacao(db, pessoaId, divida, q);
      expect((await db.query('SELECT 1 FROM divida_antecipacoes WHERE id = $1', [q])).rows).toHaveLength(0);
    });

    it('recusa quitação de outra dívida, consignado e a mesma quitação em duas linhas', async () => {
      const lote = await importar([QUITACAO, '2026-08-15;Débito;BANCO EMPRESTIMO;QUITACAO EMPRESTIMO 2;CONTA_CORRENTE;-950,00;']);
      const { divida, q } = await preparar();
      const outra = await preparar();
      const a = await linha(lote, 'QUITACAO EMPRESTIMO');
      const b = await linha(lote, 'QUITACAO EMPRESTIMO 2');
      await expect(registrarDecisao(db, pessoaId, a.id, { motivo: 'divida', divida_id: divida, antecipacao_id: outra.q })).rejects.toMatchObject({ status: 404 });
      const folha = await preparar('consignado');
      await expect(registrarDecisao(db, pessoaId, a.id, { motivo: 'divida', divida_id: folha.divida, antecipacao_id: folha.q })).rejects.toMatchObject({ status: 400 });
      await registrarDecisao(db, pessoaId, a.id, { motivo: 'divida', divida_id: divida, antecipacao_id: q });
      await db.query('SAVEPOINT s');
      await expect(registrarDecisao(db, pessoaId, b.id, { motivo: 'divida', divida_id: divida, antecipacao_id: q })).rejects.toMatchObject({ status: 409 });
      await db.query('ROLLBACK TO SAVEPOINT s');
    });
  });
});
