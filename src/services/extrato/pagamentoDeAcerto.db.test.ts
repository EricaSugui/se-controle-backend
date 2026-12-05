// Pagamento de acerto ligado à linha do extrato, contra um Postgres de verdade
// (o DEV local), sempre em ROLLBACK. O acerto e a projeção usam o pool; aqui o
// pool é o mesmo cliente.
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest pagamentoDeAcerto.db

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

import { calcularAcerto } from '../acertoContas';
import { conferirSaldo } from '../conferenciaSaldo';
import { calcularSaldoProjetado } from '../saldoProjetado';
import { lerExtrato } from '.';
import { importarExtrato } from './importar';
import { desfazerDecisao, listarMovimentos, registrarDecisao } from './revisao';

// Pix de 50 da Bia para a Ana, como cada banco mostra
const ofx = (conta: string, valor: string) =>
  Buffer.from(
    `OFXHEADER:100\n<OFX><BANKACCTFROM><BANKID>0341<ACCTID>${conta}</BANKACCTFROM><BANKTRANLIST>\n<DTSTART>20260901\n<DTEND>20260910\n` +
      `<STMTTRN>\n<TRNTYPE>DEBIT\n<DTPOSTED>20260905100000\n<TRNAMT>${valor}\n<FITID>${conta}-1\n<MEMO>PIX ACERTO\n</STMTTRN>\n</BANKTRANLIST></OFX>`,
    'utf-8'
  );

