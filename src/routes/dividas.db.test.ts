// Dívidas (consignado), pelas rotas, contra um Postgres de verdade (DEV com a migration 044), sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest dividas.db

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
    req.usuario = { id: quemChama, fuso_horario: 'America/Sao_Paulo' };
    next();
  },
  adminSistema: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import app from '../app';

descrever('dívidas (banco real)', () => {
  let servidor: ReturnType<typeof app.listen>;
  let ana: number;
  let bia: number;

  const pedir = async (metodo: string, caminho: string, corpo?: unknown) => {
    const { port } = servidor.address() as AddressInfo;
    const r = await fetch(`http://127.0.0.1:${port}${caminho}`, {
      method: metodo,
      headers: { 'Content-Type': 'application/json' },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
    });
    return { status: r.status, corpo: (await r.json().catch(() => null)) as any };
  };
  const consignado = (extra: Record<string, unknown> = {}) => ({
    descricao: 'Consignado', principal: 10000, parcelas: 12, valor_parcela: 1000, primeiro_vencimento: '2999-01-05', ...extra,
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
    ana = (await db.query(`INSERT INTO pessoas (nome) VALUES ('Ana teste') RETURNING id`)).rows[0].id;
    bia = (await db.query(`INSERT INTO pessoas (nome) VALUES ('Bia teste') RETURNING id`)).rows[0].id;
    quemChama = ana;
  });
  afterEach(async () => {
    await db.query('ROLLBACK');
  });

  it('a prévia mostra os juros sem gravar', async () => {
    const r = await pedir('POST', '/dividas/previa', consignado());
    expect(r.status).toBe(200);
    expect(r.corpo.juros_total).toBe(2000);
    expect(r.corpo.total_a_pagar).toBe(12000);
    expect((await pedir('GET', '/dividas')).corpo).toEqual([]);
  });

  it('cria a dívida com as parcelas, e o saldo devedor é o principal ainda não pago', async () => {
    const r = await pedir('POST', '/dividas', consignado());
    expect(r.status).toBe(201);
    expect(r.corpo.parcelas).toHaveLength(12);
    expect(r.corpo.juros_total).toBe(2000);
    expect(r.corpo.saldo_devedor).toBe(10000); // vencimento no futuro: nada pago ainda
    expect(r.corpo.parcelas_pagas).toBe(0);
  });

  it('parcela vencida conta como paga sozinha; marcar e desfazer à mão vale mais que a data', async () => {
    const r = await pedir('POST', '/dividas', consignado({ primeiro_vencimento: '2020-01-05', parcelas: 3, principal: 2700, valor_parcela: 1000 }));
    expect(r.corpo.parcelas_pagas).toBe(3);
    expect(r.corpo.saldo_devedor).toBe(0);

    const desfeita = await pedir('PATCH', `/dividas/${r.corpo.id}/parcelas/2`, { paga: false });
    expect(desfeita.corpo.parcelas_pagas).toBe(2);
    expect(desfeita.corpo.saldo_devedor).toBeGreaterThan(0);
    expect(desfeita.corpo.parcelas[1]).toMatchObject({ paga: false, automatica: false });

    const volta = await pedir('PATCH', `/dividas/${r.corpo.id}/parcelas/2`, { paga: null });
    expect(volta.corpo.parcelas_pagas).toBe(3);
    expect(volta.corpo.parcelas[1].automatica).toBe(true);

    const futura = await pedir('POST', '/dividas', consignado());
    const marcada = await pedir('PATCH', `/dividas/${futura.corpo.id}/parcelas/1`, { paga: true });
    expect(marcada.corpo.parcelas_pagas).toBe(1);
    expect(marcada.corpo.saldo_devedor).toBeLessThan(10000);
  });

  it('o total de juros do ano soma as parcelas daquele ano, de todas as dívidas', async () => {
    const r = await pedir('POST', '/dividas', consignado({ primeiro_vencimento: '2020-11-05', parcelas: 4, principal: 3800, valor_parcela: 1000 }));
    const juros = (ano: number) => r.corpo.parcelas.filter((p: any) => p.vencimento.startsWith(String(ano))).reduce((a: number, p: any) => a + p.juros, 0);
    const resumo = await pedir('GET', '/dividas/resumo?ano=2020');
    expect(resumo.status).toBe(200);
    expect(resumo.corpo.juros_do_ano).toBeCloseTo(juros(2020), 2);
    expect(resumo.corpo.juros_pagos).toBeCloseTo(juros(2020), 2); // 2020 já passou
    expect(resumo.corpo.juros_a_pagar).toBe(0);
    expect((await pedir('GET', '/dividas/resumo?ano=2021')).corpo.juros_do_ano).toBeCloseTo(juros(2021), 2);
    expect((await pedir('GET', '/dividas/resumo?ano=abc')).status).toBe(400);
  });

  it('só o titular vê, marca e apaga', async () => {
    const r = await pedir('POST', '/dividas', consignado());
    quemChama = bia;
    expect((await pedir('GET', '/dividas')).corpo).toEqual([]);
    expect((await pedir('GET', `/dividas/${r.corpo.id}`)).status).toBe(404);
    expect((await pedir('PATCH', `/dividas/${r.corpo.id}/parcelas/1`, { paga: true })).status).toBe(404);
    expect((await pedir('DELETE', `/dividas/${r.corpo.id}`)).status).toBe(404);
    quemChama = ana;
    expect((await pedir('DELETE', `/dividas/${r.corpo.id}`)).status).toBe(204);
    expect((await pedir('GET', `/dividas/${r.corpo.id}`)).status).toBe(404);
  });

  it('recusa dados sem sentido', async () => {
    expect((await pedir('POST', '/dividas', consignado({ descricao: '' }))).status).toBe(400);
    expect((await pedir('POST', '/dividas', consignado({ valor_parcela: 100 }))).status).toBe(400); // soma < principal
    expect((await pedir('POST', '/dividas', consignado({ tipo: 'x' }))).status).toBe(400);
    expect((await pedir('POST', '/dividas', consignado({ principal: '100' }))).status).toBe(400);
    expect((await pedir('PATCH', '/dividas/1/parcelas/1', { paga: 'sim' })).status).toBe(400);
  });
});
