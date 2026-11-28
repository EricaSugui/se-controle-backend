// Revisão de um lote: as linhas com a decisão atual e, nas pendentes,
// sugestões e candidatos. Tudo aqui sugere; nada é decidido sem a pessoa.
// Plano: se-controle-workspace, docs/planos/importacao-extrato-p4a.md, seção 5.

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export type Filtro = 'todos' | 'pendentes' | 'resolvidos';

export type Candidato = {
  tipo: 'compra' | 'receita';
  id: number;
  data: string;
  valor: number;
  descricao: string | null;
  casa_nome: string;
  categoria_nome: string | null;
  dias_de_diferenca: number;
};

export type Sugestao =
  | { origem: 'memoria' | 'juros'; decisao: 'compra'; preenchimento: Record<string, unknown> }
  | { origem: 'memoria'; decisao: 'receita'; preenchimento: Record<string, unknown> }
  | { origem: 'memoria' | 'fatura' | 'transferencia'; decisao: 'sem_lancamento'; motivo: string; nota: string | null }
  | { origem: 'candidato'; decisao: 'vinculo'; tipo: 'compra' | 'receita'; id: number };

const JANELA_DIAS = 3;
const CATEGORIA_TAXAS = 'Impostos e taxas';

function semAcento(texto: string | null | undefined): string {
  return (texto ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();
}

const DIA_MS = 24 * 60 * 60 * 1000;
function diasEntre(a: string, b: string): number {
  return Math.round(Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DIA_MS);
}

/** Pagamento de fatura de cartão, pelos rótulos do Itaú e do BTG. */
export function ehPagamentoDeFatura(m: { acao: string | null; descricao: string }): boolean {
  return /PAGAMENTO DE FATURA/.test(semAcento(m.acao)) || /^FATURA PAGA/.test(semAcento(m.descricao));
}

/**
 * Juros, IOF, tarifas, encargos e impostos cobrados na conta: rótulos do BTG
 * ("IOF limite da conta", categoria "Impostos e Tributos") e do Itaú
 * ("Pagamento de imposto" com descrição "IOF").
 */
export function ehTarifaOuJuros(m: { acao: string | null; tipo_banco: string | null; descricao?: string | null }): boolean {
  return (
    /(JUROS|IOF|ENCARGOS|TARIFA|IMPOSTO)/.test(semAcento(m.acao)) ||
    /IMPOSTOS E TRIBUTOS|CREDITO E FINANCIAMENTO/.test(semAcento(m.tipo_banco)) ||
    /\b(IOF|JUROS|TARIFA|ENCARGOS?)\b/.test(semAcento(m.descricao))
  );
}

/** Resgate ou transferência vinda de investimento (BTG: categoria Investimentos). */
function ehDeInvestimento(m: { tipo_banco: string | null; acao: string | null }): boolean {
  return /INVESTIMENTO/.test(semAcento(m.tipo_banco)) || /RESGATE|APLICACAO/.test(semAcento(m.acao));
}

/**
 * Pix para a própria titular: o favorecido tem o primeiro e o último nome
 * dela. Só olha o favorecido por extenso (TXT do Itaú, BTG, Nubank).
 */
export function ehParaATitular(m: { contraparte: string | null }, nomeTitular: string | null): boolean {
  const partes = semAcento(nomeTitular).split(/\s+/).filter((p) => p.length >= 2);
  if (partes.length < 2 || !m.contraparte) return false;
  const favorecido = ` ${semAcento(m.contraparte).replace(/[^A-Z0-9]+/g, ' ')} `;
  return favorecido.includes(` ${partes[0]} `) && favorecido.includes(` ${partes[partes.length - 1]} `);
}

export async function lerLote(db: Consulta, pessoaId: number, importacaoId: number) {
  const { rows } = await db.query(
    `SELECT ie.id, ie.cartao_conta_id, cc.nome AS conta_nome, ie.formato, ie.nome_arquivo,
            ie.periodo_inicio::text AS periodo_inicio, ie.periodo_fim::text AS periodo_fim,
            ie.total_lidas, ie.total_novas, ie.total_ja_vistas, ie.total_ja_resolvidas,
            ie.total_saldos, ie.total_ilegiveis, ie.linhas_ilegiveis, ie.created_at,
            titular.nome AS titular_nome
       FROM importacoes_extrato ie
       JOIN cartoes_contas cc ON cc.id = ie.cartao_conta_id
       LEFT JOIN pessoas titular ON titular.id = cc.titular_id
      WHERE ie.id = $1
        AND (cc.titular_id = $2
             OR EXISTS (SELECT 1 FROM cartao_conta_gestores g WHERE g.cartao_conta_id = cc.id AND g.pessoa_id = $2))`,
    [importacaoId, pessoaId]
  );
  return rows[0] ?? null;
}

const COLUNAS_MOVIMENTO = `
  mb.id, mb.cartao_conta_id, mb.data_lancamento::text AS data_lancamento, mb.hora_lancamento,
  mb.data_original::text AS data_original, mb.valor, mb.descricao, mb.acao, mb.contraparte,
  mb.tipo_banco, mb.chave_memoria, mb.compra_id, mb.receita_id, mb.motivo_sem_lancamento, mb.nota,
  mb.decidido_em,
  CASE WHEN mb.compra_id IS NOT NULL OR mb.receita_id IS NOT NULL OR mb.motivo_sem_lancamento IS NOT NULL
       THEN 'resolvido' ELSE 'pendente' END AS status`;

export async function listarMovimentos(db: Consulta, pessoaId: number, importacaoId: number, filtro: Filtro) {
  const lote = await lerLote(db, pessoaId, importacaoId);
  if (!lote) return null;
  const { titular_nome, ...importacao } = lote;

  const { rows: todos } = await db.query(
    `SELECT ${COLUNAS_MOVIMENTO},
            c.descricao AS compra_descricao, c.data::text AS compra_data, cat.nome AS compra_categoria,
            (SELECT sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id) AS compra_valor,
            r.observacao AS receita_descricao, r.data::text AS receita_data, r.valor_liquido AS receita_valor,
            o.nome AS receita_origem
       FROM importacao_movimentos im
       JOIN movimentos_bancarios mb ON mb.id = im.movimento_id
       LEFT JOIN compras c ON c.id = mb.compra_id
       LEFT JOIN categorias cat ON cat.id = c.categoria_id
       LEFT JOIN receitas r ON r.id = mb.receita_id
       LEFT JOIN origens_receita o ON o.id = r.origem_id
      WHERE im.importacao_id = $1
      ORDER BY mb.data_lancamento DESC, mb.hora_lancamento DESC NULLS LAST, mb.id`,
    [importacaoId]
  );

  const contagem = {
    todos: todos.length,
    pendentes: todos.filter((m) => m.status === 'pendente').length,
    resolvidos: todos.filter((m) => m.status === 'resolvido').length,
  };
  const visiveis = filtro === 'todos' ? todos : todos.filter((m) => m.status === (filtro === 'pendentes' ? 'pendente' : 'resolvido'));
  const pendentes = visiveis.filter((m) => m.status === 'pendente');

  // em sequência: com um client só (transação), consultas em paralelo não valem
  const candidatos = await buscarCandidatos(db, pessoaId, importacao.cartao_conta_id, pendentes);
  const memorias = await buscarMemorias(db, pessoaId, pendentes);
  const categoriaTaxas = pendentes.some(ehTarifaOuJuros)
    ? (await db.query('SELECT id FROM categorias WHERE nome = $1 AND ativo', [CATEGORIA_TAXAS])).rows[0]?.id ?? null
    : null;

  const movimentos = visiveis.map((m) => {
    const base = {
      id: m.id,
      data_lancamento: m.data_lancamento,
      hora_lancamento: m.hora_lancamento,
      data_original: m.data_original,
      valor: Number(m.valor),
      descricao: m.descricao,
      acao: m.acao,
      contraparte: m.contraparte,
      tipo_banco: m.tipo_banco,
      status: m.status,
    };
    if (m.status === 'resolvido') {
      return { ...base, decisao: descreverDecisao(m), sugestoes: [], candidatos: [] };
    }
    const meus = candidatos.get(m.id) ?? [];
    return {
      ...base,
      decisao: null,
      sugestoes: sugerir(m, meus, memorias.get(m.chave_memoria) ?? [], titular_nome, categoriaTaxas),
      candidatos: meus,
    };
  });

  return { importacao, contagem, movimentos };
}

const numeroOuNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));

