// Pares de transferência entre extratos já importados (se-controle-workspace,
// docs/planos/estorno-e-transferencias.md, seção 2): uma saída numa conta e uma
// entrada de mesmo valor em outra, até 3 dias, com alguma pista de que é o mesmo
// dinheiro. Só propõe; quem confirma é a pessoa.

import { ehParaATitular } from './titular';
import { JANELA_TRANSFERENCIA_DIAS, podeConta } from './transferencia';

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export type ParDeTransferencia = {
  /** A linha do outro extrato. */
  movimento_id: number;
  conta_id: number;
  conta_nome: string;
  titular_nome: string;
  /** As duas contas são de titulares diferentes. */
  repasse: boolean;
  data: string;
  /** Com sinal, como no outro extrato. */
  valor: number;
  titulo: string;
  dias_de_diferenca: number;
  /** Cada uma das duas linhas só tem a outra como par. */
  unico: boolean;
};

type Linha = {
  id: number;
  conta_id: number;
  conta_nome: string;
  titular_id: number;
  titular_nome: string;
  data: string;
  centavos: number;
  contraparte: string | null;
  descricao: string;
  marcada: boolean;
  outro_banco: string | null;
  outra_conta_final: string | null;
};

/** "0341" e "341" são o mesmo banco. */
export const chaveDaConta = (banco: string, final: string) => `${Number(banco)}|${final}`;

/**
 * Banco e final de cada conta: o que os arquivos dela informaram e o que se
 * aprendeu com as transferências confirmadas (a linha informava o número e a
 * pessoa disse qual era a conta; é o único jeito para o CSV do Nubank). O
 * aprendido sai quando a transferência é desfeita, e não vale se a conta
 * informou outro número, se o número é de arquivo de outra conta ou se foi
 * ligado a duas. Peça de uma vez todas as contas que podem disputar um número.
 */
export async function contasConhecidas(db: Consulta, contaIds: number[]): Promise<Map<number, Set<string>>> {
  const porConta = new Map<number, Set<string>>();
  if (contaIds.length === 0) return porConta;
  const juntar = (conta: number, chave: string) => porConta.set(conta, (porConta.get(conta) ?? new Set<string>()).add(chave));
  const { rows: dosArquivos } = await db.query(
    `SELECT DISTINCT cartao_conta_id AS conta, banco, final_conta AS final FROM importacoes_extrato
      WHERE cartao_conta_id = ANY($1::int[]) AND banco IS NOT NULL AND final_conta IS NOT NULL`,
    [contaIds]
  );
  for (const r of dosArquivos) juntar(r.conta, chaveDaConta(r.banco, r.final));

  const { rows: confirmadas } = await db.query(
    `SELECT DISTINCT CASE WHEN m.valor < 0 THEN t.conta_destino_id ELSE t.conta_origem_id END AS conta,
            m.outro_banco AS banco, m.outra_conta_final AS final
       FROM movimentos_bancarios m
       JOIN transferencias t ON t.id = m.transferencia_id AND t.desfeita_em IS NULL
      WHERE m.outro_banco IS NOT NULL
        AND CASE WHEN m.valor < 0 THEN t.conta_destino_id ELSE t.conta_origem_id END = ANY($1::int[])`,
    [contaIds]
  );
  const aprendidas = confirmadas.map((r) => ({ conta: r.conta as number, chave: chaveDaConta(r.banco, r.final) }));
  const comNumeroProprio = new Set(porConta.keys());
  const deArquivo = new Set([...porConta.values()].flatMap((chaves) => [...chaves]));
  for (const a of aprendidas) {
    const disputada = aprendidas.some((b) => b.chave === a.chave && b.conta !== a.conta);
    if (!comNumeroProprio.has(a.conta) && !deArquivo.has(a.chave) && !disputada) juntar(a.conta, a.chave);
  }
  return porConta;
}

const DIA_MS = 24 * 60 * 60 * 1000;
const diasEntre = (a: string, b: string) => Math.round(Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DIA_MS);

/**
 * Os pares possíveis de cada linha pedida (pendente ou marcada só como
 * "transferência", de conta que a pessoa importa). Linha que já tem uma
 * transferência registrada esperando por ela fica de fora, e o par que já foi
 * desfeito não volta a ser proposto.
 */
