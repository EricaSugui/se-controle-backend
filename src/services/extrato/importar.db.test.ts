// Importação contra um Postgres de verdade (o DEV local), porque a
// identidade da linha depende de SQL. Roda só com TESTE_DB_URL definido:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest importar.db
//
// Tudo acontece dentro de BEGIN ... ROLLBACK: nada fica no banco.

import { Client } from 'pg';
import { lerExtrato } from './index';
import { importarExtrato } from './importar';
import { atribuirChaves } from './normalizar';
import type { ExtratoLido } from './tipos';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

const ofx = (transacoes: { data: string; valor: string; fitid: string; memo: string }[]) =>
  Buffer.from(
    `OFXHEADER:100\n<OFX><BANKACCTFROM><BANKID>0341<ACCTID>99990001234</BANKACCTFROM><BANKTRANLIST>\n` +
      transacoes
        .map((t) => `<STMTTRN>\n<TRNTYPE>DEBIT\n<DTPOSTED>${t.data}100000\n<TRNAMT>${t.valor}\n<FITID>${t.fitid}\n<MEMO>${t.memo}\n</STMTTRN>\n`)
        .join('') +
      `</BANKTRANLIST></OFX>`,
    'utf-8'
  );

const txt = (linhas: string[], conta = '0001234-5') =>
  Buffer.from(
    `CLIENTE;FULANA\nCONTA;${conta}\nPERÍODO;2026-08-01;2026-08-31\n\n[LANÇAMENTOS RECENTES]\n` +
      `DATA;AÇÃO;IMPACTO;DESCRIÇÃO;TIPO;VALOR ASSINADO;SALDO\n${linhas.join('\n')}\n`,
    'utf-8'
  );

const PADARIA = { data: '20260813', valor: '-42.50', fitid: 'f-padaria', memo: 'PIX QRS PADARIA SOL12 08' };
const AGUA = { data: '20260810', valor: '-88.10', fitid: 'f-agua', memo: 'INT  AGUA CIDADE 1234567' };
const SALARIO = { data: '20260820', valor: '3000.00', fitid: 'f-salario', memo: 'PAGTO SALARIO' };

