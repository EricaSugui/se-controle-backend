// Estorno que abate o gasto, contra um Postgres de verdade (o DEV local). Roda
// só com TESTE_DB_URL, sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest estorno.db

import { Client } from 'pg';
import { faturaItauSintetica, type LinhaFaturaSintetica } from './extrato/faturaSintetica';
import { lerExtrato } from './extrato';
import { importarExtrato } from './extrato/importar';
import { comprasParaEstorno, comprasParaIdentificar, desfazerDecisao, listarMovimentos, registrarDecisao } from './extrato/revisao';
import {
  cancelarParcelas, desfazerCancelamentoDeParcelas, estornosDaCompra, identificarEstorno, registrarEstorno, temEstornoAtivo,
} from './estorno';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

const CREDITO: LinhaFaturaSintetica = { data: '2026-09-10', descricao: 'Cancelamento LOJA AZUL', valor: -40 };

descrever('estorno (banco real)', () => {
  const db = new Client({ connectionString: URL });
  let ana: number;
  let bia: number;
  let cartaoId: number;
  let contaId: number;
  let casaId: number;
  let categoriaId: number;

  beforeAll(() => db.connect());
  afterAll(() => db.end());

  const um = async (sql: string, params: unknown[]) => (await db.query(sql, params)).rows[0];

  beforeEach(async () => {
    await db.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    ana = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Ana ${sufixo}`])).id;
    bia = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Bia ${sufixo}`])).id;
    cartaoId = (await um(
      `INSERT INTO cartoes_contas (nome, tipo, titular_id, dia_fechamento, dia_vencimento) VALUES ('Cartão', 'credito', $1, 18, 25) RETURNING id`,
      [ana]
    )).id;
    contaId = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Conta', 'debito', $1) RETURNING id`, [bia])).id;
    casaId = (await um('INSERT INTO casas (nome) VALUES ($1) RETURNING id', [`Casa ${sufixo}`])).id;
    await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($1, $3, 'membro')`, [casaId, ana, bia]);
    categoriaId = (await um('INSERT INTO categorias (nome) VALUES ($1) RETURNING id', [`Compras ${sufixo}`])).id;
  });

  afterEach(() => db.query('ROLLBACK'));

  const compra = async (valor: number, data = '2026-07-05', descricao = 'Loja Azul') => {
    const { id } = await um(
      `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, cartao_conta_id, descricao)
       VALUES ($1, $2, $2, $3, $4, 'JUL-26', 1, $5, $6) RETURNING id`,
      [casaId, ana, categoriaId, data, cartaoId, descricao]
    );
    await db.query('INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, $2, $3)', [id, valor, data]);
    return id as number;
  };
  const parcela = (compraId: number) =>
    um(
      `SELECT p.valor, p.data_propria::text AS data_propria, f.mes_referencia, f.data_vencimento::text AS vencimento
         FROM parcelas p LEFT JOIN faturas f ON f.id = p.fatura_id WHERE p.compra_id = $1`,
      [compraId]
    );
  const pagadores = async (compraId: number) =>
    (await db.query('SELECT pessoa_id, percentual FROM compra_pagadores WHERE compra_id = $1 ORDER BY pessoa_id', [compraId])).rows.map(
      (r) => [r.pessoa_id, Number(r.percentual)]
    );

  it('lança o valor negativo no mês em que o dinheiro volta, copiando a compra', async () => {
    const id = await compra(100);
    const estorno = await registrarEstorno(db, ana, { compraId: id, centavos: 3000, data: '2026-09-10' });
    expect(estorno).toMatchObject({ casa_id: casaId, pessoa_id: ana, categoria_id: categoriaId, competencia: 'SET-26', estorno_de_id: id, valor_parcela: -30 });
    const p = await parcela(estorno.id);
    expect(Number(p.valor)).toBe(-30);
    expect(p.mes_referencia).not.toBeNull();
    expect(await estornosDaCompra(db, id)).toEqual([expect.objectContaining({ id: estorno.id, valor: 30 })]);
    expect(await temEstornoAtivo(db, id)).toBe(true);
  });

  it('em conta, entra na data em que voltou', async () => {
    const id = await compra(100);
    const estorno = await registrarEstorno(db, ana, { compraId: id, centavos: 10000, data: '2026-09-10', cartaoContaId: contaId });
    expect(await parcela(estorno.id)).toMatchObject({ data_propria: '2026-09-10', mes_referencia: null });
  });

  it('não passa do que resta da compra', async () => {
    const id = await compra(100);
    await registrarEstorno(db, ana, { compraId: id, centavos: 7000, data: '2026-09-10' });
    await expect(registrarEstorno(db, ana, { compraId: id, centavos: 3001, data: '2026-09-11' })).rejects.toMatchObject({ status: 409 });
    await registrarEstorno(db, ana, { compraId: id, centavos: 3000, data: '2026-09-11' });
    await expect(registrarEstorno(db, ana, { compraId: id, centavos: 1, data: '2026-09-12' })).rejects.toThrow('por inteiro');
  });

  it('recusa valor zero, estorno de estorno e membro sem permissão', async () => {
    const id = await compra(100);
    await expect(registrarEstorno(db, ana, { compraId: id, centavos: 0, data: '2026-09-10' })).rejects.toMatchObject({ status: 400 });
    await expect(registrarEstorno(db, bia, { compraId: id, centavos: 10, data: '2026-09-10' })).rejects.toMatchObject({ status: 403 });
    const e = await registrarEstorno(db, ana, { compraId: id, centavos: 10, data: '2026-09-10' });
    await expect(registrarEstorno(db, ana, { compraId: e.id, centavos: 5, data: '2026-09-10' })).rejects.toMatchObject({ status: 400 });
  });

  it('divide como a compra dividiu: o combinado do mês dela', async () => {
    await db.query(
      `INSERT INTO percentuais_custeio (casa_id, pessoa_id, competencia, percentual) VALUES
         ($1, $2, 'JUL-26', 70), ($1, $3, 'JUL-26', 30), ($1, $2, 'SET-26', 50), ($1, $3, 'SET-26', 50)`,
      [casaId, ana, bia]
    );
    const estorno = await registrarEstorno(db, ana, { compraId: await compra(100), centavos: 1000, data: '2026-09-10' });
    expect(await pagadores(estorno.id)).toEqual([[ana, 70], [bia, 30]]);
  });

  it('quem paga definido na compra vale no estorno', async () => {
    const id = await compra(100);
    await db.query('INSERT INTO compra_pagadores (compra_id, pessoa_id, percentual) VALUES ($1, $2, 100)', [id, bia]);
    const estorno = await registrarEstorno(db, ana, { compraId: id, centavos: 1000, data: '2026-09-10' });
    expect(await pagadores(estorno.id)).toEqual([[bia, 100]]);
  });

  const importarFatura = async () =>
    (await importarExtrato(db, { pessoaId: ana, cartaoContaId: cartaoId, lido: lerExtrato(faturaItauSintetica({ linhas: [CREDITO], vencimento: '2026-09-25' })) })).importacao;
  const linhaDo = async (lote: number) => (await listarMovimentos(db, ana, lote, 'todos'))!.movimentos[0] as any;

  it('da fatura: sugere a compra, cria o estorno na fatura importada e liga a linha', async () => {
    const outra = await compra(500, '2026-08-01', 'Outra loja');
    const alvo = await compra(40);
    const lote = await importarFatura();
    const linha = await linhaDo(lote.id);
    const opcoes = await comprasParaEstorno(db, ana, linha.id, null);
    expect(opcoes.map((o) => o.id)).toEqual([alvo, outra]);
    expect(opcoes[0]).toMatchObject({ mesmo_valor: true, nome_parecido: true });

    await registrarDecisao(db, ana, linha.id, { estorno_de: alvo });
    const depois = await linhaDo(lote.id);
    expect(depois.decisao).toMatchObject({ tipo: 'compra', registro: expect.objectContaining({ estorno_de_id: alvo, valor: -40 }) });
    expect((await parcela(depois.decisao.compra_id)).vencimento).toBe('2026-09-25');
    await expect(registrarDecisao(db, ana, linha.id, { estorno_de: outra })).rejects.toMatchObject({ status: 409 });
  });

  it('de qual compra: aponta o estorno igual já registrado, mesmo fora da janela de dias', async () => {
    const parcial = await compra(100);
    const antes = await registrarEstorno(db, ana, { compraId: parcial, centavos: 4000, data: '2026-08-01' });
    const total = await compra(40, '2026-07-06', 'Outra loja');
    const inteiro = await registrarEstorno(db, ana, { compraId: total, centavos: 4000, data: '2026-08-02' });
    const lote = await importarFatura();
    const linha = await linhaDo(lote.id);
    expect(linha.candidatos).toEqual([]);
    const opcoes = await comprasParaEstorno(db, ana, linha.id, null);
    expect(opcoes.find((o) => o.id === parcial)).toMatchObject({ cabe_outro: true, estornos_iguais: [expect.objectContaining({ id: antes.id, data: '2026-08-01' })] });
    // estornada por inteiro: continua na lista, só para ligar ao que existe
    expect(opcoes.find((o) => o.id === total)).toMatchObject({ cabe_outro: false, estornos_iguais: [expect.objectContaining({ id: inteiro.id })] });

    await registrarDecisao(db, ana, linha.id, { compra_id: antes.id });
    await desfazerDecisao(db, ana, linha.id);
    await registrarDecisao(db, ana, linha.id, { compra_id: inteiro.id });
    expect((await linhaDo(lote.id)).decisao.compra_id).toBe(inteiro.id);
  });

  it('estorno já registrado aparece como candidato da linha; despesa comum não liga a entrada', async () => {
    const alvo = await compra(100);
    const estorno = await registrarEstorno(db, ana, { compraId: alvo, centavos: 4000, data: '2026-09-10' });
    const lote = await importarFatura();
    const linha = await linhaDo(lote.id);
    expect(linha.candidatos).toEqual([expect.objectContaining({ tipo: 'compra', id: estorno.id })]);
    expect(linha.sugestoes[0]).toMatchObject({ origem: 'candidato', id: estorno.id });
    const antigo = await listarMovimentos(db, ana, lote.id, 'todos', { estornoNasEntradas: false });
    expect(antigo!.movimentos[0].candidatos).toEqual([]);
    await expect(registrarDecisao(db, ana, linha.id, { compra_id: alvo })).rejects.toMatchObject({ status: 400 });
    await registrarDecisao(db, ana, linha.id, { compra_id: estorno.id });
    await desfazerDecisao(db, ana, linha.id);
    expect((await linhaDo(lote.id)).candidatos).toHaveLength(1);
  });

  const linhaDe = (id: number) => um('SELECT * FROM compras WHERE id = $1', [id]);
  const parcelasDe = async (id: number) =>
    (await db.query(
      'SELECT numero_parcela AS n, valor, data_propria::text AS data FROM parcelas WHERE compra_id = $1 ORDER BY numero_parcela',
      [id]
    )).rows.map((p) => [p.n, Number(p.valor), p.data]);
  const parcelada = async (quantidade = 4) => {
    const id = await compra(25);
    for (let n = 2; n <= quantidade; n++) {
      await db.query('INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, $2, 25, $3)', [
        id, n, `2026-${String(6 + n).padStart(2, '0')}-05`,
      ]);
    }
    await db.query('UPDATE compras SET total_parcelas = $2 WHERE id = $1', [id, quantidade]);
    return id;
  };
  const acertar = async (compraId: number, daCasa = casaId) => {
    const { id } = await um(
      `INSERT INTO acertos (casa_id, confirmado_por_id, confirmado_em, moeda, precisao_moeda, nome_casa_snapshot, nome_arquivo_base, idempotency_key)
       VALUES ($1, $2, now(), 'BRL', 2, 'Casa', 'casa', $3) RETURNING id`,
      [daCasa, ana, `chave-${compraId}`]
    );
    await db.query(
      `INSERT INTO acerto_despesas (acerto_id, origem_id, descricao_snapshot, data, competencia, valor, pessoa_id, nome_pessoa_snapshot, modo_acerto)
       VALUES ($1, $2, 'x', '2026-07-05', 'JUL-26', 1, $3, 'Ana', 'competencia')`,
      [id, compraId, ana]
    );
  };

  it('a identificar: abate na casa e categoria escolhidas e, ao ligar, herda a compra', async () => {
    const outraCasa = (await um('INSERT INTO casas (nome) VALUES ($1) RETURNING id', [`Outra ${Date.now()}`])).id;
    await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin')`, [outraCasa, ana]);
    const outraCategoria = (await um('INSERT INTO categorias (nome) VALUES ($1) RETURNING id', [`Outra ${Date.now()}`])).id;
    const alvo = await compra(100);
    await db.query('INSERT INTO compra_pagadores (compra_id, pessoa_id, percentual) VALUES ($1, $2, 100)', [alvo, bia]);

    const lote = await importarFatura();
    const linha = await linhaDo(lote.id);
    await registrarDecisao(db, ana, linha.id, { estorno_a_identificar: { casa_id: outraCasa, categoria_id: outraCategoria } });
    const decidida = (await linhaDo(lote.id)).decisao;
    expect(decidida.registro).toMatchObject({ estorno_a_identificar: true, valor: -40, descricao: expect.stringContaining('a identificar') });
    const estorno = decidida.compra_id;
    expect(await pagadores(estorno)).toEqual([]);
    await expect(registrarEstorno(db, ana, { compraId: estorno, centavos: 1, data: '2026-09-10' })).rejects.toMatchObject({ status: 400 });

    const opcoes = await comprasParaIdentificar(db, ana, estorno, null);
    expect(opcoes.map((o) => o.id)).toEqual([alvo]);
    await identificarEstorno(db, ana, estorno, alvo);
    expect(await linhaDe(estorno)).toMatchObject({ estorno_de_id: alvo, estorno_a_identificar: false, casa_id: casaId, categoria_id: categoriaId });
    expect(await pagadores(estorno)).toEqual([[bia, 100]]);
    expect((await linhaDo(lote.id)).decisao.compra_id).toBe(estorno);
    await expect(identificarEstorno(db, ana, estorno, alvo)).rejects.toMatchObject({ status: 409 });
  });

  it('a identificar já acertado não muda de casa', async () => {
    const outraCasa = (await um('INSERT INTO casas (nome) VALUES ($1) RETURNING id', [`Outra ${Date.now()}`])).id;
    await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin')`, [outraCasa, ana]);
    const lote = await importarFatura();
    const linha = await linhaDo(lote.id);
    await registrarDecisao(db, ana, linha.id, { estorno_a_identificar: { casa_id: outraCasa, categoria_id: categoriaId } });
    const estorno = (await linhaDo(lote.id)).decisao.compra_id;
    await acertar(estorno, outraCasa);
    await expect(identificarEstorno(db, ana, estorno, await compra(100))).rejects.toMatchObject({ status: 409 });
  });

  it('cancela as parcelas que a loja deixou de cobrar e desfaz', async () => {
    const id = await parcelada();
    const antes = await parcelasDe(id);
    await expect(cancelarParcelas(db, ana, { compraId: id, aPartirDe: 1, data: '2026-08-01' })).rejects.toMatchObject({ status: 400 });
    await expect(cancelarParcelas(db, bia, { compraId: id, aPartirDe: 3, data: '2026-08-01' })).rejects.toMatchObject({ status: 403 });

    expect(await cancelarParcelas(db, ana, { compraId: id, aPartirDe: 3, data: '2026-08-01' })).toMatchObject({ modo: 'removidas', quantidade: 2 });
    expect(await parcelasDe(id)).toEqual(antes.slice(0, 2));
    expect((await linhaDe(id)).total_parcelas).toBe(2);
    await expect(cancelarParcelas(db, ana, { compraId: id, aPartirDe: 2, data: '2026-08-01' })).rejects.toMatchObject({ status: 409 });

    await desfazerCancelamentoDeParcelas(db, ana, id);
    expect(await parcelasDe(id)).toEqual(antes);
    expect(await linhaDe(id)).toMatchObject({ total_parcelas: 4, parcelas_canceladas_detalhe: null });
  });

  it('não cancela mais do que ainda não foi estornado, nem parcela que já veio no banco', async () => {
    const id = await parcelada();
    await registrarEstorno(db, ana, { compraId: id, centavos: 6000, data: '2026-08-01' });
    await expect(cancelarParcelas(db, ana, { compraId: id, aPartirDe: 3, data: '2026-08-01' })).rejects.toMatchObject({ status: 409 });

    const lote = await importarFatura();
    const linha = await linhaDo(lote.id);
    await db.query('INSERT INTO movimento_compras (movimento_id, compra_id, compra_parcela, ordem) VALUES ($1, $2, 4, 1)', [linha.id, id]);
    await expect(cancelarParcelas(db, ana, { compraId: id, aPartirDe: 4, data: '2026-08-01' })).rejects.toThrow('já veio no extrato');
  });

  it('compra já acertada não muda: o cancelamento vira estorno, um valor negativo na data de cada parcela', async () => {
    const id = await parcelada();
    await acertar(id);
    const antes = await parcelasDe(id);
    const feito = await cancelarParcelas(db, ana, { compraId: id, aPartirDe: 3, data: '2026-08-01' });
    expect(feito).toMatchObject({ modo: 'estorno', quantidade: 2 });
    expect(await parcelasDe(id)).toEqual(antes);
    expect(await parcelasDe(feito.estorno_id!)).toEqual([[1, -25, antes[2][2]], [2, -25, antes[3][2]]]);
    expect(await linhaDe(feito.estorno_id!)).toMatchObject({ estorno_de_id: id, estorno_de_parcelas: true, competencia: 'AGO-26' });
    await expect(cancelarParcelas(db, ana, { compraId: id, aPartirDe: 4, data: '2026-08-01' })).rejects.toThrow('já foram canceladas');
  });
});