export async function paresDeTransferencia(
  db: Consulta,
  pessoaId: number,
  movimentoIds: number[]
): Promise<Map<number, ParDeTransferencia[]>> {
  const porMovimento = new Map<number, ParDeTransferencia[]>();
  if (movimentoIds.length === 0) return porMovimento;

  // o dobro da janela: para saber se o par também serve a outra linha
  const { rows } = await db.query(
    `WITH pedidas AS (
       SELECT data_lancamento AS data, abs(valor) AS valor FROM movimentos_bancarios WHERE id = ANY($2::int[])
     )
     SELECT m.id, m.cartao_conta_id AS conta_id, cc.nome AS conta_nome, cc.titular_id, p.nome AS titular_nome,
            m.data_lancamento::text AS data, round(m.valor * 100)::bigint AS centavos, m.contraparte, m.descricao,
            m.motivo_sem_lancamento IS NOT NULL AS marcada, m.outro_banco, m.outra_conta_final
       FROM movimentos_bancarios m
       JOIN cartoes_contas cc ON cc.id = m.cartao_conta_id
       JOIN pessoas p ON p.id = cc.titular_id
      WHERE cc.tipo <> 'credito' AND cc.ativo AND ${podeConta('cc', '$1')}
        AND m.compra_id IS NULL AND m.receita_id IS NULL AND m.acerto_pagamento_id IS NULL AND m.transferencia_id IS NULL
        AND (m.motivo_sem_lancamento IS NULL OR m.motivo_sem_lancamento = 'transferencia')
        AND EXISTS (SELECT 1 FROM pedidas WHERE pedidas.valor = abs(m.valor) AND abs(pedidas.data - m.data_lancamento) <= $3 * 2)
        AND NOT EXISTS (
          SELECT 1 FROM transferencias t
           WHERE t.desfeita_em IS NULL AND t.valor = abs(m.valor)
             AND CASE WHEN m.valor < 0 THEN t.conta_origem_id ELSE t.conta_destino_id END = m.cartao_conta_id
             AND abs(t.data - m.data_lancamento) <= $3
             AND NOT EXISTS (SELECT 1 FROM movimentos_bancarios o WHERE o.transferencia_id = t.id AND (o.valor < 0) = (m.valor < 0))
        )
      ORDER BY m.id`,
    [pessoaId, movimentoIds, JANELA_TRANSFERENCIA_DIAS]
  );
  const linhas: Linha[] = rows.map((r) => ({ ...r, centavos: Number(r.centavos) }));
  if (linhas.length < 2) return porMovimento;

  const { rows: minhas } = await db.query(`SELECT cc.id FROM cartoes_contas cc WHERE ${podeConta('cc', '$1')}`, [pessoaId]);
  const conhecidas = await contasConhecidas(db, minhas.map((c) => c.id));
  const { rows: desfeitas } = await db.query(
    'SELECT linhas_ao_desfazer AS linhas FROM transferencias WHERE desfeita_em IS NOT NULL AND linhas_ao_desfazer && $1::int[]',
    [linhas.map((l) => l.id)]
  );
  const foiDesfeito = (a: Linha, b: Linha) => desfeitas.some((d) => d.linhas.includes(a.id) && d.linhas.includes(b.id));

  /** A linha `a` aponta para a conta de `b`: pelo nome de quem é titular ou pelo banco e conta. */
  const aponta = (a: Linha, b: Linha) =>
    ehParaATitular(a, b.titular_nome) ||
    (a.outro_banco !== null && a.outra_conta_final !== null && conhecidas.get(b.conta_id)?.has(chaveDaConta(a.outro_banco, a.outra_conta_final)) === true);
  const formamPar = (a: Linha, b: Linha) =>
    a.conta_id !== b.conta_id &&
    a.centavos === -b.centavos &&
    diasEntre(a.data, b.data) <= JANELA_TRANSFERENCIA_DIAS &&
    (a.marcada || b.marcada || aponta(a, b) || aponta(b, a)) &&
    !foiDesfeito(a, b);

  const candidatas = new Map<number, Linha[]>(linhas.map((a) => [a.id, linhas.filter((b) => formamPar(a, b))]));
  const pedidos = new Set(movimentoIds);
  for (const a of linhas) {
    if (!pedidos.has(a.id)) continue;
    const lista = candidatas.get(a.id)!;
    if (lista.length === 0) continue;
    porMovimento.set(
      a.id,
      lista
        .map((b) => ({
          movimento_id: b.id, conta_id: b.conta_id, conta_nome: b.conta_nome, titular_nome: b.titular_nome,
          repasse: a.titular_id !== b.titular_id, data: b.data, valor: b.centavos / 100,
          titulo: b.contraparte?.trim() || b.descricao,
          dias_de_diferenca: diasEntre(a.data, b.data),
          unico: lista.length === 1 && candidatas.get(b.id)!.length === 1,
        }))
        .sort((x, y) => x.dias_de_diferenca - y.dias_de_diferenca || x.movimento_id - y.movimento_id)
    );
  }
  return porMovimento;
}
