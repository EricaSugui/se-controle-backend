// Excluir uma importação feita na conta errada. Plano: se-controle-workspace,
// docs/planos/excluir-importacao-e-senha.md, seção 2.
//
// A linha pertence à conta, não à importação: só saem as linhas que vieram
// apenas nesta importação. As que vieram também em outra ficam, com a decisão.
// Antes de sair, a linha tem a decisão desfeita como no "desfazer" da revisão
// (transferência desfeita; pagamento de acerto e dívida só soltos). Os
// lançamentos ligados às linhas que saem são listados na prévia, e a pessoa
// escolhe quais excluir junto; os demais ficam, só soltos.

import { cancelarCompra } from '../relatorioAcerto';
import { temEstornoAtivo } from '../estorno';
import { desfazerDecisao, ErroDecisao, lerLote } from './revisao';
import { temDespesaSql } from './vinculos';
import type { PoolClient } from 'pg';

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export const MOTIVO_SEM_PERMISSAO = 'Só quem lançou ou quem administra a casa pode excluir.';
export const MOTIVO_COM_ESTORNO = 'Tem estorno: exclua o estorno antes.';
export const MOTIVO_CANCELADA = 'Já foi cancelada.';
const MOTIVO_DO_CANCELAMENTO = 'Importação de extrato excluída';

export type LancamentoLigado = {
  tipo: 'compra' | 'receita';
  id: number;
  descricao: string | null;
  data: string;
  valor: number;
  casa_nome: string;
  conta_id: number | null;
  conta_nome: string | null;
  /** Está na conta da importação: provavelmente nasceu dela, na conta errada. */
  na_conta_da_importacao: boolean;
  /** Despesa já num acerto confirmado: excluir vira estorno. */
  em_acerto: boolean;
  /** Também explica uma linha que fica (de outra importação). */
  ligada_a_outras_linhas: boolean;
  pode_excluir: boolean;
  motivo: string | null;
  /** Vem marcada para excluir junto. */
  sugerida: boolean;
};

export class ErroExclusao extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}

/** Linhas desta importação: as que saem (só vieram nela) e as que ficam (vieram também em outra). */
const LINHAS_SQL = `
  SELECT mb.id,
         EXISTS (SELECT 1 FROM importacao_movimentos o WHERE o.movimento_id = mb.id AND o.importacao_id <> $1) AS fica
    FROM movimentos_bancarios mb
   WHERE mb.primeira_importacao_id = $1
      OR EXISTS (SELECT 1 FROM importacao_movimentos im WHERE im.movimento_id = mb.id AND im.importacao_id = $1)`;

async function linhasDaImportacao(db: Consulta, importacaoId: number) {
  const { rows } = await db.query(LINHAS_SQL, [importacaoId]);
  return {
    saem: rows.filter((r) => !r.fica).map((r) => Number(r.id)),
    ficam: rows.filter((r) => r.fica).map((r) => Number(r.id)),
  };
}

async function lancamentosLigados(db: Consulta, pessoaId: number, contaId: number, saem: number[]): Promise<LancamentoLigado[]> {
  if (saem.length === 0) return [];
  const { rows: compras } = await db.query(
    `SELECT c.id, c.descricao, c.data::text AS data, c.status, c.cartao_conta_id AS conta_id, cc.nome AS conta_nome,
            casa.nome AS casa_nome,
            COALESCE((SELECT sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id), 0) AS valor,
            EXISTS (SELECT 1 FROM acerto_despesas ad WHERE ad.origem_id = c.id AND ad.contada) AS em_acerto,
            EXISTS (SELECT 1 FROM movimento_compras o WHERE o.compra_id = c.id AND NOT (o.movimento_id = ANY($1::int[]))) AS ligada_a_outras_linhas,
            (c.lancado_por_id = $2 OR EXISTS (
               SELECT 1 FROM casa_pessoas cp WHERE cp.casa_id = c.casa_id AND cp.pessoa_id = $2 AND cp.papel = 'admin')) AS pode
       FROM compras c
       JOIN casas casa ON casa.id = c.casa_id
       LEFT JOIN cartoes_contas cc ON cc.id = c.cartao_conta_id
      WHERE c.id IN (SELECT mc.compra_id FROM movimento_compras mc WHERE mc.movimento_id = ANY($1::int[]))
      ORDER BY c.data, c.id`,
    [saem, pessoaId]
  );
  const { rows: receitas } = await db.query(
    `SELECT r.id, r.observacao AS descricao, r.data::text AS data, r.valor_liquido AS valor,
            r.conta_destino_id AS conta_id, cc.nome AS conta_nome, casa.nome AS casa_nome,
            EXISTS (SELECT 1 FROM movimentos_bancarios o WHERE o.receita_id = r.id AND NOT (o.id = ANY($1::int[]))) AS ligada_a_outras_linhas,
            (r.lancado_por_id = $2 OR EXISTS (
               SELECT 1 FROM casa_pessoas cp WHERE cp.casa_id = r.casa_id AND cp.pessoa_id = $2 AND cp.papel = 'admin')) AS pode
       FROM receitas r
       JOIN casas casa ON casa.id = r.casa_id
       LEFT JOIN cartoes_contas cc ON cc.id = r.conta_destino_id
      WHERE r.id IN (SELECT mb.receita_id FROM movimentos_bancarios mb WHERE mb.id = ANY($1::int[]))
      ORDER BY r.data, r.id`,
    [saem, pessoaId]
  );

  const lista: LancamentoLigado[] = [];
  for (const c of compras) {
    let motivo: string | null = null;
    if (c.status === 'cancelada') motivo = MOTIVO_CANCELADA;
    else if (!c.pode) motivo = MOTIVO_SEM_PERMISSAO;
    else if (await temEstornoAtivo(db as any, Number(c.id))) motivo = MOTIVO_COM_ESTORNO;
    lista.push(montar('compra', c, contaId, motivo, c.em_acerto === true));
  }
  for (const r of receitas) {
    lista.push(montar('receita', r, contaId, r.pode ? null : MOTIVO_SEM_PERMISSAO, false));
  }
  return lista;
}

