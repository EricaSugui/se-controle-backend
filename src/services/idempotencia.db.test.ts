// Idempotência contra um Postgres de verdade (o DEV local, com a migration 039).
// Diferente dos outros testes de banco, aqui há COMMIT de verdade, porque a
// simultaneidade só aparece com duas conexões; os dados criados são apagados no fim.
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest idempotencia.db

import { Pool, type PoolClient } from 'pg';
import { ErroIdempotencia, guardarResposta, limparAntigas, reiniciarControleDeLimpeza, reservar } from './idempotencia';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

const KEY = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const RESUMO = (c: string) => c.repeat(64).slice(0, 64);

descrever('idempotência (banco real)', () => {
  const pool = new Pool({ connectionString: URL, max: 4 });
  let ana: number;
  let bia: number;

  beforeAll(async () => {
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    ana = (await pool.query('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`IdemAna ${sufixo}`])).rows[0].id;
    bia = (await pool.query('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`IdemBia ${sufixo}`])).rows[0].id;
  });
  afterAll(async () => {
    await pool.query('DELETE FROM pessoas WHERE id = ANY($1)', [[ana, bia]]); // a chave sai por CASCADE
    await pool.end();
  });

  const transacao = async <T>(fazer: (c: PoolClient) => Promise<T>): Promise<T> => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const r = await fazer(c);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  };

  it('sem chave: não reserva nada', async () => {
    const r = await transacao((c) => reservar(c, ana, undefined, RESUMO('a')));
    expect(r.tipo).toBe('sem_chave');
  });

  it('mesma chave e mesmo conteúdo: devolve a resposta guardada', async () => {
    const primeira = await transacao(async (c) => {
      const r = await reservar(c, ana, KEY(1), RESUMO('a'));
      await guardarResposta(c, ana, r, 201, { id: 7 });
      return r;
    });
    expect(primeira.tipo).toBe('nova');
    const segunda = await transacao((c) => reservar(c, ana, KEY(1), RESUMO('a')));
    expect(segunda).toEqual({ tipo: 'repetida', status: 201, resposta: { id: 7 } });
  });

  it('mesma chave com outro conteúdo: 422', async () => {
    await transacao(async (c) => guardarResposta(c, ana, await reservar(c, ana, KEY(2), RESUMO('a')), 201, { id: 1 }));
    await expect(transacao((c) => reservar(c, ana, KEY(2), RESUMO('b')))).rejects.toMatchObject({ status: 422 });
  });

  it('falha na primeira tentativa: a chave não é consumida', async () => {
    await expect(transacao(async (c) => {
      await reservar(c, ana, KEY(3), RESUMO('a'));
      throw new Error('o lançamento falhou');
    })).rejects.toThrow('falhou');
    const r = await transacao((c) => reservar(c, ana, KEY(3), RESUMO('a')));
    expect(r.tipo).toBe('nova');
  });

  it('a mesma chave de outra pessoa é independente', async () => {
    await transacao(async (c) => guardarResposta(c, ana, await reservar(c, ana, KEY(4), RESUMO('a')), 201, { id: 1 }));
    const r = await transacao((c) => reservar(c, bia, KEY(4), RESUMO('a')));
    expect(r.tipo).toBe('nova');
  });

  it('duas simultâneas: a segunda espera a primeira e recebe a resposta dela', async () => {
    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await a.query('BEGIN');
      const primeira = await reservar(a, ana, KEY(5), RESUMO('a'));
      expect(primeira.tipo).toBe('nova');

      await b.query('BEGIN');
      let terminou = false;
      const segunda = reservar(b, ana, KEY(5), RESUMO('a')).then((r) => { terminou = true; return r; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(terminou).toBe(false); // ainda esperando a primeira

      await guardarResposta(a, ana, primeira, 201, { id: 99 });
      await a.query('COMMIT');
      expect(await segunda).toEqual({ tipo: 'repetida', status: 201, resposta: { id: 99 } });
      await b.query('ROLLBACK');
    } finally {
      a.release();
      b.release();
    }
  });

  it('duas simultâneas, a primeira falha: a segunda grava normalmente', async () => {
    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await a.query('BEGIN');
      await reservar(a, ana, KEY(6), RESUMO('a'));
      await b.query('BEGIN');
      const segunda = reservar(b, ana, KEY(6), RESUMO('a'));
      await new Promise((resolve) => setTimeout(resolve, 200));
      await a.query('ROLLBACK');
      expect((await segunda).tipo).toBe('nova');
      await b.query('ROLLBACK');
    } finally {
      a.release();
      b.release();
    }
  });

  it('o erro de conteúdo diferente é ErroIdempotencia', async () => {
    await transacao(async (c) => guardarResposta(c, ana, await reservar(c, ana, KEY(7), RESUMO('a')), 201, {}));
    await expect(transacao((c) => reservar(c, ana, KEY(7), RESUMO('c')))).rejects.toBeInstanceOf(ErroIdempotencia);
  });

  const existe = async (chave: string) =>
    (await pool.query('SELECT 1 FROM requisicoes_idempotentes WHERE pessoa_id = $1 AND chave = $2', [ana, chave])).rowCount === 1;
  const envelhecer = (chave: string, dias: number) =>
    pool.query(`UPDATE requisicoes_idempotentes SET criada_em = now() - ($3 || ' days')::interval WHERE pessoa_id = $1 AND chave = $2`, [ana, chave, String(dias)]);

  it('limpeza: apaga o que passou de 7 dias e guarda o resto', async () => {
    await transacao(async (c) => guardarResposta(c, ana, await reservar(c, ana, KEY(20), RESUMO('a')), 201, {}));
    await transacao(async (c) => guardarResposta(c, ana, await reservar(c, ana, KEY(21), RESUMO('a')), 201, {}));
    await envelhecer(KEY(20), 8);
    await envelhecer(KEY(21), 6);
    await transacao((c) => limparAntigas(c));
    expect(await existe(KEY(20))).toBe(false);
    expect(await existe(KEY(21))).toBe(true);
  });

  it('limpeza: roda de carona numa reserva nova, uma vez por hora', async () => {
    await transacao(async (c) => guardarResposta(c, ana, await reservar(c, ana, KEY(22), RESUMO('a')), 201, {}));
    await envelhecer(KEY(22), 9);
    reiniciarControleDeLimpeza();
    await transacao((c) => reservar(c, ana, KEY(23), RESUMO('a')));
    expect(await existe(KEY(22))).toBe(false);
    // dentro da hora, não limpa de novo
    await transacao(async (c) => guardarResposta(c, ana, await reservar(c, ana, KEY(24), RESUMO('a')), 201, {}));
    await envelhecer(KEY(24), 9);
    await transacao((c) => reservar(c, ana, KEY(25), RESUMO('a')));
    expect(await existe(KEY(24))).toBe(true);
  });
});