descrever('importarExtrato (banco real)', () => {
  const db = new Client({ connectionString: URL });
  let pessoaId: number;
  let contaId: number;

  beforeAll(() => db.connect());
  afterAll(() => db.end());

  beforeEach(async () => {
    await db.query('BEGIN');
    const sufixo = `${Date.now()}-${Math.random()}`;
    pessoaId = (await db.query(`INSERT INTO pessoas (nome) VALUES ($1) RETURNING id`, [`Teste extrato ${sufixo}`])).rows[0].id;
    contaId = (
      await db.query(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Conta teste', 'debito', $1) RETURNING id`, [pessoaId])
    ).rows[0].id;
  });

  afterEach(() => db.query('ROLLBACK'));

  const importar = (bytes: Buffer) => importarExtrato(db, { pessoaId, cartaoContaId: contaId, lido: lerExtrato(bytes) });

  const movimentos = async () =>
    (
      await db.query(
        `SELECT *, valor::text AS valor, data_original::text AS data_original
           FROM movimentos_bancarios WHERE cartao_conta_id = $1 ORDER BY data_lancamento`,
        [contaId]
      )
    ).rows;

  it('primeira importação: tudo novo, pendente, com evidência', async () => {
    const { importacao, avisos } = await importar(ofx([PADARIA, AGUA]));
    expect(importacao).toMatchObject({ total_lidas: 2, total_novas: 2, total_ja_vistas: 0, nome_arquivo: null });
    expect(avisos).toEqual([]);
    const linhas = await movimentos();
    expect(linhas.map((l) => [l.valor, l.data_original])).toEqual([
      ['-88.10', null],
      ['-42.50', '2026-08-12'],
    ]);
    // o texto bruto da linha não é gravado (minimização)
    expect(linhas[0].linha_original).toBeNull();
  });

  // o que o leitor do PDF do Itaú entrega: favorecido por extenso, sem a descrição curta do OFX
  const pdfItau = (linhas: { data: string; centavos: number; nome: string }[]): ExtratoLido => ({
    formato: 'itau_pdf', periodo: null, conta: { banco: '0341', finalConta: '1234' }, totalSaldos: 0, ilegiveis: [],
    linhas: atribuirChaves(linhas.map((l) => ({
      dataLancamento: l.data, dataOriginal: null, valorCentavos: l.centavos, descricao: l.nome,
      acao: 'Pix enviado', contraparte: l.nome, tipoBanco: null, fitid: null, linhaOriginal: l.nome,
    }))),
  });
  const PIX = ofx([
    { data: '20260820', valor: '-35.00', fitid: 'f-maria', memo: 'PIX TRANSF MARIA S20/08' },
    { data: '20260820', valor: '-35.00', fitid: 'f-joao', memo: 'PIX TRANSF JOAO PE20/08' },
  ]);
  const PIX_PDF = pdfItau([
    { data: '2026-08-20', centavos: -3500, nome: 'JOAO PEREIRA' },
    { data: '2026-08-20', centavos: -3500, nome: 'MARIA SOUZA' },
    { data: '2026-08-20', centavos: -3500, nome: 'ANA LIMA' },
  ]);
  const importarPdf = () => importarExtrato(db, { pessoaId, cartaoContaId: contaId, lido: PIX_PDF });

  it('Itaú: OFX e depois o PDF do mesmo dia não duplica, nem ao reimportar o PDF', async () => {
    await importar(PIX);
    expect((await importarPdf()).importacao).toMatchObject({ total_novas: 1, total_ja_vistas: 2 });
    expect((await importarPdf()).importacao).toMatchObject({ total_novas: 0, total_ja_vistas: 3 });
    const porFitid = Object.fromEntries((await movimentos()).map((m) => [m.fitid, m.contraparte]));
    expect(porFitid['f-joao']).toBe('JOAO PEREIRA');
    expect(porFitid['f-maria']).toBe('MARIA SOUZA');
    expect(await movimentos()).toHaveLength(3);
  });

  it('Itaú: PDF e depois o OFX não duplica, e o OFX completa o identificador', async () => {
    await importarPdf();
    expect((await importar(PIX)).importacao).toMatchObject({ total_novas: 0, total_ja_vistas: 2 });
    expect((await importar(PIX)).importacao).toMatchObject({ total_novas: 0, total_ja_vistas: 2 });
    expect(await movimentos()).toHaveLength(3);
  });

  it('o nome do cabeçalho do arquivo não é gravado', async () => {
    const lido = { ...lerExtrato(ofx([PADARIA])), titular: 'NOME SECRETO DO ARQUIVO' };
    const resumo = await importarExtrato(db, { pessoaId, cartaoContaId: contaId, lido });
    const lote = (await db.query('SELECT * FROM importacoes_extrato WHERE id = $1', [resumo.importacao.id])).rows;
    expect(JSON.stringify([resumo, lote, await movimentos()])).not.toContain('SECRETO');
  });

  it('mesmo arquivo de novo: nada novo, a linha aparece nos dois lotes', async () => {
    await importar(ofx([PADARIA, AGUA]));
    const { importacao } = await importar(ofx([PADARIA, AGUA]));
    expect(importacao).toMatchObject({ total_novas: 0, total_ja_vistas: 2 });
    expect(await movimentos()).toHaveLength(2);
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM importacao_movimentos im JOIN movimentos_bancarios mb ON mb.id = im.movimento_id WHERE mb.cartao_conta_id = $1`,
      [contaId]
    );
    expect(rows[0].n).toBe(4);
  });

  it('parcial e depois o mês todo: só entram as novas', async () => {
    await importar(ofx([AGUA, PADARIA]));
    const { importacao } = await importar(ofx([AGUA, PADARIA, SALARIO]));
    expect(importacao).toMatchObject({ total_novas: 1, total_ja_vistas: 2 });
  });

  it('linha resolvida continua resolvida ao reimportar', async () => {
    await importar(ofx([PADARIA]));
    await db.query(`UPDATE movimentos_bancarios SET motivo_sem_lancamento = 'outro' WHERE cartao_conta_id = $1`, [contaId]);
    const { importacao } = await importar(ofx([PADARIA, AGUA]));
    expect(importacao).toMatchObject({ total_novas: 1, total_ja_vistas: 1, total_ja_resolvidas: 1 });
    const linhas = await movimentos();
    expect(linhas.find((l) => l.fitid === 'f-padaria').motivo_sem_lancamento).toBe('outro');
  });

  it('OFX e depois TXT do mesmo período: nada novo, e o TXT completa ação e favorecido', async () => {
    await importar(ofx([PADARIA, AGUA]));
    const { importacao } = await importar(
      txt([
        '2026-08-13;Pagamento de Pix QR Code;PADARIA SOL LTDA;PIX QRS PADARIA SOL12/08;PIX;-42,50;',
        '2026-08-10;Pagamento de boleto;AGUA CIDADE SOC ABAST;INT /AGUA CIDADE 1234567;CONTA_CORRENTE;-88,10;',
      ])
    );
    expect(importacao).toMatchObject({ formato: 'itau_txt', total_novas: 0, total_ja_vistas: 2 });
    const padaria = (await movimentos()).find((l) => l.fitid === 'f-padaria');
    expect(padaria).toMatchObject({ acao: 'Pagamento de Pix QR Code', contraparte: 'PADARIA SOL LTDA', tipo_banco: 'DEBIT' });
  });

  it('TXT e depois OFX: o OFX completa o fitid', async () => {
    await importar(txt(['2026-08-13;Pagamento de Pix QR Code;PADARIA SOL LTDA;PIX QRS PADARIA SOL12/08;PIX;-42,50;']));
    await importar(ofx([PADARIA]));
    const [linha] = await movimentos();
    expect(linha).toMatchObject({ fitid: 'f-padaria', acao: 'Pagamento de Pix QR Code' });
  });

  it('mesma chave com fitid diferente: são dois movimentos', async () => {
    await importar(ofx([{ ...PADARIA, fitid: 'f-1' }]));
    const { importacao } = await importar(ofx([{ ...PADARIA, fitid: 'f-2' }]));
    expect(importacao.total_novas).toBe(1);
    const linhas = await movimentos();
    expect(linhas).toHaveLength(2);
    expect(linhas.map((l) => l.chave_natural).sort()[1]).toMatch(/\|f-2$/);
  });

  it('fitid igual vence a chave natural (descrição mudou entre exportações)', async () => {
    await importar(ofx([PADARIA]));
    const { importacao } = await importar(ofx([{ ...PADARIA, memo: 'PIX QRS PADARIA SOL 12 08' }]));
    expect(importacao).toMatchObject({ total_novas: 0, total_ja_vistas: 1 });
  });

  it('avisa quando o arquivo parece ser de outra conta', async () => {
    await importar(txt(['2026-08-13;Pix;X;PIX X;PIX;-1,00;'], '0001234-5'));
    const { avisos } = await importar(txt(['2026-08-14;Pix;Y;PIX Y;PIX;-2,00;'], '0009999-9'));
    expect(avisos).toHaveLength(1);
  });

  it('compra excluída devolve a linha para pendente (ON DELETE SET NULL)', async () => {
    await importar(ofx([PADARIA]));
    const casa = (await db.query(`INSERT INTO casas (nome) VALUES ($1) RETURNING id`, [`Casa teste ${Date.now()}`])).rows[0].id;
    const categoria = (await db.query(`SELECT id FROM categorias LIMIT 1`)).rows[0].id;
    const compra = (
      await db.query(
        `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas)
         VALUES ($1, $2, $2, $3, '2026-08-12', 'ago-26', 1) RETURNING id`,
        [casa, pessoaId, categoria]
      )
    ).rows[0].id;
    await db.query(`INSERT INTO movimento_compras (movimento_id, compra_id, ordem) SELECT id, $1, 1 FROM movimentos_bancarios WHERE cartao_conta_id = $2`, [compra, contaId]);
    await db.query(`DELETE FROM compras WHERE id = $1`, [compra]);
    const [linha] = await movimentos();
    expect((await db.query('SELECT 1 FROM movimento_compras WHERE movimento_id = $1', [linha.id])).rows).toEqual([]);
  });

  it('não deixa uma linha ter duas decisões', async () => {
    await importar(ofx([PADARIA]));
    await expect(
      db.query(`UPDATE movimentos_bancarios SET motivo_sem_lancamento = 'outro', receita_id = 1 WHERE cartao_conta_id = $1`, [contaId])
    ).rejects.toThrow();
  });

  it('minimização: Nubank grava só "Tipo - Favorecido"; linha ilegível guarda posição e motivo, sem o texto; reimportar continua idempotente', async () => {
    const csv = Buffer.from(
      [
        'Data,Valor,Identificador,Descrição',
        '12/08/2026,-50.00,id-1,Transferência enviada pelo Pix - FULANA DE TAL - •••.123.456-•• - NU PAGAMENTOS - Agência: 1 Conta: 2-3',
        'texto solto com nome de gente',
      ].join('\n'),
      'utf-8'
    );
    const primeira = await importarExtrato(db, { pessoaId, cartaoContaId: contaId, lido: lerExtrato(csv) });
    expect(primeira.importacao).toMatchObject({ total_novas: 1, nome_arquivo: null });
    const [m] = await movimentos();
    expect(m).toMatchObject({ descricao: 'Transferência enviada pelo Pix - FULANA DE TAL', contraparte: 'FULANA DE TAL', linha_original: null });
    expect(m.descricao).not.toMatch(/123\.456|Agência/);
    const { rows } = await db.query('SELECT linhas_ilegiveis FROM importacoes_extrato WHERE id = $1', [primeira.importacao.id]);
    expect(rows[0].linhas_ilegiveis).toEqual([{ posicao: 3, motivo: expect.any(String) }]);

    const segunda = await importarExtrato(db, { pessoaId, cartaoContaId: contaId, lido: lerExtrato(csv) });
    expect(segunda.importacao).toMatchObject({ total_novas: 0, total_ja_vistas: 1 });
    expect(await movimentos()).toHaveLength(1);
  });

});
