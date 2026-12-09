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

  describe('juros como despesa pessoal', () => {
    const despesasDeJuros = async (pessoa: number) =>
      (
        await db.query(
          `SELECT c.id, c.cartao_conta_id, c.data::text AS data, p.valor, ca.nome AS categoria, cs.pessoal
             FROM compras c JOIN parcelas p ON p.compra_id = c.id
             JOIN categorias ca ON ca.id = c.categoria_id JOIN casas cs ON cs.id = c.casa_id
            WHERE c.pessoa_id = $1 AND ca.nome = 'Juros e encargos' ORDER BY c.data`,
          [pessoa]
        )
      ).rows;
    const vencida = (extra: Record<string, unknown> = {}) =>
      consignado({ primeiro_vencimento: '2020-01-05', parcelas: 3, principal: 2700, valor_parcela: 1000, ...extra });
    const novaConta = async (dono: number, nome: string) =>
      (await db.query(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ($1, 'debito', $2) RETURNING id`, [nome, dono])).rows[0].id as number;

    it('o juro de cada parcela vencida vira despesa no espaço pessoal, sem conta (consignado)', async () => {
      const r = await pedir('POST', '/dividas', vencida());
      const ds = await despesasDeJuros(ana);
      expect(ds).toHaveLength(3);
      expect(ds.every((d) => d.pessoal === true && d.cartao_conta_id === null && d.categoria === 'Juros e encargos')).toBe(true);
      expect(ds.map((d) => d.valor)).toEqual(r.corpo.parcelas.map((p: any) => p.juros));
      expect(ds[0].data).toBe('2020-01-05');
    });

    it('não duplica ao ler de novo, e a parcela futura não gera despesa', async () => {
      await pedir('POST', '/dividas', vencida());
      await pedir('GET', '/dividas');
      await pedir('GET', '/dividas');
      expect(await despesasDeJuros(ana)).toHaveLength(3);
      await pedir('POST', '/dividas', consignado());
      expect(await despesasDeJuros(ana)).toHaveLength(3);
    });

    it('desmarcar a parcela desfaz a despesa; voltar ao automático lança de novo', async () => {
      const r = await pedir('POST', '/dividas', vencida());
      await pedir('PATCH', `/dividas/${r.corpo.id}/parcelas/2`, { paga: false });
      expect(await despesasDeJuros(ana)).toHaveLength(2);
      await pedir('PATCH', `/dividas/${r.corpo.id}/parcelas/2`, { paga: null });
      expect(await despesasDeJuros(ana)).toHaveLength(3);
    });

    it('apagar a dívida apaga as despesas de juros dela', async () => {
      const r = await pedir('POST', '/dividas', vencida());
      expect((await pedir('DELETE', `/dividas/${r.corpo.id}`)).status).toBe(204);
      expect(await despesasDeJuros(ana)).toHaveLength(0);
    });

    it('empréstimo do banco: a despesa fica na conta debitada, e a conta tem de ser sua', async () => {
      const conta = await novaConta(ana, 'Conta Ana');
      const deBia = await novaConta(bia, 'Conta Bia');
      expect((await pedir('POST', '/dividas', vencida({ tipo: 'banco' }))).status).toBe(400); // sem conta
      expect((await pedir('POST', '/dividas', vencida({ tipo: 'banco', cartao_conta_id: deBia }))).status).toBe(400); // conta de outra pessoa
      const r = await pedir('POST', '/dividas', vencida({ tipo: 'banco', cartao_conta_id: conta }));
      expect(r.status).toBe(201);
      expect(r.corpo.cartao_conta_id).toBe(conta);
      const ds = await despesasDeJuros(ana);
      expect(ds).toHaveLength(3);
      expect(ds.every((d) => d.cartao_conta_id === conta)).toBe(true);
    });

    it('o consignado ignora a conta enviada', async () => {
      const conta = await novaConta(ana, 'Conta Ana');
      const r = await pedir('POST', '/dividas', vencida({ cartao_conta_id: conta }));
      expect(r.corpo.cartao_conta_id).toBeNull();
    });
  });

  describe('quitação antecipada', () => {
    const DATA = '2026-01-10';
    const criar = async (extra: Record<string, unknown> = {}) => (await pedir('POST', '/dividas', consignado(extra))).corpo;
    const juros = async () =>
      (await db.query(
        `SELECT c.data::text AS data, p.valor FROM compras c JOIN parcelas p ON p.compra_id = c.id JOIN categorias ca ON ca.id = c.categoria_id
          WHERE c.pessoa_id = $1 AND ca.nome = 'Juros e encargos' ORDER BY c.data, c.id`,
        [ana]
      )).rows;

    it('a prévia mostra juros, economia e quantas parcelas encerra, sem gravar', async () => {
      const d = await criar();
      const r = await pedir('POST', `/dividas/${d.id}/antecipacoes/previa`, { data: DATA, valor_pago: 10300 });
      expect(r.status).toBe(200);
      expect(r.corpo).toMatchObject({ total: true, principal_antes: 10000, principal_depois: 0, juros: 300, parcelas_encerradas: 12 });
      expect(r.corpo.economia).toBe(1700);
      expect((await pedir('GET', `/dividas/${d.id}`)).corpo.antecipacoes).toEqual([]);
    });

    it('quitação total: encerra as parcelas, zera o saldo, lança o juro na data e guarda a economia', async () => {
      const d = await criar();
      const r = await pedir('POST', `/dividas/${d.id}/antecipacoes`, { data: DATA, valor_pago: 10300 });
      expect(r.status).toBe(201);
      expect(r.corpo.quitada).toBe(true);
      expect(r.corpo.saldo_devedor).toBe(0);
      expect(r.corpo.parcelas).toEqual([]);
      expect(r.corpo.proximo_vencimento).toBeNull();
      expect(r.corpo.economia_total).toBe(1700);
      expect(r.corpo.antecipacoes[0]).toMatchObject({ total: true, valor_pago: 10300, juros: 300 });
      expect(await juros()).toEqual([{ data: DATA, valor: 300 }]);
      expect((await pedir('POST', `/dividas/${d.id}/antecipacoes`, { data: DATA, valor_pago: 10 })).status).toBe(400); // já quitada
    });

    it('pagar menos que o principal quita sem juro e sem despesa', async () => {
      const d = await criar();
      const r = await pedir('POST', `/dividas/${d.id}/antecipacoes`, { data: DATA, valor_pago: 9000 });
      expect(r.corpo.antecipacoes[0].juros).toBe(0);
      expect(await juros()).toEqual([]);
    });

    it('quitação parcial: o cronograma novo entra e o saldo passa a ser o dele', async () => {
      const d = await criar();
      const r = await pedir('POST', `/dividas/${d.id}/antecipacoes`, { data: DATA, valor_pago: 2000, parcelas: 6, valor_parcela: 900 });
      expect(r.status).toBe(201);
      expect(r.corpo.quitada).toBe(false);
      expect(r.corpo.parcelas).toHaveLength(6);
      expect(r.corpo.parcelas.map((p: any) => p.ordem)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(r.corpo.parcelas[0].numero).toBe(13); // continua depois da última do contrato
      expect(r.corpo.saldo_devedor).toBeCloseTo(r.corpo.antecipacoes[0].principal_depois, 2);
      expect(r.corpo.antecipacoes[0]).toMatchObject({ total: false, novas_parcelas: 6, novo_valor_parcela: 900 });
    });

    it('desfazer devolve as parcelas, tira as novas e apaga o juro da quitação', async () => {
      const d = await criar();
      const q = await pedir('POST', `/dividas/${d.id}/antecipacoes`, { data: DATA, valor_pago: 2000, parcelas: 6, valor_parcela: 900 });
      const r = await pedir('DELETE', `/dividas/${d.id}/antecipacoes/${q.corpo.antecipacoes[0].id}`);
      expect(r.status).toBe(200);
      expect(r.corpo.parcelas).toHaveLength(12);
      expect(r.corpo.saldo_devedor).toBe(10000);
      expect(r.corpo.antecipacoes).toEqual([]);
      expect(await juros()).toEqual([]);
    });

    it('o juro da quitação entra no total do ano em que foi paga', async () => {
      const d = await criar();
      await pedir('POST', `/dividas/${d.id}/antecipacoes`, { data: DATA, valor_pago: 10300 });
      const r = await pedir('GET', '/dividas/resumo?ano=2026');
      expect(r.corpo.juros_do_ano).toBe(300);
      expect(r.corpo.juros_pagos).toBe(300);
    });

    it('apagar a dívida apaga também o juro da quitação', async () => {
      const d = await criar();
      await pedir('POST', `/dividas/${d.id}/antecipacoes`, { data: DATA, valor_pago: 10300 });
      await pedir('DELETE', `/dividas/${d.id}`);
      expect(await juros()).toEqual([]);
    });

    it('recusa data no futuro, parcial incompleta, valor inválido e dívida de outra pessoa', async () => {
      const d = await criar();
      const ir = (corpo: unknown) => pedir('POST', `/dividas/${d.id}/antecipacoes`, corpo);
      expect((await ir({ data: '2999-01-01', valor_pago: 100 })).status).toBe(400);
      expect((await ir({ data: DATA, valor_pago: 100, parcelas: 6 })).status).toBe(400);
      expect((await ir({ data: DATA, valor_pago: 0 })).status).toBe(400);
      expect((await ir({ data: DATA, valor_pago: 100, parcelas: 12, valor_parcela: 1000 })).status).toBe(400); // não reduz a dívida
      quemChama = bia;
      expect((await ir({ data: DATA, valor_pago: 100 })).status).toBe(404);
    });
  });

  describe('juros na casa (entrega 4)', () => {
    const casaCom = async (...membros: number[]) => {
      const id = (await db.query(`INSERT INTO casas (nome) VALUES ($1) RETURNING id`, [`Casa teste ${Date.now()}${Math.random()}`])).rows[0].id as number;
      for (const m of membros) await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin')`, [id, m]);
      return id;
    };
    const contaDe = async (dono: number) =>
      (await db.query(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Conta', 'debito', $1) RETURNING id`, [dono])).rows[0].id as number;
    const banco = (extra: Record<string, unknown>) =>
      consignado({ tipo: 'banco', primeiro_vencimento: '2020-01-05', parcelas: 3, principal: 2700, valor_parcela: 1000, ...extra });
    const casasDosJuros = async () =>
      (await db.query(
        `SELECT c.casa_id, c.cartao_conta_id FROM compras c JOIN categorias ca ON ca.id = c.categoria_id
          WHERE c.pessoa_id = $1 AND ca.nome = 'Juros e encargos' ORDER BY c.id`,
        [ana]
      )).rows;

    it('com casa escolhida, o juro nasce na casa, na conta do titular', async () => {
      const casa = await casaCom(ana);
      const conta = await contaDe(ana);
      const r = await pedir('POST', '/dividas', banco({ cartao_conta_id: conta, casa_id: casa }));
      expect(r.status).toBe(201);
      expect(r.corpo.casa_id).toBe(casa);
      const ds = await casasDosJuros();
      expect(ds).toHaveLength(3);
      expect(ds.every((d) => d.casa_id === casa && d.cartao_conta_id === conta)).toBe(true);
    });

    it('a quitação também lança o juro na casa', async () => {
      const casa = await casaCom(ana);
      const conta = await contaDe(ana);
      const d = (await pedir('POST', '/dividas', banco({ cartao_conta_id: conta, casa_id: casa, primeiro_vencimento: '2999-01-05' }))).corpo;
      await pedir('POST', `/dividas/${d.id}/antecipacoes`, { data: '2026-01-10', valor_pago: 2800 });
      expect((await casasDosJuros()).map((x) => x.casa_id)).toEqual([casa]);
    });

    it('recusa casa de que não faz parte, o espaço pessoal e juros em casa no consignado', async () => {
      const conta = await contaDe(ana);
      const deBia = await casaCom(bia);
      const pessoal = (await db.query(`INSERT INTO casas (nome, pessoal, dono_pessoa_id) VALUES ('Pessoal', true, $1) RETURNING id`, [ana])).rows[0].id;
      await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin')`, [pessoal, ana]);
      expect((await pedir('POST', '/dividas', banco({ cartao_conta_id: conta, casa_id: deBia }))).status).toBe(400);
      expect((await pedir('POST', '/dividas', banco({ cartao_conta_id: conta, casa_id: pessoal }))).status).toBe(400);
      const casa = await casaCom(ana);
      expect((await pedir('POST', '/dividas', consignado({ casa_id: casa }))).status).toBe(400);
    });

    it('mudar a casa leva as despesas já lançadas; null volta ao espaço pessoal', async () => {
      const casa = await casaCom(ana);
      const conta = await contaDe(ana);
      const d = (await pedir('POST', '/dividas', banco({ cartao_conta_id: conta }))).corpo;
      const antes = await casasDosJuros();
      expect(antes).toHaveLength(3);
      const r = await pedir('PATCH', `/dividas/${d.id}`, { casa_id: casa });
      expect(r.status).toBe(200);
      expect(r.corpo.casa_id).toBe(casa);
      expect((await casasDosJuros()).every((x) => x.casa_id === casa)).toBe(true);
      await pedir('PATCH', `/dividas/${d.id}`, { casa_id: null });
      expect((await casasDosJuros()).every((x) => x.casa_id === antes[0].casa_id)).toBe(true);
      expect((await pedir('PATCH', `/dividas/${d.id}`, {})).status).toBe(400);
    });

    it('não muda a casa nem apaga a dívida se o juro já entrou num acerto confirmado', async () => {
      const casa = await casaCom(ana);
      const conta = await contaDe(ana);
      const d = (await pedir('POST', '/dividas', banco({ cartao_conta_id: conta, casa_id: casa }))).corpo;
      const compra = (await casasDosJuros())[0];
      const id = (await db.query(`SELECT c.id FROM compras c WHERE c.casa_id = $1 ORDER BY c.id LIMIT 1`, [casa])).rows[0].id;
      const acerto = (await db.query(`INSERT INTO acertos (casa_id, confirmado_por_id, confirmado_em, moeda, precisao_moeda, nome_casa_snapshot, nome_arquivo_base, idempotency_key)
         VALUES ($1, $2, now(), 'BRL', 2, 'Casa', 'casa', $3) RETURNING id`, [casa, ana, `t${Date.now()}`])).rows[0].id;
      await db.query(`INSERT INTO acerto_despesas (acerto_id, origem_id, descricao_snapshot, data, competencia, valor, pessoa_id, nome_pessoa_snapshot, modo_acerto)
         VALUES ($1, $2, 'Juros', '2020-01-05', 'JAN-20', 20, $3, 'Ana', 'competencia')`, [acerto, id, ana]);
      expect(compra.casa_id).toBe(casa);
      expect((await pedir('PATCH', `/dividas/${d.id}`, { casa_id: null })).status).toBe(409);
      expect((await pedir('DELETE', `/dividas/${d.id}`)).status).toBe(409);
    });
  });

  describe('parcelamento de fatura', () => {
    const cartao = async (dono: number) =>
      (await db.query(`INSERT INTO cartoes_contas (nome, tipo, titular_id, dia_fechamento, dia_vencimento) VALUES ('Cartão', 'credito', $1, 10, 20) RETURNING id`, [dono])).rows[0].id as number;
    const parcelamento = (extra: Record<string, unknown>) =>
      consignado({ tipo: 'fatura', descricao: 'Fatura 11/2026', primeiro_vencimento: '2020-01-05', parcelas: 3, principal: 2700, valor_parcela: 1000, ...extra });

    it('cria no cartão de crédito e o juro vira despesa no cartão, dentro de uma fatura', async () => {
      const c = await cartao(ana);
      const r = await pedir('POST', '/dividas', parcelamento({ cartao_conta_id: c }));
      expect(r.status).toBe(201);
      expect(r.corpo).toMatchObject({ tipo: 'fatura', cartao_conta_id: c, casa_id: null });
      const ds = (await db.query(
        `SELECT c.cartao_conta_id, p.fatura_id FROM compras c JOIN parcelas p ON p.compra_id = c.id JOIN categorias ca ON ca.id = c.categoria_id
          WHERE c.pessoa_id = $1 AND ca.nome = 'Juros e encargos'`, [ana])).rows;
      expect(ds).toHaveLength(3);
      expect(ds.every((d) => d.cartao_conta_id === c && d.fatura_id !== null)).toBe(true);
    });

    it('guarda a fatura parcelada e mostra o mês dela', async () => {
      const c = await cartao(ana);
      const f = (await db.query(`INSERT INTO faturas (cartao_conta_id, mes_referencia, data_fechamento, data_vencimento) VALUES ($1, 'NOV-26', '2026-11-10', '2026-11-20') RETURNING id`, [c])).rows[0].id;
      const r = await pedir('POST', '/dividas', parcelamento({ cartao_conta_id: c, fatura_id: f }));
      expect(r.corpo).toMatchObject({ fatura_id: f, fatura_mes_referencia: 'NOV-26' });
    });

    it('guarda a entrada e a data dela; recusa entrada sem data, zerada ou fora do parcelamento de fatura', async () => {
      const c = await cartao(ana);
      const r = await pedir('POST', '/dividas', parcelamento({ cartao_conta_id: c, entrada: 129.54, entrada_data: '2020-01-02' }));
      expect(r.corpo).toMatchObject({ entrada: 129.54, entrada_data: '2020-01-02' });
      expect((await pedir('POST', '/dividas', parcelamento({ cartao_conta_id: c, entrada: 100 }))).status).toBe(400);
      expect((await pedir('POST', '/dividas', parcelamento({ cartao_conta_id: c, entrada: 0, entrada_data: '2020-01-02' }))).status).toBe(400);
      expect((await pedir('POST', '/dividas', consignado({ entrada: 100, entrada_data: '2020-01-02' }))).status).toBe(400);
    });

    it('recusa conta de débito, cartão de outra pessoa, cartão sem fechamento, fatura de outro cartão e casa', async () => {
      const debito = (await db.query(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Conta', 'debito', $1) RETURNING id`, [ana])).rows[0].id;
      const deBia = await cartao(bia);
      const semDatas = (await db.query(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Sem datas', 'credito', $1) RETURNING id`, [ana])).rows[0].id;
      const meu = await cartao(ana);
      const outro = await cartao(ana);
      const faturaDoOutro = (await db.query(`INSERT INTO faturas (cartao_conta_id, mes_referencia, data_fechamento, data_vencimento) VALUES ($1, 'NOV-26', '2026-11-10', '2026-11-20') RETURNING id`, [outro])).rows[0].id;
      expect((await pedir('POST', '/dividas', parcelamento({}))).status).toBe(400); // sem cartão
      expect((await pedir('POST', '/dividas', parcelamento({ cartao_conta_id: debito }))).status).toBe(400);
      expect((await pedir('POST', '/dividas', parcelamento({ cartao_conta_id: deBia }))).status).toBe(400);
      expect((await pedir('POST', '/dividas', parcelamento({ cartao_conta_id: semDatas }))).status).toBe(400);
      expect((await pedir('POST', '/dividas', parcelamento({ cartao_conta_id: meu, fatura_id: faturaDoOutro }))).status).toBe(400);
      expect((await pedir('POST', '/dividas', parcelamento({ cartao_conta_id: meu, casa_id: 1 }))).status).toBe(400);
    });
  });
});
