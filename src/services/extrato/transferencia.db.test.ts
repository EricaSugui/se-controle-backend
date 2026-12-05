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
import { contasConhecidas } from './paresDeTransferencia';
import { desfazerDecisao, listarMovimentos, opcoesDeTransferencia, registrarDecisao, soltarDaTransferencia } from './revisao';
import { historicoDaTransferencia } from './transferencia';
import { confirmarRepasse, contestarRepasse, listarRepasses } from './repasse';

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

  const nubank = (linhas: string[]) => lerExtrato(Buffer.from(['Data,Valor,Identificador,Descrição', ...linhas].join('\n'), 'utf-8'));

  it('acha o par entre extratos já importados e confirma os dois lados de uma vez', async () => {
    const saiu = await importar(corrente, '-500.00', '20260905', 'PIX ENTRE CONTAS');
    const entrou = await importar(outra, '500.00', '20260907');
    // sem pista nenhuma, coincidir o valor não basta
    expect((await revisar(saiu.loteId)).movimentos[0].pares_de_transferencia).toEqual([]);

    await registrarDecisao(mockDb, ana, entrou.linha, { motivo: 'transferencia' });
    const linha = (await revisar(saiu.loteId)).movimentos[0];
    expect(linha.pares_de_transferencia).toMatchObject([{ movimento_id: entrou.linha, conta_id: outra, valor: 500, dias_de_diferenca: 2, unico: true, repasse: false }]);
    expect(linha.sugestoes[0]).toEqual({ origem: 'candidato', decisao: 'transferencia', par_movimento_id: entrou.linha });

    await registrarDecisao(mockDb, ana, saiu.linha, { transferencia_par: { movimento_id: entrou.linha } });
    expect((await um('SELECT count(DISTINCT transferencia_id)::int AS t, count(*)::int AS n FROM movimentos_bancarios WHERE id = ANY($1::int[])', [[saiu.linha, entrou.linha]]))).toEqual({ t: 1, n: 2 });
    expect([(await conferir(corrente)).saldo_tenencia, (await conferir(outra)).saldo_tenencia]).toEqual([500, 1500]);

    // desfeito, o mesmo par não é proposto de novo
    await desfazerDecisao(mockDb, ana, saiu.linha);
    await registrarDecisao(mockDb, ana, entrou.linha, { motivo: 'transferencia' });
    expect((await revisar(saiu.loteId)).movimentos[0].pares_de_transferencia).toEqual([]);
    await expect(registrarDecisao(mockDb, ana, saiu.linha, { transferencia_par: { movimento_id: entrou.linha } })).rejects.toMatchObject({ status: 409 });
  });

  it('com mais de uma linha possível, mostra todas e nenhuma é a proposta', async () => {
    const saiu = await importar(corrente, '-500.00');
    const a = await importar(outra, '500.00', '20260906');
    const b = await importar(cofrinho, '500.00', '20260907');
    await registrarDecisao(mockDb, ana, saiu.linha, { motivo: 'transferencia' });
    const linha = (await revisar(saiu.loteId)).movimentos[0];
    expect(linha.pares_de_transferencia.map((p) => [p.movimento_id, p.unico])).toEqual([[a.linha, false], [b.linha, false]]);
    expect((await revisar(a.loteId)).movimentos[0].sugestoes.map((s) => s.decisao === 'transferencia' && 'par_movimento_id' in s)).not.toContain(true);
    await registrarDecisao(mockDb, ana, saiu.linha, { transferencia_par: { movimento_id: b.linha } });
    expect((await revisar(a.loteId)).movimentos[0].pares_de_transferencia).toEqual([]);
  });

  it('o nome de quem é titular da outra conta é pista, inclusive no repasse', async () => {
    await mockDb.query('INSERT INTO cartao_conta_gestores (cartao_conta_id, pessoa_id, concedido_por_id) VALUES ($1, $2, $3)', [daBia, ana, bia]);
    await mockDb.query(`UPDATE pessoas SET nome = 'Bia Souza Teste' WHERE id = $1`, [bia]);
    const saiu = await importarExtrato(mockDb, { pessoaId: ana, cartaoContaId: corrente, lido: nubank(['05/09/2026,-70.00,n-1,Transferência enviada pelo Pix - Bia Souza Teste - •••.000.000-•• - BANCO (0341) Agência: 1 Conta: 5555-1']) });
    await importar(daBia, '70.00');
    const linha = (await revisar((saiu as any).importacao.id)).movimentos[0];
    expect(linha.pares_de_transferencia).toMatchObject([{ conta_id: daBia, repasse: true, unico: true }]);
  });

  it('guarda o banco e a conta do outro lado só quando a conta é de quem importa, e sugere por eles', async () => {
    await mockDb.query(`UPDATE pessoas SET nome = 'Ana Lima Teste' WHERE id = $1`, [ana]);
    // a conta "Outro banco" já foi importada: banco 0341, final 8${outra}
    await importar(outra, '1.00', '20260901');
    const final = `888800${outra}`.slice(-4);
    const r = await importarExtrato(mockDb, { pessoaId: ana, cartaoContaId: corrente, lido: nubank([
      `05/09/2026,-40.00,n-1,Transferência enviada pelo Pix - Apelido - •••.000.000-•• - BANCO (0341) Agência: 1 Conta: 99${final.slice(0, 3)}-${final.slice(3)}`,
      '06/09/2026,-41.00,n-2,Transferência enviada pelo Pix - Ana Lima Teste - •••.000.000-•• - BANCO (0208) Agência: 1 Conta: 1234-5',
      '07/09/2026,-42.00,n-3,Transferência enviada pelo Pix - Fulano de Tal - •••.000.000-•• - BANCO (0208) Agência: 1 Conta: 7777-7',
    ]) });
    const { rows } = await mockDb.query(
      `SELECT m.outro_banco, m.outra_conta_final FROM importacao_movimentos im JOIN movimentos_bancarios m ON m.id = im.movimento_id
        WHERE im.importacao_id = $1 ORDER BY m.data_lancamento`, [(r as any).importacao.id]);
    expect(rows).toEqual([
      { outro_banco: '0341', outra_conta_final: final },
      { outro_banco: '0208', outra_conta_final: '2345' },
      { outro_banco: null, outra_conta_final: null },
    ]);
    const revisao = await revisar((r as any).importacao.id);
    const primeira = revisao.movimentos.find((m) => m.valor === -40)!;
    expect(primeira.sugestoes[0]).toEqual({ origem: 'transferencia', decisao: 'transferencia', conta_id: outra });
  });

  it('entre duas contas do mesmo banco (Nubank), acha o par pelo nome, mesmo só com CSV', async () => {
    await mockDb.query(`UPDATE pessoas SET nome = 'Ana Lima Teste' WHERE id = $1`, [ana]);
    const pix = (tipo: string, valor: string, id: string, conta: string) =>
      nubank([`05/09/2026,${valor},${id},${tipo} - Ana Lima Teste - •••.000.000-•• - NU PAGAMENTOS - IP (0260) Agência: 1 Conta: ${conta}`]);
    const lote = async (contaId: number, lido: ReturnType<typeof nubank>) =>
      (await importarExtrato(mockDb, { pessoaId: ana, cartaoContaId: contaId, lido }) as any).importacao.id as number;
    const saiu = await lote(corrente, pix('Transferência enviada pelo Pix', '-60.00', 'nu-a', '2222-2'));
    const entrou = await lote(outra, pix('Transferência recebida pelo Pix', '60.00', 'nu-b', '1111-1'));
    expect((await revisar(saiu)).movimentos[0].pares_de_transferencia).toMatchObject([{ conta_id: outra, unico: true, repasse: false }]);
    expect((await revisar(entrou)).movimentos[0].pares_de_transferencia).toMatchObject([{ conta_id: corrente, unico: true }]);
  });

  it('aprende o número com a transferência confirmada, e esquece quando é desfeita', async () => {
    await mockDb.query(`UPDATE pessoas SET nome = 'Ana Lima Teste' WHERE id = $1`, [ana]);
    const pix = async (dia: string, id: string, favorecido: string, final: string, valor = '-33.00') => {
      const r = await importarExtrato(mockDb, { pessoaId: ana, cartaoContaId: corrente, lido: nubank([
        `${dia}/09/2026,${valor},${id},Transferência enviada pelo Pix - ${favorecido} - •••.000.000-•• - BANCO (0260) Agência: 1 Conta: ${final}`,
      ]) });
      const loteId = (r as any).importacao.id as number;
      return { loteId, movimento: (await revisar(loteId)).movimentos[0] };
    };
    const sugerida = async (loteId: number) => {
      const s = (await revisar(loteId)).movimentos[0].sugestoes[0];
      return s?.decisao === 'transferencia' && 'conta_id' in s ? s.conta_id : null;
    };

    // "Outro banco" nunca informou número (como o CSV do Nubank)
    const primeira = await pix('05', 'a-1', 'Ana Lima Teste', '1234-5');
    await registrarDecisao(mockDb, ana, primeira.movimento.id, { transferencia_nova: { conta_id: outra } });
    // agora o número é conhecido, mesmo com outro nome na linha
    const segunda = await pix('12', 'a-2', 'Apelido', '1234-5', '-34.00');
    expect(await sugerida(segunda.loteId)).toBe(outra);

    // o mesmo número ligado a duas contas: não sugere nenhuma
    const terceira = await pix('19', 'a-3', 'Ana Lima Teste', '1234-5', '-35.00');
    await registrarDecisao(mockDb, ana, terceira.movimento.id, { transferencia_nova: { conta_id: cofrinho } });
    expect(await sugerida(segunda.loteId)).not.toBe(outra);
    await desfazerDecisao(mockDb, ana, terceira.movimento.id);
    expect(await sugerida(segunda.loteId)).toBe(outra);

    // desfeita a que ensinou, esquece
    await desfazerDecisao(mockDb, ana, primeira.movimento.id);
    expect(await sugerida(segunda.loteId)).not.toBe(outra);
  });

  it('não aprende para conta cujo arquivo informou outro número, nem toma o de outra conta', async () => {
    await mockDb.query(`UPDATE pessoas SET nome = 'Ana Lima Teste' WHERE id = $1`, [ana]);
    await importar(outra, '1.00', '20260901');
    const r = await importarExtrato(mockDb, { pessoaId: ana, cartaoContaId: corrente, lido: nubank([
      '05/09/2026,-33.00,b-1,Transferência enviada pelo Pix - Ana Lima Teste - •••.000.000-•• - BANCO (0260) Agência: 1 Conta: 1234-5',
    ]) });
    const linha = (await revisar((r as any).importacao.id)).movimentos[0];
    await registrarDecisao(mockDb, ana, linha.id, { transferencia_nova: { conta_id: outra } });
    expect((await contasConhecidas(mockDb, [outra, cofrinho])).get(outra)).toEqual(new Set([`341|${`888800${outra}`.slice(-4)}`]));

    await desfazerDecisao(mockDb, ana, linha.id);
    await mockDb.query(`UPDATE movimentos_bancarios SET outro_banco = '0341', outra_conta_final = $2 WHERE id = $1`, [linha.id, `888800${outra}`.slice(-4)]);
    await registrarDecisao(mockDb, ana, linha.id, { transferencia_nova: { conta_id: cofrinho } });
    expect((await contasConhecidas(mockDb, [outra, cofrinho])).get(cofrinho)).toBeUndefined();
  });

  it('liga à mão valores e datas diferentes; cada conta usa o próprio valor', async () => {
    const saiu = await importar(corrente, '-500.00', '20260905');
    const entrou = await importar(outra, '490.00', '20260915');
    const longe = await importar(outra, '500.00', '20260928');
    const opcoes = await opcoesDeTransferencia(mockDb, ana, saiu.linha);
    expect(opcoes.linhas.map((l) => [l.movimento_id, l.valor, l.dias_de_diferenca])).toEqual([[entrou.linha, 490, 10]]);
    await expect(registrarDecisao(mockDb, ana, saiu.linha, { transferencia_manual: { movimento_id: longe.linha } })).rejects.toMatchObject({ status: 409 });

    await registrarDecisao(mockDb, ana, saiu.linha, { transferencia_manual: { movimento_id: entrou.linha } });
    expect([(await conferir(corrente)).saldo_tenencia, (await conferir(outra)).saldo_tenencia]).toEqual([500, 1490]);
    expect((await revisar(saiu.loteId)).movimentos[0].decisao).toMatchObject({ registro: { valor_outra_linha: 490, falta_outro_lado: false } });
  });

  it('liga à mão a uma transferência registrada com outro valor', async () => {
    const saiu = await importar(corrente, '-500.00');
    await registrarDecisao(mockDb, ana, saiu.linha, { transferencia_nova: { conta_id: outra } });
    const entrou = await importar(outra, '495.00');
    const { transferencias } = await opcoesDeTransferencia(mockDb, ana, entrou.linha);
    await registrarDecisao(mockDb, ana, entrou.linha, { transferencia_manual: { transferencia_id: transferencias[0].id } });
    expect([(await conferir(corrente)).saldo_tenencia, (await conferir(outra)).saldo_tenencia]).toEqual([500, 1495]);
  });

  it('solta uma linha sem desfazer, dá para ligar de novo, e o histórico conta tudo', async () => {
    const saiu = await importar(corrente, '-500.00');
    await registrarDecisao(mockDb, ana, saiu.linha, { transferencia_nova: { conta_id: outra } });
    await expect(soltarDaTransferencia(mockDb, ana, saiu.linha)).rejects.toMatchObject({ status: 409 });
    const entrou = await importar(outra, '490.00', '20260907');
    const [t] = (await opcoesDeTransferencia(mockDb, ana, entrou.linha)).transferencias;
    await registrarDecisao(mockDb, ana, entrou.linha, { transferencia_manual: { transferencia_id: t.id } });

    // solta a de origem: o lado dela passa a valer o da linha que ficou
    await soltarDaTransferencia(mockDb, ana, saiu.linha);
    expect((await revisar(saiu.loteId)).movimentos[0].status).toBe('pendente');
    expect([(await conferir(corrente)).saldo_tenencia, (await conferir(outra)).saldo_tenencia]).toEqual([510, 1490]);
    await registrarDecisao(mockDb, ana, saiu.linha, { transferencia_manual: { transferencia_id: t.id } });
    expect((await conferir(corrente)).saldo_tenencia).toBe(500);
    await desfazerDecisao(mockDb, ana, saiu.linha);

    const historico = await historicoDaTransferencia(mockDb, ana, t.id);
    expect(historico.map((e) => [e.tipo, e.conta_nome])).toEqual([
      ['criada', null], ['linha_ligada', 'Corrente'], ['linha_ligada', 'Outro banco'],
      ['linha_solta', 'Corrente'], ['linha_ligada', 'Corrente'], ['desfeita', null],
    ]);
    await expect(historicoDaTransferencia(mockDb, bia, t.id)).rejects.toMatchObject({ status: 404 });
  });

  describe('repasse escolhendo só a pessoa', () => {
    let casa: number;
    const acertos = async () =>
      (await mockDb.query('SELECT de_pessoa_id, para_pessoa_id, valor FROM acerto_pagamentos WHERE casa_id = $1', [casa])).rows;
    beforeEach(async () => {
      await mockDb.query('UPDATE pessoas SET supabase_user_id = gen_random_uuid() WHERE id = $1', [bia]);
      casa = (await um(`INSERT INTO casas (nome) VALUES ('Casa do repasse') RETURNING id`, [])).id;
      await mockDb.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($1, $3, 'membro')`, [casa, ana, bia]);
    });

    it('fica pendente: só o saldo de quem registrou muda; confirmar diz a conta e quita o acerto', async () => {
      const saiu = await importar(corrente, '-500.00');
      const antes = await revisar(saiu.loteId);
      expect(antes.pessoas_para_repasse).toMatchObject([{ id: bia, casas_para_quitar: [{ id: casa }] }]);
      await registrarDecisao(mockDb, ana, saiu.linha, { repasse_pessoa: { pessoa_id: bia, quita_casa_id: casa } });

      expect((await revisar(saiu.loteId)).movimentos[0].decisao).toMatchObject({
        tipo: 'transferencia', registro: { repasse: true, pendente_de_confirmacao: true, outra_conta_nome: null, quita_casa_nome: 'Casa do repasse' },
      });
      expect([(await conferir(corrente)).saldo_tenencia, (await conferir(daBia)).saldo_tenencia]).toEqual([500, 1000]);
      expect((await eventos(corrente))[0].descricao).toMatch(/^Repasse para Bia.*pendente/);
      expect(await acertos()).toEqual([]);

      const daOutra = await listarRepasses(mockDb, bia);
      expect(daOutra.para_responder).toMatchObject([{ de_id: ana, para_id: bia, valor: 500, quita_casa_nome: 'Casa do repasse', contas: [{ id: daBia }] }]);
      expect((await listarRepasses(mockDb, ana)).aguardando).toHaveLength(1);
      const id = daOutra.para_responder[0].id;
      await expect(confirmarRepasse(mockDb, ana, id, daBia)).rejects.toMatchObject({ status: 404 });
      await expect(confirmarRepasse(mockDb, bia, id, corrente)).rejects.toMatchObject({ status: 400 });

      await confirmarRepasse(mockDb, bia, id, daBia);
      expect((await conferir(daBia)).saldo_tenencia).toBe(1500);
      expect(await acertos()).toEqual([{ de_pessoa_id: ana, para_pessoa_id: bia, valor: 500 }]);
      expect((await listarRepasses(mockDb, bia)).para_responder).toEqual([]);

      // desfazer leva o pagamento do acerto junto
      await desfazerDecisao(mockDb, ana, saiu.linha);
      expect(await acertos()).toEqual([]);
      expect((await conferir(daBia)).saldo_tenencia).toBe(1000);
    });

    it('ligar a linha do próprio extrato confirma', async () => {
      const saiu = await importar(corrente, '-500.00');
      await registrarDecisao(mockDb, ana, saiu.linha, { repasse_pessoa: { pessoa_id: bia } });
      const r = await importarExtrato(mockDb, { pessoaId: bia, cartaoContaId: daBia, lido: lerExtrato(ofx('7777002', '500.00', '20260906')) });
      const linha = (await revisar((r as any).importacao.id, true, bia)).movimentos[0];
      expect(linha.transferencias_registradas).toMatchObject([{ repasse: true, outra_conta_nome: null }]);
      await registrarDecisao(mockDb, bia, linha.id, { transferencia_id: linha.transferencias_registradas[0].id });
      expect((await revisar(saiu.loteId)).movimentos[0].decisao).toMatchObject({ registro: { pendente_de_confirmacao: false, falta_outro_lado: false } });
      expect((await conferir(daBia)).saldo_tenencia).toBe(1500);
    });

    it('contestar não reverte nada; quem registrou vê e desfaz', async () => {
      const entrou = await importar(corrente, '300.00');
      await registrarDecisao(mockDb, ana, entrou.linha, { repasse_pessoa: { pessoa_id: bia } });
      const id = (await listarRepasses(mockDb, bia)).para_responder[0].id;
      await contestarRepasse(mockDb, bia, id, 'Não fui eu');
      expect((await listarRepasses(mockDb, ana)).aguardando).toMatchObject([{ contestado: true, contestacao: 'Não fui eu', esperando_envia: true }]);
      expect((await conferir(corrente)).saldo_tenencia).toBe(1300);
      await desfazerDecisao(mockDb, ana, entrou.linha);
      expect((await conferir(corrente)).saldo_tenencia).toBe(1000);
      expect((await historicoDaTransferencia(mockDb, bia, id)).length).toBe(4);
      expect((await historicoDaTransferencia(mockDb, ana, id)).map((e) => e.tipo)).toEqual(['criada', 'linha_ligada', 'contestada', 'desfeita']);
    });

    it('num passo, com as duas contas, quita na hora', async () => {
      await mockDb.query('INSERT INTO cartao_conta_gestores (cartao_conta_id, pessoa_id, concedido_por_id) VALUES ($1, $2, $3)', [daBia, ana, bia]);
      const saiu = await importar(corrente, '-200.00');
      await registrarDecisao(mockDb, ana, saiu.linha, { transferencia_nova: { conta_id: daBia, quita_casa_id: casa } });
      expect(await acertos()).toEqual([{ de_pessoa_id: ana, para_pessoa_id: bia, valor: 200 }]);
    });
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
