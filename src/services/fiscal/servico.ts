// Despesas dedutíveis (P3, C4a/b). Plano: se-controle-workspace,
// docs/planos/comprovantes.md, seção 13.
//
// Agnóstico por país: a natureza fiscal é um catálogo por país, a casa tem
// país, e a categoria apenas SUGERE a natureza. A decisão final fica na
// despesa. Hoje só o Brasil tem catálogo; casa de país sem catálogo não
// oferece a marcação.

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export class ErroFiscal extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}

/** Países que a casa pode ter. Ter um país não obriga a ter catálogo fiscal. */
// ZZ = "várias / automático" (casa com notas de países diferentes); não tem catálogo fiscal
export const PAISES = ['BR', 'US', 'JP', 'ZZ'] as const;
export type Pais = (typeof PAISES)[number];
export const ehPais = (v: unknown): v is Pais => typeof v === 'string' && (PAISES as readonly string[]).includes(v);

export type StatusFiscal = 'dedutivel' | 'nao_dedutivel';

export async function exigirMembro(db: Consulta, pessoaId: number, casaId: number) {
  const { rows } = await db.query(
    `SELECT c.pais FROM casas c JOIN casa_pessoas cp ON cp.casa_id = c.id AND cp.pessoa_id = $2 WHERE c.id = $1`,
    [casaId, pessoaId]
  );
  if (rows.length === 0) throw new ErroFiscal(403, 'Você não é membro desta casa');
  return { pais: rows[0].pais as string };
}

/** Naturezas do país da casa, cada uma com as categorias que a sugerem. Vazio = país sem catálogo. */
export async function listarNaturezas(db: Consulta, pessoaId: number, casaId: number) {
  const { pais } = await exigirMembro(db, pessoaId, casaId);
  const { rows } = await db.query(
    `SELECT n.id, n.codigo, n.nome,
            COALESCE(array_agg(l.categoria_id ORDER BY l.categoria_id) FILTER (WHERE l.categoria_id IS NOT NULL), '{}') AS categoria_ids
       FROM naturezas_fiscais n
       LEFT JOIN categorias_naturezas_fiscais l ON l.natureza_fiscal_id = n.id
      WHERE n.pais = $1 AND n.ativo
      GROUP BY n.id
      ORDER BY n.nome`,
    [pais]
  );
  return { pais, naturezas: rows as { id: number; codigo: string; nome: string; categoria_ids: number[] }[] };
}

/** País fiscal da casa. Só admin da casa. */
export async function definirPais(db: Consulta, pessoaId: number, casaId: number, pais: unknown) {
  if (!ehPais(pais)) throw new ErroFiscal(400, `pais deve ser um de: ${PAISES.join(', ')}`);
  const { rows } = await db.query(`SELECT 1 FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = $2 AND papel = 'admin'`, [casaId, pessoaId]);
  if (rows.length === 0) throw new ErroFiscal(403, 'Apenas admins da casa podem mudar o país');
  const { rows: atualizada } = await db.query('UPDATE casas SET pais = $2 WHERE id = $1 RETURNING id, pais', [casaId, pais]);
  if (atualizada.length === 0) throw new ErroFiscal(404, 'Casa não encontrada');
  // trocar de país invalida as marcações já feitas com a natureza do país antigo
  await db.query(
    `UPDATE compras SET fiscal_status = NULL, natureza_fiscal_id = NULL, beneficiario_id = NULL
      WHERE casa_id = $1 AND natureza_fiscal_id IN (SELECT id FROM naturezas_fiscais WHERE pais <> $2)`,
    [casaId, pais]
  );
  return atualizada[0] as { id: number; pais: Pais };
}

export type EntradaDecisao = {
  /** null volta a "sem revisão". */
  fiscal_status: StatusFiscal | null;
  /** Dedutível: omitida, vale a sugerida pela categoria (se for uma só). */
  natureza_fiscal_id?: number | null;
  beneficiario_id?: number | null;
};

/**
 * Decisão final de uma despesa. Qualquer membro da casa decide (não mexe em
 * valores, parcelas nem acerto). Não toca nas parcelas: por isso é uma rota
 * própria, não o PUT da despesa.
 */