function descreverDecisao(m: any) {
  if (m.compra_id) {
    return {
      tipo: 'compra', compra_id: m.compra_id, decidido_em: m.decidido_em,
      registro: { descricao: m.compra_descricao, data: m.compra_data, valor: numeroOuNull(m.compra_valor), categoria_nome: m.compra_categoria },
    };
  }
  if (m.receita_id) {
    return {
      tipo: 'receita', receita_id: m.receita_id, decidido_em: m.decidido_em,
      registro: { descricao: m.receita_descricao, data: m.receita_data, valor: numeroOuNull(m.receita_valor), origem_nome: m.receita_origem },
    };
  }
  return { tipo: 'sem_lancamento', motivo: m.motivo_sem_lancamento, nota: m.nota, decidido_em: m.decidido_em };
}

/**
 * Compras de uma parcela e receitas sem vínculo, nas casas da pessoa, na mesma
 * conta (ou sem conta), com o mesmo valor e até 3 dias de diferença.
 */
async function buscarCandidatos(db: Consulta, pessoaId: number, contaId: number, pendentes: any[]): Promise<Map<number, Candidato[]>> {
  const porMovimento = new Map<number, Candidato[]>();
  if (pendentes.length === 0) return porMovimento;

  const datas = pendentes.map((m) => m.data_original ?? m.data_lancamento).sort();
  const de = new Date(Date.parse(`${datas[0]}T00:00:00Z`) - JANELA_DIAS * DIA_MS).toISOString().slice(0, 10);
  const ate = new Date(Date.parse(`${datas[datas.length - 1]}T00:00:00Z`) + JANELA_DIAS * DIA_MS).toISOString().slice(0, 10);

  const { rows: compras } = await db.query(
      `SELECT c.id, c.data::text AS data, c.descricao, ca.nome AS casa_nome, cat.nome AS categoria_nome,
              (SELECT sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id) AS valor
         FROM compras c
         JOIN casas ca ON ca.id = c.casa_id
         LEFT JOIN categorias cat ON cat.id = c.categoria_id
        WHERE c.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1)
          AND c.total_parcelas = 1
          AND (c.cartao_conta_id = $2 OR c.cartao_conta_id IS NULL)
          AND c.data BETWEEN $3 AND $4
          AND NOT EXISTS (SELECT 1 FROM movimentos_bancarios mb WHERE mb.compra_id = c.id)`,
      [pessoaId, contaId, de, ate]
  );
  const { rows: receitas } = await db.query(
      `SELECT r.id, r.data::text AS data, r.observacao AS descricao, ca.nome AS casa_nome, o.nome AS categoria_nome,
              r.valor_liquido AS valor
         FROM receitas r
         JOIN casas ca ON ca.id = r.casa_id
         LEFT JOIN origens_receita o ON o.id = r.origem_id
        WHERE r.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1)
          AND (r.conta_destino_id = $2 OR r.conta_destino_id IS NULL)
          AND r.data BETWEEN $3 AND $4
          AND NOT EXISTS (SELECT 1 FROM movimentos_bancarios mb WHERE mb.receita_id = r.id)`,
      [pessoaId, contaId, de, ate]
  );

  const centavos = (v: unknown) => Math.round(Number(v) * 100);
  for (const m of pendentes) {
    const dataRef = m.data_original ?? m.data_lancamento;
    const saida = centavos(m.valor) < 0;
    const fonte = saida ? compras : receitas;
    const alvo = Math.abs(centavos(m.valor));
    const lista = fonte
      .filter((r) => centavos(r.valor) === alvo && diasEntre(r.data, dataRef) <= JANELA_DIAS)
      .map<Candidato>((r) => ({
        tipo: saida ? 'compra' : 'receita',
        id: r.id,
        data: r.data,
        valor: Number(r.valor),
        descricao: r.descricao,
        casa_nome: r.casa_nome,
        categoria_nome: r.categoria_nome,
        dias_de_diferenca: diasEntre(r.data, dataRef),
      }))
      .sort((a, b) => a.dias_de_diferenca - b.dias_de_diferenca || a.id - b.id);
    if (lista.length > 0) porMovimento.set(m.id, lista);
  }
  return porMovimento;
}

