// Lista, caixa e detalhe dizem se a despesa já entrou num acerto e quem a lançou;
// a receita, quem lançou e a conta (HTTP real, banco real, sempre em ROLLBACK):
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest comprasAcerto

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

descrever('despesa em acerto na lista (banco real)', () => {
  let servidor: ReturnType<typeof app.listen>;
  let ana: number;
  let bia: number;
  let casa: number;
  let livre: number;
  let acertada: number;
  let nomeAna: string;

  const um = async (sql: string, params: unknown[] = []) => (await db.query(sql, params as any[])).rows[0];
  const chamar = async (caminho: string) => {
    const { port } = servidor.address() as AddressInfo;
    const r = await fetch(`http://127.0.0.1:${port}${caminho}`);
    return { status: r.status, corpo: (await r.json().catch(() => null)) as any };
  };
  const compra = async (descricao: string) => {
    const { id } = await um(
      `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, descricao)
       VALUES ($1, $2, $2, (SELECT id FROM categorias LIMIT 1), '2026-11-10', 'NOV-26', 1, $3) RETURNING id`,
      [casa, ana, descricao]
    );
    await db.query(`INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, 50, '2026-11-10')`, [id]);
    return id as number;
  };
  const acertar = async (compraId: number, em: string, contada = true) => {
    const { id } = await um(
      `INSERT INTO acertos (casa_id, confirmado_por_id, confirmado_em, moeda, precisao_moeda, nome_casa_snapshot, nome_arquivo_base, idempotency_key)
       VALUES ($1, $2, $3, 'BRL', 2, 'Casa', 'casa', $4) RETURNING id`,
      [casa, ana, em, `chave-${compraId}-${em}`]
    );
    await db.query(
      `INSERT INTO acerto_despesas (acerto_id, origem_id, descricao_snapshot, data, competencia, valor, pessoa_id, nome_pessoa_snapshot, modo_acerto, contada)
       VALUES ($1, $2, 'x', '2026-11-10', 'NOV-26', 50, $3, 'Ana', 'competencia', $4)`,
      [id, compraId, ana, contada]
    );
  };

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
    nomeAna = `Ana ${sufixo}`;
    ana = (await um(`INSERT INTO pessoas (nome, supabase_user_id, pais_residencia) VALUES ($1, gen_random_uuid(), 'BR') RETURNING id`, [nomeAna])).id;
    bia = (await um(`INSERT INTO pessoas (nome, supabase_user_id, pais_residencia) VALUES ($1, gen_random_uuid(), 'BR') RETURNING id`, [`Bia ${sufixo}`])).id;
    casa = (await um(`INSERT INTO casas (nome, moeda) VALUES ($1, 'BRL') RETURNING id`, [`Casa ${sufixo}`])).id;
    await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($1, $3, 'membro')`, [casa, ana, bia]);
    livre = await compra('Livre');
    acertada = await compra('Acertada');
    await acertar(acertada, '2026-11-30 10:00');
    await acertar(acertada, '2026-12-05 09:00');
    quemChama = bia;
  });
  afterEach(() => db.query('ROLLBACK'));

  const daCasa = (linhas: any[]) => linhas.filter((l) => l.casa_id === casa);

  it('a lista marca a acertada, com o acerto mais recente, e diz quem lançou', async () => {
    const { status, corpo } = await chamar('/compras?competencia=NOV-26');
    expect(status).toBe(200);
    const porId = new Map(daCasa(corpo).map((l: any) => [l.id, l]));
    expect(porId.get(livre)).toMatchObject({ em_acerto: false, acerto_em: null, lancado_por_nome: nomeAna, pode_editar: false });
    const a = porId.get(acertada);
    expect(a).toMatchObject({ em_acerto: true, lancado_por_nome: nomeAna });
    expect(new Date(a.acerto_em).getDate()).toBe(5);
  });

  it('o caixa e o detalhe trazem o mesmo', async () => {
    const caixa = await chamar('/compras/caixa?de=2026-11-01&ate=2026-11-30');
    const linha = daCasa(caixa.corpo).find((l: any) => l.compra_id === acertada);
    expect(linha).toMatchObject({ em_acerto: true, lancado_por_id: ana, lancado_por_nome: nomeAna });
    expect(linha.acerto_em).not.toBeNull();
    const detalhe = await chamar(`/compras/${livre}`);
    expect(detalhe.corpo).toMatchObject({ em_acerto: false, acerto_em: null, lancado_por_nome: nomeAna });
  });

  it('linha de acerto não contada não marca a despesa', async () => {
    const outra = await compra('Fora da conta');
    await acertar(outra, '2026-12-01 08:00', false);
    const { corpo } = await chamar(`/compras/${outra}`);
    expect(corpo).toMatchObject({ em_acerto: false, acerto_em: null });
  });

  it('a receita diz quem lançou e em que conta entrou, na lista e no detalhe', async () => {
    const conta = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Conta salário', 'debito', $1) RETURNING id`, [ana])).id;
    const receita = (await um(
      `INSERT INTO receitas (casa_id, pessoa_id, lancado_por_id, valor_liquido, data, competencia, conta_destino_id)
       VALUES ($1, $2, $2, 3000, '2026-11-05', 'NOV-26', $3) RETURNING id`,
      [casa, ana, conta]
    )).id;
    const lista = await chamar('/receitas?competencia=NOV-26');
    expect(lista.corpo.find((r: any) => r.id === receita)).toMatchObject({ lancado_por_nome: nomeAna, conta_destino_nome: 'Conta salário' });
    const detalhe = await chamar(`/receitas/${receita}`);
    expect(detalhe.corpo).toMatchObject({ lancado_por_nome: nomeAna, conta_destino_nome: 'Conta salário', pode_editar: false });
  });
});
