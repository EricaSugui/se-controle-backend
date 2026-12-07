// Despesas ligadas a uma linha do extrato (P6, 1:N). A tabela movimento_compras é a
// verdade; movimentos_bancarios.compra_id guarda só o primeiro vínculo (espelho).
// Plano: se-controle-workspace, docs/planos/conciliacao-1n.md.

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export type Vinculo = {
  compra_id: number;
  parcela: number | null;
  registro: {
    descricao: string | null;
    data: string;
    /** O valor da parcela ligada ou, à vista, o total da despesa. */
    valor: number | null;
    categoria_nome: string | null;
    casa_nome: string;
    total_parcelas: number | null;
    estorno_de_id: number | null;
    estorno_a_identificar: boolean;
  };
};

const numeroOuNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const centavos = (v: number) => Math.round(v * 100);

/** Os vínculos de cada linha, na ordem em que foram feitos. */
export async function lerVinculos(db: Consulta, movimentoIds: number[]): Promise<Map<number, Vinculo[]>> {
  const porMovimento = new Map<number, Vinculo[]>();
  if (movimentoIds.length === 0) return porMovimento;
  const { rows } = await db.query(
    `SELECT mc.movimento_id, mc.compra_id, mc.compra_parcela AS parcela,
            c.descricao, c.data::text AS data, cat.nome AS categoria_nome, ca.nome AS casa_nome,
            c.total_parcelas, c.estorno_de_id, c.estorno_a_identificar,
            -- ligada a uma parcela: o valor dela; à vista: o total da despesa
            (SELECT sum(p.valor) FROM parcelas p
              WHERE p.compra_id = c.id AND (mc.compra_parcela IS NULL OR p.numero_parcela = mc.compra_parcela)) AS valor
       FROM movimento_compras mc
       JOIN compras c ON c.id = mc.compra_id
       JOIN casas ca ON ca.id = c.casa_id
       LEFT JOIN categorias cat ON cat.id = c.categoria_id
      WHERE mc.movimento_id = ANY($1::int[])
      ORDER BY mc.movimento_id, mc.ordem`,
    [movimentoIds]
  );
  for (const r of rows) {
    const lista = porMovimento.get(r.movimento_id) ?? [];
    lista.push({
      compra_id: r.compra_id,
      parcela: r.parcela ?? null,
      registro: {
        descricao: r.descricao,
        data: r.data,
        valor: numeroOuNull(r.valor),
        categoria_nome: r.categoria_nome,
        casa_nome: r.casa_nome,
        total_parcelas: numeroOuNull(r.total_parcelas),
        estorno_de_id: r.estorno_de_id ?? null,
        estorno_a_identificar: r.estorno_a_identificar === true,
      },
    });
    porMovimento.set(r.movimento_id, lista);
  }
  return porMovimento;
}

/**
 * Quanto as despesas ligadas explicam da linha e quanto falta. Em valor absoluto
 * (um estorno é negativo e a linha é de entrada). Negativo: passa do valor da linha.
 */
export function resumirVinculos(valorDaLinha: number, vinculos: Vinculo[]) {
  const total = vinculos.reduce((soma, v) => soma + Math.abs(centavos(v.registro.valor ?? 0)), 0);
  return { total_ligado: total / 100, diferenca: (Math.abs(centavos(valorDaLinha)) - total) / 100 };
}

// Trechos de SQL para perguntar à tabela de vínculos o que antes se lia das colunas
// compra_id e compra_parcela da linha (removidas pela migration 033).
/** A linha tem ao menos uma despesa ligada. */
export const temDespesaSql = (alias: string) =>
  `EXISTS (SELECT 1 FROM movimento_compras mc_ WHERE mc_.movimento_id = ${alias}.id)`;
/** A linha não tem despesa ligada. */
export const semDespesaSql = (alias: string) =>
  `NOT EXISTS (SELECT 1 FROM movimento_compras mc_ WHERE mc_.movimento_id = ${alias}.id)`;
/** A primeira despesa ligada (a de menor ordem), para quem só conhece uma por linha. */
export const primeiraCompraSql = (alias: string) =>
  `(SELECT mc_.compra_id FROM movimento_compras mc_ WHERE mc_.movimento_id = ${alias}.id ORDER BY mc_.ordem LIMIT 1)`;
export const primeiraParcelaSql = (alias: string) =>
  `(SELECT mc_.compra_parcela FROM movimento_compras mc_ WHERE mc_.movimento_id = ${alias}.id ORDER BY mc_.ordem LIMIT 1)`;
