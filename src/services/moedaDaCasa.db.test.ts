// Moeda da casa (P2) contra um Postgres de verdade (o DEV local). Roda só com
// TESTE_DB_URL, sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest moedaDaCasa.db

import { Client } from 'pg';
import { calcularResumo } from './resumoFinanceiro';
import { clienteSuportaMoedaPorCasa, definirMoeda, erroMoedaIgualACasa, moedaDaCasa } from './moedaDaCasa';
import { sugerirCotacao } from './cotacao';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

describe('clienteSuportaMoedaPorCasa', () => {
  const req = (valor?: string) => ({ header: (nome: string) => (nome.toLowerCase() === 'x-app-suporta' ? valor : undefined) });
  it('só quem avisa no cabeçalho', () => {
    expect(clienteSuportaMoedaPorCasa(req('moeda-por-casa'))).toBe(true);
    expect(clienteSuportaMoedaPorCasa(req('outra, moeda-por-casa'))).toBe(true);
    expect(clienteSuportaMoedaPorCasa(req(undefined))).toBe(false);
    expect(clienteSuportaMoedaPorCasa(req('outra'))).toBe(false);
  });
});

descrever('moeda da casa (banco real)', () => {
  const db = new Client({ connectionString: URL });
  let admin: number;
  let membro: number;
  let casaBr: number;
  let casaUs: number;

  beforeAll(() => db.connect());
  afterAll(() => db.end());

  beforeEach(async () => {
    await db.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const pessoa = async (nome: string) => (await db.query('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`${nome} ${sufixo}`])).rows[0].id;
    admin = await pessoa('Admin');
    membro = await pessoa('Membro');
    casaBr = (await db.query(`INSERT INTO casas (nome) VALUES ($1) RETURNING id`, [`Casa BR ${sufixo}`])).rows[0].id;
    casaUs = (await db.query(`INSERT INTO casas (nome, moeda, pais) VALUES ($1, 'USD', 'US') RETURNING id`, [`Casa US ${sufixo}`])).rows[0].id;
    await db.query(
      `INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $3, 'admin'), ($2, $3, 'admin'), ($1, $4, 'membro')`,
      [casaBr, casaUs, admin, membro]
    );
  });

  afterEach(() => db.query('ROLLBACK'));

  it('casa nasce em reais; moeda e país vêm da criação', async () => {
    expect(await moedaDaCasa(db, casaBr)).toBe('BRL');
    expect(await moedaDaCasa(db, casaUs)).toBe('USD');
    expect(await moedaDaCasa(db, 999999999)).toBeNull();
  });

  it('o banco recusa moeda fora da lista', async () => {
    await expect(db.query(`UPDATE casas SET moeda = 'CAD' WHERE id = $1`, [casaBr])).rejects.toThrow();
    await db.query('ROLLBACK');
    await db.query('BEGIN');
  });

  it('troca a moeda enquanto a casa está vazia; só admin; recusa moeda inválida', async () => {
    expect(await definirMoeda(db, admin, casaBr, 'JPY')).toEqual({ id: casaBr, moeda: 'JPY' });
    expect(await moedaDaCasa(db, casaBr)).toBe('JPY');
    await expect(definirMoeda(db, membro, casaBr, 'USD')).rejects.toMatchObject({ status: 403 });
    await expect(definirMoeda(db, admin, casaBr, 'CAD')).rejects.toMatchObject({ status: 400 });
    await expect(definirMoeda(db, admin, 999999999, 'USD')).rejects.toMatchObject({ status: 403 });
  });

  it('a moeda trava depois do primeiro lançamento; repetir a mesma não é erro', async () => {
    const categoria = (await db.query(`INSERT INTO categorias (nome) VALUES ($1) RETURNING id`, [`Cat ${Date.now()}`])).rows[0].id;
    await db.query(
      `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas) VALUES ($1, $2, $2, $3, '2026-11-10', 'NOV-26', 1)`,
      [casaUs, admin, categoria]
    );
    await expect(definirMoeda(db, admin, casaUs, 'EUR')).rejects.toMatchObject({ status: 409, message: /primeiro lançamento/ });
    expect(await definirMoeda(db, admin, casaUs, 'USD')).toEqual({ id: casaUs, moeda: 'USD' });
  });

  it('lançamento em outra moeda não pode ser na moeda da casa; BRL vale numa casa em dólar', async () => {
    expect(await erroMoedaIgualACasa(db, casaBr, { moeda_original: 'BRL' })).toMatch(/mesma da casa/);
    expect(await erroMoedaIgualACasa(db, casaBr, { moeda_original: 'USD' })).toBeNull();
    expect(await erroMoedaIgualACasa(db, casaUs, { moeda_original: 'USD' })).toMatch(/mesma da casa/);
    expect(await erroMoedaIgualACasa(db, casaUs, { moeda_original: 'BRL' })).toBeNull();
    expect(await erroMoedaIgualACasa(db, undefined, { moeda_original: 'BRL' })).toBeNull(); // contrato sem casa
    expect(await erroMoedaIgualACasa(db, casaBr, 'manter')).toBeNull();
  });

  it('fora de casa em reais, a cotação sugerida é só a última confirmada (sem PTAX)', async () => {
    let chamouPtax = false;
    const buscarPtax = async () => {
      chamouPtax = true;
      return { cotacao: 5, fonte: 'ptax' as const, data_referencia: '2026-12-01' };
    };
    expect(await sugerirCotacao(db, casaUs, 'BRL', { buscarPtax, casaMoeda: 'USD' })).toEqual({ cotacao: null, fonte: null, data_referencia: null });
    expect(chamouPtax).toBe(false);
    // casa em reais continua com a PTAX de reserva
    expect((await sugerirCotacao(db, casaBr, 'USD', { buscarPtax, casaMoeda: 'BRL' })).fonte).toBe('ptax');
    // com histórico confirmado, usa a última (também numa casa em dólar)
    const categoria = (await db.query(`INSERT INTO categorias (nome) VALUES ($1) RETURNING id`, [`Cat ${Date.now()}`])).rows[0].id;
    const compra = (
      await db.query(
        `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, moeda_original, valor_original, conversao, conversao_fonte)
         VALUES ($1, $2, $2, $3, '2026-11-10', 'NOV-26', 1, 'BRL', 500, 'confirmada', 'manual') RETURNING id`,
        [casaUs, admin, categoria]
      )
    ).rows[0].id;
    await db.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, 100, '2026-11-10')`, [compra]);
    expect(await sugerirCotacao(db, casaUs, 'BRL', { buscarPtax, casaMoeda: 'USD' })).toMatchObject({ cotacao: 0.2, fonte: 'ultima_confirmada' });
  });

  it('o painel traz a moeda de cada casa e nunca soma moedas; versão antiga não recebe a casa em dólar', async () => {
    const competencia = 'NOV-26';
    const categoria = (await db.query(`INSERT INTO categorias (nome) VALUES ($1) RETURNING id`, [`Cat ${Date.now()}`])).rows[0].id;
    for (const [casa, valor] of [[casaBr, 100], [casaUs, 30]] as const) {
      const compra = (
        await db.query(
          `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas) VALUES ($1, $2, $2, $3, '2026-11-10', $4, 1) RETURNING id`,
          [casa, admin, categoria, competencia]
        )
      ).rows[0].id;
      await db.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, $2, '2026-11-10')`, [compra, valor]);
    }
    const novo = await calcularResumo(competencia, admin, 'competencia', undefined, true, db);
    const casas = Object.fromEntries(novo.casas.filter((c) => [casaBr, casaUs].includes(c.id)).map((c) => [c.id, c]));
    expect(casas[casaBr]).toMatchObject({ moeda: 'BRL', pais: 'BR' });
    expect(casas[casaUs]).toMatchObject({ moeda: 'USD', pais: 'US' });
    expect(novo.minha_parte_por_moeda.USD).toBeGreaterThanOrEqual(30);
    expect(novo.minha_parte_total).toBe(novo.minha_parte_por_moeda.BRL); // o total antigo é só reais

    const antigo = await calcularResumo(competencia, admin, 'competencia', undefined, false, db);
    expect(antigo.casas.map((c) => c.id)).toContain(casaBr);
    expect(antigo.casas.map((c) => c.id)).not.toContain(casaUs);
    expect(antigo.minha_parte_por_moeda.USD).toBeUndefined();
  });
});