function montar(tipo: 'compra' | 'receita', l: any, contaId: number, motivo: string | null, emAcerto: boolean): LancamentoLigado {
  const naConta = l.conta_id !== null && Number(l.conta_id) === contaId;
  const outras = l.ligada_a_outras_linhas === true;
  return {
    tipo,
    id: Number(l.id),
    descricao: l.descricao,
    data: l.data,
    valor: Number(l.valor),
    casa_nome: l.casa_nome,
    conta_id: l.conta_id === null ? null : Number(l.conta_id),
    conta_nome: l.conta_nome,
    na_conta_da_importacao: naConta,
    em_acerto: emAcerto,
    ligada_a_outras_linhas: outras,
    pode_excluir: motivo === null,
    motivo,
    sugerida: motivo === null && naConta && !outras,
  };
}

/** O que a exclusão faria, para a confirmação. null: importação não encontrada ou sem acesso. */
export async function previaDaExclusao(db: Consulta, pessoaId: number, importacaoId: number) {
  const lote = await lerLote(db, pessoaId, importacaoId);
  if (!lote) return null;
  const { saem, ficam } = await linhasDaImportacao(db, importacaoId);
  const { rows: [contagem] } = await db.query(
    `SELECT count(DISTINCT mb.transferencia_id)::int AS transferencias,
            count(*) FILTER (WHERE mb.acerto_pagamento_id IS NOT NULL)::int AS pagamentos_de_acerto,
            count(*) FILTER (WHERE mb.divida_id IS NOT NULL OR mb.divida_parcela_id IS NOT NULL OR mb.divida_antecipacao_id IS NOT NULL)::int AS dividas
       FROM movimentos_bancarios mb WHERE mb.id = ANY($1::int[])`,
    [saem]
  );
  return {
    importacao: {
      id: Number(lote.id),
      cartao_conta_id: Number(lote.cartao_conta_id),
      conta_nome: lote.conta_nome,
      conta_tipo: lote.conta_tipo,
      formato: lote.formato,
      periodo_inicio: lote.periodo_inicio,
      periodo_fim: lote.periodo_fim,
      fatura_vencimento: lote.fatura_vencimento,
    },
    linhas_que_saem: saem.length,
    linhas_que_ficam: ficam.length,
    transferencias: contagem.transferencias,
    pagamentos_de_acerto: contagem.pagamentos_de_acerto,
    dividas: contagem.dividas,
    lancamentos: await lancamentosLigados(db, pessoaId, Number(lote.cartao_conta_id), saem),
  };
}

/**
 * Exclui a importação, numa transação aberta por quem chama. `compras` e
 * `receitas`: os lançamentos da prévia a excluir junto (cada um precisa poder
 * ser excluído). null: importação não encontrada ou sem acesso.
 */
