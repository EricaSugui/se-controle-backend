// Painel de administradora: liberações de recursos restritos e contagem de uso.
//
// Regra do painel: quem administra não vê dado financeiro nem arquivo de
// ninguém. Por isso este serviço só lê liberacoes, usos_de_recurso e o nome de
// quem liberou (conferido em routes/admin.test.ts).

type Consulta = { query: (sql: string, valores?: unknown[]) => Promise<{ rows: any[] }> };

export type Recurso = 'leitura_nota';

export function normalizarEmail(valor: unknown): string | null {
  if (typeof valor !== 'string') return null;
  const email = valor.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email) ? email : null;
}

export async function temLiberacao(db: Consulta, recurso: Recurso, email: string): Promise<boolean> {
  const { rows } = await db.query(
    'SELECT 1 FROM liberacoes WHERE recurso = $1 AND email = $2 AND revogado_em IS NULL',
    [recurso, email.trim().toLowerCase()]
  );
  return rows.length > 0;
}

/** As ativas primeiro (a mais nova no alto), depois as revogadas. */
export async function listarLiberacoes(db: Consulta, recurso: Recurso) {
  const { rows } = await db.query(
    `SELECT l.id, l.email, l.liberado_em, quem.nome AS liberado_por, l.revogado_em, outro.nome AS revogado_por
       FROM liberacoes l
       LEFT JOIN pessoas quem ON quem.id = l.liberado_por_id
       LEFT JOIN pessoas outro ON outro.id = l.revogado_por_id
      WHERE l.recurso = $1
      ORDER BY (l.revogado_em IS NOT NULL), COALESCE(l.revogado_em, l.liberado_em) DESC, l.id DESC`,
    [recurso]
  );
  return rows;
}

/** null: o e-mail já está liberado. */
export async function liberar(db: Consulta, recurso: Recurso, email: string, adminId: number) {
  const { rows } = await db.query(
    `INSERT INTO liberacoes (recurso, email, liberado_por_id) VALUES ($1, $2, $3)
     ON CONFLICT (recurso, email) WHERE revogado_em IS NULL DO NOTHING
     RETURNING id, email, liberado_em`,
    [recurso, email, adminId]
  );
  return rows[0] ?? null;
}

/** false: não havia liberação ativa com esse id. */
export async function revogar(db: Consulta, recurso: Recurso, id: number, adminId: number): Promise<boolean> {
  const { rows } = await db.query(
    `UPDATE liberacoes SET revogado_em = now(), revogado_por_id = $3
      WHERE id = $2 AND recurso = $1 AND revogado_em IS NULL
     RETURNING id`,
    [recurso, id, adminId]
  );
  return rows.length > 0;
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
