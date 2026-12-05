// Transferência entre contas, contra um Postgres de verdade (o DEV local),
// sempre em ROLLBACK. A projeção usa o pool; aqui o pool é o mesmo cliente.
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest transferencia.db

import { Client, types } from 'pg';

// como no pool de verdade (src/db.ts): numeric vira número
types.setTypeParser(1700, (v) => parseFloat(v));

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

const mockDb = new Client({ connectionString: URL });
jest.mock('../../db', () => ({
  __esModule: true,
  default: { query: (sql: string, params?: unknown[]) => mockDb.query(sql, params as any[]) },
}));

import { conferirSaldo } from '../conferenciaSaldo';
import { calcularSaldoProjetado } from '../saldoProjetado';
import { lerExtrato } from '.';
import { importarExtrato } from './importar';
import { desfazerDecisao, listarMovimentos, registrarDecisao } from './revisao';

// um Pix de 500 entre as contas da Ana, como cada banco mostra
const ofx = (conta: string, valor: string, dia: string, memo = 'PIX ENTRE CONTAS') =>
  Buffer.from(
    `OFXHEADER:100\n<OFX><BANKACCTFROM><BANKID>0341<ACCTID>${conta}</BANKACCTFROM><BANKTRANLIST>\n<DTSTART>20260901\n<DTEND>20260930\n` +
      `<STMTTRN>\n<TRNTYPE>DEBIT\n<DTPOSTED>${dia}100000\n<TRNAMT>${valor}\n<FITID>${conta}-${dia}${valor}\n<MEMO>${memo}\n</STMTTRN>\n</BANKTRANLIST></OFX>`,
    'utf-8'
  );