descrever('pagamento de acerto no extrato (banco real)', () => {
  let ana: number;
  let bia: number;
  let fora: number;
  let casaId: number;
  let contaAna: number;
  let contaBia: number;

  const um = async (sql: string, params: unknown[]) => (await mockDb.query(sql, params as any[])).rows[0];

  beforeAll(() => mockDb.connect());
  afterAll(() => mockDb.end());
  beforeEach(async () => {
    await mockDb.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    ana = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Ana ${sufixo}`])).id;
    bia = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Bia ${sufixo}`])).id;
    fora = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Caio ${sufixo}`])).id;
    const conta = async (titular: number) => (await um(
      `INSERT INTO cartoes_contas (nome, tipo, titular_id, saldo_base, saldo_base_data) VALUES ('Conta', 'debito', $1, 1000, '2026-08-31') RETURNING id`,
      [titular]
    )).id as number;
    contaAna = await conta(ana);
    contaBia = await conta(bia);
    casaId = (await um('INSERT INTO casas (nome) VALUES ($1) RETURNING id', [`Casa ${sufixo}`])).id;
    await mockDb.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($1, $3, 'membro')`, [casaId, ana, bia]);
  });
  afterEach(() => mockDb.query('ROLLBACK'));

  const importar = async (pessoaId: number, cartaoContaId: number, valor: string) => {
    const r = await importarExtrato(mockDb, { pessoaId, cartaoContaId, lido: lerExtrato(ofx(`999900${cartaoContaId}`, valor)) });
    const loteId = (r as any).importacao.id as number;
    const linha = (await um('SELECT movimento_id FROM importacao_movimentos WHERE importacao_id = $1', [loteId])).movimento_id as number;
    return { loteId, linha };
  };
  const revisar = async (pessoaId: number, loteId: number, comPagamentoDeAcerto = true) =>
    (await listarMovimentos(mockDb, pessoaId, loteId, 'todos', { comPagamentoDeAcerto }))!;
  const pagamentos = async () => (await mockDb.query('SELECT * FROM acerto_pagamentos WHERE casa_id = $1 ORDER BY id', [casaId])).rows;
  const saldoDe = async (pessoaId: number) => (await calcularAcerto(casaId))!.saldos.find((s) => s.pessoa_id === pessoaId)!.saldo;
  const tenencia = async (contaId: number) =>
    (await conferirSaldo(mockDb, contaId, { data: '2026-09-10', centavos: 100000 }, '2026-12-04'))!;

  it('cria o pagamento pela linha; quem recebe liga a própria linha ao mesmo, sem duplicar', async () => {
    const daBia = await importar(bia, contaBia, '-50.00');
    expect((await revisar(bia, daBia.loteId)).casas_para_acerto).toMatchObject([{ casa_id: casaId, pessoas: [{ id: ana }] }]);
    await registrarDecisao(mockDb, bia, daBia.linha, { acerto_novo: { casa_id: casaId, pessoa_id: ana } });

    const [pago] = await pagamentos();
    expect(pago).toMatchObject({ de_pessoa_id: bia, para_pessoa_id: ana, valor: 50, lancado_por_id: bia });
    expect(await saldoDe(bia)).toBe(50);
    expect((await revisar(bia, daBia.loteId)).movimentos[0]).toMatchObject({ status: 'resolvido', decisao: { tipo: 'acerto', pagamento_id: pago.id } });

    const daAna = await importar(ana, contaAna, '50.00');
    const linhaDaAna = (await revisar(ana, daAna.loteId)).movimentos[0];
    expect(linhaDaAna.sugestoes[0]).toEqual({ origem: 'candidato', decisao: 'acerto', pagamento_id: pago.id });
    await registrarDecisao(mockDb, ana, daAna.linha, { acerto_pagamento_id: pago.id });
    expect(await pagamentos()).toHaveLength(1);

    // cada conta anda pelo próprio lado, e a conferência fecha
    expect((await tenencia(contaBia)).saldo_tenencia).toBe(950);
    expect((await tenencia(contaAna)).saldo_tenencia).toBe(1050);
    expect((await tenencia(contaAna)).linhas_sem_efeito.itens).toEqual([]);
    expect((await tenencia(contaAna)).datas_ou_valores.itens).toEqual([]);
    const projetado = await calcularSaldoProjetado(ana, { ate: '2026-09-30' });
    expect(projetado.contas.find((c) => c.conta.id === contaAna)!.eventos).toMatchObject([{ tipo: 'pagamento_acerto', valor: 50 }]);
  });

  it('desfazer solta a linha e mantém o pagamento; excluir o pagamento devolve a linha', async () => {
    const { loteId, linha } = await importar(bia, contaBia, '-50.00');
    await registrarDecisao(mockDb, bia, linha, { acerto_novo: { casa_id: casaId, pessoa_id: ana } });
    await expect(registrarDecisao(mockDb, bia, linha, { acerto_novo: { casa_id: casaId, pessoa_id: ana } })).rejects.toMatchObject({ status: 409 });
    expect(await pagamentos()).toHaveLength(1);

    await desfazerDecisao(mockDb, bia, linha);
    expect((await revisar(bia, loteId)).movimentos[0].status).toBe('pendente');
    const [pago] = await pagamentos();
    await registrarDecisao(mockDb, bia, linha, { acerto_pagamento_id: pago.id });

    await mockDb.query('DELETE FROM acerto_pagamentos WHERE id = $1', [pago.id]);
    expect((await revisar(bia, loteId)).movimentos[0].status).toBe('pendente');
    expect((await tenencia(contaBia)).saldo_tenencia).toBe(1000);
  });

  it('só liga o lado certo e só com gente da casa', async () => {
    const { linha } = await importar(bia, contaBia, '-50.00');
    const invertido = (await um(
      `INSERT INTO acerto_pagamentos (casa_id, de_pessoa_id, para_pessoa_id, valor, data, lancado_por_id) VALUES ($1, $2, $3, 50, '2026-09-05', $2) RETURNING id`,
      [casaId, ana, bia]
    )).id;
    await expect(registrarDecisao(mockDb, bia, linha, { acerto_pagamento_id: invertido })).rejects.toMatchObject({ status: 400 });
    await expect(registrarDecisao(mockDb, bia, linha, { acerto_novo: { casa_id: casaId, pessoa_id: fora } })).rejects.toMatchObject({ status: 400 });
    await expect(registrarDecisao(mockDb, bia, linha, { acerto_novo: { casa_id: casaId, pessoa_id: bia } })).rejects.toMatchObject({ status: 400 });
    await expect(registrarDecisao(mockDb, ana, linha, { acerto_pagamento_id: invertido })).rejects.toMatchObject({ status: 404 });
  });

  it('app sem a ligação não recebe sugestão e vê a linha como "não é gasto"', async () => {
    const { loteId, linha } = await importar(bia, contaBia, '-50.00');
    await mockDb.query(`INSERT INTO acerto_pagamentos (casa_id, de_pessoa_id, para_pessoa_id, valor, data, lancado_por_id) VALUES ($1, $2, $3, 50, '2026-09-03', $2)`, [casaId, bia, ana]);
    const antigo = await revisar(bia, loteId, false);
    expect(antigo.movimentos[0].sugestoes.map((s) => s.decisao)).not.toContain('acerto');
    expect(antigo.casas_para_acerto).toEqual([]);
    expect((await revisar(bia, loteId)).movimentos[0].pagamentos_de_acerto).toHaveLength(1);

    await registrarDecisao(mockDb, bia, linha, { acerto_pagamento_id: (await pagamentos())[0].id });
    expect((await revisar(bia, loteId, false)).movimentos[0].decisao).toMatchObject({ tipo: 'sem_lancamento', motivo: 'transferencia' });
  });
});
