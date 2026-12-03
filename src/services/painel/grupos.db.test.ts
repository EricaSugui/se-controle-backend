// Grupos do painel contra um Postgres de verdade (o DEV local). Roda só com
// TESTE_DB_URL, sempre em ROLLBACK.

import { Client } from 'pg';
import { adicionarMembro, criarGrupo, definirRecurso, excluirGrupo, listarGrupos, registrarUso, removerMembro, temRecurso, usosNoMes } from './grupos';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

descrever('grupos (banco real)', () => {
  const db = new Client({ connectionString: URL });
  let admin: number;
  let email: string;
  let nome: string;

  beforeAll(() => db.connect());
  afterAll(() => db.end());

  beforeEach(async () => {
    await db.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    admin = (await db.query('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Admin ${sufixo}`])).rows[0].id;
    email = `fulana${sufixo}@exemplo.test`;
    nome = `Grupo ${sufixo}`;
  });
  afterEach(() => db.query('ROLLBACK'));

  const meu = async (id: number) => (await listarGrupos(db)).find((g) => g.id === id)!;
  const pode = () => temRecurso(db, 'leitura_nota', email);

  it('o acesso exige estar no grupo e o recurso ligado nele', async () => {
    const grupo = await criarGrupo(db, nome, admin);
    const membro = await adicionarMembro(db, grupo.id, email, admin);
    expect(await pode()).toBe(false);

    await definirRecurso(db, grupo.id, 'leitura_nota', true, admin);
    await definirRecurso(db, grupo.id, 'leitura_nota', true, admin); // repetir não duplica
    expect(await temRecurso(db, 'leitura_nota', ` ${email.toUpperCase()} `)).toBe(true);

    await definirRecurso(db, grupo.id, 'leitura_nota', false, admin);
    expect(await pode()).toBe(false);
    await definirRecurso(db, grupo.id, 'leitura_nota', true, admin);

    expect(await removerMembro(db, grupo.id, membro.id, admin)).toBe(true);
    expect(await removerMembro(db, grupo.id, membro.id, admin)).toBe(false);
    expect(await pode()).toBe(false);
  });

  it('não duplica membro, e quem sai e volta deixa histórico', async () => {
    const grupo = await criarGrupo(db, nome, admin);
    const primeiro = await adicionarMembro(db, grupo.id, email, admin);
    expect(await adicionarMembro(db, grupo.id, email, admin)).toBeNull();
    await removerMembro(db, grupo.id, primeiro.id, admin);
    expect(await adicionarMembro(db, grupo.id, email, admin)).not.toBeNull();

    const g = await meu(grupo.id);
    expect(g.membros.map((m) => m.email)).toEqual([email]);
    expect(g.removidos).toHaveLength(1);
    expect(g.removidos[0].removido_por).toMatch(/^Admin /);
  });

  it('grupo excluído deixa de dar acesso e libera o nome', async () => {
    const grupo = await criarGrupo(db, nome, admin);
    expect(await criarGrupo(db, nome.toUpperCase(), admin)).toBeNull();
    await adicionarMembro(db, grupo.id, email, admin);
    await definirRecurso(db, grupo.id, 'leitura_nota', true, admin);
    expect(await pode()).toBe(true);

    expect(await excluirGrupo(db, grupo.id, admin)).toBe(true);
    expect(await pode()).toBe(false);
    expect(await meu(grupo.id)).toBeUndefined();
    expect(await criarGrupo(db, nome, admin)).not.toBeNull();
  });

  it('conta os usos do mês corrente', async () => {
    const antes = await usosNoMes(db, 'leitura_nota');
    await registrarUso(db, 'leitura_nota');
    await db.query(`INSERT INTO usos_de_recurso (recurso, usado_em) VALUES ('leitura_nota', now() - interval '40 days')`);
    expect(await usosNoMes(db, 'leitura_nota')).toBe(antes + 1);
  });
});