export async function excluirImportacao(
  client: PoolClient,
  pessoaId: number,
  importacaoId: number,
  escolha: { compras: number[]; receitas: number[] }
) {
  // trava a importação: duas exclusões ao mesmo tempo não se cruzam
  const { rows: trava } = await client.query('SELECT id FROM importacoes_extrato WHERE id = $1 FOR UPDATE', [importacaoId]);
  if (trava.length === 0) return null;
  const previa = await previaDaExclusao(client, pessoaId, importacaoId);
  if (!previa) return null;

  const ligados = new Map(previa.lancamentos.map((l) => [`${l.tipo}:${l.id}`, l]));
  const conferir = (tipo: 'compra' | 'receita', id: number) => {
    const l = ligados.get(`${tipo}:${id}`);
    if (!l) throw new ErroExclusao(400, `${tipo === 'compra' ? 'Despesa' : 'Receita'} ${id} não está ligada a esta importação.`);
    if (!l.pode_excluir) throw new ErroExclusao(409, `${l.descricao ?? (tipo === 'compra' ? 'Despesa' : 'Receita')}: ${l.motivo}`);
  };
  escolha.compras.forEach((id) => conferir('compra', id));
  escolha.receitas.forEach((id) => conferir('receita', id));

  const { saem } = await linhasDaImportacao(client, importacaoId);

  // 1. desfaz as decisões das linhas que saem (só as que têm alguma)
  const { rows: decididas } = await client.query(
    `SELECT mb.id FROM movimentos_bancarios mb
      WHERE mb.id = ANY($1::int[])
        AND (${temDespesaSql('mb')} OR mb.receita_id IS NOT NULL OR mb.motivo_sem_lancamento IS NOT NULL
             OR mb.acerto_pagamento_id IS NOT NULL OR mb.transferencia_id IS NOT NULL OR mb.divida_id IS NOT NULL
             OR mb.divida_parcela_id IS NOT NULL OR mb.divida_antecipacao_id IS NOT NULL OR mb.nota IS NOT NULL)
      ORDER BY mb.id`,
    [saem]
  );
  for (const { id } of decididas) {
    try {
      await desfazerDecisao(client, pessoaId, Number(id));
    } catch (err) {
      if (err instanceof ErroDecisao) throw new ErroExclusao(err.status === 404 ? 409 : err.status, err.message);
      throw err;
    }
  }

  // 2. os lançamentos escolhidos (despesa acertada vira estorno)
  let comprasEstornadas = 0;
  for (const id of escolha.compras) {
    const { estornada } = await cancelarCompra(id, pessoaId, MOTIVO_DO_CANCELAMENTO, client);
    if (estornada) comprasEstornadas += 1;
  }
  if (escolha.receitas.length > 0) {
    await client.query('DELETE FROM receitas WHERE id = ANY($1::int[])', [escolha.receitas]);
  }

  // 3. as linhas que ficam passam a ter outra importação como a primeira
  //    (senão a cascata de primeira_importacao_id levaria a linha junto)
  //    A que herda conta as linhas como novas: um reenvio sem nada novo fica
  //    escondido na lista do app, e herdar linhas o faz aparecer.
  await client.query(
    `WITH herdadas AS (
       UPDATE movimentos_bancarios mb
          SET primeira_importacao_id = (SELECT min(o.importacao_id) FROM importacao_movimentos o
                                         WHERE o.movimento_id = mb.id AND o.importacao_id <> $1)
        WHERE mb.primeira_importacao_id = $1
          AND EXISTS (SELECT 1 FROM importacao_movimentos o WHERE o.movimento_id = mb.id AND o.importacao_id <> $1)
       RETURNING mb.primeira_importacao_id AS importacao_id
     ), por_importacao AS (
       SELECT importacao_id, count(*)::int AS total FROM herdadas GROUP BY importacao_id
     )
     UPDATE importacoes_extrato ie
        SET total_novas = ie.total_novas + p.total,
            total_ja_vistas = GREATEST(ie.total_ja_vistas - p.total, 0),
            total_ja_resolvidas = LEAST(ie.total_ja_resolvidas, GREATEST(ie.total_ja_vistas - p.total, 0))
       FROM por_importacao p
      WHERE ie.id = p.importacao_id`,
    [importacaoId]
  );

  // 4. as linhas que saem e a importação
  await client.query('DELETE FROM movimentos_bancarios WHERE id = ANY($1::int[])', [saem]);
  await client.query('DELETE FROM importacoes_extrato WHERE id = $1', [importacaoId]);

  return {
    linhas_excluidas: saem.length,
    linhas_mantidas: previa.linhas_que_ficam,
    transferencias_desfeitas: previa.transferencias,
    compras_excluidas: escolha.compras.length - comprasEstornadas,
    compras_estornadas: comprasEstornadas,
    receitas_excluidas: escolha.receitas.length,
  };
}