type Memoria =
  | { decisao: 'compra'; preenchimento: Record<string, unknown> }
  | { decisao: 'receita'; preenchimento: Record<string, unknown> }
  | { decisao: 'sem_lancamento'; motivo: string; nota: string | null };

/**
 * O que a pessoa decidiu nas últimas linhas com a mesma chave de memória (em
 * qualquer conta que ela importa). Memórias iguais contam uma vez só; até 3
 * alternativas, da mais recente para a mais antiga.
 */
async function buscarMemorias(db: Consulta, pessoaId: number, pendentes: any[]): Promise<Map<string, Memoria[]>> {
  const chaves = [...new Set(pendentes.map((m) => m.chave_memoria).filter(Boolean))];
  const porChave = new Map<string, Memoria[]>();
  if (chaves.length === 0) return porChave;

  const { rows } = await db.query(
    `SELECT mb.chave_memoria, mb.motivo_sem_lancamento, mb.nota,
            c.casa_id AS c_casa_id, c.categoria_id, c.pessoa_id AS c_pessoa_id, c.forma_pagamento_id, c.descricao AS c_descricao,
            r.casa_id AS r_casa_id, r.origem_id, r.pessoa_id AS r_pessoa_id, r.observacao,
            mb.compra_id, mb.receita_id
       FROM movimentos_bancarios mb
       LEFT JOIN compras c ON c.id = mb.compra_id
       LEFT JOIN receitas r ON r.id = mb.receita_id
      WHERE mb.decidido_por_id = $1
        AND mb.chave_memoria = ANY($2::text[])
        AND (mb.compra_id IS NOT NULL OR mb.receita_id IS NOT NULL OR mb.motivo_sem_lancamento IS NOT NULL)
      ORDER BY mb.decidido_em DESC, mb.id DESC
      LIMIT 500`,
    [pessoaId, chaves]
  );

  for (const r of rows) {
    let memoria: Memoria;
    if (r.compra_id) {
      memoria = {
        decisao: 'compra',
        preenchimento: {
          casa_id: r.c_casa_id, categoria_id: r.categoria_id, pessoa_id: r.c_pessoa_id,
          forma_pagamento_id: r.forma_pagamento_id, descricao: r.c_descricao,
        },
      };
    } else if (r.receita_id) {
      memoria = {
        decisao: 'receita',
        preenchimento: { casa_id: r.r_casa_id, origem_id: r.origem_id, pessoa_id: r.r_pessoa_id, observacao: r.observacao },
      };
    } else {
      memoria = { decisao: 'sem_lancamento', motivo: r.motivo_sem_lancamento, nota: r.nota };
    }
    const lista = porChave.get(r.chave_memoria) ?? [];
    const repetida = lista.some((m) => JSON.stringify(m) === JSON.stringify(memoria));
    if (!repetida && lista.length < 3) lista.push(memoria);
    porChave.set(r.chave_memoria, lista);
  }
  return porChave;
}

