// Conferência com o saldo do banco, contra um Postgres de verdade (o DEV
// local). Roda só com TESTE_DB_URL, sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest conferenciaSaldo

import { Client } from 'pg';
import { conferirSaldo, corrigirSaldoBase, desfazerCorrecao, saldosGuardados, trechosSemCobertura } from './conferenciaSaldo';
import { lerExtrato } from './extrato';
import { importarExtrato } from './extrato/importar';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

type Transacao = { data: string; valor: string; memo: string; fitid?: string };

// OFX do Itaú: as linhas de saldo vêm misturadas com os movimentos
const ofxItau = (transacoes: Transacao[]) =>
  Buffer.from(
    `OFXHEADER:100\n<OFX><BANKACCTFROM><BANKID>0341<ACCTID>99990001234</BANKACCTFROM><BANKTRANLIST>\n<DTSTART>20260901\n<DTEND>20260910\n` +
      transacoes
        .map((t, i) => `<STMTTRN>\n<TRNTYPE>DEBIT\n<DTPOSTED>${t.data}100000\n<TRNAMT>${t.valor}\n<FITID>${t.fitid ?? `f${i}`}\n<MEMO>${t.memo}\n</STMTTRN>\n`)
        .join('') +
      `</BANKTRANLIST><LEDGERBAL><BALAMT>7777.77<DTASOF>20261130</LEDGERBAL></OFX>`,
    'utf-8'
  );

describe('trechosSemCobertura', () => {
  it('aponta o que falta antes, no meio e depois', () => {
    expect(
      trechosSemCobertura([{ inicio: '2026-09-10', fim: '2026-09-15' }, { inicio: '2026-09-03', fim: '2026-09-05' }], '2026-09-01', '2026-09-20')
    ).toEqual([
      { de: '2026-09-01', ate: '2026-09-02' },
      { de: '2026-09-06', ate: '2026-09-09' },
      { de: '2026-09-16', ate: '2026-09-20' },
    ]);
  });

  it('períodos sobrepostos que cobrem tudo não deixam trecho', () => {
    expect(
      trechosSemCobertura([{ inicio: '2026-09-01', fim: '2026-09-12' }, { inicio: '2026-09-08', fim: '2026-09-30' }], '2026-09-02', '2026-09-20')
    ).toEqual([]);
  });
});

