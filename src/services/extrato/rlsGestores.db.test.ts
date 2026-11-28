// RLS de quem gerencia a conta e das tabelas do extrato, contra um Postgres
// de verdade (o DEV local), simulando um usuário da API REST do Supabase
// (role authenticated + claims do JWT). Roda só com TESTE_DB_URL:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest rlsGestores.db
//
// Tudo acontece dentro de BEGIN ... ROLLBACK.

import { randomUUID } from 'crypto';
import { Client } from 'pg';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

descrever('RLS: quem gerencia a conta (banco real)', () => {
  const db = new Client({ connectionString: URL });
  const uid = { titular: randomUUID(), gestor: randomUUID(), estranho: randomUUID() };
  let id: { titular: number; gestor: number; estranho: number; conta: number };

  beforeAll(() => db.connect());
  afterAll(() => db.end());

  beforeEach(async () => {
    await db.query('BEGIN');
    const criar = async (nome: string, u: string) =>
      (await db.query('INSERT INTO pessoas (nome, supabase_user_id) VALUES ($1, $2) RETURNING id', [`${nome} ${u}`, u])).rows[0].id;
    const titular = await criar('Titular', uid.titular);
    const gestor = await criar('Gestor', uid.gestor);
    const estranho = await criar('Estranho', uid.estranho);
    const conta = (
      await db.query(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Conta', 'debito', $1) RETURNING id`, [titular])
    ).rows[0].id;
    await db.query('INSERT INTO cartao_conta_gestores (cartao_conta_id, pessoa_id, concedido_por_id) VALUES ($1, $2, $3)', [conta, gestor, titular]);
    id = { titular, gestor, estranho, conta };
  });

  afterEach(() => db.query('ROLLBACK'));

  // Executa como usuário autenticado e volta ao papel do backend no fim.
  async function como<T>(quem: keyof typeof uid, fn: () => Promise<T>): Promise<T> {
    await db.query('SAVEPOINT como');
    await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: uid[quem], role: 'authenticated' })]);
    await db.query('SET LOCAL ROLE authenticated');
    try {
      const r = await fn();
      await db.query('RELEASE SAVEPOINT como');
      return r;
    } catch (err) {
      await db.query('ROLLBACK TO SAVEPOINT como');
      throw err;
    } finally {
      await db.query('RESET ROLE');
    }
  }

  it('quem gerencia vê e edita a conta', async () => {
    const vistas = await como('gestor', () => db.query('SELECT id FROM cartoes_contas WHERE id = $1', [id.conta]));
    expect(vistas.rows).toHaveLength(1);
    const editadas = await como('gestor', () => db.query(`UPDATE cartoes_contas SET nome = 'Novo' WHERE id = $1`, [id.conta]));
    expect(editadas.rowCount).toBe(1);
  });

  it('quem gerencia não troca o titular (trigger)', async () => {
    await expect(
      como('gestor', () => db.query('UPDATE cartoes_contas SET titular_id = $1 WHERE id = $2', [id.gestor, id.conta]))
    ).rejects.toThrow(/Só o titular pode trocar o titular/);
  });

  it('pela API REST nem o titular passa a conta adiante (já era assim; a transferência é pelo backend)', async () => {
    await expect(
      como('titular', () => db.query('UPDATE cartoes_contas SET titular_id = $1 WHERE id = $2', [id.estranho, id.conta]))
    ).rejects.toThrow(/row-level security/);
  });

  it('o backend (sem pessoa) não é barrado pelo trigger', async () => {
    const r = await db.query('UPDATE cartoes_contas SET titular_id = $1 WHERE id = $2', [id.gestor, id.conta]);
    expect(r.rowCount).toBe(1);
  });

  it('quem não tem relação com a conta não vê nem edita', async () => {
    const vistas = await como('estranho', () => db.query('SELECT id FROM cartoes_contas WHERE id = $1', [id.conta]));
    expect(vistas.rows).toHaveLength(0);
    const editadas = await como('estranho', () => db.query(`UPDATE cartoes_contas SET nome = 'X' WHERE id = $1`, [id.conta]));
    expect(editadas.rowCount).toBe(0);
  });

  it('só o titular mexe na lista de quem gerencia', async () => {
    await expect(
      como('gestor', () =>
        db.query('INSERT INTO cartao_conta_gestores (cartao_conta_id, pessoa_id, concedido_por_id) VALUES ($1, $2, $3)', [id.conta, id.estranho, id.gestor])
      )
    ).rejects.toThrow(/row-level security/);
    const removidas = await como('gestor', () => db.query('DELETE FROM cartao_conta_gestores WHERE cartao_conta_id = $1', [id.conta]));
    expect(removidas.rowCount).toBe(0);
    const pelo_titular = await como('titular', () => db.query('DELETE FROM cartao_conta_gestores WHERE cartao_conta_id = $1', [id.conta]));
    expect(pelo_titular.rowCount).toBe(1);
  });

  it('tabelas do extrato ficam fechadas para a API, até para o titular', async () => {
    for (const tabela of ['importacoes_extrato', 'movimentos_bancarios', 'importacao_movimentos']) {
      const r = await como('titular', () => db.query(`SELECT * FROM ${tabela}`));
      expect(r.rows).toHaveLength(0);
    }
    await expect(
      como('titular', () =>
        db.query(
          `INSERT INTO importacoes_extrato (cartao_conta_id, importado_por_id, formato) VALUES ($1, $2, 'ofx')`,
          [id.conta, id.titular]
        )
      )
    ).rejects.toThrow(/row-level security/);
  });
});
