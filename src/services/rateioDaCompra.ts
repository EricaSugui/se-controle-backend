// "Quem paga" de uma despesa: rateio próprio da compra (compra_pagadores), que
// no acerto vale acima do combinado da casa. Vai junto no POST e no PUT da
// compra:
//   omitido      mantém o que existe (app antigo não apaga o rateio);
//   null ou []   volta ao padrão da casa;
//   lista        uma pessoa (100%) ou várias, com percentuais somando 100.

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export type Pagador = { pessoa_id: number; percentual: number };

export function lerPagadores(corpo: unknown): 'manter' | Pagador[] | { erro: string } {
  const valor = (corpo as { pagadores?: unknown } | undefined)?.pagadores;
  if (valor === undefined) return 'manter';
  if (valor === null) return [];
  if (!Array.isArray(valor)) return { erro: 'pagadores deve ser uma lista' };

  const lista: Pagador[] = [];
  for (const item of valor) {
    const { pessoa_id, percentual } = (item ?? {}) as { pessoa_id?: unknown; percentual?: unknown };
    if (!Number.isInteger(pessoa_id)) return { erro: 'pagadores: pessoa_id inválido' };
    if (lista.some((p) => p.pessoa_id === pessoa_id)) return { erro: 'pagadores: pessoa repetida' };
    // sozinha, a pessoa paga tudo
    const pct = valor.length === 1 && (percentual === undefined || percentual === null) ? 100 : percentual;
    if (typeof pct !== 'number' || !Number.isFinite(pct) || pct <= 0 || pct > 100) {
      return { erro: 'pagadores: percentual deve ser maior que 0 e no máximo 100' };
    }
    lista.push({ pessoa_id: pessoa_id as number, percentual: Math.round(pct * 100) / 100 });
  }
  if (lista.length > 0 && Math.abs(lista.reduce((s, p) => s + p.percentual, 0) - 100) >= 0.01) {
    return { erro: 'pagadores: os percentuais devem somar 100' };
  }
  return lista;
}

/** A casa precisa usar rateio, e quem paga precisa ser membro dela. */
export async function erroNosPagadores(db: Db, casaId: unknown, lista: Pagador[]): Promise<string | null> {
  if (lista.length === 0) return null;
  const { rows: casa } = await db.query('SELECT usa_custeio, pessoal FROM casas WHERE id = $1', [casaId]);
  if (casa[0]?.pessoal || casa[0]?.usa_custeio === false) return 'Esta casa não usa rateio entre pessoas';
  const { rows } = await db.query(
    'SELECT count(*)::int AS n FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = ANY($2::int[])',
    [casaId, lista.map((p) => p.pessoa_id)]
  );
  return rows[0]?.n === lista.length ? null : 'Quem paga precisa ser membro desta casa';
}

export async function gravarPagadores(db: Db, compraId: number, lista: Pagador[]): Promise<void> {
  await db.query('DELETE FROM compra_pagadores WHERE compra_id = $1', [compraId]);
  for (const p of lista) {
    await db.query('INSERT INTO compra_pagadores (compra_id, pessoa_id, percentual) VALUES ($1, $2, $3)', [
      compraId,
      p.pessoa_id,
      p.percentual,
    ]);
  }
}

/** Quem mudou a compra de casa não leva junto um rateio de quem não é de lá. */
export async function descartarPagadoresDeFora(db: Db, compraId: number, casaId: unknown): Promise<void> {
  await db.query(
    `DELETE FROM compra_pagadores WHERE compra_id = $1 AND EXISTS (
       SELECT 1 FROM compra_pagadores x WHERE x.compra_id = $1
          AND x.pessoa_id NOT IN (SELECT pessoa_id FROM casa_pessoas WHERE casa_id = $2))`,
    [compraId, casaId]
  );
}

export async function pagadoresDaCompra(db: Db, compraId: number) {
  const { rows } = await db.query(
    `SELECT cp.pessoa_id, p.nome, cp.percentual
       FROM compra_pagadores cp JOIN pessoas p ON p.id = cp.pessoa_id
      WHERE cp.compra_id = $1 ORDER BY cp.id`,
    [compraId]
  );
  return rows.map((r) => ({ pessoa_id: r.pessoa_id, nome: r.nome, percentual: r.percentual === null ? null : Number(r.percentual) }));
}