function sugerir(m: any, candidatos: Candidato[], memorias: Memoria[], nomeTitular: string | null, categoriaTaxas: number | null): Sugestao[] {
  // 1. memória por descrição (pode trazer alternativas; a pessoa escolhe)
  if (memorias.length > 0) {
    return memorias.map((mem) => ({ origem: 'memoria', ...mem }) as Sugestao);
  }
  const saida = Number(m.valor) < 0;
  // 2. pagamento de fatura: o saldo projetado já conta a fatura
  if (saida && ehPagamentoDeFatura(m)) {
    return [{ origem: 'fatura', decisao: 'sem_lancamento', motivo: 'fatura', nota: null }];
  }
  // 3. transferência para a própria titular, ou vinda de investimento
  if (ehParaATitular(m, nomeTitular) || (!saida && ehDeInvestimento(m))) {
    return [{ origem: 'transferencia', decisao: 'sem_lancamento', motivo: 'transferencia', nota: null }];
  }
  // 4. candidato único para "já lançado"
  if (candidatos.length === 1) {
    return [{ origem: 'candidato', decisao: 'vinculo', tipo: candidatos[0].tipo, id: candidatos[0].id }];
  }
  // 5. juros, IOF e encargos viram despesa em "Impostos e taxas"
  if (saida && ehTarifaOuJuros(m)) {
    return [{ origem: 'juros', decisao: 'compra', preenchimento: { categoria_id: categoriaTaxas } }];
  }
  return [];
}

export type EntradaDecisao =
  | { compra_id: number }
  | { receita_id: number }
  | { motivo: 'fatura' | 'transferencia' | 'estorno' | 'outro'; nota?: string | null };

export class ErroDecisao extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}

const MOTIVOS = ['fatura', 'transferencia', 'estorno', 'outro'];

