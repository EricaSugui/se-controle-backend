// Moeda da casa (P2). Cada casa tem uma moeda; todo valor oficial é nela.
// Plano: se-controle-workspace, docs/planos/p1-p2-moeda-por-casa.md.

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export const MOEDAS_DA_CASA = ['BRL', 'USD', 'EUR', 'GBP', 'JPY'] as const;
export type MoedaDaCasa = (typeof MOEDAS_DA_CASA)[number];

export const ehMoedaDaCasa = (v: unknown): v is MoedaDaCasa => typeof v === 'string' && (MOEDAS_DA_CASA as readonly string[]).includes(v);

export class ErroMoeda extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}

/**
 * P1: o app que sabe mostrar valores em outra moeda diz isso no cabeçalho
 * `X-App-Suporta: moeda-por-casa`. Quem não diz (versão antiga) não vê as casas
 * que não são em reais, para não mostrar "R$" num valor em dólar.
 */
export function clienteSuportaMoedaPorCasa(req: PedidoComCabecalho): boolean {
  return clienteSuporta(req, 'moeda-por-casa');
}

type PedidoComCabecalho = { header: (nome: string) => string | string[] | undefined };

/** O app lista no cabeçalho `X-App-Suporta` (separado por vírgula) o que ele sabe tratar. */
export function clienteSuporta(req: PedidoComCabecalho, recurso: string): boolean {
  const valor = req.header('x-app-suporta') ?? '';
  const cabecalho = Array.isArray(valor) ? valor.join(',') : valor;
  return cabecalho.split(',').map((t) => t.trim()).includes(recurso);
}

/** Moeda da casa, ou null se a casa não existe. */
export async function moedaDaCasa(db: Consulta, casaId: number | string): Promise<MoedaDaCasa | null> {
  const { rows } = await db.query('SELECT moeda FROM casas WHERE id = $1', [casaId]);
  return rows.length === 0 ? null : (rows[0].moeda as MoedaDaCasa);
}

/** A casa já tem despesa, receita ou contrato? Aí a moeda não troca mais. */
export async function casaTemLancamentos(db: Consulta, casaId: number): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT EXISTS (SELECT 1 FROM compras WHERE casa_id = $1)
         OR EXISTS (SELECT 1 FROM receitas WHERE casa_id = $1)
         OR EXISTS (SELECT 1 FROM despesas_fixas WHERE casa_id = $1)
         OR EXISTS (SELECT 1 FROM receitas_fixas WHERE casa_id = $1) AS tem`,
    [casaId]
  );
  return rows[0].tem === true;
}

/**
 * Lançamento "em outra moeda" precisa ser em moeda diferente da casa. Recebe o
 * que `lerMoedaOriginal*` devolveu; só olha o caso preenchido. Casa desconhecida
 * (contrato sem casa) não valida: assume reais.
 */
export async function erroMoedaIgualACasa(db: Consulta, casaId: unknown, lido: unknown): Promise<string | null> {
  if (typeof lido !== 'object' || lido === null || !('moeda_original' in lido)) return null;
  if (!Number.isInteger(casaId)) return null;
  const moeda = await moedaDaCasa(db, casaId as number);
  return moeda !== null && moeda === (lido as { moeda_original: string }).moeda_original
    ? 'A moeda do lançamento é a mesma da casa: lance sem moeda original'
    : null;
}

/**
 * Troca a moeda da casa. Só admin; só enquanto a casa não tem lançamentos
 * (trocar com histórico reconverteria tudo: fora de escopo).
 */
export async function definirMoeda(db: Consulta, pessoaId: number, casaId: number, moeda: unknown): Promise<{ id: number; moeda: MoedaDaCasa }> {
  if (!ehMoedaDaCasa(moeda)) throw new ErroMoeda(400, `moeda deve ser uma de: ${MOEDAS_DA_CASA.join(', ')}`);
  const { rows: admin } = await db.query(`SELECT 1 FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = $2 AND papel = 'admin'`, [casaId, pessoaId]);
  if (admin.length === 0) throw new ErroMoeda(403, 'Apenas admins da casa podem mudar a moeda');
  const atual = await moedaDaCasa(db, casaId);
  if (atual === null) throw new ErroMoeda(404, 'Casa não encontrada');
  if (atual === moeda) return { id: casaId, moeda };
  // espaço pessoal extra ("Espaço dólar" etc.): a moeda é a razão de ele existir
  const { rows: tipo } = await db.query("SELECT pessoal, nome FROM casas WHERE id = $1", [casaId]);
  if (tipo[0]?.pessoal === true && tipo[0].nome !== 'Pessoal') {
    throw new ErroMoeda(409, 'A moeda de um espaço por moeda não muda. Use o espaço da outra moeda.');
  }
  // o espaço base não assume a moeda de um espaço extra que a pessoa já tem
  const { rows: igual } = await db.query(
    `SELECT 1 FROM casas c JOIN casas b ON b.dono_pessoa_id = c.dono_pessoa_id AND b.pessoal AND b.id <> c.id
      WHERE c.id = $1 AND c.pessoal AND b.moeda = $2 LIMIT 1`,
    [casaId, moeda]
  );
  if (igual.length > 0) throw new ErroMoeda(409, 'Você já tem um espaço pessoal nessa moeda. Use o espaço dela.');
  if (await casaTemLancamentos(db, casaId)) {
    throw new ErroMoeda(409, 'A moeda não pode mudar depois do primeiro lançamento. Crie outra casa na moeda desejada.');
  }
  // conta compartilhada com a casa tem de ser da mesma moeda dela (conta com moeda)
  const { rows: contas } = await db.query(
    `SELECT 1 FROM cartao_casa_visibilidade v JOIN cartoes_contas cc ON cc.id = v.cartao_id
      WHERE v.casa_id = $1 AND v.compartilhado AND cc.moeda <> $2 LIMIT 1`,
    [casaId, moeda]
  );
  if (contas.length > 0) throw new ErroMoeda(409, 'Há conta compartilhada com esta casa em outra moeda. Pare de compartilhá-la antes de mudar a moeda.');
  await db.query('UPDATE casas SET moeda = $2 WHERE id = $1', [casaId, moeda]);
  return { id: casaId, moeda };
}
