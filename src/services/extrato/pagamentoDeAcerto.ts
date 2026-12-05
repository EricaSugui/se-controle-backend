// Pagamento de acerto visto no extrato (se-controle-workspace,
// docs/planos/estorno-e-transferencias.md). A pessoa do pagamento é a titular
// da conta: na saída ela pagou, na entrada ela recebeu. Escolhe-se a outra
// pessoa, nunca a conta dela. Não pede confirmação de quem recebe.

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/** Entre o registro do pagamento e a data do banco. */
export const JANELA_ACERTO_DIAS = 5;

export type PagamentoCandidato = {
  id: number;
  casa_id: number;
  casa_nome: string;
  de_nome: string;
  para_nome: string;
  valor: number;
  data: string;
  dias_de_diferenca: number;
};

export type CasaParaAcerto = { casa_id: number; casa_nome: string; pessoas: { id: number; nome: string }[] };

export class ErroAcerto extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}

/**
 * Pagamentos já registrados que podem ser a linha: a titular do lado certo,
 * mesmo valor, data próxima, em casa de quem consulta, e sem outra linha do
 * mesmo sentido ligada.
 */
export async function pagamentosCandidatos(
  db: Consulta,
  pessoaId: number,
  contaId: number,
  movimentoIds: number[]
): Promise<Map<number, PagamentoCandidato[]>> {
  const porMovimento = new Map<number, PagamentoCandidato[]>();
  if (movimentoIds.length === 0) return porMovimento;
  const { rows } = await db.query(
    `SELECT m.id AS movimento_id, ap.id, ap.casa_id, ca.nome AS casa_nome, de.nome AS de_nome, para.nome AS para_nome,
            ap.valor, ap.data::text AS data, abs(ap.data - COALESCE(m.data_original, m.data_lancamento)) AS dias
       FROM movimentos_bancarios m
       JOIN cartoes_contas cc ON cc.id = m.cartao_conta_id AND cc.tipo <> 'credito'
       JOIN acerto_pagamentos ap
         ON ap.valor = abs(m.valor)
        AND CASE WHEN m.valor < 0 THEN ap.de_pessoa_id ELSE ap.para_pessoa_id END = cc.titular_id
        AND abs(ap.data - COALESCE(m.data_original, m.data_lancamento)) <= $4
       JOIN casas ca ON ca.id = ap.casa_id AND ca.moeda = 'BRL'
       JOIN casa_pessoas eu ON eu.casa_id = ap.casa_id AND eu.pessoa_id = $1
       JOIN pessoas de ON de.id = ap.de_pessoa_id
       JOIN pessoas para ON para.id = ap.para_pessoa_id
      WHERE m.cartao_conta_id = $2 AND m.id = ANY($3::int[])
        -- o pagamento criado por um repasse já é a transferência
        AND NOT EXISTS (SELECT 1 FROM transferencias t WHERE t.acerto_pagamento_id = ap.id)
        AND NOT EXISTS (SELECT 1 FROM movimentos_bancarios o
                         WHERE o.acerto_pagamento_id = ap.id AND (o.valor < 0) = (m.valor < 0))
      ORDER BY m.id, dias, ap.id`,
    [pessoaId, contaId, movimentoIds, JANELA_ACERTO_DIAS]
  );
  for (const r of rows) {
    const lista = porMovimento.get(r.movimento_id) ?? [];
    lista.push({
      id: r.id, casa_id: r.casa_id, casa_nome: r.casa_nome, de_nome: r.de_nome, para_nome: r.para_nome,
      valor: Number(r.valor), data: r.data, dias_de_diferenca: Number(r.dias),
    });
    porMovimento.set(r.movimento_id, lista);
  }
  return porMovimento;
}

/** Casas em reais em que quem consulta e a titular da conta participam, com as outras pessoas. */
export async function casasParaAcerto(db: Consulta, pessoaId: number, contaId: number): Promise<CasaParaAcerto[]> {
  const { rows } = await db.query(
    `SELECT ca.id AS casa_id, ca.nome AS casa_nome, p.id AS pessoa_id, p.nome
       FROM cartoes_contas cc
       JOIN casa_pessoas titular ON titular.pessoa_id = cc.titular_id
       JOIN casa_pessoas eu ON eu.casa_id = titular.casa_id AND eu.pessoa_id = $1
       JOIN casas ca ON ca.id = titular.casa_id AND ca.ativo AND ca.moeda = 'BRL'
       JOIN casa_pessoas outra ON outra.casa_id = ca.id AND outra.pessoa_id <> cc.titular_id
       JOIN pessoas p ON p.id = outra.pessoa_id
      WHERE cc.id = $2 AND cc.tipo <> 'credito'
      ORDER BY ca.nome, ca.id, p.nome`,
    [pessoaId, contaId]
  );
  const casas = new Map<number, CasaParaAcerto>();
  for (const r of rows) {
    const casa: CasaParaAcerto = casas.get(r.casa_id) ?? { casa_id: r.casa_id, casa_nome: r.casa_nome, pessoas: [] };
    casa.pessoas.push({ id: r.pessoa_id, nome: r.nome });
    casas.set(r.casa_id, casa);
  }
  return [...casas.values()];
}