/** Linha que a pessoa pode decidir: da conta em que é titular ou que gerencia. */
async function lerMovimento(db: Consulta, pessoaId: number, movimentoId: number) {
  const { rows } = await db.query(
    `SELECT mb.id, mb.valor, mb.cartao_conta_id
       FROM movimentos_bancarios mb
       JOIN cartoes_contas cc ON cc.id = mb.cartao_conta_id
      WHERE mb.id = $1
        AND (cc.titular_id = $2
             OR EXISTS (SELECT 1 FROM cartao_conta_gestores g WHERE g.cartao_conta_id = cc.id AND g.pessoa_id = $2))`,
    [movimentoId, pessoaId]
  );
  return rows[0] ?? null;
}

export async function registrarDecisao(db: Consulta, pessoaId: number, movimentoId: number, entrada: EntradaDecisao) {
  const movimento = await lerMovimento(db, pessoaId, movimentoId);
  if (!movimento) throw new ErroDecisao(404, 'Movimento não encontrado');
  const saida = Number(movimento.valor) < 0;
  const avisos: string[] = [];

  let compraId: number | null = null;
  let receitaId: number | null = null;
  let motivo: string | null = null;
  let nota: string | null = null;

  if ('compra_id' in entrada) {
    if (!Number.isInteger(entrada.compra_id)) throw new ErroDecisao(400, 'compra_id inválido');
    if (!saida) throw new ErroDecisao(400, 'Uma entrada de dinheiro não pode virar despesa. Use receita ou "não é gasto nem receita".');
    const { rows } = await db.query(
      `SELECT c.id, (SELECT sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id) AS valor
         FROM compras c
        WHERE c.id = $1 AND c.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $2)`,
      [entrada.compra_id, pessoaId]
    );
    if (rows.length === 0) throw new ErroDecisao(404, 'Despesa não encontrada');
    if (Math.round(Number(rows[0].valor) * 100) !== Math.abs(Math.round(Number(movimento.valor) * 100))) {
      avisos.push('O valor da despesa é diferente do valor do extrato.');
    }
    compraId = entrada.compra_id;
  } else if ('receita_id' in entrada) {
    if (!Number.isInteger(entrada.receita_id)) throw new ErroDecisao(400, 'receita_id inválido');
    if (saida) throw new ErroDecisao(400, 'Uma saída de dinheiro não pode virar receita. Use despesa ou "não é gasto nem receita".');
    const { rows } = await db.query(
      `SELECT r.id, r.valor_liquido FROM receitas r
        WHERE r.id = $1 AND r.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $2)`,
      [entrada.receita_id, pessoaId]
    );
    if (rows.length === 0) throw new ErroDecisao(404, 'Receita não encontrada');
    if (Math.round(Number(rows[0].valor_liquido) * 100) !== Math.round(Number(movimento.valor) * 100)) {
      avisos.push('O valor da receita é diferente do valor do extrato.');
    }
    receitaId = entrada.receita_id;
  } else if ('motivo' in entrada) {
    if (!MOTIVOS.includes(entrada.motivo)) throw new ErroDecisao(400, `motivo deve ser ${MOTIVOS.join(', ')}`);
    if (entrada.nota !== undefined && entrada.nota !== null && typeof entrada.nota !== 'string') {
      throw new ErroDecisao(400, 'nota deve ser texto');
    }
    motivo = entrada.motivo;
    nota = entrada.nota?.trim() || null;
  } else {
    throw new ErroDecisao(400, 'Informe compra_id, receita_id ou motivo');
  }

  try {
    await db.query(
      `UPDATE movimentos_bancarios
          SET compra_id = $2, receita_id = $3, motivo_sem_lancamento = $4, nota = $5,
              decidido_por_id = $6, decidido_em = now()
        WHERE id = $1`,
      [movimentoId, compraId, receitaId, motivo, nota, pessoaId]
    );
  } catch (err) {
    if ((err as { code?: string }).code === '23505') {
      throw new ErroDecisao(409, 'Este registro já está vinculado a outro movimento do extrato.');
    }
    throw err;
  }
  return { avisos };
}

export async function desfazerDecisao(db: Consulta, pessoaId: number, movimentoId: number): Promise<void> {
  const movimento = await lerMovimento(db, pessoaId, movimentoId);
  if (!movimento) throw new ErroDecisao(404, 'Movimento não encontrado');
  // Não exclui a despesa ou receita criada: ela continua existindo e volta a
  // aparecer como candidato.
  await db.query(
    `UPDATE movimentos_bancarios
        SET compra_id = NULL, receita_id = NULL, motivo_sem_lancamento = NULL, nota = NULL,
            decidido_por_id = NULL, decidido_em = NULL
      WHERE id = $1`,
    [movimentoId]
  );
}
