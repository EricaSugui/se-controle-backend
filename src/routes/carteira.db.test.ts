// Carteira de dinheiro vivo, pelas rotas, contra um Postgres de verdade (o DEV
// local, com a migration 037), sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest carteira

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
import { transferenciasCandidatas } from '../services/extrato/transferencia';

descrever('carteira de dinheiro vivo (banco real)', () => {
  let servidor: ReturnType<typeof app.listen>;
  let ana: number;
  let bia: number;
  let semLogin: number;
  let casa: number;
  let categoria: number;
  let dinheiro: number;
  let pix: number;
  let banco: number;

  const um = async (sql: string, params: unknown[] = []) => (await db.query(sql, params as any[])).rows[0];
  const pedir = async (metodo: string, caminho: string, corpo?: unknown, suporta?: string) => {
    const { port } = servidor.address() as AddressInfo;
    const r = await fetch(`http://127.0.0.1:${port}${caminho}`, {
      method: metodo,
      headers: { 'Content-Type': 'application/json', ...(suporta ? { 'X-App-Suporta': suporta } : {}) },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
    });
    return { status: r.status, corpo: (await r.json().catch(() => null)) as any };
  };

  const despesa = (extra: Record<string, unknown> = {}) => ({
    casa_id: casa, pessoa_id: ana, categoria_id: categoria, forma_pagamento_id: dinheiro,
    data: '2026-11-10', competencia: 'NOV-26', valor_parcela: 10, ...extra,
  });
  const carteiraDe = async (pessoa: number): Promise<number | undefined> =>
    (await um(`SELECT id FROM cartoes_contas WHERE titular_id = $1 AND tipo = 'dinheiro' AND moeda = 'BRL'`, [pessoa]))?.id;
  const contaDa = async (compraId: number): Promise<number | null> =>
    (await um('SELECT cartao_conta_id FROM compras WHERE id = $1', [compraId])).cartao_conta_id;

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
    const comLogin = async (nome: string) =>
      (await um(`INSERT INTO pessoas (nome, supabase_user_id, pais_residencia) VALUES ($1, gen_random_uuid(), 'BR') RETURNING id`, [`${nome} ${sufixo}`])).id;
    ana = await comLogin('Ana');
    bia = await comLogin('Bia');
    semLogin = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Caio ${sufixo}`])).id;
    casa = (await um(`INSERT INTO casas (nome, moeda) VALUES ($1, 'BRL') RETURNING id`, [`Casa ${sufixo}`])).id;
    await db.query(
      `INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($1, $3, 'membro'), ($1, $4, 'membro')`,
      [casa, ana, bia, semLogin]
    );
    categoria = (await um('SELECT id FROM categorias LIMIT 1')).id;
    dinheiro = (await um('SELECT id FROM formas_pagamento WHERE usa_carteira LIMIT 1')).id;
    pix = (await um(`SELECT id FROM formas_pagamento WHERE nome = 'PIX'`)).id;
    banco = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Banco', 'debito', $1) RETURNING id`, [ana])).id;
    quemChama = ana;
  });
  afterEach(() => db.query('ROLLBACK'));

  it('/auth/me cria uma só carteira', async () => {
    await pedir('GET', '/auth/me');
    await pedir('GET', '/auth/me');
    const { total } = await um(`SELECT count(*)::int AS total FROM cartoes_contas WHERE titular_id = $1 AND tipo = 'dinheiro'`, [ana]);
    expect(total).toBe(1);
  });

  it('gasto em dinheiro sem conta sai da carteira de quem lança', async () => {
    const { status, corpo } = await pedir('POST', '/compras', despesa());
    expect(status).toBe(201);
    expect(await contaDa(corpo.id)).toBe(await carteiraDe(ana));
  });

  const autorizar = async (dono: number, quem: number[]) => {
    const antes = quemChama;
    quemChama = dono;
    await pedir('GET', '/auth/me');
    const r = await pedir('PUT', `/cartoes-contas/${await carteiraDe(dono)}`, { gestores_ids: quem });
    quemChama = antes;
    return r;
  };

  it('"dinheiro de quem" só vale com a autorização de quem é dono da carteira', async () => {
    const semAutorizacao = await pedir('POST', '/compras', despesa({ dinheiro_de_pessoa_id: bia }));
    expect(semAutorizacao.status).toBe(400);
    expect(semAutorizacao.corpo.erro).toMatch(/não autorizou/);

    expect((await autorizar(bia, [ana])).status).toBe(200);
    const daBia = await pedir('POST', '/compras', despesa({ dinheiro_de_pessoa_id: bia }));
    expect(daBia.status).toBe(201);
    expect(await contaDa(daBia.corpo.id)).toBe(await carteiraDe(bia));

    expect((await pedir('POST', '/compras', despesa({ dinheiro_de_pessoa_id: semLogin }))).status).toBe(400);
    const outraForma = despesa({ forma_pagamento_id: pix, cartao_conta_id: banco, dinheiro_de_pessoa_id: bia });
    expect((await pedir('POST', '/compras', outraForma)).status).toBe(400);
  });

  it('quem foi autorizado vê a carteira com o nome e o saldo, e não muda a autorização', async () => {
    await autorizar(bia, [ana]);
    const daBia = await carteiraDe(bia);
    const hoje = new Date().toISOString().slice(0, 10);
    expect((await pedir('PUT', `/cartoes-contas/${daBia}`, { saldo_base: 100, saldo_base_data: '2026-01-01' })).status).toBe(200);
    await pedir('POST', '/compras', despesa({ dinheiro_de_pessoa_id: bia, data: '2026-01-02', competencia: 'JAN-26' }));
    expect(hoje > '2026-01-02').toBe(true);

    const lista = await pedir('GET', '/cartoes-contas', undefined, 'carteira');
    const vista = lista.corpo.find((c: any) => c.id === daBia);
    expect(vista.nome).toMatch(/^Carteira de Bia/);
    expect(vista).toMatchObject({ papel: 'gestor', saldo_atual: 90 });
    expect(vista).not.toHaveProperty('carteira_desde');
    expect((await pedir('PUT', `/cartoes-contas/${daBia}`, { gestores_ids: [] })).status).toBe(403);
  });

  it('cada correção do valor na mão fica no histórico, com o esperado e quem corrigiu', async () => {
    await autorizar(bia, [ana]);
    const daBia = await carteiraDe(bia);
    const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    quemChama = bia;
    await pedir('PUT', `/cartoes-contas/${daBia}`, { saldo_base: 100, saldo_base_data: hoje });
    quemChama = ana;
    const gasto = (await pedir('POST', '/compras', despesa({ dinheiro_de_pessoa_id: bia, data: hoje, valor_parcela: 30 }))).corpo.id;
    await db.query(`UPDATE compras SET created_at = now() + interval '1 minute' WHERE id = $1`, [gasto]);
    await pedir('PUT', `/cartoes-contas/${daBia}`, { saldo_base: 65, saldo_base_data: hoje });
    await pedir('PUT', `/cartoes-contas/${daBia}`, { gestores_ids: [] }); // não é correção de valor (e é recusado)

    const historico = await pedir('GET', `/cartoes-contas/${daBia}/ajustes-da-carteira`);
    expect(historico.status).toBe(200);
    expect(historico.corpo).toHaveLength(2);
    expect(historico.corpo[0]).toMatchObject({ valor_anterior: 100, valor_novo: 65, esperado: 70, diferenca: -5 });
    expect(historico.corpo[0].feito_por_nome).toMatch(/^Ana/);
    expect(historico.corpo[1]).toMatchObject({ valor_novo: 100, esperado: null, diferenca: null });
    expect(historico.corpo[1].feito_por_nome).toMatch(/^Bia/);

    quemChama = semLogin;
    expect((await pedir('GET', `/cartoes-contas/${daBia}/ajustes-da-carteira`)).status).toBe(404);
    quemChama = ana;
    expect((await pedir('GET', `/cartoes-contas/${banco}/ajustes-da-carteira`)).status).toBe(400);
  });

  it('o gasto lançado depois de informar o valor desconta na hora, mesmo com a data do dia', async () => {
    await pedir('GET', '/auth/me');
    const carteira = await carteiraDe(ana);
    const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    const lancar = async (valor: number, data = hoje) =>
      (await pedir('POST', '/compras', despesa({ valor_parcela: valor, data }))).corpo.id;
    // no teste tudo corre numa transação só: a hora de cada lançamento é posta à mão
    const lancadoEm = (id: number, quando: string) => db.query(`UPDATE compras SET created_at = now() + $2::interval WHERE id = $1`, [id, quando]);
    const saldo = async () =>
      (await pedir('GET', '/cartoes-contas', undefined, 'carteira')).corpo.find((c: any) => c.id === carteira).saldo_atual;

    await lancadoEm(await lancar(7), '-1 hour'); // já estava no valor contado
    await pedir('PUT', `/cartoes-contas/${carteira}`, { saldo_base: 100, saldo_base_data: hoje });
    expect(await saldo()).toBe(100);

    await lancadoEm(await lancar(30), '1 minute');
    expect(await saldo()).toBe(70);
    await lancadoEm(await lancar(5, '2026-01-02'), '1 minute'); // data anterior: já estava contado
    expect(await saldo()).toBe(70);
    await lancadoEm(await lancar(90), '1 minute');
    expect(await saldo()).toBe(-20);
  });

  describe('saque e depósito à mão', () => {
    const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
    const mover = (origem: number | undefined, destino: number | undefined, valor: number, data = hoje) =>
      pedir('POST', '/transferencias', { conta_origem_id: origem, conta_destino_id: destino, valor, data });
    const saldoDe = async (id: number | undefined) =>
      (await pedir('GET', '/cartoes-contas', undefined, 'carteira')).corpo.find((c: any) => c.id === id).saldo_atual;
    let carteira: number;

    beforeEach(async () => {
      await pedir('GET', '/auth/me');
      carteira = (await carteiraDe(ana))!;
      await pedir('PUT', `/cartoes-contas/${carteira}`, { saldo_base: 100, saldo_base_data: hoje });
    });

    // no teste tudo corre numa transação só: o lançamento é posto depois do valor na mão
    const depois = (id: number) => db.query(`UPDATE transferencias SET created_at = now() + interval '1 minute' WHERE id = $1`, [id]);

    it('muda o saldo da carteira na hora, aparece na lista e se desfaz', async () => {
      const saque = await mover(banco, carteira, 50);
      expect(saque.status).toBe(201);
      await depois(saque.corpo.id);
      expect(await saldoDe(carteira)).toBe(150);
      const deposito = await mover(carteira, banco, 200);
      await depois(deposito.corpo.id);
      expect(await saldoDe(carteira)).toBe(-50);

      const lista = await pedir('GET', `/transferencias?carteira_id=${carteira}`);
      expect(lista.corpo.map((t: any) => [t.tipo, t.valor, t.conta_nome, t.pode_desfazer])).toEqual([
        ['deposito', 200, 'Banco', true],
        ['saque', 50, 'Banco', true],
      ]);

      expect((await pedir('DELETE', `/transferencias/${deposito.corpo.id}`)).status).toBe(204);
      expect(await saldoDe(carteira)).toBe(150);
      expect((await pedir('DELETE', `/transferencias/${deposito.corpo.id}`)).status).toBe(404);
    });

    it('recusa conta alheia, duas contas do banco, valor zero e data futura', async () => {
      const outraDoBanco = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Poupança', 'aplicacao', $1) RETURNING id`, [ana])).id;
      const daBia = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Banco da Bia', 'debito', $1) RETURNING id`, [bia])).id;
      expect((await mover(daBia, carteira, 10)).status).toBe(404);
      expect((await mover(banco, outraDoBanco, 10)).status).toBe(400);
      expect((await mover(banco, carteira, 0)).status).toBe(400);
      expect((await mover(banco, carteira, 10, '2099-01-01')).status).toBe(400);
    });

    it('recusa saque de conta em outra moeda', async () => {
      const emDolar = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id, moeda) VALUES ('Conta em dólar', 'debito', $1, 'USD') RETURNING id`, [ana])).id;
      const recusado = await mover(emDolar, carteira, 20);
      expect(recusado.status).toBe(400);
      expect(recusado.corpo.erro).toMatch(/mesma moeda/);
    });

    it('quem não alcança a carteira não lista nem desfaz', async () => {
      const saque = await mover(banco, carteira, 50);
      quemChama = bia;
      expect((await pedir('GET', `/transferencias?carteira_id=${carteira}`)).status).toBe(404);
      expect((await pedir('DELETE', `/transferencias/${saque.corpo.id}`)).status).toBe(404);
    });

    it('a linha do extrato importada depois é oferecida para o mesmo saque', async () => {
      const saque = await mover(banco, carteira, 50);
      const lote = (await um(`INSERT INTO importacoes_extrato (cartao_conta_id, importado_por_id, formato) VALUES ($1, $2, 'ofx') RETURNING id`, [banco, ana])).id;
      const linha = (await um(
        `INSERT INTO movimentos_bancarios (cartao_conta_id, chave_natural, data_lancamento, valor, descricao, chave_memoria, primeira_importacao_id)
         VALUES ($1, $2, $3, -50, 'SAQUE', 'saque', $4) RETURNING id`,
        [banco, `teste-${Date.now()}`, hoje, lote]
      )).id;
      const candidatas = await transferenciasCandidatas(db, ana, banco, [linha]);
      expect(candidatas.get(linha)?.map((c) => c.id)).toEqual([saque.corpo.id]);
    });
  });

  it('boleto pago em dinheiro fica na carteira escolhida; sem conta, fica sem conta', async () => {
    await pedir('GET', '/auth/me');
    const carteira = await carteiraDe(ana);
    const boleto = (await um(`SELECT id FROM formas_pagamento WHERE aceita_carteira AND NOT usa_carteira AND lower(nome) = 'boleto'`)).id;

    const naLoterica = await pedir('POST', '/compras', despesa({ forma_pagamento_id: boleto, cartao_conta_id: carteira }));
    expect(naLoterica.status).toBe(201);
    expect(await contaDa(naLoterica.corpo.id)).toBe(carteira);

    const semConta = await pedir('POST', '/compras', despesa({ forma_pagamento_id: boleto, cartao_conta_id: null }));
    expect(await contaDa(semConta.corpo.id)).toBeNull();

    await autorizar(bia, [ana]);
    const daBia = await pedir('POST', '/compras', despesa({ forma_pagamento_id: boleto, dinheiro_de_pessoa_id: bia }));
    expect(await contaDa(daBia.corpo.id)).toBe(await carteiraDe(bia));

    // PIX continua sem aceitar a carteira
    const pixNaCarteira = await pedir('POST', '/compras', despesa({ forma_pagamento_id: pix, cartao_conta_id: carteira }));
    expect(await contaDa(pixNaCarteira.corpo.id)).toBeNull();
    expect((await pedir('POST', '/compras', despesa({ forma_pagamento_id: pix, dinheiro_de_pessoa_id: bia }))).status).toBe(400);
  });

  it('respeita a conta informada que não é carteira', async () => {
    const { corpo } = await pedir('POST', '/compras', despesa({ cartao_conta_id: banco }));
    expect(await contaDa(corpo.id)).toBe(banco);
  });

  it('na edição, quem administra não troca a carteira de quem lançou', async () => {
    quemChama = bia;
    const { corpo } = await pedir('POST', '/compras', despesa());
    const daBia = await carteiraDe(bia);
    quemChama = ana;
    expect((await pedir('PUT', `/compras/${corpo.id}`, despesa({ cartao_conta_id: daBia, valor_parcela: 12 }))).status).toBe(200);
    expect(await contaDa(corpo.id)).toBe(daBia);
    // app antigo, que não vê a carteira, manda a conta vazia
    expect((await pedir('PUT', `/compras/${corpo.id}`, despesa({ cartao_conta_id: null }))).status).toBe(200);
    expect(await contaDa(corpo.id)).toBe(daBia);
  });

  it('trocar a forma na edição tira ou põe a carteira', async () => {
    const { corpo } = await pedir('POST', '/compras', despesa({ forma_pagamento_id: pix, cartao_conta_id: banco }));
    // o app reenvia a conta que estava
    await pedir('PUT', `/compras/${corpo.id}`, despesa({ cartao_conta_id: banco }));
    const carteira = await carteiraDe(ana);
    expect(await contaDa(corpo.id)).toBe(carteira);

    await pedir('PUT', `/compras/${corpo.id}`, despesa({ forma_pagamento_id: null, cartao_conta_id: carteira }));
    expect(await contaDa(corpo.id)).toBeNull();
  });

  it('gasto em dinheiro anterior à carteira continua sem conta ao ser editado', async () => {
    const antiga = (await um(
      `INSERT INTO compras (casa_id, pessoa_id, categoria_id, forma_pagamento_id, data, competencia, lancado_por_id)
       VALUES ($1, $2, $3, $4, '2026-11-01', 'NOV-26', $2) RETURNING id`,
      [casa, ana, categoria, dinheiro]
    )).id;
    expect((await pedir('PUT', `/compras/${antiga}`, despesa({ cartao_conta_id: null }))).status).toBe(200);
    expect(await contaDa(antiga)).toBeNull();
  });

  it('a lista mostra de quem é a carteira só para os outros', async () => {
    const { corpo } = await pedir('POST', '/compras', despesa());
    expect((await pedir('GET', `/compras/${corpo.id}`)).corpo.cartao_conta_nome).toBe('Carteira');
    await pedir('POST', `/compras/${corpo.id}/estornos`, { valor: 1, data: '2026-11-11' });
    expect((await pedir('GET', `/compras/${corpo.id}`)).corpo.estornos[0].cartao_conta_nome).toBe('Carteira');
    quemChama = bia;
    const vista = (await pedir('GET', `/compras/${corpo.id}`)).corpo;
    expect(vista.cartao_conta_nome).toMatch(/^Carteira de Ana/);
    expect(vista.estornos[0].cartao_conta_nome).toMatch(/^Carteira de Ana/);
  });

  it('receita entra na própria carteira, não na de outra pessoa', async () => {
    await pedir('GET', '/auth/me');
    quemChama = bia;
    await pedir('GET', '/auth/me');
    quemChama = ana;
    const receita = async (pessoa: number) => ({
      casa_id: casa, pessoa_id: ana, valor_liquido: 10, data: '2026-11-10', competencia: 'NOV-26',
      conta_destino_id: await carteiraDe(pessoa),
    });
    expect((await pedir('POST', '/receitas', await receita(ana))).status).toBe(201);
    expect((await pedir('POST', '/receitas', await receita(bia))).status).toBe(400);
  });

  it('carteira: só vem para o app que a conhece, e só muda o saldo de partida', async () => {
    await pedir('GET', '/auth/me');
    const carteira = await carteiraDe(ana);
    const ids = async (suporta?: string) => (await pedir('GET', '/cartoes-contas', undefined, suporta)).corpo.map((c: any) => c.id);
    expect(await ids()).not.toContain(carteira);
    expect(await ids('carteira')).toContain(carteira);

    const saldo = await pedir('PUT', `/cartoes-contas/${carteira}`, { saldo_base: 80, saldo_base_data: '2026-11-10', nome: 'Outro nome' });
    expect(saldo.status).toBe(200);
    expect(saldo.corpo).toMatchObject({ nome: 'Carteira', saldo_base: 80 });
    expect((await pedir('PUT', `/cartoes-contas/${carteira}`, { nome: 'Outro nome' })).status).toBe(400);
    expect((await pedir('PATCH', `/cartoes-contas/${carteira}/desativar`)).status).toBe(400);
    const compartilhar = await pedir('POST', `/cartoes-contas/${carteira}/visibilidade`, { casa_id: casa, compartilhado: true });
    expect(compartilhar.status).toBe(400);
  });
});