descrever('transferência entre contas (banco real)', () => {
  let ana: number;
  let bia: number;
  let corrente: number;
  let outra: number;
  let cofrinho: number;
  let daBia: number;

  const um = async (sql: string, params: unknown[]) => (await mockDb.query(sql, params as any[])).rows[0];

  beforeAll(() => mockDb.connect());
  afterAll(() => mockDb.end());
  beforeEach(async () => {
    await mockDb.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    ana = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Ana ${sufixo}`])).id;
    bia = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Bia ${sufixo}`])).id;
    const conta = async (nome: string, titular: number, tipo = 'debito') => (await um(
      `INSERT INTO cartoes_contas (nome, tipo, titular_id, saldo_base, saldo_base_data) VALUES ($1, $2, $3, 1000, '2026-08-31') RETURNING id`,
      [nome, tipo, titular]
    )).id as number;
    corrente = await conta('Corrente', ana);
    outra = await conta('Outro banco', ana);
    cofrinho = await conta('Cofrinho', ana, 'aplicacao');
    daBia = await conta('Da Bia', bia);
  });
  afterEach(() => mockDb.query('ROLLBACK'));

  const importar = async (contaId: number, valor: string, dia = '20260905', memo?: string) => {
    const r = await importarExtrato(mockDb, { pessoaId: ana, cartaoContaId: contaId, lido: lerExtrato(ofx(`888800${contaId}`, valor, dia, memo)) });
    const loteId = (r as any).importacao.id as number;
    const linha = (await um('SELECT movimento_id FROM importacao_movimentos WHERE importacao_id = $1', [loteId])).movimento_id as number;
    return { loteId, linha };
  };
  const revisar = async (loteId: number, comTransferencia = true, pessoa = ana) =>
    (await listarMovimentos(mockDb, pessoa, loteId, 'todos', { comTransferencia }))!;
  const conferir = async (contaId: number) =>
    (await conferirSaldo(mockDb, contaId, { data: '2026-09-30', centavos: 100000 }, '2026-12-04'))!;
  const eventos = async (contaId: number) =>
    (await calcularSaldoProjetado(ana, { ate: '2026-09-30' })).contas.find((c) => c.conta.id === contaId)!.eventos;

  it('vale desde o primeiro lado; a outra linha se liga à mesma e cada conta usa a própria data', async () => {
    const saiu = await importar(corrente, '-500.00');
    expect((await revisar(saiu.loteId)).contas_para_transferencia.map((c) => c.id)).toEqual([cofrinho, outra]);
    await registrarDecisao(mockDb, ana, saiu.linha, { transferencia_nova: { conta_id: outra } });

    expect((await revisar(saiu.loteId)).movimentos[0]).toMatchObject({
      status: 'resolvido',
      decisao: { tipo: 'transferencia', registro: { sentido: 'para', outra_conta_nome: 'Outro banco', falta_outro_lado: true } },
    });
    expect((await conferir(corrente)).saldo_tenencia).toBe(500);
    expect((await conferir(outra)).saldo_tenencia).toBe(1500);
    expect(await eventos(outra)).toMatchObject([{ tipo: 'transferencia', data: '2026-09-05', valor: 500, descricao: 'Transferência de Corrente' }]);

    const entrou = await importar(outra, '500.00', '20260907');
    const linha = (await revisar(entrou.loteId)).movimentos[0];
    const id = linha.transferencias_registradas[0].id;
    expect(linha.sugestoes[0]).toEqual({ origem: 'candidato', decisao: 'transferencia', transferencia_id: id });
    await registrarDecisao(mockDb, ana, entrou.linha, { transferencia_id: id });

    expect((await um('SELECT count(*)::int AS n FROM transferencias WHERE conta_origem_id = $1', [corrente])).n).toBe(1);
    expect(await eventos(outra)).toMatchObject([{ data: '2026-09-07', valor: 500 }]);
    expect(await eventos(corrente)).toMatchObject([{ data: '2026-09-05', valor: -500 }]);
    const c = await conferir(outra);
    expect([c.saldo_tenencia, c.linhas_sem_efeito.itens, c.lancamentos_sem_linha.itens, c.datas_ou_valores.itens]).toEqual([1500, [], [], []]);
    expect((await revisar(saiu.loteId)).movimentos[0].decisao).toMatchObject({ registro: { falta_outro_lado: false } });
  });

  it('desfazer reverte os dois saldos, solta as duas linhas e deixa o registro', async () => {
    const saiu = await importar(corrente, '-500.00');
    await registrarDecisao(mockDb, ana, saiu.linha, { transferencia_nova: { conta_id: outra } });
    await expect(registrarDecisao(mockDb, ana, saiu.linha, { motivo: 'outro' })).rejects.toMatchObject({ status: 409 });
    const entrou = await importar(outra, '500.00');
    const id = (await revisar(entrou.loteId)).movimentos[0].transferencias_registradas[0].id;
    await registrarDecisao(mockDb, ana, entrou.linha, { transferencia_id: id });

    await desfazerDecisao(mockDb, ana, entrou.linha);
    expect((await revisar(saiu.loteId)).movimentos[0].status).toBe('pendente');
    expect((await revisar(entrou.loteId)).movimentos[0]).toMatchObject({ status: 'pendente', transferencias_registradas: [] });
    expect((await conferir(corrente)).saldo_tenencia).toBe(1000);
    expect((await conferir(outra)).saldo_tenencia).toBe(1000);
    const registro = await um('SELECT desfeita_por_id, linhas_ao_desfazer FROM transferencias WHERE id = $1', [id]);
    expect(registro).toMatchObject({ desfeita_por_id: ana, linhas_ao_desfazer: [saiu.linha, entrou.linha].sort((a, b) => a - b) });
  });

  it('só entre contas que a pessoa acompanha, com o valor e o lado certos', async () => {
    const saiu = await importar(corrente, '-500.00');
    await expect(registrarDecisao(mockDb, ana, saiu.linha, { transferencia_nova: { conta_id: daBia } })).rejects.toMatchObject({ status: 400 });
    await expect(registrarDecisao(mockDb, ana, saiu.linha, { transferencia_nova: { conta_id: corrente } })).rejects.toMatchObject({ status: 400 });
    await expect(registrarDecisao(mockDb, bia, saiu.linha, { transferencia_nova: { conta_id: outra } })).rejects.toMatchObject({ status: 404 });

    await registrarDecisao(mockDb, ana, saiu.linha, { transferencia_nova: { conta_id: outra } });
    const id = (await um('SELECT transferencia_id AS id FROM movimentos_bancarios WHERE id = $1', [saiu.linha])).id;
    const outroValor = await importar(outra, '400.00');
    await expect(registrarDecisao(mockDb, ana, outroValor.linha, { transferencia_id: id })).rejects.toMatchObject({ status: 400 });
    const outroLado = await importar(outra, '-500.00', '20260906');
    await expect(registrarDecisao(mockDb, ana, outroLado.linha, { transferencia_id: id })).rejects.toMatchObject({ status: 404 });
  });

  it('com acesso às duas contas, para outra pessoa é um repasse concluído num passo', async () => {
    await mockDb.query('INSERT INTO cartao_conta_gestores (cartao_conta_id, pessoa_id, concedido_por_id) VALUES ($1, $2, $3)', [daBia, ana, bia]);
    const saiu = await importar(corrente, '-500.00');
    const antes = await revisar(saiu.loteId);
    expect(antes.contas_para_transferencia.map((c) => [c.id, c.repasse])).toEqual([[cofrinho, false], [outra, false], [daBia, true]]);

    await registrarDecisao(mockDb, ana, saiu.linha, { transferencia_nova: { conta_id: daBia } });
    expect((await revisar(saiu.loteId)).movimentos[0].decisao).toMatchObject({
      tipo: 'transferencia', registro: { repasse: true, sentido: 'para', outra_conta_nome: 'Da Bia' },
    });
    expect((await conferir(daBia)).saldo_tenencia).toBe(1500);
    expect((await conferir(daBia)).lancamentos_sem_linha.itens).toMatchObject([{ descricao: 'Repasse recebido' }]);
    expect((await eventos(corrente))[0]).toMatchObject({ tipo: 'repasse', valor: -500 });
    expect((await eventos(corrente))[0].descricao).toMatch(/^Repasse para Bia/);

    // a outra titular, que não acessa a conta de origem, liga a própria linha e pode desfazer
    const r = await importarExtrato(mockDb, { pessoaId: bia, cartaoContaId: daBia, lido: lerExtrato(ofx('7777001', '500.00', '20260906')) });
    const loteDaBia = (r as any).importacao.id as number;
    const linha = (await revisar(loteDaBia, true, bia)).movimentos[0];
    expect(linha.transferencias_registradas[0]).toMatchObject({ repasse: true, outra_conta_nome: null });
    expect(linha.transferencias_registradas[0].outra_titular_nome).toMatch(/^Ana/);
    await registrarDecisao(mockDb, bia, linha.id, { transferencia_id: linha.transferencias_registradas[0].id });
    await desfazerDecisao(mockDb, bia, linha.id);
    expect((await conferir(corrente)).saldo_tenencia).toBe(1000);
  });

  it('para a aplicação conclui na hora; a descrição repetida propõe a mesma conta', async () => {
    const primeira = await importar(corrente, '-200.00', '20260905', 'APLICACAO COFRINHO');
    await registrarDecisao(mockDb, ana, primeira.linha, { transferencia_nova: { conta_id: cofrinho } });
    expect((await revisar(primeira.loteId)).movimentos[0].decisao).toMatchObject({ registro: { falta_outro_lado: false } });
    expect((await conferir(cofrinho)).saldo_tenencia).toBe(1200);

    const segunda = await importar(corrente, '-300.00', '20260920', 'APLICACAO COFRINHO');
    expect((await revisar(segunda.loteId)).movimentos[0].sugestoes[0]).toEqual({ origem: 'memoria', decisao: 'transferencia', conta_id: cofrinho });
  });

  it('linha marcada antes como "transferência" pode ganhar a outra conta', async () => {
    const saiu = await importar(corrente, '-500.00');
    await registrarDecisao(mockDb, ana, saiu.linha, { motivo: 'transferencia' });
    const nova = await importar(corrente, '-80.00', '20260920');
    expect((await revisar(nova.loteId)).movimentos[0].sugestoes.slice(0, 2)).toMatchObject([
      { decisao: 'transferencia', conta_id: null },
      { decisao: 'sem_lancamento', motivo: 'transferencia' },
    ]);
    await registrarDecisao(mockDb, ana, saiu.linha, { transferencia_nova: { conta_id: outra } });
    expect((await conferir(corrente)).saldo_tenencia).toBe(500);
  });

  it('app sem a transferência não recebe a proposta e vê a linha como "não é gasto"', async () => {
    const saiu = await importar(corrente, '-500.00');
    await registrarDecisao(mockDb, ana, saiu.linha, { transferencia_nova: { conta_id: outra } });
    const entrou = await importar(outra, '500.00');
    const antigo = await revisar(entrou.loteId, false);
    expect(antigo.contas_para_transferencia).toEqual([]);
    expect(antigo.movimentos[0].sugestoes.map((s) => s.decisao)).not.toContain('transferencia');
    expect((await revisar(saiu.loteId, false)).movimentos[0].decisao).toMatchObject({
      tipo: 'sem_lancamento', motivo: 'transferencia', nota: 'Transferência para Outro banco',
    });
  });
});