descrever('conferência de saldo (banco real)', () => {
  const db = new Client({ connectionString: URL });
  let ana: number;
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
    contaId = (await um(
      `INSERT INTO cartoes_contas (nome, tipo, titular_id, saldo_base, saldo_base_data) VALUES ('Conta', 'debito', $1, 1000, '2026-08-31') RETURNING id`,
      [ana]
    )).id;
    casaId = (await um('INSERT INTO casas (nome) VALUES ($1) RETURNING id', [`Casa ${sufixo}`])).id;
    await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin')`, [casaId, ana]);
    categoriaId = (await um('INSERT INTO categorias (nome) VALUES ($1) RETURNING id', [`Compras ${sufixo}`])).id;
  });

  afterEach(() => db.query('ROLLBACK'));

  const debito = async (valor: number, data: string, descricao = 'Padaria') => {
    const { id } = await um(
      `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, cartao_conta_id, descricao)
       VALUES ($1, $2, $2, $3, $4, 'SET-26', 1, $5, $6) RETURNING id`,
      [casaId, ana, categoriaId, data, contaId, descricao]
    );
    await db.query('INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, $2, $3)', [id, valor, data]);
    return id as number;
  };
  const importar = (transacoes: Transacao[]) =>
    importarExtrato(db, { pessoaId: ana, cartaoContaId: contaId, lido: lerExtrato(ofxItau(transacoes)) });
  const linha = async (memo: string) => (await um('SELECT id FROM movimentos_bancarios WHERE cartao_conta_id = $1 AND descricao LIKE $2', [contaId, `%${memo}%`])).id as number;
  const conferir = async (data: string, saldo: number) => (await conferirSaldo(db, contaId, { data, centavos: Math.round(saldo * 100) }, '2026-12-04'))!;

  it('guarda o saldo por dia do arquivo, sem usar o LEDGERBAL do Itaú', async () => {
    await importar([
      { data: '20260831', valor: '1000.00', memo: 'SALDO ANTERIOR' },
      { data: '20260902', valor: '-40.00', memo: 'PADARIA' },
      { data: '20260902', valor: '960.00', memo: 'SALDO TOTAL DISPONIVEL DI' },
    ]);
    expect(await saldosGuardados(db, contaId)).toEqual([
      { data: '2026-08-31', centavos: 100000 },
      { data: '2026-09-02', centavos: 96000 },
    ]);
  });

  it('sem diferença quando tudo está lançado', async () => {
    const compra = await debito(40, '2026-09-02');
    await importar([{ data: '20260902', valor: '-40.00', memo: 'PADARIA' }]);
    await db.query('INSERT INTO movimento_compras (movimento_id, compra_id, ordem) VALUES ($1, $2, 1)', [await linha('PADARIA'), compra]);
    const c = await conferir('2026-09-10', 960);
    expect(c).toMatchObject({ situacao: 'ok', saldo_tenencia: 960, diferenca: 0, sem_explicacao: 0, sem_extrato: [] });
    expect(c.datas_ou_valores.itens).toEqual([]);
  });

  it('uma linha explicada por duas despesas não deixa sobra (P6)', async () => {
    const a = await debito(25, '2026-09-02', 'Fone');
    const b = await debito(15, '2026-09-02', 'Capa');
    await importar([{ data: '20260902', valor: '-40.00', memo: 'MERCADO LIVRE' }]);
    const l = await linha('MERCADO LIVRE');
    await db.query('INSERT INTO movimento_compras (movimento_id, compra_id, ordem) VALUES ($1, $2, 1), ($1, $3, 2)', [l, a, b]);
    const c = await conferir('2026-09-10', 960);
    expect(c).toMatchObject({ situacao: 'ok', diferenca: 0, sem_explicacao: 0 });
    expect(c.datas_ou_valores.itens).toEqual([]);
    expect(c.lancamentos_sem_linha.itens).toEqual([]);
  });

  it('separa a diferença em partes que somam exatamente ela', async () => {
    await debito(30, '2026-09-03', 'Feira sem linha');
    const outroValor = await debito(50, '2026-09-04', 'Mercado');
    await importar([
      { data: '20260902', valor: '200.00', memo: 'PIX RECEBIDO' },
      { data: '20260904', valor: '-52.00', memo: 'MERCADO' },
      { data: '20260905', valor: '-100.00', memo: 'TRANSF POUPANCA' },
      { data: '20260905', valor: '1043.00', memo: 'SALDO TOTAL DISPONIVEL DI' },
    ]);
    await db.query('INSERT INTO movimento_compras (movimento_id, compra_id, ordem) VALUES ($1, $2, 1)', [await linha('MERCADO'), outroValor]);
    await db.query(`UPDATE movimentos_bancarios SET motivo_sem_lancamento = 'transferencia' WHERE id = $1`, [await linha('TRANSF')]);

    const c = await conferir('2026-09-05', 1043);
    // Tenência: 1000 - 30 - 50 = 920; banco: 1043
    expect(c).toMatchObject({ saldo_tenencia: 920, diferenca: 123 });
    expect(c.linhas_sem_efeito.total).toBe(100);
    expect(c.linhas_sem_efeito.itens.map((i) => i.situacao)).toEqual(['pendente', 'transferencia']);
    expect(c.lancamentos_sem_linha).toMatchObject({ total: 30, itens: [expect.objectContaining({ tipo: 'compra', valor: -30 })] });
    expect(c.datas_ou_valores).toMatchObject({ total: -2, itens: [expect.objectContaining({ tipo: 'linha', valor: -2 })] });
    // 123 = 100 + 30 - 2 - 5
    expect(c.sem_explicacao).toBe(-5);
    expect(c.dias).toEqual([{ data: '2026-09-05', banco: 1043, tenencia: 920, diferenca: 123 }]);
    expect(c.primeiro_dia_diferente).toBe('2026-09-05');
    expect(c.dias_sao_pista).toBe(true);
  });

  it('compara a fatura paga no extrato com a contada no vencimento', async () => {
    const cartao = (await um(
      `INSERT INTO cartoes_contas (nome, tipo, titular_id, dia_fechamento, dia_vencimento, conta_debito_id) VALUES ('Cartão', 'credito', $1, 1, 8, $2) RETURNING id`,
      [ana, contaId]
    )).id;
    const { id } = await um(
      `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, cartao_conta_id, descricao)
       VALUES ($1, $2, $2, $3, '2026-08-20', 'AGO-26', 1, $4, 'Loja') RETURNING id`,
      [casaId, ana, categoriaId, cartao]
    );
    const fatura = (await um(
      `INSERT INTO faturas (cartao_conta_id, mes_referencia, data_fechamento, data_vencimento) VALUES ($1, 'SET-26', '2026-09-01', '2026-09-08') RETURNING id`,
      [cartao]
    )).id;
    await db.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, fatura_id) VALUES ($1, 1, 300, $2)`, [id, fatura]);
    await importar([{ data: '20260908', valor: '-310.00', memo: 'FATURA PAGA CARTAO' }]);

    const c = await conferir('2026-09-10', 690);
    expect(c.faturas.contadas).toEqual([expect.objectContaining({ tipo: 'fatura', valor: -300 })]);
    expect(c.faturas.pagas).toEqual([expect.objectContaining({ valor: -310 })]);
    expect(c.faturas.total).toBe(-10);
    expect(c).toMatchObject({ diferenca: -10, sem_explicacao: 0 });
    expect(c.linhas_sem_efeito.itens).toEqual([]);
  });

  it('data diferente na virada do saldo-base aparece como desencontro', async () => {
    const compra = await debito(40, '2026-08-31');
    await importar([{ data: '20260902', valor: '-40.00', memo: 'PADARIA' }]);
    await db.query('INSERT INTO movimento_compras (movimento_id, compra_id, ordem) VALUES ($1, $2, 1)', [await linha('PADARIA'), compra]);
    const c = await conferir('2026-09-10', 960);
    expect(c).toMatchObject({ diferenca: -40, sem_explicacao: 0 });
    expect(c.datas_ou_valores.total).toBe(-40);
  });

  const partida = () => um('SELECT saldo_base, saldo_base_data::text AS data FROM cartoes_contas WHERE id = $1', [contaId]);
  const comInicio = async () =>
    (await conferirSaldo(db, contaId, { data: '2026-09-05', centavos: 104800 }, '2026-12-04', { data: '2026-09-01', centavos: 100000 }))!;

  it('oferece começar no início do extrato ou acertar no dia, com o resultado de cada um', async () => {
    await db.query(`UPDATE cartoes_contas SET saldo_base = 100, saldo_base_data = '2026-08-01' WHERE id = $1`, [contaId]);
    await debito(52, '2026-09-02');
    const c = await comInicio();
    expect(c.no_inicio).toEqual({ data: '2026-09-01', banco: 1000, tenencia: 100, diferenca: 900 });
    expect(c.opcoes_de_acerto).toEqual([
      // começando no extrato, o que falta dentro dele continua aparecendo
      { opcao: 'inicio_extrato', data: '2026-09-01', saldo: 1000, diferenca_depois: 100 },
      { opcao: 'dia_conferido', data: '2026-09-05', saldo: 1048, diferenca_depois: 0 },
    ]);
  });

  it('corrige o saldo de partida guardando o anterior, e desfaz', async () => {
    await debito(52, '2026-09-02');
    await corrigirSaldoBase(db, ana, contaId, { opcao: 'dia_conferido', data: '2026-09-05', centavos: 104800 });
    expect(await partida()).toEqual({ saldo_base: expect.anything(), data: '2026-09-05' });
    const registro = await um('SELECT * FROM ajustes_saldo_base WHERE cartao_conta_id = $1', [contaId]);
    expect(Number(registro.saldo_anterior)).toBe(1000);
    expect(Number(registro.saldo_calculado)).toBe(948);
    expect(registro.feito_por_id).toBe(ana);

    const c = await conferir('2026-09-05', 1048);
    expect(c).toMatchObject({ diferenca: 0, opcoes_de_acerto: [], ultimo_ajuste: { saldo_anterior: 1000, data_anterior: '2026-08-31', pode_desfazer: true } });

    await desfazerCorrecao(db, ana, contaId, c.ultimo_ajuste!.id);
    expect(Number((await partida()).saldo_base)).toBe(1000);
    expect((await partida()).data).toBe('2026-08-31');
    expect((await conferir('2026-09-05', 1048)).ultimo_ajuste).toBeNull();
  });

  it('conta sem saldo de partida ganha o primeiro, e desfazer volta a ficar sem', async () => {
    await db.query('UPDATE cartoes_contas SET saldo_base = NULL, saldo_base_data = NULL WHERE id = $1', [contaId]);
    expect((await comInicio()).opcoes_de_acerto.map((o) => o.opcao)).toEqual(['inicio_extrato', 'dia_conferido']);
    await corrigirSaldoBase(db, ana, contaId, { opcao: 'inicio_extrato', data: '2026-09-01', centavos: 100000 });
    const { ultimo_ajuste } = await comInicio();
    await desfazerCorrecao(db, ana, contaId, ultimo_ajuste!.id);
    expect(await partida()).toEqual({ saldo_base: null, data: null });
  });

  it('não desfaz se o saldo de partida mudou depois por outro caminho', async () => {
    await corrigirSaldoBase(db, ana, contaId, { opcao: 'dia_conferido', data: '2026-09-05', centavos: 104800 });
    const { ultimo_ajuste } = await conferir('2026-09-05', 1048);
    await db.query('UPDATE cartoes_contas SET saldo_base = 5 WHERE id = $1', [contaId]);
    await expect(desfazerCorrecao(db, ana, contaId, ultimo_ajuste!.id)).rejects.toMatchObject({ status: 409 });
  });

  it('avisa o que não dá para comparar e o trecho sem extrato', async () => {
    expect((await conferir('2026-08-30', 1000)).situacao).toBe('antes_do_saldo_base');
    expect((await conferir('2026-09-20', 1000)).sem_extrato).toEqual([{ de: '2026-09-01', ate: '2026-09-20' }]);
    await db.query('UPDATE cartoes_contas SET saldo_base = NULL, saldo_base_data = NULL WHERE id = $1', [contaId]);
    expect(await conferir('2026-09-10', 1000)).toMatchObject({ situacao: 'sem_saldo_base', diferenca: null });
  });
});
