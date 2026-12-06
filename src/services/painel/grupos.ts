// Painel de administradora: grupos, seus membros e os recursos de cada um, e a
// contagem de uso dos recursos.
//
// Regra do painel: quem administra não vê dado financeiro nem arquivo de
// ninguém. Por isso este serviço só lê as tabelas de grupos, usos_de_recurso e
// o nome de quem fez a mudança (conferido em routes/admin.test.ts).

type Consulta = { query: (sql: string, valores?: unknown[]) => Promise<{ rows: any[] }> };

export const RECURSOS = [
  { codigo: 'leitura_nota', nome: 'Leitura da nota' },
  { codigo: 'envio_comprovante', nome: 'Envio de comprovantes' },
] as const;
export type Recurso = (typeof RECURSOS)[number]['codigo'];
export const ehRecurso = (valor: unknown): valor is Recurso => RECURSOS.some((r) => r.codigo === valor);

export function normalizarEmail(valor: unknown): string | null {
  if (typeof valor !== 'string') return null;
  const email = valor.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email) ? email : null;
}

export function normalizarNome(valor: unknown): string | null {
  if (typeof valor !== 'string') return null;
  const nome = valor.replace(/\s+/g, ' ').trim();
  return nome !== '' && nome.length <= 60 ? nome : null;
}

/** O e-mail está em algum grupo (não excluído) com o recurso ligado. */
export async function temRecurso(db: Consulta, recurso: Recurso, email: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1
       FROM grupo_membros m
       JOIN grupos g ON g.id = m.grupo_id AND g.excluido_em IS NULL
       JOIN grupo_recursos r ON r.grupo_id = g.id AND r.desligado_em IS NULL
      WHERE r.recurso = $1 AND m.email = $2 AND m.removido_em IS NULL
      LIMIT 1`,
    [recurso, email.trim().toLowerCase()]
  );
  return rows.length > 0;
}

/** Os grupos existentes, com recursos ligados, membros atuais e os que saíram. */
export async function listarGrupos(db: Consulta) {
  const { rows: grupos } = await db.query('SELECT id, nome FROM grupos WHERE excluido_em IS NULL ORDER BY criado_em, id');
  const { rows: recursos } = await db.query('SELECT grupo_id, recurso FROM grupo_recursos WHERE desligado_em IS NULL');
  const { rows: membros } = await db.query(
    `SELECT m.id, m.grupo_id, m.email, m.adicionado_em, quem.nome AS adicionado_por, m.removido_em, outro.nome AS removido_por
       FROM grupo_membros m
       LEFT JOIN pessoas quem ON quem.id = m.adicionado_por_id
       LEFT JOIN pessoas outro ON outro.id = m.removido_por_id
      ORDER BY COALESCE(m.removido_em, m.adicionado_em) DESC, m.id DESC`
  );
  return grupos.map((g) => {
    const dele = membros.filter((m) => m.grupo_id === g.id).map(({ grupo_id, ...m }) => m);
    return {
      id: g.id as number,
      nome: g.nome as string,
      recursos: recursos.filter((r) => r.grupo_id === g.id).map((r) => r.recurso as Recurso),
      membros: dele.filter((m) => !m.removido_em),
      removidos: dele.filter((m) => m.removido_em),
    };
  });
}

export async function grupoExiste(db: Consulta, grupoId: number): Promise<boolean> {
  const { rows } = await db.query('SELECT 1 FROM grupos WHERE id = $1 AND excluido_em IS NULL', [grupoId]);
  return rows.length > 0;
}

/** null: já há um grupo com esse nome. */
export async function criarGrupo(db: Consulta, nome: string, adminId: number) {
  const { rows } = await db.query(
    `INSERT INTO grupos (nome, criado_por_id) VALUES ($1, $2)
     ON CONFLICT (lower(nome)) WHERE excluido_em IS NULL DO NOTHING
     RETURNING id, nome`,
    [nome, adminId]
  );
  return rows[0] ?? null;
}

/** O grupo sai da lista e deixa de dar acesso; o registro fica. */
export async function excluirGrupo(db: Consulta, grupoId: number, adminId: number): Promise<boolean> {
  const { rows } = await db.query(
    'UPDATE grupos SET excluido_em = now(), excluido_por_id = $2 WHERE id = $1 AND excluido_em IS NULL RETURNING id',
    [grupoId, adminId]
  );
  return rows.length > 0;
}

/** null: o e-mail já está no grupo. */
export async function adicionarMembro(db: Consulta, grupoId: number, email: string, adminId: number) {
  const { rows } = await db.query(
    `INSERT INTO grupo_membros (grupo_id, email, adicionado_por_id) VALUES ($1, $2, $3)
     ON CONFLICT (grupo_id, email) WHERE removido_em IS NULL DO NOTHING
     RETURNING id, email, adicionado_em`,
    [grupoId, email, adminId]
  );
  return rows[0] ?? null;
}

/** false: não havia esse membro no grupo. */
export async function removerMembro(db: Consulta, grupoId: number, membroId: number, adminId: number): Promise<boolean> {
  const { rows } = await db.query(
    `UPDATE grupo_membros SET removido_em = now(), removido_por_id = $3
      WHERE id = $2 AND grupo_id = $1 AND removido_em IS NULL
     RETURNING id`,
    [grupoId, membroId, adminId]
  );
  return rows.length > 0;
}

/** Ligar o que já está ligado (ou desligar o desligado) não muda nada. */
export async function definirRecurso(db: Consulta, grupoId: number, recurso: Recurso, ligado: boolean, adminId: number): Promise<void> {
  if (ligado) {
    await db.query(
      `INSERT INTO grupo_recursos (grupo_id, recurso, ligado_por_id) VALUES ($1, $2, $3)
       ON CONFLICT (grupo_id, recurso) WHERE desligado_em IS NULL DO NOTHING`,
      [grupoId, recurso, adminId]
    );
  } else {
    await db.query(
      `UPDATE grupo_recursos SET desligado_em = now(), desligado_por_id = $3
        WHERE grupo_id = $1 AND recurso = $2 AND desligado_em IS NULL`,
      [grupoId, recurso, adminId]
    );
  }
}

export async function registrarUso(db: Consulta, recurso: Recurso): Promise<void> {
  await db.query('INSERT INTO usos_de_recurso (recurso) VALUES ($1)', [recurso]);
}

/** Usos no mês corrente (a cota gratuita da Azure é por mês). */
export async function usosNoMes(db: Consulta, recurso: Recurso): Promise<number> {
  const { rows } = await db.query(
    `SELECT count(*)::int AS total FROM usos_de_recurso WHERE recurso = $1 AND usado_em >= date_trunc('month', now())`,
    [recurso]
  );
  return rows[0].total;
}
