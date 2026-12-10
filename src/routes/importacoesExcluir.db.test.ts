// Excluir uma importação feita na conta errada, pelas rotas, contra um Postgres
// de verdade (o DEV local), sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest importacoesExcluir

import type { AddressInfo } from 'net';
import { Client, types } from 'pg';

types.setTypeParser(1700, (v) => parseFloat(v));

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

const db = new Client({ connectionString: URL });
jest.mock('../db', () => {
  const query = (sql: string, params?: unknown[]) =>
    /^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(sql) ? Promise.resolve({ rows: [] }) : db.query(sql, params as any[]);
  return { __esModule: true, default: { query, connect: async () => ({ query, release: () => undefined }) } };
});

let quemChama = 0;
jest.mock('../middleware/auth', () => ({
  autenticar: (req: any, _res: unknown, next: () => void) => {
    req.usuario = { id: quemChama };
    next();
  },
  adminSistema: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import app from '../app';
import { MOTIVO_SEM_PERMISSAO } from '../services/extrato/excluirImportacao';

descrever('excluir uma importação (banco real)', () => {
  let servidor: ReturnType<typeof app.listen>;
  let ana: number;
  let bia: number;
  let casa: number;
  let casaDaBia: number;
  let banco: number;
  let outro: number;
  let lote: number;
  let outroLote: number;

  const um = async (sql: string, params: unknown[] = []) => (await db.query(sql, params as any[])).rows[0];
  const pedir = async (metodo: string, caminho: string, corpo?: unknown) => {
    const { port } = servidor.address() as AddressInfo;
    const r = await fetch(`http://127.0.0.1:${port}${caminho}`, {
      method: metodo,
      headers: { 'Content-Type': 'application/json' },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
    });
    return { status: r.status, corpo: (await r.json().catch(() => null)) as any };
  };
  let seq = 0;
  const linha = async (lotes: number[], valor: number, extra: Record<string, unknown> = {}) => {
    seq += 1;
    const { id } = await um(
      `INSERT INTO movimentos_bancarios (cartao_conta_id, chave_natural, data_lancamento, valor, descricao, chave_memoria,
                                         primeira_importacao_id, motivo_sem_lancamento)
       VALUES ($1, $2, '2026-11-10', $3, 'LINHA', 'linha', $4, $5) RETURNING id`,
      [banco, `teste-${Date.now()}-${seq}`, valor, lotes[0], extra.motivo ?? null]
    );
    for (const l of lotes) await db.query('INSERT INTO importacao_movimentos (importacao_id, movimento_id) VALUES ($1, $2)', [l, id]);
    return id as number;
  };
  const compra = async (conta: number | null, opcoes: { casa?: number; lancadoPor?: number } = {}) => {
    const { id } = await um(
      `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, descricao, cartao_conta_id)
       VALUES ($1, $2, $2, (SELECT id FROM categorias LIMIT 1), '2026-11-10', 'NOV-26', 1, 'Mercado', $3) RETURNING id`,
      [opcoes.casa ?? casa, opcoes.lancadoPor ?? ana, conta]
    );
    await db.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, 50, '2026-11-10')`, [id]);
    return id as number;
  };
  const ligar = (movimento: number, compraId: number) =>
    db.query('INSERT INTO movimento_compras (movimento_id, compra_id, ordem) VALUES ($1, $2, 1)', [movimento, compraId]);
  const existe = async (tabela: string, id: number) => (await db.query(`SELECT 1 FROM ${tabela} WHERE id = $1`, [id])).rows.length > 0;

  beforeAll(async () => {
    await db.connect();
    servidor = app.listen(0);
  });
  afterAll(async () => {
    servidor.close();
    await db.end();
  });
  beforeEach(async () => {
    await db.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    ana = (await um(`INSERT INTO pessoas (nome) VALUES ($1) RETURNING id`, [`Ana ${sufixo}`])).id;
    bia = (await um(`INSERT INTO pessoas (nome) VALUES ($1) RETURNING id`, [`Bia ${sufixo}`])).id;
    casa = (await um(`INSERT INTO casas (nome, moeda) VALUES ($1, 'BRL') RETURNING id`, [`Casa ${sufixo}`])).id;
    casaDaBia = (await um(`INSERT INTO casas (nome, moeda) VALUES ($1, 'BRL') RETURNING id`, [`Casa da Bia ${sufixo}`])).id;
    await db.query(
      `INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($3, $4, 'admin'), ($3, $2, 'membro')`,
      [casa, ana, casaDaBia, bia]
    );
    banco = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Banco', 'debito', $1) RETURNING id`, [ana])).id;
    outro = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Outro banco', 'debito', $1) RETURNING id`, [ana])).id;
    const novoLote = async () =>
      (await um(`INSERT INTO importacoes_extrato (cartao_conta_id, importado_por_id, formato) VALUES ($1, $2, 'ofx') RETURNING id`, [banco, ana])).id;
    lote = await novoLote();
    outroLote = await novoLote();
    quemChama = ana;
  });
  afterEach(() => db.query('ROLLBACK'));

  it('a prévia lista o que sai, o que fica e sugere só os lançamentos da conta', async () => {
    const naConta = await compra(banco);
    const deOutraConta = await compra(outro);
    await ligar(await linha([lote], -50), naConta);
    await ligar(await linha([lote], -50), deOutraConta);
    await linha([lote, outroLote], -10, { motivo: 'outro' });
    await linha([lote], -5);

    const { status, corpo } = await pedir('GET', `/importacoes-extrato/${lote}/exclusao`);
    expect(status).toBe(200);
    expect(corpo).toMatchObject({ linhas_que_saem: 3, linhas_que_ficam: 1, transferencias: 0 });
    const porId = new Map(corpo.lancamentos.map((l: any) => [l.id, l]));
    expect(porId.get(naConta)).toMatchObject({ tipo: 'compra', na_conta_da_importacao: true, pode_excluir: true, sugerida: true, conta_nome: 'Banco' });
    expect(porId.get(deOutraConta)).toMatchObject({ na_conta_da_importacao: false, sugerida: false, conta_nome: 'Outro banco' });
  });

  it('exclui as linhas só desta importação, os lançamentos escolhidos e mantém as compartilhadas', async () => {
    const naConta = await compra(banco);
    const deOutraConta = await compra(outro);
    await ligar(await linha([lote], -50), naConta);
    const linhaOutra = await linha([lote], -50);
    await ligar(linhaOutra, deOutraConta);
    const receita = (await um(
      `INSERT INTO receitas (casa_id, pessoa_id, lancado_por_id, valor_liquido, data, competencia, conta_destino_id)
       VALUES ($1, $2, $2, 300, '2026-11-05', 'NOV-26', $3) RETURNING id`,
      [casa, ana, banco]
    )).id;
    const linhaReceita = await linha([lote], 300);
    await db.query('UPDATE movimentos_bancarios SET receita_id = $1 WHERE id = $2', [receita, linhaReceita]);
    const compartilhada = await linha([lote, outroLote], -10, { motivo: 'outro' });

    const previa = (await pedir('GET', `/importacoes-extrato/${lote}/exclusao`)).corpo;
    expect(previa.lancamentos.find((l: any) => l.tipo === 'receita')).toMatchObject({ id: receita, sugerida: true });

    const { status, corpo } = await pedir('DELETE', `/importacoes-extrato/${lote}`, { compras: [naConta], receitas: [receita] });
    expect(status).toBe(200);
    expect(corpo).toMatchObject({ linhas_excluidas: 3, linhas_mantidas: 1, compras_excluidas: 1, compras_estornadas: 0, receitas_excluidas: 1 });

    expect(await existe('importacoes_extrato', lote)).toBe(false);
    expect(await existe('compras', naConta)).toBe(false);
    expect(await existe('receitas', receita)).toBe(false);
    expect(await existe('compras', deOutraConta)).toBe(true);
    expect(await existe('movimentos_bancarios', linhaOutra)).toBe(false);
    const fica = await um('SELECT primeira_importacao_id, motivo_sem_lancamento FROM movimentos_bancarios WHERE id = $1', [compartilhada]);
    expect(fica).toEqual({ primeira_importacao_id: outroLote, motivo_sem_lancamento: 'outro' });
    // o reenvio que herdou a linha passa a contá-la como nova (e aparece na lista do app)
    expect(await um('SELECT total_novas, total_ja_vistas FROM importacoes_extrato WHERE id = $1', [outroLote])).toEqual({ total_novas: 1, total_ja_vistas: 0 });
  });

  it('desfaz a transferência da linha que sai', async () => {
    const transferencia = (await um(
      `INSERT INTO transferencias (conta_origem_id, conta_destino_id, valor, data, criada_por_id)
       VALUES ($1, $2, 20, '2026-11-10', $3) RETURNING id`,
      [banco, outro, ana]
    )).id;
    const l = await linha([lote], -20);
    await db.query('UPDATE movimentos_bancarios SET transferencia_id = $1 WHERE id = $2', [transferencia, l]);

    expect((await pedir('GET', `/importacoes-extrato/${lote}/exclusao`)).corpo.transferencias).toBe(1);
    const { status, corpo } = await pedir('DELETE', `/importacoes-extrato/${lote}`, {});
    expect(status).toBe(200);
    expect(corpo.transferencias_desfeitas).toBe(1);
    const t = await um('SELECT desfeita_em FROM transferencias WHERE id = $1', [transferencia]);
    expect(t.desfeita_em).not.toBeNull();
  });

  it('lançamento de outra pessoa numa casa que a titular não administra: listado, mas não sai', async () => {
    const daBia = await compra(banco, { casa: casaDaBia, lancadoPor: bia });
    await ligar(await linha([lote], -50), daBia);

    const previa = (await pedir('GET', `/importacoes-extrato/${lote}/exclusao`)).corpo;
    expect(previa.lancamentos[0]).toMatchObject({ id: daBia, pode_excluir: false, motivo: MOTIVO_SEM_PERMISSAO, sugerida: false });

    const recusada = await pedir('DELETE', `/importacoes-extrato/${lote}`, { compras: [daBia] });
    expect(recusada.status).toBe(409);
    expect(await existe('importacoes_extrato', lote)).toBe(true);

    // sem ela na lista, a importação sai e a despesa fica, só solta
    expect((await pedir('DELETE', `/importacoes-extrato/${lote}`, {})).status).toBe(200);
    expect(await existe('compras', daBia)).toBe(true);
  });

  it('recusa lançamento que não é desta importação, ids inválidos e quem não é da conta', async () => {
    const solta = await compra(banco);
    expect((await pedir('DELETE', `/importacoes-extrato/${lote}`, { compras: [solta] })).status).toBe(400);
    expect((await pedir('DELETE', `/importacoes-extrato/${lote}`, { compras: ['x'] })).status).toBe(400);
    quemChama = bia;
    expect((await pedir('GET', `/importacoes-extrato/${lote}/exclusao`)).status).toBe(404);
    expect((await pedir('DELETE', `/importacoes-extrato/${lote}`, {})).status).toBe(404);
    expect(await existe('importacoes_extrato', lote)).toBe(true);
  });
});
