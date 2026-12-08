// Espaço pessoal por moeda, contra um Postgres de verdade (o DEV local), sempre
// em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest espacoPorMoeda

import { Client } from 'pg';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;
const db = new Client({ connectionString: URL });

import { garantirCasaPessoal } from './casaPessoal';
import { criarEspacoDaMoeda, ErroEspaco, ehNomeDeEspacoPorMoeda } from './espacoPorMoeda';
import { definirMoeda } from './moedaDaCasa';
import { definirPaisDeResidencia } from './paisDeResidencia';
import { calcularResumo } from './resumoFinanceiro';

descrever('espaço pessoal por moeda (banco real)', () => {
  let ana: number;
  let base: number;
  const casa = async (id: number) => (await db.query('SELECT nome, pessoal, moeda, pais, usa_custeio FROM casas WHERE id = $1', [id])).rows[0];

  beforeAll(() => db.connect());
  afterAll(() => db.end());
  beforeEach(async () => {
    await db.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    ana = (await db.query('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Ana ${sufixo}`])).rows[0].id;
    base = await garantirCasaPessoal(db, ana);
  });
  afterEach(() => db.query('ROLLBACK'));

  it('cria o espaço extra da moeda: pessoal, só da pessoa, sem custeio, com nome amigável', async () => {
    const r = await criarEspacoDaMoeda(db, ana, 'USD');
    expect(r.criado).toBe(true);
    expect(await casa(r.id)).toMatchObject({ nome: 'Espaço dólar', pessoal: true, moeda: 'USD', pais: 'US', usa_custeio: false });
    const { rows } = await db.query('SELECT pessoa_id, papel FROM casa_pessoas WHERE casa_id = $1', [r.id]);
    expect(rows).toEqual([{ pessoa_id: ana, papel: 'admin' }]);
  });

  it('é idempotente por pessoa e moeda', async () => {
    const a = await criarEspacoDaMoeda(db, ana, 'USD');
    const b = await criarEspacoDaMoeda(db, ana, 'USD');
    expect(b).toEqual({ id: a.id, criado: false, nome: 'Espaço dólar' });
  });

  it('se o espaço base já é da moeda, devolve o base, sem criar outro', async () => {
    const r = await criarEspacoDaMoeda(db, ana, 'BRL');
    expect(r).toEqual({ id: base, criado: false, nome: 'Pessoal' });
    const { rows } = await db.query('SELECT count(*)::int AS n FROM casas WHERE pessoal AND dono_pessoa_id = $1', [ana]);
    expect(rows[0].n).toBe(1);
  });

  it('chamar garantirCasaPessoal com extras devolve sempre o base', async () => {
    await criarEspacoDaMoeda(db, ana, 'USD');
    await criarEspacoDaMoeda(db, ana, 'EUR');
    expect(await garantirCasaPessoal(db, ana)).toBe(base);
  });

  it('um espaço por moeda: cada moeda tem o seu nome', async () => {
    const nomes: Record<string, string> = { USD: 'Espaço dólar', EUR: 'Espaço euro', GBP: 'Espaço libra', JPY: 'Espaço iene' };
    for (const [moeda, nome] of Object.entries(nomes)) {
      expect((await criarEspacoDaMoeda(db, ana, moeda)).nome).toBe(nome);
    }
  });

  it('moeda desconhecida é recusada', async () => {
    await expect(criarEspacoDaMoeda(db, ana, 'XXX')).rejects.toMatchObject({ status: 400 });
  });

  it('o espaço extra não troca de moeda', async () => {
    const r = await criarEspacoDaMoeda(db, ana, 'USD');
    await expect(definirMoeda(db, ana, r.id, 'BRL')).rejects.toBeInstanceOf(Error);
    await expect(definirMoeda(db, ana, r.id, 'BRL')).rejects.toMatchObject({ status: 409 });
  });

  it('o base não vira a moeda de um espaço extra que já existe', async () => {
    await criarEspacoDaMoeda(db, ana, 'USD');
    await expect(definirMoeda(db, ana, base, 'USD')).rejects.toMatchObject({ status: 409 });
  });

  it('responder o país não muda o base para a moeda de um extra que já existe', async () => {
    await criarEspacoDaMoeda(db, ana, 'USD');
    expect(await definirPaisDeResidencia(db, ana, 'US')).toEqual({ pais: 'US', espaco_atualizado: false });
    expect((await casa(base)).moeda).toBe('BRL');
  });

  it('o painel só traz o espaço extra para o app que sabe tratá-lo', async () => {
    const extra = (await criarEspacoDaMoeda(db, ana, 'BRL')).id; // o base já é BRL: nada novo
    expect(extra).toBe(base);
    const dolar = (await criarEspacoDaMoeda(db, ana, 'USD')).id;
    const ids = async (incluirExtras: boolean) => (await calcularResumo('DEZ-26', ana, 'caixa', undefined, true, db, incluirExtras)).casas.map((c: any) => c.id);
    expect(await ids(true)).toEqual(expect.arrayContaining([base, dolar]));
    expect(await ids(false)).toEqual([base]);
  });

  it('reconhece os nomes reservados dos espaços por moeda', () => {
    expect(ehNomeDeEspacoPorMoeda('Espaço dólar')).toBe(true);
    expect(ehNomeDeEspacoPorMoeda('  espaco REAL ')).toBe(true);
    expect(ehNomeDeEspacoPorMoeda('Espaço da família')).toBe(false);
    expect(ehNomeDeEspacoPorMoeda('Casa')).toBe(false);
  });

  it('o índice permite um pessoal por pessoa e moeda e recusa o segundo na mesma moeda', async () => {
    await db.query('SAVEPOINT s');
    await expect(db.query(`INSERT INTO casas (nome, pessoal, dono_pessoa_id, moeda) VALUES ('Outro', true, $1, 'BRL')`, [ana])).rejects.toMatchObject({ code: '23505' });
    await db.query('ROLLBACK TO s');
  });
});
