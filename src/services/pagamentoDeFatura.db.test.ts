// Pagamento de fatura ligado à fatura que pagou (entrega 1), contra um Postgres de
// verdade (o DEV local). Roda só com TESTE_DB_URL, sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest pagamentoDeFatura.db
//
// Os casos vêm da conferência de PROD do plano (pagamento-de-fatura-unido.md,
// seção 2), com valores inventados.

import { Client } from 'pg';
import { desfazerDecisao, faturasParaLinha, ligarFaturaPaga, listarMovimentos, registrarDecisao } from './extrato/revisao';
import { faturasCandidatas, pagamentosParaLigar, paresDeFatura, resumirFaturas } from './pagamentoDeFatura';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

descrever('pagamento de fatura ligado à fatura (banco real)', () => {
  const db = new Client({ connectionString: URL });
  let pessoa: number;
  let outra: number;
  let conta: number;
  let uniclass: number;
  let pda: number;
  let casa: number;
  let lote: number;
  let loteCartao: number;
  let faturaUniclass: number;
  let faturaPda: number;
  let seq = 0;

  const um = async (sql: string, params: unknown[] = []) => (await db.query(sql, params as any[])).rows[0];

  beforeAll(() => db.connect());
  afterAll(() => db.end());

  const fatura = async (cartao: number, ref: string, vencimento: string, total: number) => {
    const { id } = await um(
      `INSERT INTO faturas (cartao_conta_id, mes_referencia, data_fechamento, data_vencimento)
       VALUES ($1, $2, ($3::date - 7), $3) RETURNING id`,
      [cartao, ref, vencimento]
    );
    const compra = (
      await um(
        `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, descricao, cartao_conta_id)
         VALUES ($1, $2, $2, (SELECT id FROM categorias LIMIT 1), ($3::date - 20), 'X', 1, 'Mercado', $4) RETURNING id`,
        [casa, pessoa, vencimento, cartao]
      )
    ).id;
    await db.query('INSERT INTO parcelas (compra_id, numero_parcela, valor, fatura_id) VALUES ($1, 1, $2, $3)', [compra, total, id]);
    return id as number;
  };

  const inserir = async (onde: { conta: number; lote: number }, data: string, valor: number, descricao: string, acao: string | null = null) => {
    seq += 1;
    const { id } = await um(
      `INSERT INTO movimentos_bancarios (cartao_conta_id, chave_natural, data_lancamento, valor, descricao, acao, chave_memoria, primeira_importacao_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [onde.conta, `teste-fatura-${Date.now()}-${seq}`, data, valor, descricao, acao, `memoria-${Date.now()}-${seq}`, onde.lote]
    );
    await db.query('INSERT INTO importacao_movimentos (importacao_id, movimento_id) VALUES ($1, $2)', [onde.lote, id]);
    return id as number;
  };
  const linha = (data: string, valor: number, descricao: string, acao: string | null = null) => inserir({ conta, lote }, data, valor, descricao, acao);
  /** Linha da fatura do PDA importada (crédito com valor positivo). */
  const noCartao = (data: string, valor: number, descricao: string) => inserir({ conta: pda, lote: loteCartao }, data, valor, descricao);

  const revisao = async (id: number, deLote = lote) => (await listarMovimentos(db, pessoa, deLote, 'todos'))!.movimentos.find((m: any) => m.id === id) as any;
  const estado = (id: number) =>
    um('SELECT motivo_sem_lancamento AS motivo, fatura_paga_id AS fatura, par_pagamento_id AS par FROM movimentos_bancarios WHERE id = $1', [id]);
  const resumo = async (f: number) => (await resumirFaturas(db, [f])).get(f)!;
  const ligadaA = async (id: number) => (await um('SELECT fatura_paga_id FROM movimentos_bancarios WHERE id = $1', [id])).fatura_paga_id;

  beforeEach(async () => {
    await db.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    pessoa = (await um(`INSERT INTO pessoas (nome) VALUES ($1) RETURNING id`, [`Fulana ${sufixo}`])).id;
    outra = (await um(`INSERT INTO pessoas (nome) VALUES ($1) RETURNING id`, [`Beltrana ${sufixo}`])).id;
    casa = (await um(`INSERT INTO casas (nome) VALUES ($1) RETURNING id`, [`Casa ${sufixo}`])).id;
    await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin')`, [casa, pessoa]);
    conta = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Itaú CC', 'debito', $1) RETURNING id`, [pessoa])).id;
    uniclass = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id, dia_fechamento, dia_vencimento) VALUES ('Itaú Uniclass', 'credito', $1, 25, 1) RETURNING id`, [pessoa])).id;
    pda = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id, dia_fechamento, dia_vencimento) VALUES ('Itaú PDA', 'credito', $1, 30, 6) RETURNING id`, [pessoa])).id;
    lote = (await um(`INSERT INTO importacoes_extrato (cartao_conta_id, importado_por_id, formato) VALUES ($1, $2, 'ofx') RETURNING id`, [conta, pessoa])).id;
    loteCartao = (await um(`INSERT INTO importacoes_extrato (cartao_conta_id, importado_por_id, formato) VALUES ($1, $2, 'itau_fatura') RETURNING id`, [pda, pessoa])).id;
    faturaUniclass = await fatura(uniclass, 'NOV-26', '2026-11-01', 2000);
    faturaPda = await fatura(pda, 'NOV-26', '2026-11-06', 1000);
  });

  afterEach(() => db.query('ROLLBACK'));

  it('pagamento antecipado em duas vezes: o nome sugere a fatura e ela soma até ficar paga', async () => {
    const antes = await linha('2026-10-13', -900, 'FATURA PAGA Itau Uniclas');
    const depois = await linha('2026-10-26', -1100, 'FATURA PAGA Itau Uniclas');

    const m = await revisao(antes);
    expect(m.sugestoes[0]).toMatchObject({ motivo: 'fatura', fatura_id: faturaUniclass, fatura: { cartao_nome: 'Itaú Uniclass', mes_referencia: 'NOV-26' } });
    expect(m.faturas_candidatas.map((c: any) => c.fatura_id)).toEqual([faturaUniclass, faturaPda]);

    await registrarDecisao(db, pessoa, antes, { motivo: 'fatura', fatura_id: faturaUniclass });
    expect(await resumo(faturaUniclass)).toMatchObject({ situacao: 'paga_em_parte', pago: 900, falta: 1100 });

    // a segunda: o que falta é exatamente o valor dela
    const segunda = await revisao(depois);
    expect(segunda.faturas_candidatas[0]).toMatchObject({ fatura_id: faturaUniclass, falta: 1100, valor_igual: true });
    await registrarDecisao(db, pessoa, depois, { motivo: 'fatura', fatura_id: faturaUniclass });
    const r = await resumo(faturaUniclass);
    expect(r).toMatchObject({ situacao: 'paga', falta: 0 });
    expect(r.pagamentos.map((p) => [p.movimento_id, p.valor, p.tipo])).toEqual([[antes, 900, 'pagamento'], [depois, 1100, 'pagamento']]);

    // resolvida, a revisão mostra a fatura ligada
    expect((await revisao(antes)).decisao).toMatchObject({ motivo: 'fatura', fatura_paga: { fatura_id: faturaUniclass } });
  });

  it('a sigla aponta o cartão ("Pão de Açúcar" → PDA)', async () => {
    const id = await linha('2026-11-06', -1000, 'FATURA PAGA Pão de Açúca');
    expect((await revisao(id)).sugestoes[0]).toMatchObject({ motivo: 'fatura', fatura_id: faturaPda });
  });

  it('sem o nome do cartão, só o valor igual ao que falta sugere; senão, só a lista', async () => {
    const igual = await linha('2026-11-05', -1000, 'PAG BOLETO ITAU UNIBANCO HOLDING S.A.');
    const diferente = await linha('2026-11-05', -333, 'PAG BOLETO ITAU UNIBANCO HOLDING S.A.');
    const pares = await faturasCandidatas(db, [
      { id: igual, data_lancamento: '2026-11-05', valor: -1000, descricao: 'PAG BOLETO ITAU UNIBANCO HOLDING S.A.', titular_id: pessoa },
      { id: diferente, data_lancamento: '2026-11-05', valor: -333, descricao: 'PAG BOLETO ITAU UNIBANCO HOLDING S.A.', titular_id: pessoa },
    ]);
    expect(pares.get(igual)!.sugerida).toBe(faturaPda);
    expect(pares.get(diferente)!.sugerida).toBeNull();
    // escolher à mão: a lista da linha
    const opcoes = await faturasParaLinha(db, pessoa, diferente);
    expect(opcoes.candidatas.map((c) => c.fatura_id).sort()).toEqual([faturaUniclass, faturaPda].sort());
  });

  it('parcelamento antes do vencimento: pagamento + entrada + financiado deixam a fatura parcelada', async () => {
    const pagamento = await linha('2026-10-20', -100, 'FATURA PAGA Pão de Açúca');
    const entrada = await linha('2026-11-04', -86.64, 'PAG ENTR PARC cartão', 'Entrada de parcelamento');
    const divida = (
      await um(
        `INSERT INTO dividas (pessoa_id, tipo, descricao, principal, parcelas, valor_parcela, primeiro_vencimento, cartao_conta_id, fatura_id, entrada, entrada_data)
         VALUES ($1, 'fatura', 'Parcelamento PDA', 813.36, 4, 230, '2026-12-06', $2, $3, 86.64, '2026-11-04') RETURNING id`,
        [pessoa, pda, faturaPda]
      )
    ).id;
    await registrarDecisao(db, pessoa, pagamento, { motivo: 'fatura', fatura_id: faturaPda });
    // enquanto a entrada não chega, vale a prevista
    expect(await resumo(faturaPda)).toMatchObject({ situacao: 'parcelada', entrada: 86.64, financiado: 813.36 });
    await registrarDecisao(db, pessoa, entrada, { motivo: 'divida', divida_id: divida, entrada: true });
    const r = await resumo(faturaPda);
    expect(r).toMatchObject({ situacao: 'parcelada', pago: 100, entrada: 86.64, falta: 0 });
    expect(r.pagamentos.map((p) => p.tipo)).toEqual(['pagamento', 'entrada']);
  });

  it('trocar a decisão ou desfazer solta a fatura; o app antigo (sem fatura_id) mantém', async () => {
    const id = await linha('2026-10-26', -500, 'FATURA PAGA Itau Uniclas');
    await registrarDecisao(db, pessoa, id, { motivo: 'fatura', fatura_id: faturaUniclass });
    await registrarDecisao(db, pessoa, id, { motivo: 'fatura', nota: 'só a nota' });
    expect(await ligadaA(id)).toBe(faturaUniclass);
    await registrarDecisao(db, pessoa, id, { motivo: 'fatura', fatura_id: null });
    expect(await ligadaA(id)).toBeNull();

    await registrarDecisao(db, pessoa, id, { motivo: 'fatura', fatura_id: faturaUniclass });
    await registrarDecisao(db, pessoa, id, { motivo: 'outro' });
    expect(await ligadaA(id)).toBeNull();

    await registrarDecisao(db, pessoa, id, { motivo: 'fatura', fatura_id: faturaUniclass });
    await desfazerDecisao(db, pessoa, id);
    expect(await ligadaA(id)).toBeNull();
    expect(await resumo(faturaUniclass)).toMatchObject({ situacao: 'aberta', pago: 0 });
  });

  it('cartão fora do Tenência: pagamento de fatura sem fatura continua valendo', async () => {
    const id = await linha('2026-11-08', -13.14, 'PAG BOLETO MIDWAY');
    await registrarDecisao(db, pessoa, id, { motivo: 'fatura' });
    expect(await ligadaA(id)).toBeNull();
    expect((await revisao(id)).decisao).toMatchObject({ motivo: 'fatura', fatura_paga: null });
  });

  it('recusa: outro motivo, fatura de outra titular, entrada de dinheiro', async () => {
    const id = await linha('2026-10-26', -500, 'FATURA PAGA Itau Uniclas');
    await expect(registrarDecisao(db, pessoa, id, { motivo: 'outro', fatura_id: faturaUniclass } as any)).rejects.toMatchObject({ status: 400 });
    const alheio = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Dela', 'credito', $1) RETURNING id`, [outra])).id;
    const faturaAlheia = (await um(`INSERT INTO faturas (cartao_conta_id, mes_referencia, data_fechamento, data_vencimento) VALUES ($1, 'NOV-26', '2026-10-25', '2026-11-01') RETURNING id`, [alheio])).id;
    await expect(registrarDecisao(db, pessoa, id, { motivo: 'fatura', fatura_id: faturaAlheia })).rejects.toMatchObject({ status: 404 });
    const credito = await linha('2026-10-26', 500, 'PIX RECEBIDO');
    await expect(registrarDecisao(db, pessoa, credito, { motivo: 'fatura', fatura_id: faturaUniclass })).rejects.toMatchObject({ status: 400 });
  });

  it('pela tela da fatura: lista as saídas sem fatura, liga, avisa se passar do total e solta', async () => {
    const id = await linha('2026-10-30', -2500, 'FATURA PAGA Itau Uniclas');
    const naoMarcada = await linha('2026-10-30', -50, 'PADARIA');
    await registrarDecisao(db, pessoa, id, { motivo: 'fatura', fatura_id: null });

    const lista = await pagamentosParaLigar(db, faturaUniclass);
    expect(lista.map((l) => l.movimento_id)).toEqual([id]);
    expect(lista[0]).toMatchObject({ pelo_nome: true, valor: 2500 });

    const { avisos } = await ligarFaturaPaga(db, pessoa, id, faturaUniclass);
    expect(avisos[0]).toMatch(/paga a mais/);
    expect(await resumo(faturaUniclass)).toMatchObject({ situacao: 'paga_a_mais', sobra: 500 });
    expect(await pagamentosParaLigar(db, faturaUniclass)).toEqual([]);

    await ligarFaturaPaga(db, pessoa, id, null);
    expect(await ligadaA(id)).toBeNull();
    await expect(ligarFaturaPaga(db, pessoa, naoMarcada, faturaUniclass)).rejects.toMatchObject({ status: 409 });
  });

  it('a fatura apagada solta a linha, que continua pagamento de fatura', async () => {
    const id = await linha('2026-10-26', -500, 'FATURA PAGA Itau Uniclas');
    await registrarDecisao(db, pessoa, id, { motivo: 'fatura', fatura_id: faturaUniclass });
    await db.query('DELETE FROM parcelas WHERE fatura_id = $1', [faturaUniclass]);
    await db.query('DELETE FROM faturas WHERE id = $1', [faturaUniclass]);
    expect(await um('SELECT motivo_sem_lancamento, fatura_paga_id FROM movimentos_bancarios WHERE id = $1', [id])).toEqual({ motivo_sem_lancamento: 'fatura', fatura_paga_id: null });
  });

  // --- par com o cartão (entrega 3) ---

  it('saída e crédito do mesmo pagamento viram par: decidir uma resolve a outra, com a mesma fatura', async () => {
    const saida = await linha('2026-11-06', -1000, 'FATURA PAGA Pão de Açúca');
    const credito = await noCartao('2026-11-06', 1000, 'PAGAMENTO EFETUADO');

    const m = await revisao(saida);
    expect(m.pares_de_fatura).toEqual([expect.objectContaining({ movimento_id: credito, no_cartao: true, unico: true })]);
    expect(m.sugestoes[0]).toMatchObject({ origem: 'candidato', motivo: 'fatura', par_movimento_id: credito, fatura_id: faturaPda });
    // a sugestão solta de pagamento de fatura dá lugar à do par
    expect(m.sugestoes.filter((s: any) => s.motivo === 'fatura')).toHaveLength(1);

    const { avisos } = await registrarDecisao(db, pessoa, saida, { motivo: 'fatura', par_movimento_id: credito });
    expect(avisos.join(' ')).toMatch(/outra ponta/);
    expect(await estado(saida)).toEqual({ motivo: 'fatura', fatura: faturaPda, par: null });
    expect(await estado(credito)).toEqual({ motivo: 'fatura', fatura: faturaPda, par: saida });
    // o crédito é a outra ponta do mesmo dinheiro: não soma de novo
    expect(await resumo(faturaPda)).toMatchObject({ situacao: 'paga', pago: 1000 });
    expect((await revisao(credito, loteCartao)).decisao).toMatchObject({
      motivo: 'fatura', fatura_paga: { fatura_id: faturaPda }, par_fatura: { movimento_id: saida, no_cartao: false },
    });
  });

  it('pelo lado do cartão, com o crédito um dia antes e a saída já marcada', async () => {
    const saida = await linha('2026-11-07', -444.46, 'FATURA PAGA Pão de Açúca');
    await registrarDecisao(db, pessoa, saida, { motivo: 'fatura', fatura_id: null });
    const credito = await noCartao('2026-11-06', 444.46, 'PAGAMENTO EFETUADO');

    expect((await revisao(credito, loteCartao)).sugestoes[0]).toMatchObject({ par_movimento_id: saida });
    expect((await revisao(saida)).pares_de_fatura).toEqual([expect.objectContaining({ movimento_id: credito })]);
    const { avisos } = await registrarDecisao(db, pessoa, credito, { motivo: 'fatura', par_movimento_id: saida });
    expect(avisos.join(' ')).not.toMatch(/outra ponta/);
    expect(await estado(credito)).toEqual({ motivo: 'fatura', fatura: faturaPda, par: saida });
    expect(await estado(saida)).toEqual({ motivo: 'fatura', fatura: faturaPda, par: null });
  });

  it('o crédito do parcelamento não faz par; dois créditos iguais não viram sugestão sozinhos', async () => {
    const saida = await linha('2026-09-08', -598.14, 'PAG BOLETO');
    await noCartao('2026-09-07', 598.14, 'Credito Por Parcelamento');
    expect((await paresDeFatura(db, [saida])).get(saida)).toBeUndefined();

    const outra = await linha('2026-11-06', -300, 'FATURA PAGA Pão de Açúca');
    const c1 = await noCartao('2026-11-05', 300, 'PAGAMENTO EFETUADO');
    await noCartao('2026-11-07', 300, 'PAGAMENTO RECEBIDO');
    const m = await revisao(outra);
    expect(m.pares_de_fatura).toHaveLength(2);
    expect(m.pares_de_fatura.every((p: any) => !p.unico)).toBe(true);
    expect(m.sugestoes.some((s: any) => s.par_movimento_id)).toBe(false);
    // escolher à mão continua valendo
    await registrarDecisao(db, pessoa, outra, { motivo: 'fatura', par_movimento_id: c1 });
    expect(await estado(c1)).toMatchObject({ par: outra });
  });

  it('desfazer uma ponta volta as duas; trocar a decisão da saída solta o par; a APK antiga mantém', async () => {
    const saida = await linha('2026-11-06', -1000, 'FATURA PAGA Pão de Açúca');
    const credito = await noCartao('2026-11-06', 1000, 'PAGAMENTO EFETUADO');
    await registrarDecisao(db, pessoa, saida, { motivo: 'fatura', par_movimento_id: credito });

    // a APK antiga manda só motivo e nota: o par e a fatura ficam
    await registrarDecisao(db, pessoa, credito, { motivo: 'fatura', nota: 'conferido' });
    expect(await estado(credito)).toEqual({ motivo: 'fatura', fatura: faturaPda, par: saida });

    await desfazerDecisao(db, pessoa, credito);
    expect(await estado(credito)).toEqual({ motivo: null, fatura: null, par: null });
    expect(await estado(saida)).toEqual({ motivo: null, fatura: null, par: null });

    await registrarDecisao(db, pessoa, credito, { motivo: 'fatura', par_movimento_id: saida });
    await registrarDecisao(db, pessoa, saida, { motivo: 'outro' });
    expect(await estado(credito)).toEqual({ motivo: 'fatura', fatura: faturaPda, par: null });
  });

  it('com par, a fatura é do cartão do crédito e vale para as duas pontas', async () => {
    const saida = await linha('2026-11-06', -1000, 'FATURA PAGA Pão de Açúca');
    const credito = await noCartao('2026-11-06', 1000, 'PAGAMENTO EFETUADO');
    await registrarDecisao(db, pessoa, saida, { motivo: 'fatura', par_movimento_id: credito });

    await expect(ligarFaturaPaga(db, pessoa, saida, faturaUniclass)).rejects.toMatchObject({ status: 400 });
    await expect(registrarDecisao(db, pessoa, saida, { motivo: 'fatura', fatura_id: faturaUniclass, par_movimento_id: credito })).rejects.toMatchObject({ status: 400 });
    const outraPda = await fatura(pda, 'DEZ-26', '2026-12-06', 50);
    await ligarFaturaPaga(db, pessoa, credito, outraPda);
    expect(await estado(saida)).toMatchObject({ fatura: outraPda });
    expect(await estado(credito)).toMatchObject({ fatura: outraPda });
    // as faturas para escolher, na saída com par, são só as do cartão do crédito
    const opcoes = await faturasParaLinha(db, pessoa, saida);
    expect(new Set(opcoes.candidatas.map((c) => c.cartao_conta_id))).toEqual(new Set([pda]));
  });
});