async function linhaDeConta(db: Consulta, movimentoId: number) {
  const { rows } = await db.query(
    `SELECT m.valor, COALESCE(m.data_original, m.data_lancamento)::text AS data, m.cartao_conta_id, cc.titular_id, cc.tipo
       FROM movimentos_bancarios m
       JOIN cartoes_contas cc ON cc.id = m.cartao_conta_id
      WHERE m.id = $1`,
    [movimentoId]
  );
  const linha = rows[0];
  if (linha.tipo === 'credito') throw new ErroAcerto(400, 'Pagamento de acerto só se liga a linha de conta, não de fatura.');
  return { ...linha, saida: Number(linha.valor) < 0, centavos: Math.abs(Math.round(Number(linha.valor) * 100)) };
}

/** Confere que o pagamento já registrado serve para a linha. */
export async function pagamentoParaLigar(db: Consulta, pessoaId: number, movimentoId: number, pagamentoId: number) {
  const linha = await linhaDeConta(db, movimentoId);
  const { rows } = await db.query(
    `SELECT ap.id, ap.valor, ap.de_pessoa_id, ap.para_pessoa_id, ca.moeda,
            EXISTS (SELECT 1 FROM transferencias t WHERE t.acerto_pagamento_id = ap.id) AS de_repasse
       FROM acerto_pagamentos ap
       JOIN casas ca ON ca.id = ap.casa_id
       JOIN casa_pessoas eu ON eu.casa_id = ap.casa_id AND eu.pessoa_id = $2
      WHERE ap.id = $1`,
    [pagamentoId, pessoaId]
  );
  const pagamento = rows[0];
  if (!pagamento) throw new ErroAcerto(404, 'Pagamento não encontrado');
  if (pagamento.de_repasse) throw new ErroAcerto(409, 'Esse pagamento veio de um repasse: ligue a linha à transferência.');
  if (pagamento.moeda !== 'BRL') throw new ErroAcerto(400, 'A importação de extrato e fatura só vale para casas em reais.');
  if ((linha.saida ? pagamento.de_pessoa_id : pagamento.para_pessoa_id) !== linha.titular_id) {
    throw new ErroAcerto(400, linha.saida
      ? 'Quem pagou nesse acerto não é a pessoa titular desta conta.'
      : 'Quem recebeu nesse acerto não é a pessoa titular desta conta.');
  }
  const avisos = Math.round(Number(pagamento.valor) * 100) === linha.centavos
    ? []
    : ['O valor do pagamento no acerto é diferente do valor do extrato.'];
  return { id: pagamento.id as number, avisos };
}

/** Registra no acerto o pagamento que a linha mostra: valor e data do banco. */
export async function criarPagamentoDaLinha(
  db: Consulta,
  pessoaId: number,
  movimentoId: number,
  { casaId, outraPessoaId }: { casaId: number; outraPessoaId: number }
): Promise<number> {
  const linha = await linhaDeConta(db, movimentoId);
  const casa = (await casasParaAcerto(db, pessoaId, linha.cartao_conta_id)).find((c) => c.casa_id === casaId);
  if (!casa) throw new ErroAcerto(404, 'Casa não encontrada para esta conta');
  if (!casa.pessoas.some((p) => p.id === outraPessoaId)) throw new ErroAcerto(400, 'Escolha outra pessoa desta casa');
  const [de, para] = linha.saida ? [linha.titular_id, outraPessoaId] : [outraPessoaId, linha.titular_id];
  const { rows } = await db.query(
    `INSERT INTO acerto_pagamentos (casa_id, de_pessoa_id, para_pessoa_id, valor, data, observacao, lancado_por_id)
     VALUES ($1, $2, $3, $4, $5, 'Pelo extrato', $6) RETURNING id`,
    [casaId, de, para, linha.centavos / 100, linha.data, pessoaId]
  );
  return rows[0].id;
}