export async function decidir(db: Consulta, pessoaId: number, compraId: number, e: EntradaDecisao) {
  const { rows } = await db.query(
    `SELECT c.id, c.casa_id, c.categoria_id, casa.pais
       FROM compras c
       JOIN casas casa ON casa.id = c.casa_id
       JOIN casa_pessoas cp ON cp.casa_id = c.casa_id AND cp.pessoa_id = $2
      WHERE c.id = $1 AND c.status = 'ativa'`,
    [compraId, pessoaId]
  );
  if (rows.length === 0) throw new ErroFiscal(404, 'Despesa não encontrada');
  const despesa = rows[0] as { casa_id: number; categoria_id: number; pais: string };

  if (e.fiscal_status !== null && e.fiscal_status !== 'dedutivel' && e.fiscal_status !== 'nao_dedutivel') {
    throw new ErroFiscal(400, "fiscal_status deve ser 'dedutivel', 'nao_dedutivel' ou null");
  }

  let naturezaId: number | null = null;
  let beneficiarioId: number | null = null;
  if (e.fiscal_status === 'dedutivel') {
    const { naturezas } = await listarNaturezas(db, pessoaId, despesa.casa_id);
    if (naturezas.length === 0) throw new ErroFiscal(400, 'Este país ainda não tem naturezas fiscais cadastradas.');
    if (e.natureza_fiscal_id != null) {
      if (!naturezas.some((n) => n.id === e.natureza_fiscal_id)) throw new ErroFiscal(400, 'Essa natureza fiscal não existe para o país da casa.');
      naturezaId = e.natureza_fiscal_id;
    } else {
      // omitida: a que a categoria sugere, se for uma só; senão a pessoa escolhe
      const sugeridas = naturezas.filter((n) => n.categoria_ids.includes(despesa.categoria_id));
      if (sugeridas.length !== 1) throw new ErroFiscal(400, 'Escolha a natureza fiscal (a categoria não indica uma só).');
      naturezaId = sugeridas[0].id;
    }
    if (e.beneficiario_id != null) {
      const { rows: membro } = await db.query('SELECT 1 FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = $2', [despesa.casa_id, e.beneficiario_id]);
      if (membro.length === 0) throw new ErroFiscal(400, 'O beneficiário precisa ser uma pessoa desta casa.');
      beneficiarioId = e.beneficiario_id;
    }
  }

  const { rows: salva } = await db.query(
    `UPDATE compras SET fiscal_status = $2, natureza_fiscal_id = $3, beneficiario_id = $4 WHERE id = $1
     RETURNING id, fiscal_status, natureza_fiscal_id, beneficiario_id`,
    [compraId, e.fiscal_status, naturezaId, beneficiarioId]
  );
  return salva[0] as { id: number; fiscal_status: StatusFiscal | null; natureza_fiscal_id: number | null; beneficiario_id: number | null };
}

export type FiltroRevisao = {
  casaId: number;
  ano: number;
  /** pendentes: sem decisão e com natureza sugerida pela categoria (padrão). */
  situacao?: 'pendentes' | 'dedutiveis' | 'nao_dedutiveis' | 'todas';
  beneficiarioId?: number;
};

/**
 * Despesas do ano que a categoria sugere como possivelmente dedutíveis, ou
 * que já foram decididas. É a tela "Revisar dedutíveis". Só despesas das
 * naturezas do país da casa.
 */
export async function revisao(db: Consulta, pessoaId: number, f: FiltroRevisao) {
  const { pais } = await exigirMembro(db, pessoaId, f.casaId);
  if (!Number.isInteger(f.ano) || f.ano < 1990 || f.ano > 2100) throw new ErroFiscal(400, 'ano inválido');
  const situacao = f.situacao ?? 'pendentes';

  const params: unknown[] = [f.casaId, pais, `${f.ano}-01-01`, `${f.ano}-12-31`];
  let filtro = '';
  if (f.beneficiarioId !== undefined) filtro = ` AND c.beneficiario_id = $${params.push(f.beneficiarioId)}`;

  const { rows } = await db.query(
    `SELECT c.id, c.data::text AS data, c.descricao, cat.nome AS categoria_nome, c.pessoa_id, pe.nome AS pessoa_nome,
            (SELECT sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id) AS valor,
            c.moeda_original, c.valor_original, c.conversao,
            c.fiscal_status, c.natureza_fiscal_id, c.beneficiario_id, be.nome AS beneficiario_nome,
            (SELECT n.id FROM categorias_naturezas_fiscais l JOIN naturezas_fiscais n ON n.id = l.natureza_fiscal_id
              WHERE l.categoria_id = c.categoria_id AND n.pais = $2 AND n.ativo ORDER BY n.id LIMIT 1) AS natureza_sugerida_id,
            (SELECT count(*)::int FROM comprovantes x WHERE x.compra_id = c.id AND x.ativo) AS comprovantes,
            (SELECT count(*)::int FROM comprovantes x WHERE x.compra_id = c.id AND x.ativo AND x.documento_emitente IS NOT NULL) AS comprovantes_com_emitente
       FROM compras c
       LEFT JOIN categorias cat ON cat.id = c.categoria_id
       LEFT JOIN pessoas pe ON pe.id = c.pessoa_id
       LEFT JOIN pessoas be ON be.id = c.beneficiario_id
      WHERE c.casa_id = $1 AND c.status = 'ativa' AND c.data BETWEEN $3 AND $4${filtro}
        AND c.estorno_de_id IS NULL AND NOT c.estorno_a_identificar
        AND (c.fiscal_status IS NOT NULL OR EXISTS (
              SELECT 1 FROM categorias_naturezas_fiscais l JOIN naturezas_fiscais n ON n.id = l.natureza_fiscal_id
               WHERE l.categoria_id = c.categoria_id AND n.pais = $2 AND n.ativo))
      ORDER BY c.data, c.id`,
    params
  );

  const itens = rows.map((r) => ({
    ...r,
    valor: r.valor == null ? null : Number(r.valor),
    valor_original: r.valor_original == null ? null : Number(r.valor_original),
  }));
  const resumo = {
    pendentes: itens.filter((i) => i.fiscal_status === null).length,
    dedutiveis: itens.filter((i) => i.fiscal_status === 'dedutivel').length,
    nao_dedutiveis: itens.filter((i) => i.fiscal_status === 'nao_dedutivel').length,
  };
  const mostra = (i: (typeof itens)[number]) =>
    situacao === 'todas' ||
    (situacao === 'pendentes' && i.fiscal_status === null) ||
    (situacao === 'dedutiveis' && i.fiscal_status === 'dedutivel') ||
    (situacao === 'nao_dedutiveis' && i.fiscal_status === 'nao_dedutivel');
  return { pais, ano: f.ano, resumo, itens: itens.filter(mostra) };
}
