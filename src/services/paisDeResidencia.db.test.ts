// País de residência e o espaço pessoal base, contra um Postgres de verdade
// (o DEV local), sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest paisDeResidencia

import { Client } from 'pg';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;
const db = new Client({ connectionString: URL });

import { garantirCasaPessoal } from './casaPessoal';
import { definirMoeda } from './moedaDaCasa';
import { ErroPaisDeResidencia } from './moedaDoPais';
import { definirPaisDeResidencia } from './paisDeResidencia';

descrever('país de residência (banco real)', () => {
  let ana: number;
  const casa = async (id: number) => (await db.query('SELECT nome, pais, moeda, pessoal FROM casas WHERE id = $1', [id])).rows[0];

  beforeAll(() => db.connect());
  afterAll(() => db.end());
  beforeEach(async () => {
    await db.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    ana = (await db.query('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Ana ${sufixo}`])).rows[0].id;
  });
  afterEach(() => db.query('ROLLBACK'));

  it('sem resposta, o espaço base nasce em reais (como hoje) e a chamada repetida devolve o mesmo', async () => {
    const id = await garantirCasaPessoal(db, ana);
    expect(await casa(id)).toMatchObject({ nome: 'Pessoal', pais: 'BR', moeda: 'BRL', pessoal: true });
    expect(await garantirCasaPessoal(db, ana)).toBe(id);
    const { rows } = await db.query('SELECT count(*)::int AS n FROM casas WHERE pessoal AND dono_pessoa_id = $1', [ana]);
    expect(rows[0].n).toBe(1);
  });

  it('com o país já respondido, o espaço base nasce na moeda dele', async () => {
    await db.query(`UPDATE pessoas SET pais_residencia = 'US' WHERE id = $1`, [ana]);
    const id = await garantirCasaPessoal(db, ana);
    expect(await casa(id)).toMatchObject({ nome: 'Pessoal', pais: 'US', moeda: 'USD' });
  });

  it('responder depois acerta o espaço base que ainda não tem lançamento', async () => {
    const id = await garantirCasaPessoal(db, ana);
    expect(await definirPaisDeResidencia(db, ana, 'JP')).toEqual({ pais: 'JP', espaco_atualizado: true });
    expect(await casa(id)).toMatchObject({ pais: 'JP', moeda: 'JPY' });
    expect((await db.query('SELECT pais_residencia FROM pessoas WHERE id = $1', [ana])).rows[0].pais_residencia).toBe('JP');
  });

  it('quem ainda não tinha espaço ganha o dele já no país certo', async () => {
    await definirPaisDeResidencia(db, ana, 'US');
    const id = await garantirCasaPessoal(db, ana);
    expect(await casa(id)).toMatchObject({ pais: 'US', moeda: 'USD' });
  });

  it('com lançamento no espaço, só a resposta é guardada: a moeda não muda', async () => {
    const id = await garantirCasaPessoal(db, ana);
    const cat = (await db.query('SELECT id FROM categorias LIMIT 1')).rows[0].id;
    await db.query(
      `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, descricao)
       VALUES ($1, $2, $2, $3, '2026-12-01', 'DEZ-26', 1, 'x')`,
      [id, ana, cat]
    );
    expect(await definirPaisDeResidencia(db, ana, 'US')).toEqual({ pais: 'US', espaco_atualizado: false });
    expect(await casa(id)).toMatchObject({ pais: 'BR', moeda: 'BRL' });
  });

  it('conta compartilhada em outra moeda também segura a moeda do espaço', async () => {
    const id = await garantirCasaPessoal(db, ana);
    const conta = (await db.query(`INSERT INTO cartoes_contas (nome, tipo, titular_id, moeda) VALUES ('Chase', 'debito', $1, 'BRL') RETURNING id`, [ana])).rows[0].id;
    await db.query(`INSERT INTO cartao_casa_visibilidade (cartao_id, casa_id, compartilhado) VALUES ($1, $2, true)`, [conta, id]);
    expect(await definirPaisDeResidencia(db, ana, 'US')).toEqual({ pais: 'US', espaco_atualizado: false });
    expect(await casa(id)).toMatchObject({ moeda: 'BRL' });
  });

  it('a troca de moeda da casa recusa quando há conta compartilhada em outra moeda', async () => {
    const id = await garantirCasaPessoal(db, ana);
    const conta = (await db.query(`INSERT INTO cartoes_contas (nome, tipo, titular_id, moeda) VALUES ('Itaú', 'debito', $1, 'BRL') RETURNING id`, [ana])).rows[0].id;
    await db.query(`INSERT INTO cartao_casa_visibilidade (cartao_id, casa_id, compartilhado) VALUES ($1, $2, true)`, [conta, id]);
    await expect(definirMoeda(db, ana, id, 'USD')).rejects.toThrow(/conta compartilhada/);
  });

  it('país fora da lista é recusado', async () => {
    await expect(definirPaisDeResidencia(db, ana, 'ZZ')).rejects.toBeInstanceOf(ErroPaisDeResidencia);
    await expect(definirPaisDeResidencia(db, ana, undefined)).rejects.toMatchObject({ status: 400 });
  });
});
