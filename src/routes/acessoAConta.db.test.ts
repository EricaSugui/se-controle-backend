// Só dá para lançar numa conta que a pessoa enxerga, ou manter a que o
// lançamento já tinha. Pelas rotas, contra um Postgres de verdade (o DEV
// local), sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest acessoAConta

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

descrever('acesso à conta do lançamento (banco real)', () => {
  let servidor: ReturnType<typeof app.listen>;
  let ana: number;
  let bia: number;
  let casa: number;
  let categoria: number;
  let daAna: number;
  let daBia: number;
  let compartilhada: number;

  const um = async (sql: string, params: unknown[] = []) => (await db.query(sql, params as any[])).rows[0];
  const pedir = async (metodo: string, caminho: string, corpo: unknown) => {
    const { port } = servidor.address() as AddressInfo;
    const r = await fetch(`http://127.0.0.1:${port}${caminho}`, {
      method: metodo,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(corpo),
    });
    return { status: r.status, corpo: (await r.json()) as any };
  };

  const conta = async (nome: string, titular: number) =>
    (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ($1, 'debito', $2) RETURNING id`, [nome, titular])).id;

  const despesa = (contaId: number | null) => ({
    casa_id: casa, pessoa_id: ana, categoria_id: categoria, cartao_conta_id: contaId,
    data: '2026-11-10', competencia: 'NOV-26', valor_parcela: 10,
  });
  const receita = (contaId: number | null) => ({
    casa_id: casa, pessoa_id: ana, valor_liquido: 10, data: '2026-11-10', competencia: 'NOV-26', conta_destino_id: contaId,
  });
  const despesaFixa = (contaId: number | null) => ({
    casa_id: casa, categoria_id: categoria, descricao: 'Luz', tipo_valor: 'fixo', valor_referencia: 10,
    periodicidade: 'mensal', dia_esperado: 10, vigente_desde: '2026-11-01', cartao_conta_padrao_id: contaId,
  });
  const receitaFixa = (contaId: number | null, origem: number) => ({
    casa_id: casa, origem_id: origem, descricao: 'Salário', tipo_confiabilidade: 'fixa', valor_esperado: 10,
    periodicidade: 'mensal', dia_esperado_recebimento: 5, vigente_desde: '2026-11-01', conta_destino_id: contaId,
  });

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
    ana = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Ana ${sufixo}`])).id;
    bia = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Bia ${sufixo}`])).id;
    casa = (await um(`INSERT INTO casas (nome, moeda) VALUES ($1, 'BRL') RETURNING id`, [`Casa ${sufixo}`])).id;
    await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($1, $3, 'membro')`, [casa, ana, bia]);
    categoria = (await um('SELECT id FROM categorias LIMIT 1')).id;
    daAna = await conta('Da Ana', ana);
    daBia = await conta('Particular da Bia', bia);
    compartilhada = await conta('Conjunta', bia);
    await db.query('INSERT INTO cartao_casa_visibilidade (cartao_id, casa_id, compartilhado) VALUES ($1, $2, true)', [compartilhada, casa]);
    quemChama = ana;
  });
  afterEach(() => db.query('ROLLBACK'));

  it('despesa: aceita a própria conta e a compartilhada; recusa a particular de outra pessoa', async () => {
    expect((await pedir('POST', '/compras', despesa(daAna))).status).toBe(201);
    expect((await pedir('POST', '/compras', despesa(compartilhada))).status).toBe(201);
    const recusada = await pedir('POST', '/compras', despesa(daBia));
    expect(recusada.status).toBe(400);
    expect(recusada.corpo.erro).toMatch(/não tem acesso/);
  });

  it('despesa: na edição, mantém a conta que já tinha, mas não troca para uma alheia', async () => {
    quemChama = bia;
    const { corpo } = await pedir('POST', '/compras', despesa(daBia));
    quemChama = ana; // administra a casa e edita o lançamento da Bia
    expect((await pedir('PUT', `/compras/${corpo.id}`, { ...despesa(daBia), valor_parcela: 12 })).status).toBe(200);

    const minha = await pedir('POST', '/compras', despesa(daAna));
    expect((await pedir('PUT', `/compras/${minha.corpo.id}`, despesa(daBia))).status).toBe(400);
  });

  it('estorno: não volta para a conta particular de outra pessoa', async () => {
    const { corpo } = await pedir('POST', '/compras', despesa(daAna));
    const estorno = (contaId?: number) => ({ valor: 1, data: '2026-11-11', cartao_conta_id: contaId });
    expect((await pedir('POST', `/compras/${corpo.id}/estornos`, estorno(daBia))).status).toBe(400);
    expect((await pedir('POST', `/compras/${corpo.id}/estornos`, estorno())).status).toBe(201);
  });

  it('receita: recusa a conta alheia na inclusão e na troca', async () => {
    expect((await pedir('POST', '/receitas', receita(daBia))).status).toBe(400);
    const minha = await pedir('POST', '/receitas', receita(daAna));
    expect(minha.status).toBe(201);
    expect((await pedir('PUT', `/receitas/${minha.corpo.id}`, receita(daBia))).status).toBe(400);
    expect((await pedir('PUT', `/receitas/${minha.corpo.id}`, receita(compartilhada))).status).toBe(200);
  });

  it('despesa fixa: recusa a conta alheia; quem lança o contrato de outra pessoa usa a conta dele', async () => {
    expect((await pedir('POST', '/despesas-fixas', despesaFixa(daBia))).status).toBe(400);
    const minha = await pedir('POST', '/despesas-fixas', despesaFixa(daAna));
    expect(minha.status).toBe(201);
    expect((await pedir('PUT', `/despesas-fixas/${minha.corpo.id}`, despesaFixa(daBia))).status).toBe(400);

    quemChama = bia;
    const lancamento = await pedir('POST', '/compras', { ...despesa(daAna), despesa_fixa_id: minha.corpo.id });
    expect(lancamento.status).toBe(201);
  });

  it('receita fixa: recusa a conta alheia na inclusão e na troca', async () => {
    const origem = (await um('SELECT id FROM origens_receita LIMIT 1'))?.id
      ?? (await um(`INSERT INTO origens_receita (nome) VALUES ('Origem de teste') RETURNING id`)).id;
    expect((await pedir('POST', '/receitas-fixas', receitaFixa(daBia, origem))).status).toBe(400);
    const minha = await pedir('POST', '/receitas-fixas', receitaFixa(daAna, origem));
    expect(minha.status).toBe(201);
    expect((await pedir('PUT', `/receitas-fixas/${minha.corpo.id}`, receitaFixa(daBia, origem))).status).toBe(400);
  });
});
