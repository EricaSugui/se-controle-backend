// Painel de administradora contra um Postgres de verdade (o DEV local). Roda só
// com TESTE_DB_URL, sempre em ROLLBACK.

import { Client } from 'pg';
import { liberar, listarLiberacoes, registrarUso, revogar, temLiberacao, usosNoMes } from './liberacoes';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

descrever('liberações (banco real)', () => {
  const db = new Client({ connectionString: URL });
  let admin: number;
  let email: string;

  beforeAll(() => db.connect());
  afterAll(() => db.end());

  beforeEach(async () => {
    await db.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    admin = (await db.query('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Admin ${sufixo}`])).rows[0].id;
    email = `fulana${sufixo}@exemplo.test`;
  });
  afterEach(() => db.query('ROLLBACK'));

  it('libera, não duplica, revoga e libera de novo, guardando o histórico', async () => {
    expect(await temLiberacao(db, 'leitura_nota', email)).toBe(false);
    const primeira = await liberar(db, 'leitura_nota', email, admin);
    expect(await liberar(db, 'leitura_nota', email, admin)).toBeNull();
    expect(await temLiberacao(db, 'leitura_nota', ` ${email.toUpperCase()} `)).toBe(true);

    expect(await revogar(db, 'leitura_nota', primeira.id, admin)).toBe(true);
    expect(await revogar(db, 'leitura_nota', primeira.id, admin)).toBe(false);
    expect(await temLiberacao(db, 'leitura_nota', email)).toBe(false);

    expect(await liberar(db, 'leitura_nota', email, admin)).not.toBeNull();
    const minhas = (await listarLiberacoes(db, 'leitura_nota')).filter((l) => l.email === email);
    expect(minhas.map((l) => l.revogado_em === null)).toEqual([true, false]);
    expect(minhas[1].revogado_por).toMatch(/^Admin /);
  });

  it('conta os usos do mês corrente', async () => {
    const antes = await usosNoMes(db, 'leitura_nota');
    await registrarUso(db, 'leitura_nota');
    await db.query(`INSERT INTO usos_de_recurso (recurso, usado_em) VALUES ('leitura_nota', now() - interval '40 days')`);
    expect(await usosNoMes(db, 'leitura_nota')).toBe(antes + 1);
  });
});
