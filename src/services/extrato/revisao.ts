// Revisão de um lote: as linhas com a decisão atual e, nas pendentes,
// sugestões e candidatos. Tudo aqui sugere; nada é decidido sem a pessoa.
// Plano: se-controle-workspace, docs/planos/importacao-extrato-p4a.md, seção 5.

import { chaveDaConta, contasConhecidas, paresDeTransferencia, type ParDeTransferencia } from './paresDeTransferencia';
import { ehParaATitular } from './titular';
import { casasParaQuitar, confirmarRepasse, criarRepasseParaPessoa, pessoasParaRepasse, quitarAcerto, validarQuitacao } from './repasse';
import { hojeNoFuso } from '../../utils/fuso';
import { sincronizarJuros } from '../jurosDeDivida';
import { casasParaAcerto, criarPagamentoDaLinha, ErroAcerto, pagamentoParaLigar, pagamentosCandidatos } from './pagamentoDeAcerto';
import {
  contasParaTransferencia, criarTransferenciaDaLinha, desfazerTransferencia, ErroTransferencia, opcoesManuais, podeConta,
  registrarEvento, soltarLinha,
  transferenciaParaLigar, transferenciasCandidatas, ultimaContaUsada,
} from './transferencia';
import { ehEstornoSql, ErroEstorno, ESTORNADO_EXPR, PARCELAS_CANCELADAS_EXPR, registrarEstorno, registrarEstornoAIdentificar } from '../estorno';
import { lerVinculos, primeiraCompraSql, primeiraParcelaSql, resumirVinculos, temDespesaSql, type Vinculo } from './vinculos';
import { combinacoesQueSomam } from './somaDeDespesas';
import {
  avisoDaFatura, ErroPagamentoDeFatura, faturaDoPar, faturasCandidatas, paresDeFatura, validarFaturaParaLinha, type FaturaCandidata, type ParDeFatura,
} from '../pagamentoDeFatura';

/** A fatura que uma saída paga, como a revisão mostra. */
export type FaturaResumida = { fatura_id: number; cartao_nome: string; mes_referencia: string; data_vencimento: string };
const resumida = (c: FaturaCandidata): FaturaResumida => ({
  fatura_id: c.fatura_id, cartao_nome: c.cartao_nome, mes_referencia: c.mes_referencia, data_vencimento: c.data_vencimento,
});

export { ehParaATitular };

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
  /** Fatura: a parcela da compra que a linha representa. */
  parcela?: number;
  total_parcelas?: number;
  /**
   * Compra ou receita em outra moeda (P2b): a compra casa pela moeda e pelo
   * valor original; a receita estimada, pelo valor em reais aproximado.
   */
  moeda_original?: string;
  valor_original?: number;
  conversao?: 'estimada' | 'confirmada';
};

export type Sugestao =
  | { origem: 'memoria' | 'juros'; decisao: 'compra'; preenchimento: Record<string, unknown> }
  | { origem: 'memoria'; decisao: 'receita'; preenchimento: Record<string, unknown> }
  // fatura_id: a fatura que a saída paga, quando a escolha é clara (pagamento de fatura unido)
  // par_movimento_id: a outra ponta do pagamento de fatura (saída na conta ↔ crédito no cartão)
  | { origem: 'memoria' | 'fatura' | 'transferencia' | 'estorno' | 'candidato'; decisao: 'sem_lancamento'; motivo: string; nota: string | null; fatura_id?: number; fatura?: FaturaResumida; par_movimento_id?: number }
  | { origem: 'candidato'; decisao: 'vinculo'; tipo: 'compra' | 'receita'; id: number; parcela?: number | null }
  | { origem: 'candidato'; decisao: 'acerto'; pagamento_id: number }
  | { origem: 'candidato'; decisao: 'transferencia'; transferencia_id: number }
  // a linha do outro extrato que forma o par
  | { origem: 'candidato'; decisao: 'transferencia'; par_movimento_id: number }
  // conta_id null: parece transferência, mas falta escolher a outra conta
  | { origem: 'memoria' | 'transferencia'; decisao: 'transferencia'; conta_id: number | null };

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

/** Saque (saída) ou depósito em dinheiro (entrada) na conta: o dinheiro muda de lugar, para a carteira ou vindo dela. */
export function ehSaqueOuDeposito(m: { acao: string | null; descricao: string; valor: number | string }): boolean {
  const acao = semAcento(m.acao);
  const descricao = semAcento(m.descricao);
  if (/FGTS|ANIVERSARIO/.test(`${acao} ${descricao}`)) return false;
  return Number(m.valor) < 0
    ? /\bSAQUE\b/.test(acao) || /^SAQUE\b/.test(descricao)
    : /DEPOSITO EM DINHEIRO/.test(`${acao} ${descricao}`);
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
    /\b(IOF|JUROS|TARIFA|ENCARGOS?|ANUIDADE|MULTA)\b/.test(semAcento(m.descricao))
  );
}

/** Resgate ou transferência vinda de investimento (BTG: categoria Investimentos). */
function ehDeInvestimento(m: { tipo_banco: string | null; acao: string | null }): boolean {
  return /INVESTIMENTO/.test(semAcento(m.tipo_banco)) || /RESGATE|APLICACAO/.test(semAcento(m.acao));
}

export async function lerLote(db: Consulta, pessoaId: number, importacaoId: number) {
  const { rows } = await db.query(
    `SELECT ie.id, ie.cartao_conta_id, cc.nome AS conta_nome, cc.titular_id, ie.formato, ie.nome_arquivo,
            ie.periodo_inicio::text AS periodo_inicio, ie.periodo_fim::text AS periodo_fim,
            ie.total_lidas, ie.total_novas, ie.total_ja_vistas, ie.total_ja_resolvidas,
            ie.total_saldos, ie.total_ilegiveis, ie.linhas_ilegiveis, ie.created_at,
            ie.fatura_vencimento::text AS fatura_vencimento, ie.fatura_total, cc.tipo AS conta_tipo,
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
  mb.tipo_banco, mb.chave_memoria, ${primeiraCompraSql('mb')} AS compra_id, mb.receita_id, mb.motivo_sem_lancamento, mb.nota,
  mb.decidido_em, mb.parcela_numero, mb.parcela_total, ${primeiraParcelaSql('mb')} AS compra_parcela,
  mb.moeda_original, mb.valor_original, mb.acerto_pagamento_id, mb.transferencia_id, mb.divida_id, mb.divida_parcela_id, mb.divida_antecipacao_id, mb.divida_entrada,
  mb.outro_banco, mb.outra_conta_final, mb.fatura_paga_id, mb.par_pagamento_id,
  (SELECT p.id FROM movimentos_bancarios p WHERE p.par_pagamento_id = mb.id) AS espelhado_por,
  CASE WHEN ${temDespesaSql('mb')} OR mb.receita_id IS NOT NULL OR mb.motivo_sem_lancamento IS NOT NULL
         OR mb.acerto_pagamento_id IS NOT NULL OR mb.transferencia_id IS NOT NULL
       THEN 'resolvido' ELSE 'pendente' END AS status`;

export async function listarMovimentos(
  db: Consulta,
  pessoaId: number,
  importacaoId: number,
  filtro: Filtro,
  // false para o app anterior ao estorno: ele trata todo candidato de entrada
  // como receita e mandaria o id da compra em receita_id
  // comPagamentoDeAcerto false: app que não conhece essa ligação (sem sugestão
  // nem decisão desse tipo, que ele não saberia mostrar)
  // comTransferencia false: idem para a transferência entre contas
  // comConciliacaoMultipla false: app que só conhece uma despesa por linha vê o
  // primeiro vínculo, no formato de antes (P6)
  {
    estornoNasEntradas = true,
    comPagamentoDeAcerto = true,
    comTransferencia = true,
    comConciliacaoMultipla = false,
    comCarteira = false,
  }: { estornoNasEntradas?: boolean; comPagamentoDeAcerto?: boolean; comTransferencia?: boolean; comConciliacaoMultipla?: boolean; comCarteira?: boolean } = {}
) {
  const lote = await lerLote(db, pessoaId, importacaoId);
  if (!lote) return null;
  const { titular_nome, ...importacao } = lote;

  const { rows: todos } = await db.query(
    `SELECT ${COLUNAS_MOVIMENTO},
            c.descricao AS compra_descricao, c.data::text AS compra_data, cat.nome AS compra_categoria,
            c.total_parcelas AS compra_total_parcelas, c.estorno_de_id AS compra_estorno_de_id,
            c.estorno_a_identificar AS compra_estorno_a_identificar,
            -- vinculada a uma parcela: o valor dela; à vista: o total da compra
            (SELECT sum(p.valor) FROM parcelas p
              WHERE p.compra_id = c.id AND (${primeiraParcelaSql('mb')} IS NULL OR p.numero_parcela = ${primeiraParcelaSql('mb')})) AS compra_valor,
            r.observacao AS receita_descricao, r.data::text AS receita_data, r.valor_liquido AS receita_valor,
            o.nome AS receita_origem,
            apc.nome AS acerto_casa, apd.nome AS acerto_de, app.nome AS acerto_para, ap.valor AS acerto_valor, ap.data::text AS acerto_data,
            CASE WHEN ${podeConta('tco', '$2')} THEN tco.nome END AS transferencia_outra_nome, tco.tipo AS transferencia_outra_tipo,
            dv.descricao AS divida_descricao, dvp.numero AS divida_parcela_numero,
            tcp.nome AS transferencia_outra_titular,
            COALESCE(tco.titular_id, tr.pessoa_pendente_id) <> tcc.titular_id AS transferencia_repasse,
            tr.pessoa_pendente_id IS NOT NULL AS transferencia_pendente, tr.contestada_em IS NOT NULL AS transferencia_contestada,
            tr.contestacao AS transferencia_contestacao, tq.nome AS transferencia_quita_casa,
            -- carteira, e aplicação sem extrato nenhum, não têm outro lado para chegar
            tr.id IS NOT NULL
              AND tco.tipo IS DISTINCT FROM 'dinheiro'
              AND NOT EXISTS (SELECT 1 FROM movimentos_bancarios o WHERE o.transferencia_id = tr.id AND o.id <> mb.id)
              AND (tco.id IS NULL OR tco.tipo <> 'aplicacao' OR EXISTS (SELECT 1 FROM importacoes_extrato i WHERE i.cartao_conta_id = tco.id))
              AS transferencia_falta_outro_lado,
            (SELECT o.valor FROM movimentos_bancarios o WHERE o.transferencia_id = tr.id AND o.id <> mb.id) AS transferencia_valor_outra_linha
       FROM importacao_movimentos im
       JOIN movimentos_bancarios mb ON mb.id = im.movimento_id
       LEFT JOIN compras c ON c.id = ${primeiraCompraSql('mb')}
       LEFT JOIN categorias cat ON cat.id = c.categoria_id
       LEFT JOIN receitas r ON r.id = mb.receita_id
       LEFT JOIN origens_receita o ON o.id = r.origem_id
       LEFT JOIN acerto_pagamentos ap ON ap.id = mb.acerto_pagamento_id
       LEFT JOIN casas apc ON apc.id = ap.casa_id
       LEFT JOIN pessoas apd ON apd.id = ap.de_pessoa_id
       LEFT JOIN pessoas app ON app.id = ap.para_pessoa_id
       LEFT JOIN dividas dv ON dv.id = mb.divida_id AND dv.pessoa_id = $2
       LEFT JOIN divida_parcelas dvp ON dvp.id = mb.divida_parcela_id
       LEFT JOIN transferencias tr ON tr.id = mb.transferencia_id
       LEFT JOIN cartoes_contas tco
              ON tco.id = CASE WHEN mb.valor < 0 THEN tr.conta_destino_id ELSE tr.conta_origem_id END
       LEFT JOIN pessoas tcp ON tcp.id = COALESCE(tco.titular_id, tr.pessoa_pendente_id)
       LEFT JOIN casas tq ON tq.id = tr.quita_casa_id
       LEFT JOIN cartoes_contas tcc ON tcc.id = mb.cartao_conta_id
      WHERE im.importacao_id = $1
      ORDER BY mb.data_lancamento DESC, mb.hora_lancamento DESC NULLS LAST, mb.id`,
    [importacaoId, pessoaId]
  );

  const vinculosDasLinhas = comConciliacaoMultipla
    ? await lerVinculos(db, todos.filter((m) => m.status === 'resolvido' && m.compra_id).map((m) => m.id))
    : new Map<number, Vinculo[]>();

  const contagem = {
    todos: todos.length,
    pendentes: todos.filter((m) => m.status === 'pendente').length,
    resolvidos: todos.filter((m) => m.status === 'resolvido').length,
  };
  const visiveis = filtro === 'todos' ? todos : todos.filter((m) => m.status === (filtro === 'pendentes' ? 'pendente' : 'resolvido'));
  const pendentes = visiveis.filter((m) => m.status === 'pendente');

  const ehCartao = importacao.conta_tipo === 'credito';

  // em sequência: com um client só (transação), consultas em paralelo não valem
  const candidatos = await buscarCandidatos(db, pessoaId, importacao.cartao_conta_id, pendentes);
  if (ehCartao) {
    for (const [id, lista] of await buscarParcelasCandidatas(db, pessoaId, importacao.cartao_conta_id, pendentes)) {
      candidatos.set(id, [...lista, ...(candidatos.get(id) ?? [])]);
    }
  }
  // em outra moeda, o valor em reais muda com o câmbio: casa pela moeda e
  // pelo valor original (P2b, plano seção 6); esses vêm primeiro
  const emOutraMoeda = [
    ...(await buscarComprasEmOutraMoeda(db, pessoaId, importacao.cartao_conta_id, pendentes)),
    ...(await buscarReceitasEmOutraMoeda(db, pessoaId, importacao.cartao_conta_id, pendentes)),
  ];
  for (const [id, lista] of emOutraMoeda) {
    const outros = (candidatos.get(id) ?? []).filter((c) => !lista.some((l) => l.id === c.id && l.tipo === c.tipo));
    candidatos.set(id, [...lista, ...outros]);
  }
  const memorias = await buscarMemorias(db, pessoaId, pendentes);
  const categoriaTaxas = pendentes.some(ehTarifaOuJuros)
    ? (await db.query('SELECT id FROM categorias WHERE nome = $1 AND ativo', [CATEGORIA_TAXAS])).rows[0]?.id ?? null
    : null;
  // Mercado Pago: compra à vista que virou parcelada volta como crédito
  // ("Valor parcelado de compra") do mesmo valor; a despesa é a parcelada
  const valoresParcelados = new Set(
    todos
      .filter((m) => Number(m.valor) > 0 && /^VALOR PARCELADO/.test(semAcento(m.descricao)))
      .map((m) => Math.round(Number(m.valor) * 100))
  );
  const conferencia = importacao.fatura_vencimento
    ? await conferirFatura(db, importacao.cartao_conta_id, importacao.fatura_vencimento, importacao.fatura_total)
    : null;

  const acertos = comPagamentoDeAcerto && !ehCartao
    ? await pagamentosCandidatos(db, pessoaId, importacao.cartao_conta_id, pendentes.map((m) => m.id))
    : new Map();
  const casasDoAcerto = comPagamentoDeAcerto && !ehCartao ? await casasParaAcerto(db, pessoaId, importacao.cartao_conta_id) : [];

  const comContas = comTransferencia && !ehCartao;
  const contasDaTransferencia = comContas ? await contasParaTransferencia(db, pessoaId, importacao.cartao_conta_id, comCarteira) : [];
  const contasComQuitacao = [];
  for (const c of contasDaTransferencia) {
    contasComQuitacao.push({ ...c, casas_para_quitar: c.repasse ? await casasParaQuitar(db, importacao.titular_id, c.titular_id) : [] });
  }
  const pessoas = comContas ? await pessoasParaRepasse(db, pessoaId, importacao.cartao_conta_id) : [];
  // as já resolvidas como "transferência" (sem a outra conta) também podem se ligar a uma
  const soMarcadas = visiveis.filter((m) => m.motivo_sem_lancamento === 'transferencia');
  const transferencias = comContas
    ? await transferenciasCandidatas(db, pessoaId, importacao.cartao_conta_id, [...pendentes, ...soMarcadas].map((m) => m.id))
    : new Map();
  const pares: Map<number, ParDeTransferencia[]> = comContas
    ? await paresDeTransferencia(db, pessoaId, [...pendentes, ...soMarcadas].map((m) => m.id))
    : new Map();
  const conhecidas = await contasConhecidas(db, contasDaTransferencia.map((c) => c.id));
  /** A outra conta que o banco informou, se for uma das que a pessoa importa. */
  const contaInformada = (m: any): number | null => {
    if (!m.outro_banco) return null;
    const chave = chaveDaConta(m.outro_banco, m.outra_conta_final);
    const achadas = contasDaTransferencia.filter((c) => conhecidas.get(c.id)?.has(chave));
    return achadas.length === 1 ? achadas[0].id : null;
  };
  const ultimaUsada = comContas ? await ultimaContaUsada(db, importacao.cartao_conta_id) : null;
  // o que parece transferência é para a própria titular: repasse não se propõe sozinho
  const proprias = contasDaTransferencia.filter((c) => !c.repasse && c.tipo !== 'dinheiro');
  const contaProposta = proprias.find((c) => c.id === ultimaUsada)?.id ?? (proprias.length === 1 ? proprias[0].id : null);
  const comOutraConta = (m: any, sugestoes: Sugestao[]): Sugestao[] => {
    const informada = contaInformada(m);
    if (informada !== null) {
      return [
        { origem: 'transferencia', decisao: 'transferencia', conta_id: informada },
        ...sugestoes.filter((s) => s.decisao !== 'transferencia' && !(s.origem === 'transferencia' && s.decisao === 'sem_lancamento')),
      ];
    }
    const proposta: Sugestao = { origem: 'transferencia', decisao: 'transferencia', conta_id: contaProposta };
    const validas = sugestoes.filter(
      (s) => s.decisao !== 'transferencia' || (comContas && contasDaTransferencia.some((c) => 'conta_id' in s && c.id === s.conta_id))
    );
    // saque (ou depósito em dinheiro): a carteira da titular é o outro lado; a memória, se houver, vale mais
    const carteira = contasDaTransferencia.find((c) => c.tipo === 'dinheiro');
    if (carteira && ehSaqueOuDeposito(m) && !validas.some((s) => s.decisao === 'transferencia')) {
      return [{ origem: 'transferencia', decisao: 'transferencia', conta_id: carteira.id }, ...validas];
    }
    if (contasDaTransferencia.length === 0 || validas.some((s) => s.decisao === 'transferencia')) return validas;
    // o que parece (ou já foi marcado como) transferência passa a propor a outra conta
    const i = validas.findIndex((s) => s.decisao === 'sem_lancamento' && s.motivo === 'transferencia');
    if (i < 0) return validas;
    const marca = validas[i];
    return [...validas.slice(0, i), proposta, ...(marca.origem === 'memoria' ? [marca] : []), ...validas.slice(i + 1)];
  };

  // pagamento de fatura: a outra ponta (crédito no cartão ↔ saída na conta), nas pendentes e nas marcadas sem par
  const semPar = (m: any) => !m.par_pagamento_id && !m.espelhado_por;
  const paresFatura = await paresDeFatura(
    db,
    visiveis.filter((m) => m.status === 'pendente' || (m.motivo_sem_lancamento === 'fatura' && semPar(m))).map((m) => m.id)
  );
  const parUnico = (id: number): ParDeFatura | null => {
    const lista = paresFatura.get(id) ?? [];
    return lista.length === 1 && lista[0].unico ? lista[0] : null;
  };
  const ehSugestaoDeFatura = (s: Sugestao) => s.decisao === 'sem_lancamento' && s.motivo === 'fatura';
  const sugestoesDaLinha = new Map<number, Sugestao[]>(
    pendentes.map((m) => {
      const sugestoes = comOutraConta(m, sugerir(m, candidatos.get(m.id) ?? [], memorias.get(m.chave_memoria) ?? [], titular_nome, categoriaTaxas, ehCartao, valoresParcelados));
      const par = parUnico(m.id);
      // o par vem primeiro e substitui a sugestão solta de pagamento de fatura
      return [
        m.id,
        par
          ? [{ origem: 'candidato', decisao: 'sem_lancamento', motivo: 'fatura', nota: null, par_movimento_id: par.movimento_id } as Sugestao, ...sugestoes.filter((s) => !ehSugestaoDeFatura(s))]
          : sugestoes,
      ];
    })
  );
  // saídas da conta que pagam (ou parecem pagar) fatura: as faturas que podem ter pago
  const deFatura = ehCartao
    ? []
    : visiveis.filter(
        (m) =>
          Number(m.valor) < 0 &&
          (m.status === 'resolvido' ? m.motivo_sem_lancamento === 'fatura' : (sugestoesDaLinha.get(m.id) ?? []).some(ehSugestaoDeFatura))
      );
  const faturasDaLinha = await faturasCandidatas(
    db,
    deFatura.map((m) => ({ ...m, titular_id: importacao.titular_id }))
  );
  // a fatura ligada pode estar fora da janela (ligada à mão); no cartão, o crédito também tem a sua
  const ligadas = [
    ...new Set([...visiveis.map((m) => m.fatura_paga_id), ...[...paresFatura.values()].flat().map((p) => p.fatura_paga_id)].filter((id) => id)),
  ];
  const { rows: faturasLigadas } = ligadas.length
    ? await db.query(
        `SELECT f.id AS fatura_id, cc.nome AS cartao_nome, f.mes_referencia, f.data_vencimento::text AS data_vencimento
           FROM faturas f JOIN cartoes_contas cc ON cc.id = f.cartao_conta_id WHERE f.id = ANY($1::int[])`,
        [ligadas]
      )
    : { rows: [] };
  const faturaLigada = new Map<number, FaturaResumida>(faturasLigadas.map((f: FaturaResumida) => [f.fatura_id, f]));
  // a outra ponta das já ligadas
  const outrasPontas = visiveis.map((m) => m.par_pagamento_id ?? m.espelhado_por).filter((id) => id);
  const { rows: pontas } = outrasPontas.length
    ? await db.query(
        `SELECT mb.id AS movimento_id, cc.nome AS conta_nome, cc.tipo = 'credito' AS no_cartao, mb.data_lancamento::text AS data, mb.valor
           FROM movimentos_bancarios mb JOIN cartoes_contas cc ON cc.id = mb.cartao_conta_id WHERE mb.id = ANY($1::int[])`,
        [outrasPontas]
      )
    : { rows: [] };
  const outraPonta = new Map<number, any>(pontas.map((p: any) => [p.movimento_id, { ...p, valor: Number(p.valor) }]));

  const movimentos = visiveis.map((m) => {
    const daFatura = faturasDaLinha.get(m.id);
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
      parcela_numero: m.parcela_numero,
      parcela_total: m.parcela_total,
      moeda_original: m.moeda_original ?? null,
      valor_original: m.valor_original === null || m.valor_original === undefined ? null : Number(m.valor_original),
      status: m.status,
      ...(daFatura ? { faturas_candidatas: daFatura.candidatas } : {}),
      ...(paresFatura.has(m.id) ? { pares_de_fatura: paresFatura.get(m.id) } : {}),
    };
    if (m.status === 'resolvido') {
      const decisao = descreverDecisao(m, { comPagamentoDeAcerto, comTransferencia, vinculos: vinculosDasLinhas.get(m.id) });
      return {
        ...base,
        decisao:
          m.motivo_sem_lancamento === 'fatura'
            ? { ...decisao, fatura_paga: faturaLigada.get(m.fatura_paga_id) ?? null, par_fatura: outraPonta.get(m.par_pagamento_id ?? m.espelhado_por) ?? null }
            : decisao,
        sugestoes: [], candidatos: [], pagamentos_de_acerto: [],
        transferencias_registradas: transferencias.get(m.id) ?? [],
        pares_de_transferencia: pares.get(m.id) ?? [],
      };
    }
    const meus = candidatos.get(m.id) ?? [];
    const pagamentos = acertos.get(m.id) ?? [];
    const registradas = transferencias.get(m.id) ?? [];
    const meusPares = pares.get(m.id) ?? [];
    const sugerida = daFatura?.sugerida ? daFatura.candidatas.find((c) => c.fatura_id === daFatura.sugerida) : undefined;
    const sugestoes = (sugestoesDaLinha.get(m.id) ?? []).map((s) => {
      if (!ehSugestaoDeFatura(s)) return s;
      if (s.decisao === 'sem_lancamento' && s.par_movimento_id) {
        // no par, a fatura é do cartão do crédito: a que a outra ponta já tem, ou a mais provável dele
        const par = parUnico(m.id)!;
        const doCartao = daFatura?.candidatas.find((c) => c.cartao_conta_id === par.conta_id && (!par.fatura_paga_id || c.fatura_id === par.fatura_paga_id));
        const fatura = doCartao ?? (par.fatura_paga_id ? faturaLigada.get(par.fatura_paga_id) : undefined);
        return fatura ? { ...s, fatura_id: fatura.fatura_id, fatura: 'cartao_conta_id' in fatura ? resumida(fatura as FaturaCandidata) : fatura } : s;
      }
      return sugerida ? { ...s, fatura_id: sugerida.fatura_id, fatura: resumida(sugerida) } : s;
    });
    return {
      ...base,
      decisao: null,
      // o que já foi registrado com o mesmo valor é a pista mais forte
      sugestoes: [
        ...(registradas.length === 1
          ? [{ origem: 'candidato', decisao: 'transferencia', transferencia_id: registradas[0].id } as Sugestao]
          : []),
        ...(meusPares.length === 1 && meusPares[0].unico
          ? [{ origem: 'candidato', decisao: 'transferencia', par_movimento_id: meusPares[0].movimento_id } as Sugestao]
          : []),
        ...(pagamentos.length === 1 ? [{ origem: 'candidato', decisao: 'acerto', pagamento_id: pagamentos[0].id } as Sugestao] : []),
        ...sugestoes,
      ],
      pagamentos_de_acerto: pagamentos,
      transferencias_registradas: registradas,
      pares_de_transferencia: meusPares,
      candidatos: estornoNasEntradas || Number(m.valor) < 0 ? meus : meus.filter((c) => c.tipo !== 'compra'),
    };
  });

  return { importacao, contagem, movimentos, conferencia, casas_para_acerto: casasDoAcerto, contas_para_transferencia: contasComQuitacao, pessoas_para_repasse: pessoas };
}

/**
 * Fatura do Tenência que vence no mesmo mês da fatura importada, e o total
 * das parcelas dela. Só avisa: diferença pode ser compra ainda não lançada,
 * lançada em outro cartão, ou pagamento e estorno que o banco abate.
 */
async function conferirFatura(db: Consulta, contaId: number, vencimento: string | null, totalBanco: unknown) {
  if (!vencimento) return null;
  const { rows } = await db.query(
    `SELECT f.id, f.mes_referencia, f.data_vencimento::text AS data_vencimento,
            COALESCE((SELECT sum(p.valor) FROM parcelas_com_caixa p WHERE p.fatura_id = f.id), 0) AS total
       FROM faturas f
      WHERE f.cartao_conta_id = $1
        AND date_trunc('month', f.data_vencimento) = date_trunc('month', $2::date)
      ORDER BY abs(f.data_vencimento - $2::date)
      LIMIT 1`,
    [contaId, vencimento]
  );
  const banco = totalBanco === null || totalBanco === undefined ? null : Number(totalBanco);
  const fatura = rows[0] ?? null;
  const tenencia = fatura ? Number(fatura.total) : 0;
  return {
    vencimento,
    total_banco: banco,
    fatura_id: fatura?.id ?? null,
    mes_referencia: fatura?.mes_referencia ?? null,
    total_tenencia: tenencia,
    diferenca: banco === null ? null : Math.round((banco - tenencia) * 100) / 100,
  };
}

/** Janela para a compra em outra moeda: a fatura lança uns dias depois. */
const JANELA_OUTRA_MOEDA = 5;

/**
 * Linha com valor em outra moeda (fatura do Itaú): compra à vista na mesma
 * conta (ou sem conta), mesma moeda e mesmo valor original, até 5 dias. O
 * valor em reais não entra: a compra estimada é justamente a que difere.
 */
async function buscarComprasEmOutraMoeda(db: Consulta, pessoaId: number, contaId: number, pendentes: any[]): Promise<Map<number, Candidato[]>> {
  const porMovimento = new Map<number, Candidato[]>();
  const comMoeda = pendentes.filter((m) => m.moeda_original && Number(m.valor_original) > 0 && Number(m.valor) < 0);
  if (comMoeda.length === 0) return porMovimento;

  const datas = comMoeda.map((m) => m.data_lancamento).sort();
  const de = new Date(Date.parse(`${datas[0]}T00:00:00Z`) - JANELA_OUTRA_MOEDA * DIA_MS).toISOString().slice(0, 10);
  const ate = new Date(Date.parse(`${datas[datas.length - 1]}T00:00:00Z`) + JANELA_OUTRA_MOEDA * DIA_MS).toISOString().slice(0, 10);

  const { rows } = await db.query(
    `SELECT c.id, c.data::text AS data, c.descricao, c.moeda_original, c.valor_original, c.conversao,
            ca.nome AS casa_nome, cat.nome AS categoria_nome,
            (SELECT sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id) AS valor
       FROM compras c
       JOIN casas ca ON ca.id = c.casa_id
       LEFT JOIN categorias cat ON cat.id = c.categoria_id
      WHERE c.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1) AND ca.moeda = 'BRL' AND c.status = 'ativa'
        AND c.moeda_original IS NOT NULL
        AND c.total_parcelas = 1
        AND (c.cartao_conta_id = $2 OR c.cartao_conta_id IS NULL)
        AND c.data BETWEEN $3 AND $4
        AND NOT EXISTS (SELECT 1 FROM movimento_compras mc WHERE mc.compra_id = c.id)`,
    [pessoaId, contaId, de, ate]
  );

  for (const m of comMoeda) {
    const alvo = Math.round(Number(m.valor_original) * 100);
    const lista = rows
      .filter(
        (r) =>
          r.moeda_original === m.moeda_original &&
          Math.round(Number(r.valor_original) * 100) === alvo &&
          diasEntre(r.data, m.data_lancamento) <= JANELA_OUTRA_MOEDA
      )
      .map<Candidato>((r) => ({
        tipo: 'compra',
        id: r.id,
        data: r.data,
        valor: Number(r.valor),
        descricao: r.descricao,
        casa_nome: r.casa_nome,
        categoria_nome: r.categoria_nome,
        dias_de_diferenca: diasEntre(r.data, m.data_lancamento),
        moeda_original: r.moeda_original,
        valor_original: Number(r.valor_original),
        conversao: r.conversao,
      }))
      .sort((a, b) => a.dias_de_diferenca - b.dias_de_diferenca || a.id - b.id);
    if (lista.length > 0) porMovimento.set(m.id, lista);
  }
  return porMovimento;
}

/** Diferença tolerada entre a receita estimada em outra moeda e o que caiu na conta. */
const TOLERANCIA_RECEITA_OUTRA_MOEDA = 0.1;

/**
 * Receita em outra moeda (P2b-2) com valor estimado, sem vínculo: o dinheiro
 * de fora costuma chegar ao extrato só em reais, com câmbio e tarifa
 * diferentes da estimativa. Candidata se cair na mesma conta (ou sem conta),
 * até 5 dias da data e com valor até 10% diferente. Se a linha trouxer a
 * moeda, casa pela moeda e pelo valor original, como a compra.
 */
async function buscarReceitasEmOutraMoeda(db: Consulta, pessoaId: number, contaId: number, pendentes: any[]): Promise<Map<number, Candidato[]>> {
  const porMovimento = new Map<number, Candidato[]>();
  const entradas = pendentes.filter((m) => Number(m.valor) > 0);
  if (entradas.length === 0) return porMovimento;

  const datas = entradas.map((m) => m.data_original ?? m.data_lancamento).sort();
  const de = new Date(Date.parse(`${datas[0]}T00:00:00Z`) - JANELA_OUTRA_MOEDA * DIA_MS).toISOString().slice(0, 10);
  const ate = new Date(Date.parse(`${datas[datas.length - 1]}T00:00:00Z`) + JANELA_OUTRA_MOEDA * DIA_MS).toISOString().slice(0, 10);

  const { rows } = await db.query(
    `SELECT r.id, r.data::text AS data, r.observacao AS descricao, r.moeda_original, r.valor_original, r.conversao,
            r.valor_liquido AS valor, ca.nome AS casa_nome, o.nome AS categoria_nome
       FROM receitas r
       JOIN casas ca ON ca.id = r.casa_id
       LEFT JOIN origens_receita o ON o.id = r.origem_id
      WHERE r.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1) AND ca.moeda = 'BRL'
        AND r.moeda_original IS NOT NULL AND r.conversao = 'estimada'
        AND (r.conta_destino_id = $2 OR r.conta_destino_id IS NULL)
        AND r.data BETWEEN $3 AND $4
        AND NOT EXISTS (SELECT 1 FROM movimentos_bancarios mb WHERE mb.receita_id = r.id)`,
    [pessoaId, contaId, de, ate]
  );

  for (const m of entradas) {
    const dataRef = m.data_original ?? m.data_lancamento;
    const banco = Number(m.valor);
    const lista = rows
      .filter((r) => {
        if (diasEntre(r.data, dataRef) > JANELA_OUTRA_MOEDA) return false;
        if (m.moeda_original && Number(m.valor_original) > 0) {
          return r.moeda_original === m.moeda_original && Math.round(Number(r.valor_original) * 100) === Math.round(Number(m.valor_original) * 100);
        }
        return Math.abs(Number(r.valor) - banco) <= banco * TOLERANCIA_RECEITA_OUTRA_MOEDA;
      })
      .map<Candidato>((r) => ({
        tipo: 'receita',
        id: r.id,
        data: r.data,
        valor: Number(r.valor),
        descricao: r.descricao,
        casa_nome: r.casa_nome,
        categoria_nome: r.categoria_nome,
        dias_de_diferenca: diasEntre(r.data, dataRef),
        moeda_original: r.moeda_original,
        valor_original: Number(r.valor_original),
        conversao: r.conversao,
      }))
      // o valor mais perto primeiro
      .sort((a, b) => Math.abs(a.valor - banco) - Math.abs(b.valor - banco) || a.dias_de_diferenca - b.dias_de_diferenca || a.id - b.id);
    if (lista.length > 0) porMovimento.set(m.id, lista);
  }
  return porMovimento;
}

/** Diferença tolerada no valor da parcela: a 1ª costuma vir com centavos a mais ou a menos. */
const TOLERANCIA_PARCELA = 0.1;

/**
 * Linha "Parcela N de M" da fatura: parcela N de uma compra no mesmo cartão,
 * com M parcelas, data a até 3 dias da data da linha (a da compra original) e
 * valor da parcela parecido. Parcela já ligada a outra linha não entra.
 */
async function buscarParcelasCandidatas(db: Consulta, pessoaId: number, contaId: number, pendentes: any[]): Promise<Map<number, Candidato[]>> {
  const porMovimento = new Map<number, Candidato[]>();
  const comParcela = pendentes.filter((m) => m.parcela_numero && Number(m.valor) < 0);
  if (comParcela.length === 0) return porMovimento;

  const datas = comParcela.map((m) => m.data_lancamento).sort();
  const de = new Date(Date.parse(`${datas[0]}T00:00:00Z`) - JANELA_DIAS * DIA_MS).toISOString().slice(0, 10);
  const ate = new Date(Date.parse(`${datas[datas.length - 1]}T00:00:00Z`) + JANELA_DIAS * DIA_MS).toISOString().slice(0, 10);

  const { rows } = await db.query(
    `SELECT c.id, c.data::text AS data, c.descricao, c.total_parcelas + ${PARCELAS_CANCELADAS_EXPR} AS total_parcelas,
            ca.nome AS casa_nome, cat.nome AS categoria_nome, p.numero_parcela, p.valor
       FROM compras c
       JOIN parcelas p ON p.compra_id = c.id
       JOIN casas ca ON ca.id = c.casa_id
       LEFT JOIN categorias cat ON cat.id = c.categoria_id
      WHERE c.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1) AND ca.moeda = 'BRL' AND c.status = 'ativa'
        AND c.cartao_conta_id = $2
        AND c.total_parcelas + ${PARCELAS_CANCELADAS_EXPR} > 1
        AND NOT ${ehEstornoSql()}
        AND c.data BETWEEN $3 AND $4
        AND NOT EXISTS (
          SELECT 1 FROM movimento_compras mc WHERE mc.compra_id = c.id AND mc.compra_parcela = p.numero_parcela
        )`,
    [pessoaId, contaId, de, ate]
  );

  for (const m of comParcela) {
    const alvo = Math.abs(Number(m.valor));
    const lista = rows
      .filter(
        (r) =>
          Number(r.total_parcelas) === Number(m.parcela_total) &&
          Number(r.numero_parcela) === Number(m.parcela_numero) &&
          Math.abs(Number(r.valor) - alvo) <= TOLERANCIA_PARCELA &&
          diasEntre(r.data, m.data_lancamento) <= JANELA_DIAS
      )
      .map<Candidato>((r) => ({
        tipo: 'compra',
        id: r.id,
        parcela: Number(r.numero_parcela),
        total_parcelas: Number(r.total_parcelas),
        data: r.data,
        valor: Number(r.valor),
        descricao: r.descricao,
        casa_nome: r.casa_nome,
        categoria_nome: r.categoria_nome,
        dias_de_diferenca: diasEntre(r.data, m.data_lancamento),
      }))
      .sort((a, b) => a.dias_de_diferenca - b.dias_de_diferenca || Math.abs(a.valor - alvo) - Math.abs(b.valor - alvo) || a.id - b.id);
    if (lista.length > 0) porMovimento.set(m.id, lista);
  }
  return porMovimento;
}

const numeroOuNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));

function descreverDecisao(
  m: any,
  { comPagamentoDeAcerto, comTransferencia, vinculos }: { comPagamentoDeAcerto: boolean; comTransferencia: boolean; vinculos?: Vinculo[] }
) {
  if (m.transferencia_id) {
    const sentido = Number(m.valor) < 0 ? 'para' : 'de';
    const nome: string | null = m.transferencia_outra_nome;
    if (!comTransferencia) {
      const nota = m.transferencia_repasse
        ? `Repasse ${sentido} ${m.transferencia_outra_titular}`
        : `Transferência ${sentido} ${nome ?? 'outra conta'}`;
      return { tipo: 'sem_lancamento', motivo: 'transferencia', nota, decidido_em: m.decidido_em };
    }
    return {
      tipo: 'transferencia', transferencia_id: m.transferencia_id, decidido_em: m.decidido_em,
      registro: {
        sentido, outra_conta_nome: nome, outra_conta_tipo: m.transferencia_outra_tipo,
        outra_titular_nome: m.transferencia_outra_titular, repasse: m.transferencia_repasse === true,
        falta_outro_lado: m.transferencia_falta_outro_lado === true,
        pendente_de_confirmacao: m.transferencia_pendente === true,
        contestado: m.transferencia_contestada === true,
        contestacao: m.transferencia_contestacao ?? null,
        quita_casa_nome: m.transferencia_quita_casa ?? null,
        // com sinal; nulo enquanto só esta linha está ligada
        valor_outra_linha: m.transferencia_valor_outra_linha == null ? null : Number(m.transferencia_valor_outra_linha),
      },
    };
  }
  if (m.acerto_pagamento_id) {
    // app que não conhece a ligação mostra como "não é gasto"
    if (!comPagamentoDeAcerto) return { tipo: 'sem_lancamento', motivo: 'transferencia', nota: 'Pagamento de acerto', decidido_em: m.decidido_em };
    return {
      tipo: 'acerto', pagamento_id: m.acerto_pagamento_id, decidido_em: m.decidido_em,
      registro: { casa_nome: m.acerto_casa, de_nome: m.acerto_de, para_nome: m.acerto_para, valor: Number(m.acerto_valor), data: m.acerto_data },
    };
  }
  if (m.compra_id && vinculos) {
    // app que conhece a conciliação múltipla: todas as despesas e quanto falta
    return { tipo: 'compras', decidido_em: m.decidido_em, vinculos, ...resumirVinculos(Number(m.valor), vinculos) };
  }
  if (m.compra_id) {
    return {
      tipo: 'compra', compra_id: m.compra_id, parcela: m.compra_parcela ?? null, decidido_em: m.decidido_em,
      registro: {
        descricao: m.compra_descricao, data: m.compra_data, valor: numeroOuNull(m.compra_valor), categoria_nome: m.compra_categoria,
        total_parcelas: numeroOuNull(m.compra_total_parcelas),
        estorno_de_id: m.compra_estorno_de_id ?? null,
        estorno_a_identificar: m.compra_estorno_a_identificar === true,
      },
    };
  }
  if (m.receita_id) {
    return {
      tipo: 'receita', receita_id: m.receita_id, decidido_em: m.decidido_em,
      registro: { descricao: m.receita_descricao, data: m.receita_data, valor: numeroOuNull(m.receita_valor), origem_nome: m.receita_origem },
    };
  }
  return {
    tipo: 'sem_lancamento', motivo: m.motivo_sem_lancamento, nota: m.nota, decidido_em: m.decidido_em,
    ...(m.motivo_sem_lancamento === 'divida' ? { divida_id: m.divida_id ?? null, divida_descricao: m.divida_descricao ?? null, divida_parcela: m.divida_parcela_numero ?? null, divida_antecipacao: m.divida_antecipacao_id ?? null, divida_entrada: m.divida_entrada === true } : {}),
  };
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
        WHERE c.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1) AND ca.moeda = 'BRL' AND c.status = 'ativa'
          AND c.total_parcelas = 1
          AND (c.cartao_conta_id = $2 OR c.cartao_conta_id IS NULL)
          AND c.data BETWEEN $3 AND $4
          AND NOT EXISTS (SELECT 1 FROM movimento_compras mc WHERE mc.compra_id = c.id)`,
      [pessoaId, contaId, de, ate]
  );
  const { rows: receitas } = await db.query(
      `SELECT r.id, r.data::text AS data, r.observacao AS descricao, ca.nome AS casa_nome, o.nome AS categoria_nome,
              r.valor_liquido AS valor, r.moeda_original, r.valor_original, r.conversao
         FROM receitas r
         JOIN casas ca ON ca.id = r.casa_id
         LEFT JOIN origens_receita o ON o.id = r.origem_id
        WHERE r.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1) AND ca.moeda = 'BRL'
          AND (r.conta_destino_id = $2 OR r.conta_destino_id IS NULL)
          AND r.data BETWEEN $3 AND $4
          AND NOT EXISTS (SELECT 1 FROM movimentos_bancarios mb WHERE mb.receita_id = r.id)`,
      [pessoaId, contaId, de, ate]
  );

  const centavos = (v: unknown) => Math.round(Number(v) * 100);
  for (const m of pendentes) {
    const dataRef = m.data_original ?? m.data_lancamento;
    const saida = centavos(m.valor) < 0;
    // entrada: receita ou estorno já registrado (compra negativa)
    const fonte = saida
      ? compras.map((r) => ({ ...r, tipo: 'compra' as const, alvo: centavos(r.valor) }))
      : [
          ...compras.map((r) => ({ ...r, tipo: 'compra' as const, alvo: -centavos(r.valor) })),
          ...receitas.map((r) => ({ ...r, tipo: 'receita' as const, alvo: centavos(r.valor) })),
        ];
    const alvo = Math.abs(centavos(m.valor));
    const lista = fonte
      .filter((r) => r.alvo === alvo && diasEntre(r.data, dataRef) <= JANELA_DIAS)
      .map<Candidato>((r) => ({
        tipo: r.tipo,
        id: r.id,
        data: r.data,
        valor: Number(r.valor),
        descricao: r.descricao,
        casa_nome: r.casa_nome,
        categoria_nome: r.categoria_nome,
        dias_de_diferenca: diasEntre(r.data, dataRef),
        ...(r.moeda_original
          ? { moeda_original: r.moeda_original, valor_original: Number(r.valor_original), conversao: r.conversao }
          : {}),
      }))
      .sort((a, b) => a.dias_de_diferenca - b.dias_de_diferenca || a.id - b.id);
    if (lista.length > 0) porMovimento.set(m.id, lista);
  }
  return porMovimento;
}

type Memoria =
  | { decisao: 'transferencia'; conta_id: number }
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
            mc.compra_id, mb.receita_id,
            CASE WHEN mb.valor < 0 THEN t.conta_destino_id ELSE t.conta_origem_id END AS outra_conta_id,
            mb.transferencia_id IS NOT NULL AS em_transferencia
       FROM movimentos_bancarios mb
       LEFT JOIN transferencias t ON t.id = mb.transferencia_id
       -- uma lembrança por despesa ligada: "da última vez: casa da mãe e casa dela"
       LEFT JOIN movimento_compras mc ON mc.movimento_id = mb.id
       LEFT JOIN compras c ON c.id = mc.compra_id
       LEFT JOIN receitas r ON r.id = mb.receita_id
      WHERE mb.decidido_por_id = $1
        AND (c.id IS NULL OR NOT ${ehEstornoSql()})
        AND mb.chave_memoria = ANY($2::text[])
        AND mb.motivo_sem_lancamento IS DISTINCT FROM 'divida'
        AND (mc.compra_id IS NOT NULL OR mb.receita_id IS NOT NULL OR mb.motivo_sem_lancamento IS NOT NULL
             OR mb.transferencia_id IS NOT NULL)
      ORDER BY mb.decidido_em DESC, mb.id DESC, mc.ordem
      LIMIT 500`,
    [pessoaId, chaves]
  );

  for (const r of rows) {
    let memoria: Memoria;
    // repasse ainda sem a conta do outro lado: não há o que repetir
    if (r.em_transferencia && !r.outra_conta_id) continue;
    if (r.outra_conta_id) {
      memoria = { decisao: 'transferencia', conta_id: r.outra_conta_id };
    } else if (r.compra_id) {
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

const sugestaoDeCandidato = (c: Candidato): Sugestao => ({
  origem: 'candidato', decisao: 'vinculo', tipo: c.tipo, id: c.id, parcela: c.parcela ?? null,
});

function sugerir(
  m: any,
  candidatos: Candidato[],
  memorias: Memoria[],
  nomeTitular: string | null,
  categoriaTaxas: number | null,
  ehCartao = false,
  valoresParcelados: Set<number> = new Set()
): Sugestao[] {
  const saida = Number(m.valor) < 0;
  if (ehCartao) {
    const descricao = semAcento(m.descricao);
    // crédito na fatura: pagamento da fatura anterior (o lado da conta já foi
    // resolvido no extrato) ou estorno
    if (!saida && /^PAGAMENTO/.test(descricao)) {
      return [{ origem: 'fatura', decisao: 'sem_lancamento', motivo: 'fatura', nota: null }];
    }
    // compra à vista que virou parcelada: o crédito e a compra à vista se
    // anulam; a despesa é a "Compra parcelada de ..." (Parcela 1 de N)
    if (!saida && /^VALOR PARCELADO/.test(descricao)) {
      return [{ origem: 'estorno', decisao: 'sem_lancamento', motivo: 'outro', nota: 'Compra que virou parcelada' }];
    }
    if (saida && !m.parcela_numero && valoresParcelados.has(Math.round(Math.abs(Number(m.valor)) * 100))) {
      return [{ origem: 'estorno', decisao: 'sem_lancamento', motivo: 'outro', nota: 'Virou compra parcelada' }];
    }
    // crédito pelo parcelamento da fatura: a fatura anterior foi parcelada, não paga
    if (!saida && /PARCELAMENT/.test(descricao)) {
      return [{ origem: 'fatura', decisao: 'sem_lancamento', motivo: 'fatura', nota: 'Parcelamento da fatura' }];
    }
    if (!saida && /(CANCELAMENTO|ESTORNO|DEVOLUCAO|REEMBOLSO)/.test(descricao)) {
      if (candidatos.length === 1) return [sugestaoDeCandidato(candidatos[0])];
      return [{ origem: 'estorno', decisao: 'sem_lancamento', motivo: 'estorno', nota: null }];
    }
    // parcela de compra já lançada vem antes da memória, que criaria outra compra
    if (m.parcela_numero && candidatos.length === 1) return [sugestaoDeCandidato(candidatos[0])];
  }
  // compra em outra moeda já lançada (casada pelo valor original) também vem
  // antes da memória: é ela que o banco confirma
  if (saida && m.moeda_original && candidatos.length === 1 && candidatos[0].moeda_original) {
    return [sugestaoDeCandidato(candidatos[0])];
  }
  // 1. memória por descrição (pode trazer alternativas; a pessoa escolhe)
  if (memorias.length > 0) {
    return memorias.map((mem) => ({ origem: 'memoria', ...mem }) as Sugestao);
  }
  // 2. pagamento de fatura: o saldo projetado já conta a fatura
  if (saida && ehPagamentoDeFatura(m)) {
    return [{ origem: 'fatura', decisao: 'sem_lancamento', motivo: 'fatura', nota: null }];
  }
  // a entrada do parcelamento da fatura sai da conta corrente e vale como pagamento dela
  if (saida && /ENTRADA DE PARCELAMENTO/.test(semAcento(m.acao))) {
    return [{ origem: 'fatura', decisao: 'sem_lancamento', motivo: 'fatura', nota: 'Entrada do parcelamento da fatura' }];
  }
  // 3. transferência para a própria titular, ou vinda de investimento
  if (ehParaATitular(m, nomeTitular) || (!saida && ehDeInvestimento(m))) {
    return [{ origem: 'transferencia', decisao: 'sem_lancamento', motivo: 'transferencia', nota: null }];
  }
  // 4. candidato único para "já lançado"
  if (candidatos.length === 1) {
    return [sugestaoDeCandidato(candidatos[0])];
  }
  // 5. juros, IOF e encargos viram despesa em "Impostos e taxas"
  if (saida && ehTarifaOuJuros(m)) {
    return [{ origem: 'juros', decisao: 'compra', preenchimento: { categoria_id: categoriaTaxas } }];
  }
  return [];
}

export type EntradaDecisao =
  | { estorno_de: number }
  | { estorno_a_identificar: { casa_id: number; categoria_id: number } }
  | { compra_id: number; parcela?: number | null }
  | { receita_id: number }
  | { acerto_pagamento_id: number }
  | { acerto_novo: { casa_id: number; pessoa_id: number } }
  | { transferencia_id: number }
  | { transferencia_nova: { conta_id: number; quita_casa_id?: number | null } }
  | { repasse_pessoa: { pessoa_id: number; quita_casa_id?: number | null } }
  | { transferencia_par: { movimento_id: number } }
  | { transferencia_manual: { movimento_id?: number; transferencia_id?: number } }
  // fatura_id, só com motivo 'fatura': a fatura que a saída pagou; null solta; sem o campo, mantém a que estava
  // par_movimento_id, só com motivo 'fatura': a outra ponta (saída na conta ↔ crédito no cartão); null solta o par; sem o campo, mantém
  | { motivo: 'fatura' | 'transferencia' | 'estorno' | 'outro'; nota?: string | null; fatura_id?: number | null; par_movimento_id?: number | null }
  // crédito de uma dívida: o dinheiro do empréstimo que entrou na conta
  | { motivo: 'divida'; divida_id: number; parcela?: number | null; antecipacao_id?: number | null; entrada?: boolean; nota?: string | null };

// Os leitores de extrato e fatura são de bancos brasileiros: só valem para casa em reais.
export const ERRO_CASA_NAO_BRL = 'A importação de extrato e fatura só vale para casas em reais.';

export class ErroDecisao extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}

/** A parcela de dívida ligada à linha volta a depender só da data (e a despesa de juros dela, se for o caso, sai). */
async function soltarParcelaDaLinha(db: Consulta, movimentoId: number) {
  const { rows } = await db.query(
    `UPDATE divida_parcelas SET paga_manual = NULL
      WHERE id = (SELECT divida_parcela_id FROM movimentos_bancarios WHERE id = $1)
      RETURNING (SELECT d.pessoa_id FROM dividas d WHERE d.id = divida_parcelas.divida_id) AS pessoa_id`,
    [movimentoId]
  );
  if (rows.length > 0) await sincronizarJuros(db, rows[0].pessoa_id, hojeNoFuso(null));
}

const MOTIVOS = ['fatura', 'transferencia', 'estorno', 'outro'];
const MOTIVOS_ACEITOS = [...MOTIVOS, 'divida'];

/** Linha que a pessoa pode decidir: da conta em que é titular ou que gerencia. */
async function lerMovimento(db: Consulta, pessoaId: number, movimentoId: number) {
  const { rows } = await db.query(
    `SELECT mb.id, mb.valor, mb.cartao_conta_id, mb.transferencia_id, cc.tipo AS conta_tipo, cc.titular_id,
            mb.motivo_sem_lancamento, mb.fatura_paga_id, mb.par_pagamento_id, mb.data_lancamento::text AS data_lancamento, mb.descricao,
            (SELECT p.id FROM movimentos_bancarios p WHERE p.par_pagamento_id = mb.id) AS espelhado_por
       FROM movimentos_bancarios mb
       JOIN cartoes_contas cc ON cc.id = mb.cartao_conta_id
      WHERE mb.id = $1
        AND (cc.titular_id = $2
             OR EXISTS (SELECT 1 FROM cartao_conta_gestores g WHERE g.cartao_conta_id = cc.id AND g.pessoa_id = $2))`,
    [movimentoId, pessoaId]
  );
  return rows[0] ?? null;
}

/**
 * A despesa (ou parcela) que a pessoa quer ligar à linha: existe, é de uma casa
 * dela, em reais, e combina com o sentido da linha. Devolve a parcela validada e a
 * despesa com o valor da parcela ligada ou, à vista, o total.
 */
async function lerDespesaParaLinha(db: Consulta, pessoaId: number, saida: boolean, compraId: unknown, parcelaInformada: unknown) {
  if (!Number.isInteger(compraId)) throw new ErroDecisao(400, 'compra_id inválido');
  const parcela = (parcelaInformada ?? null) as number | null;
  if (parcela !== null && (!Number.isInteger(parcela) || parcela < 1)) throw new ErroDecisao(400, 'parcela inválida');
  const { rows } = await db.query(
    `SELECT c.id, c.total_parcelas, c.moeda_original, c.valor_original, c.conversao, ${ehEstornoSql()} AS eh_estorno,
            (SELECT moeda FROM casas WHERE id = c.casa_id) AS casa_moeda,
            (SELECT sum(p.valor) FROM parcelas p
              WHERE p.compra_id = c.id AND ($3::int IS NULL OR p.numero_parcela = $3)) AS valor
       FROM compras c
      WHERE c.id = $1 AND c.status = 'ativa' AND c.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $2)`,
    [compraId, pessoaId, parcela]
  );
  if (rows.length === 0) throw new ErroDecisao(404, 'Despesa não encontrada');
  const despesa = rows[0];
  if (despesa.casa_moeda !== 'BRL') throw new ErroDecisao(400, ERRO_CASA_NAO_BRL);
  // entrada de dinheiro só liga a um estorno; saída, nunca a um
  if (!saida && !despesa.eh_estorno) {
    throw new ErroDecisao(400, 'Uma entrada de dinheiro não pode virar despesa. Use estorno, receita ou "não é gasto nem receita".');
  }
  if (saida && despesa.eh_estorno) throw new ErroDecisao(400, 'Uma saída de dinheiro não pode ser ligada a um estorno.');
  if (parcela !== null && parcela > Number(despesa.total_parcelas)) {
    throw new ErroDecisao(400, `A despesa tem ${despesa.total_parcelas} parcelas; não existe a parcela ${parcela}.`);
  }
  return { parcela, despesa };
}

export async function registrarDecisao(
  db: Consulta,
  pessoaId: number,
  movimentoId: number,
  entrada: EntradaDecisao,
  // semAvisoDeValor: quem liga várias despesas vê a diferença na tela, sem aviso
  opcoes: { semAvisoDeValor?: boolean } = {}
) {
  const movimento = await lerMovimento(db, pessoaId, movimentoId);
  if (!movimento) throw new ErroDecisao(404, 'Movimento não encontrado');
  // trocar a decisão por cima deixaria a transferência valendo sem a linha
  if (movimento.transferencia_id) throw new ErroDecisao(409, 'Esta linha faz parte de uma transferência. Desfaça antes.');
  const saida = Number(movimento.valor) < 0;
  const avisos: string[] = [];

  let compraId: number | null = null;
  let compraParcela: number | null = null;
  let confirmar: { compraId: number; valorBanco: number; valorCompra: number } | null = null;
  let receitaId: number | null = null;
  let confirmarReceita: { receitaId: number; valorBanco: number; valorReceita: number } | null = null;
  let motivo: string | null = null;
  let nota: string | null = null;
  let pagamentoId: number | null = null;
  let transferenciaId: number | null = null;
  let dividaId: number | null = null;
  let dividaParcelaId: number | null = null;
  let dividaAntecipacaoId: number | null = null;
  let dividaEntrada = false;
  let faturaPagaId: number | null = null;
  // pagamento de fatura com par: o crédito aponta a saída; a outra ponta é marcada junto
  let parPagamentoId: number | null = null;
  let outraPonta: Awaited<ReturnType<typeof lerPonta>> = null;

  if ('repasse_pessoa' in entrada) {
    try {
      const { pessoa_id, quita_casa_id } = entrada.repasse_pessoa ?? ({} as { pessoa_id: number; quita_casa_id?: number });
      if (!Number.isInteger(pessoa_id)) throw new ErroDecisao(400, 'Informe a pessoa (pessoa_id)');
      transferenciaId = await criarRepasseParaPessoa(db, pessoaId, movimentoId, { outraPessoaId: pessoa_id, quitaCasaId: quita_casa_id });
    } catch (err) {
      if (err instanceof ErroTransferencia) throw new ErroDecisao(err.status, err.message);
      throw err;
    }
  } else if ('transferencia_manual' in entrada) {
    try {
      transferenciaId = await ligarAMao(db, pessoaId, movimentoId, entrada.transferencia_manual);
    } catch (err) {
      if (err instanceof ErroTransferencia) throw new ErroDecisao(err.status, err.message);
      throw err;
    }
  } else if ('transferencia_par' in entrada) {
    try {
      transferenciaId = await criarTransferenciaDoPar(db, pessoaId, movimentoId, entrada.transferencia_par?.movimento_id);
    } catch (err) {
      if (err instanceof ErroTransferencia) throw new ErroDecisao(err.status, err.message);
      throw err;
    }
  } else if ('transferencia_id' in entrada || 'transferencia_nova' in entrada) {
    try {
      if ('transferencia_id' in entrada) {
        if (!Number.isInteger(entrada.transferencia_id)) throw new ErroDecisao(400, 'transferencia_id inválido');
        transferenciaId = await transferenciaParaLigar(db, movimentoId, entrada.transferencia_id);
        await confirmarPelaLinha(db, pessoaId, movimentoId, transferenciaId);
      } else {
        const contaId = entrada.transferencia_nova?.conta_id;
        if (!Number.isInteger(contaId)) throw new ErroDecisao(400, 'Informe a outra conta (conta_id)');
        transferenciaId = await criarTransferenciaDaLinha(db, pessoaId, movimentoId, contaId);
        await marcarQuitacao(db, pessoaId, transferenciaId, entrada.transferencia_nova.quita_casa_id);
      }
    } catch (err) {
      if (err instanceof ErroTransferencia) throw new ErroDecisao(err.status, err.message);
      throw err;
    }
  } else if ('acerto_pagamento_id' in entrada || 'acerto_novo' in entrada) {
    try {
      if ('acerto_pagamento_id' in entrada) {
        if (!Number.isInteger(entrada.acerto_pagamento_id)) throw new ErroDecisao(400, 'acerto_pagamento_id inválido');
        const pagamento = await pagamentoParaLigar(db, pessoaId, movimentoId, entrada.acerto_pagamento_id);
        pagamentoId = pagamento.id;
        avisos.push(...pagamento.avisos);
      } else {
        const { casa_id, pessoa_id } = entrada.acerto_novo ?? ({} as { casa_id: number; pessoa_id: number });
        if (!Number.isInteger(casa_id) || !Number.isInteger(pessoa_id)) throw new ErroDecisao(400, 'Informe casa_id e pessoa_id');
        // linha já decidida não cria pagamento novo (ficaria um solto no acerto)
        const { rows } = await db.query('SELECT 1 FROM movimentos_bancarios WHERE id = $1 AND acerto_pagamento_id IS NOT NULL', [movimentoId]);
        if (rows.length > 0) throw new ErroDecisao(409, 'Esta linha já está ligada a um pagamento de acerto.');
        pagamentoId = await criarPagamentoDaLinha(db, pessoaId, movimentoId, { casaId: casa_id, outraPessoaId: pessoa_id });
      }
    } catch (err) {
      if (err instanceof ErroAcerto) throw new ErroDecisao(err.status, err.message);
      throw err;
    }
  } else if ('estorno_de' in entrada) {
    compraId = await criarEstornoDaLinha(db, pessoaId, movimentoId, entrada.estorno_de);
  } else if ('estorno_a_identificar' in entrada) {
    compraId = await criarEstornoAIdentificar(db, pessoaId, movimentoId, entrada.estorno_a_identificar);
  } else if ('compra_id' in entrada) {
    const { parcela, despesa } = await lerDespesaParaLinha(db, pessoaId, saida, entrada.compra_id, entrada.parcela ?? null);
    compraParcela = parcela;
    const valorBanco = Math.abs(Math.round(Number(movimento.valor) * 100));
    const valorCompra = Math.abs(Math.round(Number(despesa.valor) * 100));
    if (despesa.moeda_original && despesa.conversao === 'estimada' && parcela === null) {
      // compra em outra moeda com valor estimado: o banco confirma (depois de gravar o vínculo)
      confirmar = { compraId: entrada.compra_id, valorBanco, valorCompra };
    } else if (valorCompra !== valorBanco && !opcoes.semAvisoDeValor) {
      avisos.push('O valor da despesa é diferente do valor do extrato.');
    }
    compraId = entrada.compra_id;
  } else if ('receita_id' in entrada) {
    if (!Number.isInteger(entrada.receita_id)) throw new ErroDecisao(400, 'receita_id inválido');
    if (saida) throw new ErroDecisao(400, 'Uma saída de dinheiro não pode virar receita. Use despesa ou "não é gasto nem receita".');
    const { rows } = await db.query(
      `SELECT r.id, r.valor_liquido, r.moeda_original, r.conversao, (SELECT moeda FROM casas WHERE id = r.casa_id) AS casa_moeda FROM receitas r
        WHERE r.id = $1 AND r.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $2)`,
      [entrada.receita_id, pessoaId]
    );
    if (rows.length === 0) throw new ErroDecisao(404, 'Receita não encontrada');
    if (rows[0].casa_moeda !== 'BRL') throw new ErroDecisao(400, ERRO_CASA_NAO_BRL);
    const valorBanco = Math.round(Number(movimento.valor) * 100);
    const valorReceita = Math.round(Number(rows[0].valor_liquido) * 100);
    if (rows[0].moeda_original && rows[0].conversao === 'estimada') {
      // receita em outra moeda com valor estimado: o banco confirma (P2b-2)
      confirmarReceita = { receitaId: entrada.receita_id, valorBanco, valorReceita };
    } else if (valorReceita !== valorBanco) {
      avisos.push('O valor da receita é diferente do valor do extrato.');
    }
    receitaId = entrada.receita_id;
  } else if ('motivo' in entrada) {
    if (!MOTIVOS_ACEITOS.includes(entrada.motivo)) throw new ErroDecisao(400, `motivo deve ser ${MOTIVOS_ACEITOS.join(', ')}`);
    if (entrada.motivo === 'divida') {
      const idDivida = (entrada as { divida_id?: unknown }).divida_id;
      if (!Number.isInteger(idDivida) || (idDivida as number) < 1) throw new ErroDecisao(400, 'Informe a dívida (divida_id)');
      // a dívida é de quem decide
      const { rows: dividas } = await db.query('SELECT tipo, cartao_conta_id FROM dividas WHERE id = $1 AND pessoa_id = $2', [idDivida, pessoaId]);
      if (dividas.length === 0) throw new ErroDecisao(404, 'Dívida não encontrada');
      dividaId = idDivida as number;
      // o crédito do parcelamento de fatura entra no cartão que foi parcelado
      if (!saida && dividas[0].tipo === 'fatura' && dividas[0].cartao_conta_id !== movimento.cartao_conta_id) {
        throw new ErroDecisao(400, 'Este parcelamento é de outro cartão.');
      }
      if (saida) {
        // a parcela debitada da conta: só no empréstimo do banco, e daquela conta
        const numero = (entrada as { parcela?: unknown }).parcela;
        const idAntecipacao = (entrada as { antecipacao_id?: unknown }).antecipacao_id;
        if ((entrada as { entrada?: unknown }).entrada === true) {
          // a entrada do parcelamento é debitada da conta corrente (qualquer conta sua), não do cartão: vale como
          // pagamento da fatura, não é parcela nem gasto novo
          if (dividas[0].tipo !== 'fatura') throw new ErroDecisao(400, 'Só o parcelamento de fatura tem entrada.');
          dividaEntrada = true;
          const { rows: ent } = await db.query('SELECT entrada FROM dividas WHERE id = $1', [dividaId]);
          if (ent[0]?.entrada !== null && ent[0]?.entrada !== undefined && Math.abs(Math.abs(Number(movimento.valor)) - Number(ent[0].entrada)) > 0.005) {
            avisos.push('O valor da linha é diferente da entrada cadastrada na dívida.');
          }
        } else {
        if (dividas[0].tipo !== 'banco' && dividas[0].tipo !== 'fatura') throw new ErroDecisao(400, 'Só o empréstimo do banco e o parcelamento de fatura têm parcela ligada ao extrato.');
        if (dividas[0].cartao_conta_id !== movimento.cartao_conta_id) throw new ErroDecisao(400, 'Esta dívida é debitada de outra conta.');
        if (idAntecipacao !== undefined && idAntecipacao !== null) {
          // a quitação antecipada: o pagamento de uma vez que encerrou parcelas
          if (!Number.isInteger(idAntecipacao) || (idAntecipacao as number) < 1) throw new ErroDecisao(400, 'antecipacao_id inválido');
          const { rows: qs } = await db.query('SELECT valor_pago FROM divida_antecipacoes WHERE id = $1 AND divida_id = $2', [idAntecipacao, dividaId]);
          if (qs.length === 0) throw new ErroDecisao(404, 'Quitação não encontrada');
          dividaAntecipacaoId = idAntecipacao as number;
          if (Math.abs(Math.abs(Number(movimento.valor)) - Number(qs[0].valor_pago)) > 0.005) {
            avisos.push('O valor da linha é diferente do valor pago na quitação.');
          }
        } else {
        if (!Number.isInteger(numero) || (numero as number) < 1) throw new ErroDecisao(400, 'Informe a parcela (parcela) ou a quitação (antecipacao_id)');
        const { rows: ps } = await db.query('SELECT id, valor FROM divida_parcelas WHERE divida_id = $1 AND numero = $2', [dividaId, numero]);
        if (ps.length === 0) throw new ErroDecisao(404, 'Parcela não encontrada');
        dividaParcelaId = ps[0].id;
        if (Math.abs(Math.abs(Number(movimento.valor)) - Number(ps[0].valor)) > 0.005) {
          avisos.push('O valor da linha é diferente do valor da parcela.');
        }
        }
        }
      }
    }
    if (entrada.nota !== undefined && entrada.nota !== null && typeof entrada.nota !== 'string') {
      throw new ErroDecisao(400, 'nota deve ser texto');
    }
    motivo = entrada.motivo;
    nota = entrada.nota?.trim() || null;
    if (motivo === 'fatura') {
      const informada = (entrada as { fatura_id?: unknown }).fatura_id;
      const ponta = await outraPontaDaDecisao(db, movimento, (entrada as { par_movimento_id?: unknown }).par_movimento_id);
      if (ponta) {
        // o par: as duas pontas apontam a mesma fatura, do cartão do crédito
        const [saidaDoPar, creditoDoPar] = movimento.conta_tipo === 'credito' ? [ponta, movimento] : [movimento, ponta];
        try {
          const validada = informada === undefined || informada === null ? informada : await validarFaturaParaLinha(db, movimento, informada, creditoDoPar.cartao_conta_id);
          faturaPagaId = await faturaDoPar(db, saidaDoPar, creditoDoPar, validada as number | null | undefined);
        } catch (err) {
          if (err instanceof ErroPagamentoDeFatura) throw new ErroDecisao(err.status, err.message);
          throw err;
        }
        outraPonta = ponta;
        if (movimento.conta_tipo === 'credito') parPagamentoId = ponta.id;
      } else if (informada === undefined) {
        // app que não conhece a ligação: trocar só a nota não solta a fatura
        faturaPagaId = movimento.motivo_sem_lancamento === 'fatura' ? movimento.fatura_paga_id ?? null : null;
      } else if (informada !== null) {
        try {
          faturaPagaId = await validarFaturaParaLinha(db, movimento, informada);
        } catch (err) {
          if (err instanceof ErroPagamentoDeFatura) throw new ErroDecisao(err.status, err.message);
          throw err;
        }
      }
    } else if ((entrada as { fatura_id?: unknown }).fatura_id !== undefined && (entrada as { fatura_id?: unknown }).fatura_id !== null) {
      throw new ErroDecisao(400, 'fatura_id só vale com o motivo "fatura".');
    }
  } else {
    throw new ErroDecisao(400, 'Informe compra_id, receita_id ou motivo');
  }

  try {
    await soltarParcelaDaLinha(db, movimentoId);
    // o crédito que espelhava esta saída deixa de espelhar (a não ser que continue o par)
    await db.query('UPDATE movimentos_bancarios SET par_pagamento_id = NULL WHERE par_pagamento_id = $1 AND id IS DISTINCT FROM $2', [
      movimentoId,
      outraPonta && movimento.conta_tipo !== 'credito' ? outraPonta.id : null,
    ]);
    // o vínculo de despesa mora em movimento_compras
    await db.query(
      `UPDATE movimentos_bancarios
          SET receita_id = $2, motivo_sem_lancamento = $3, nota = $4,
              decidido_por_id = $5, decidido_em = now(), acerto_pagamento_id = $6,
              transferencia_id = $7, divida_id = $8, divida_parcela_id = $9, divida_antecipacao_id = $10, divida_entrada = $11,
              fatura_paga_id = $12, par_pagamento_id = $13
        WHERE id = $1`,
      [movimentoId, receitaId, motivo, nota, pessoaId, pagamentoId, transferenciaId, dividaId, dividaParcelaId, dividaAntecipacaoId, dividaEntrada, faturaPagaId, parPagamentoId]
    );
    if (outraPonta) {
      // a outra ponta vira pagamento de fatura também (estava pendente ou já marcada), com a mesma fatura
      await db.query(
        `UPDATE movimentos_bancarios
            SET motivo_sem_lancamento = 'fatura', fatura_paga_id = $2,
                par_pagamento_id = CASE WHEN $3::boolean THEN $4::int ELSE NULL END,
                decidido_por_id = CASE WHEN motivo_sem_lancamento IS NULL THEN $5 ELSE decidido_por_id END,
                decidido_em = CASE WHEN motivo_sem_lancamento IS NULL THEN now() ELSE decidido_em END
          WHERE id = $1`,
        [outraPonta.id, faturaPagaId, outraPonta.conta_tipo === 'credito', movimentoId, pessoaId]
      );
      if (outraPonta.motivo_sem_lancamento === null) {
        avisos.push(`A outra ponta (${outraPonta.conta_nome}, ${outraPonta.data_lancamento.split('-').reverse().join('/')}) também ficou como pagamento de fatura.`);
      }
    }
    if (dividaParcelaId !== null) {
      // a parcela passou pelo banco: vale como paga, tenha vencido ou não
      await db.query('UPDATE divida_parcelas SET paga_manual = true WHERE id = $1', [dividaParcelaId]);
      await sincronizarJuros(db, pessoaId, hojeNoFuso(null));
    }
    await db.query('DELETE FROM movimento_compras WHERE movimento_id = $1', [movimentoId]);
    if (compraId !== null) {
      await db.query(
        `INSERT INTO movimento_compras (movimento_id, compra_id, compra_parcela, ordem, criado_por_id) VALUES ($1, $2, $3, 1, $4)`,
        [movimentoId, compraId, compraParcela, pessoaId]
      );
    }
  } catch (err) {
    if ((err as { code?: string }).code === '23505') {
      throw new ErroDecisao(409, 'Este registro já está vinculado a outro movimento do extrato.');
    }
    throw err;
  }
  if (transferenciaId !== null) await registrarEvento(db, transferenciaId, 'linha_ligada', pessoaId, movimentoId);
  const fonte = movimento.conta_tipo === 'credito' ? 'fatura' : 'extrato';
  if (confirmar) avisos.push(...(await confirmarConversao(db, confirmar, fonte)));
  if (confirmarReceita) avisos.push(await confirmarConversaoReceita(db, confirmarReceita, fonte));
  if (faturaPagaId !== null && faturaPagaId !== movimento.fatura_paga_id) avisos.push(...(await avisoDaFatura(db, faturaPagaId)));
  return { avisos };
}

const reais = (centavos: number) =>
  (centavos / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/**
 * Confirma um par: registra a transferência pela linha e já liga a do outro
 * extrato. Precisa de transação (a rota abre).
 */
async function criarTransferenciaDoPar(db: Consulta, pessoaId: number, movimentoId: number, outroId: number): Promise<number> {
  if (!Number.isInteger(outroId)) throw new ErroDecisao(400, 'Informe a linha do outro extrato (movimento_id)');
  await db.query('SELECT 1 FROM movimentos_bancarios WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE', [[movimentoId, outroId]]);
  const par = (await paresDeTransferencia(db, pessoaId, [movimentoId])).get(movimentoId)?.find((p) => p.movimento_id === outroId);
  if (!par) throw new ErroDecisao(409, 'Essas duas linhas não formam mais um par. Atualize a tela.');
  const id = await criarTransferenciaDaLinha(db, pessoaId, movimentoId, par.conta_id);
  await ligarOutraLinha(db, pessoaId, outroId, id);
  return id;
}

/** Ligar a linha do próprio extrato a um repasse pendente é confirmá-lo. */
async function confirmarPelaLinha(db: Consulta, pessoaId: number, movimentoId: number, transferenciaId: number) {
  const { rows } = await db.query(
    `SELECT m.cartao_conta_id FROM transferencias t, movimentos_bancarios m
      WHERE t.id = $1 AND m.id = $2 AND t.pessoa_pendente_id IS NOT NULL`,
    [transferenciaId, movimentoId]
  );
  if (rows.length > 0) await confirmarRepasse(db, pessoaId, transferenciaId, rows[0].cartao_conta_id, movimentoId);
}

/** Repasse num passo (as duas contas): já nasce confirmado, então quita na hora. */
async function marcarQuitacao(db: Consulta, pessoaId: number, transferenciaId: number, casaId: number | null | undefined) {
  if (casaId === null || casaId === undefined) return;
  const { rows } = await db.query(
    `SELECT o.titular_id AS de, d.titular_id AS para FROM transferencias t
       JOIN cartoes_contas o ON o.id = t.conta_origem_id JOIN cartoes_contas d ON d.id = t.conta_destino_id WHERE t.id = $1`,
    [transferenciaId]
  );
  const casa = await validarQuitacao(db, rows[0].de, rows[0].para, casaId);
  await db.query('UPDATE transferencias SET quita_casa_id = $2 WHERE id = $1', [transferenciaId, casa]);
  await quitarAcerto(db, pessoaId, transferenciaId);
}

/** A linha do outro extrato entra na transferência recém-criada. */
async function ligarOutraLinha(db: Consulta, pessoaId: number, movimentoId: number, transferenciaId: number) {
  await soltarParcelaDaLinha(db, movimentoId);
  await db.query('UPDATE movimentos_bancarios SET par_pagamento_id = NULL WHERE par_pagamento_id = $1', [movimentoId]);
  await db.query(
    `UPDATE movimentos_bancarios
        SET transferencia_id = $2, motivo_sem_lancamento = NULL, fatura_paga_id = NULL, par_pagamento_id = NULL, divida_id = NULL, divida_parcela_id = NULL, divida_antecipacao_id = NULL, divida_entrada = false, nota = NULL, decidido_por_id = $3, decidido_em = now()
      WHERE id = $1`,
    [movimentoId, transferenciaId, pessoaId]
  );
  await registrarEvento(db, transferenciaId, 'linha_ligada', pessoaId, movimentoId);
}

/**
 * Ligar à mão, com valores ou datas diferentes: a uma linha de outro extrato
 * ou a uma transferência já registrada. Cada conta usa o valor da própria
 * linha. Precisa de transação.
 */
async function ligarAMao(
  db: Consulta,
  pessoaId: number,
  movimentoId: number,
  escolha: { movimento_id?: number; transferencia_id?: number }
): Promise<number> {
  const { movimento_id: outroId, transferencia_id: transferenciaId } = escolha ?? {};
  if (Number.isInteger(outroId) === Number.isInteger(transferenciaId)) {
    throw new ErroDecisao(400, 'Informe a linha do outro extrato (movimento_id) ou a transferência (transferencia_id)');
  }
  const ids = Number.isInteger(outroId) ? [movimentoId, outroId] : [movimentoId];
  await db.query('SELECT 1 FROM movimentos_bancarios WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE', [ids]);
  const opcoes = await opcoesManuais(db, pessoaId, movimentoId);
  if (Number.isInteger(transferenciaId)) {
    await db.query('SELECT 1 FROM transferencias WHERE id = $1 FOR UPDATE', [transferenciaId]);
    if (!opcoes.transferencias.some((t) => t.id === transferenciaId)) {
      throw new ErroDecisao(409, 'Essa transferência não está mais esperando esta linha. Atualize a tela.');
    }
    await confirmarPelaLinha(db, pessoaId, movimentoId, transferenciaId!);
    return transferenciaId!;
  }
  const outra = opcoes.linhas.find((l) => l.movimento_id === outroId);
  if (!outra) throw new ErroDecisao(409, 'Essa linha não pode mais ser ligada. Atualize a tela.');
  const id = await criarTransferenciaDaLinha(db, pessoaId, movimentoId, outra.conta_id);
  await ligarOutraLinha(db, pessoaId, outroId!, id);
  return id;
}

/** As opções para ligar à mão uma linha pendente (ou marcada só como "transferência"). */
export async function opcoesDeTransferencia(db: Consulta, pessoaId: number, movimentoId: number) {
  const movimento = await lerMovimento(db, pessoaId, movimentoId);
  if (!movimento) throw new ErroDecisao(404, 'Movimento não encontrado');
  if (movimento.transferencia_id) throw new ErroDecisao(409, 'Esta linha faz parte de uma transferência. Solte ou desfaça antes.');
  try {
    return await opcoesManuais(db, pessoaId, movimentoId);
  } catch (err) {
    if (err instanceof ErroTransferencia) throw new ErroDecisao(err.status, err.message);
    throw err;
  }
}

/** "Soltar só esta linha". Precisa de transação. */
export async function soltarDaTransferencia(db: Consulta, pessoaId: number, movimentoId: number): Promise<void> {
  const movimento = await lerMovimento(db, pessoaId, movimentoId);
  if (!movimento) throw new ErroDecisao(404, 'Movimento não encontrado');
  if (!movimento.transferencia_id) throw new ErroDecisao(409, 'Esta linha não faz parte de uma transferência.');
  try {
    await soltarLinha(db, pessoaId, movimentoId, movimento.transferencia_id);
  } catch (err) {
    if (err instanceof ErroTransferencia) throw new ErroDecisao(err.status, err.message);
    throw err;
  }
}

/**
 * Compra em outra moeda com valor estimado: o valor do banco passa a ser o
 * oficial (P2b, plano seção 6). Compra já num acerto confirmado não muda:
 * o snapshot é imutável.
 */
async function confirmarConversao(
  db: Consulta,
  c: { compraId: number; valorBanco: number; valorCompra: number },
  fonte: 'fatura' | 'extrato'
): Promise<string[]> {
  const { rows: acerto } = await db.query('SELECT 1 FROM acerto_despesas WHERE origem_id = $1 AND contada LIMIT 1', [c.compraId]);
  if (acerto.length > 0) {
    return ['A despesa já está num acerto confirmado; o valor estimado não foi alterado.'];
  }
  if (c.valorBanco !== c.valorCompra) {
    await db.query('UPDATE parcelas SET valor = $2 WHERE compra_id = $1', [c.compraId, (c.valorBanco / 100).toFixed(2)]);
  }
  await db.query(`UPDATE compras SET conversao = 'confirmada', conversao_fonte = $2 WHERE id = $1`, [c.compraId, fonte]);
  return c.valorBanco === c.valorCompra
    ? [`Conversão confirmada pela ${fonte}.`]
    : [`Valor confirmado pela ${fonte}: ${reais(c.valorBanco)} (estimado era ${reais(c.valorCompra)}).`];
}

/** Receita em outra moeda com valor estimado: o que caiu na conta passa a ser o oficial (P2b-2). */
async function confirmarConversaoReceita(
  db: Consulta,
  r: { receitaId: number; valorBanco: number; valorReceita: number },
  fonte: 'fatura' | 'extrato'
): Promise<string> {
  await db.query(
    `UPDATE receitas SET valor_liquido = $2, conversao = 'confirmada', conversao_fonte = $3 WHERE id = $1`,
    [r.receitaId, (r.valorBanco / 100).toFixed(2), fonte]
  );
  return r.valorBanco === r.valorReceita
    ? `Conversão confirmada pelo ${fonte}.`
    : `Valor confirmado pelo ${fonte}: ${reais(r.valorBanco)} (estimado era ${reais(r.valorReceita)}).`;
}

/** A linha de entrada, travada, pronta para virar estorno. */
async function linhaParaEstorno(db: Consulta, movimentoId: number) {
  const { rows } = await db.query(
    `SELECT mb.valor, mb.data_lancamento::text AS data, mb.cartao_conta_id, ${primeiraCompraSql('mb')} AS compra_id, mb.receita_id, mb.motivo_sem_lancamento,
            mb.acerto_pagamento_id, mb.transferencia_id, mb.descricao, mb.contraparte,
            (SELECT ie.fatura_vencimento::text FROM importacao_movimentos im
               JOIN importacoes_extrato ie ON ie.id = im.importacao_id
              WHERE im.movimento_id = mb.id AND ie.fatura_vencimento IS NOT NULL
              ORDER BY ie.id LIMIT 1) AS fatura_vencimento
       FROM movimentos_bancarios mb WHERE mb.id = $1 FOR UPDATE OF mb`,
    [movimentoId]
  );
  const m = rows[0];
  if (Number(m.valor) <= 0) throw new ErroDecisao(400, 'Só uma entrada de dinheiro pode ser um estorno.');
  if (m.compra_id || m.receita_id || m.motivo_sem_lancamento || m.acerto_pagamento_id || m.transferencia_id) {
    throw new ErroDecisao(409, 'Esta linha já foi resolvida. Desfaça a decisão antes.');
  }
  return m;
}

const comoDecisao = (err: unknown) => (err instanceof ErroEstorno ? new ErroDecisao(err.status, err.message) : err);

/** "É estorno desta compra": cria o lançamento negativo no mês em que o dinheiro voltou. */
async function criarEstornoDaLinha(db: Consulta, pessoaId: number, movimentoId: number, compraId: number): Promise<number> {
  if (!Number.isInteger(compraId)) throw new ErroDecisao(400, 'estorno_de inválido');
  const m = await linhaParaEstorno(db, movimentoId);
  const { rows: casa } = await db.query(
    'SELECT ca.moeda FROM compras c JOIN casas ca ON ca.id = c.casa_id WHERE c.id = $1',
    [compraId]
  );
  if (casa[0] && casa[0].moeda !== 'BRL') throw new ErroDecisao(400, ERRO_CASA_NAO_BRL);
  try {
    const estorno = await registrarEstorno(db, pessoaId, {
      compraId,
      centavos: Math.round(Number(m.valor) * 100),
      data: m.data,
      cartaoContaId: m.cartao_conta_id,
      faturaVencimento: m.fatura_vencimento,
    });
    return estorno.id;
  } catch (err) {
    throw comoDecisao(err);
  }
}

/** "Já lancei, mas não sei qual": abate na casa e categoria escolhidas, a identificar. */
async function criarEstornoAIdentificar(
  db: Consulta,
  pessoaId: number,
  movimentoId: number,
  escolha: { casa_id: number; categoria_id: number }
): Promise<number> {
  if (!Number.isInteger(escolha?.casa_id) || !Number.isInteger(escolha?.categoria_id)) {
    throw new ErroDecisao(400, 'Informe a casa e a categoria do estorno');
  }
  const m = await linhaParaEstorno(db, movimentoId);
  const { rows: casa } = await db.query('SELECT moeda FROM casas WHERE id = $1', [escolha.casa_id]);
  if (casa[0] && casa[0].moeda !== 'BRL') throw new ErroDecisao(400, ERRO_CASA_NAO_BRL);
  try {
    const estorno = await registrarEstornoAIdentificar(db, pessoaId, {
      casaId: escolha.casa_id,
      categoriaId: escolha.categoria_id,
      centavos: Math.round(Number(m.valor) * 100),
      data: m.data,
      cartaoContaId: m.cartao_conta_id,
      faturaVencimento: m.fatura_vencimento,
      titulo: m.contraparte?.trim() || m.descricao,
    });
    return estorno.id;
  } catch (err) {
    throw comoDecisao(err);
  }
}

/** Meses para trás em que se procura a compra estornada. */
const JANELA_ESTORNO_DIAS = 400;

/**
 * "De qual compra?": despesas que ainda comportam o valor que voltou, ou que já
 * têm um estorno desse valor esperando a linha do banco (`estornos_iguais`: sem
 * perguntar, um segundo estorno igual seria criado). Essas vêm primeiro; depois
 * as de nome parecido, mesmo valor e mesmo meio.
 */
export async function comprasParaEstorno(db: Consulta, pessoaId: number, movimentoId: number, busca: string | null) {
  const movimento = await lerMovimento(db, pessoaId, movimentoId);
  if (!movimento) throw new ErroDecisao(404, 'Movimento não encontrado');
  if (Number(movimento.valor) <= 0) throw new ErroDecisao(400, 'Só uma entrada de dinheiro pode ser um estorno.');
  const { rows } = await db.query(
    'SELECT data_lancamento::text AS data, descricao, contraparte FROM movimentos_bancarios WHERE id = $1',
    [movimentoId]
  );
  return procurarComprasParaEstorno(db, pessoaId, {
    centavos: Math.round(Number(movimento.valor) * 100),
    data: rows[0].data,
    contaId: movimento.cartao_conta_id,
    texto: `${rows[0].contraparte ?? ''} ${rows[0].descricao}`,
    busca,
    comEstornosIguais: true,
  });
}

/** A mesma pergunta, feita depois, por um estorno que ficou a identificar. */
export async function comprasParaIdentificar(db: Consulta, pessoaId: number, estornoId: number, busca: string | null) {
  const { rows } = await db.query(
    `SELECT c.data::text AS data, c.descricao, c.cartao_conta_id,
            (SELECT -sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id) AS valor
       FROM compras c
      WHERE c.id = $1 AND c.estorno_a_identificar
        AND c.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $2)`,
    [estornoId, pessoaId]
  );
  if (rows.length === 0) throw new ErroDecisao(404, 'Estorno a identificar não encontrado');
  return procurarComprasParaEstorno(db, pessoaId, {
    centavos: Math.round(Number(rows[0].valor) * 100),
    data: rows[0].data,
    contaId: rows[0].cartao_conta_id,
    texto: rows[0].descricao ?? '',
    busca,
    comEstornosIguais: false,
  });
}

async function procurarComprasParaEstorno(
  db: Consulta,
  pessoaId: number,
  p: { centavos: number; data: string; contaId: number | null; texto: string; busca: string | null; comEstornosIguais: boolean }
) {
  const alvo = p.centavos;
  const { rows } = await db.query(
    `SELECT * FROM (
       SELECT c.id, c.data::text AS data, c.descricao, c.total_parcelas, c.cartao_conta_id,
              ca.nome AS casa_nome, cat.nome AS categoria_nome,
              (SELECT sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id) AS valor,
              (SELECT p.valor FROM parcelas p WHERE p.compra_id = c.id ORDER BY p.numero_parcela LIMIT 1) AS valor_parcela,
              ${ESTORNADO_EXPR} AS estornado,
              (SELECT coalesce(json_agg(json_build_object('id', e.id, 'data', e.data::text, 'cartao_conta_nome', ec.nome)
                                        ORDER BY e.data, e.id), '[]')
                 FROM compras e
                 LEFT JOIN cartoes_contas ec ON ec.id = e.cartao_conta_id
                WHERE e.estorno_de_id = c.id AND e.status = 'ativa' AND $6::boolean
                  AND (SELECT round(sum(p.valor) * 100) FROM parcelas p WHERE p.compra_id = e.id) = -$5::int
                  AND NOT EXISTS (SELECT 1 FROM movimento_compras mc WHERE mc.compra_id = e.id)) AS estornos_iguais
         FROM compras c
         JOIN casas ca ON ca.id = c.casa_id
         JOIN casa_pessoas cp ON cp.casa_id = c.casa_id AND cp.pessoa_id = $1
         LEFT JOIN categorias cat ON cat.id = c.categoria_id
        WHERE ca.moeda = 'BRL' AND c.status = 'ativa' AND NOT ${ehEstornoSql()} AND c.moeda_original IS NULL
          AND (c.lancado_por_id = $1 OR cp.papel = 'admin')
          AND c.data <= $2::date AND c.data >= $2::date - $3::int
          AND ($4::text IS NULL OR c.descricao ILIKE '%' || $4 || '%')
     ) x WHERE round((x.valor - x.estornado) * 100) >= $5::int OR json_array_length(x.estornos_iguais) > 0`,
    [pessoaId, p.data, JANELA_ESTORNO_DIAS, p.busca, alvo, p.comEstornosIguais]
  );

  const palavras = semAcento(p.texto)
    .split(/[^A-Z0-9]+/)
    .filter((p) => p.length >= 4 && !/^(ESTORNO|CANCELAMENTO|DEVOLUCAO|REEMBOLSO|CREDITO|COMPRA|PARCIAL|IDENTIFICAR)$/.test(p));
  const centavos = (v: unknown) => Math.round(Number(v) * 100);
  return rows
    .map((r) => {
      const mesmoValor = centavos(r.valor) === alvo || centavos(r.valor_parcela) === alvo;
      const mesmoMeio = r.cartao_conta_id === p.contaId;
      const nomeParecido = palavras.some((p) => semAcento(r.descricao).includes(p));
      return {
        id: r.id,
        data: r.data,
        descricao: r.descricao,
        casa_nome: r.casa_nome,
        categoria_nome: r.categoria_nome,
        total_parcelas: Number(r.total_parcelas),
        valor: Number(r.valor),
        estornado: Number(r.estornado),
        mesmo_valor: mesmoValor,
        mesmo_meio: mesmoMeio,
        nome_parecido: nomeParecido,
        estornos_iguais: r.estornos_iguais as { id: number; data: string; cartao_conta_nome: string | null }[],
        cabe_outro: centavos(r.valor) - centavos(r.estornado) >= alvo,
        pontos: (r.estornos_iguais.length > 0 ? 8 : 0) + (nomeParecido ? 4 : 0) + (mesmoValor ? 2 : 0) + (mesmoMeio ? 1 : 0),
      };
    })
    .sort((a, b) => b.pontos - a.pontos || b.data.localeCompare(a.data) || b.id - a.id)
    .slice(0, 20)
    .map(({ pontos, ...r }) => r);
}

export async function desfazerDecisao(db: Consulta, pessoaId: number, movimentoId: number): Promise<void> {
  const movimento = await lerMovimento(db, pessoaId, movimentoId);
  if (!movimento) throw new ErroDecisao(404, 'Movimento não encontrado');
  if (movimento.transferencia_id) {
    try {
      await desfazerTransferencia(db, pessoaId, movimento.transferencia_id);
    } catch (err) {
      if (err instanceof ErroTransferencia) throw new ErroDecisao(err.status, err.message);
      throw err;
    }
    return;
  }
  // Não exclui a despesa ou receita criada: ela continua existindo e volta a
  // aparecer como candidato. Solta todas as despesas ligadas (P6).
  await soltarParcelaDaLinha(db, movimentoId);
  await db.query('DELETE FROM movimento_compras WHERE movimento_id = $1', [movimentoId]);
  // pagamento de fatura com par: desfazer solta as duas pontas, e as duas voltam para revisão
  const outra = outraPontaLigada(movimento);
  await db.query('UPDATE movimentos_bancarios SET par_pagamento_id = NULL WHERE par_pagamento_id = $1', [movimentoId]);
  if (outra) {
    await db.query(
      `UPDATE movimentos_bancarios
          SET motivo_sem_lancamento = NULL, fatura_paga_id = NULL, par_pagamento_id = NULL, nota = NULL, decidido_por_id = NULL, decidido_em = NULL
        WHERE id = $1 AND motivo_sem_lancamento = 'fatura'`,
      [outra]
    );
  }
  await db.query(
    `UPDATE movimentos_bancarios
        SET receita_id = NULL, motivo_sem_lancamento = NULL, fatura_paga_id = NULL, par_pagamento_id = NULL, nota = NULL, divida_id = NULL, divida_parcela_id = NULL, divida_antecipacao_id = NULL, divida_entrada = false,
            acerto_pagamento_id = NULL,
            decidido_por_id = NULL, decidido_em = NULL
      WHERE id = $1`,
    [movimentoId]
  );
}

// ---------------------------------------------------------------------------
// Conciliar uma linha com várias despesas (P6). Plano: se-controle-workspace,
// docs/planos/conciliacao-1n.md. O primeiro vínculo entra pela decisão da linha
// (PUT); os seguintes, por aqui. Precisam de transação (a rota abre).
// ---------------------------------------------------------------------------

/** As despesas ligadas à linha, quanto elas explicam e quanto falta. */
async function resumoDaLinha(db: Consulta, movimentoId: number, valorDaLinha: number, avisos: string[] = []) {
  const vinculos = (await lerVinculos(db, [movimentoId])).get(movimentoId) ?? [];
  return { vinculos, ...resumirVinculos(valorDaLinha, vinculos), avisos };
}

/**
 * Liga mais uma despesa (ou parcela) a uma linha de saída. Linha pendente: é o
 * primeiro vínculo, como a decisão de sempre. Linha só com "não é gasto nem
 * receita": o vínculo substitui o motivo. Receita, transferência e pagamento de
 * acerto pedem para desfazer antes. Despesa já ligada a esta linha: sem efeito.
 */
export async function ligarDespesaALinha(
  db: Consulta,
  pessoaId: number,
  movimentoId: number,
  entrada: { compra_id: number; parcela?: number | null }
) {
  const movimento = await lerMovimento(db, pessoaId, movimentoId);
  if (!movimento) throw new ErroDecisao(404, 'Movimento não encontrado');
  if (movimento.transferencia_id) throw new ErroDecisao(409, 'Esta linha faz parte de uma transferência. Desfaça antes.');
  if (Number(movimento.valor) >= 0) {
    throw new ErroDecisao(400, 'Só uma saída de dinheiro pode ser explicada por várias despesas.');
  }
  const { rows: atuais } = await db.query(
    `SELECT receita_id, acerto_pagamento_id, motivo_sem_lancamento FROM movimentos_bancarios WHERE id = $1 FOR UPDATE`,
    [movimentoId]
  );
  const atual = atuais[0];
  if (atual.receita_id || atual.acerto_pagamento_id) {
    throw new ErroDecisao(409, 'Esta linha já foi resolvida como receita ou pagamento de acerto. Desfaça a decisão antes.');
  }

  const valorDaLinha = Number(movimento.valor);
  const { rows: ligadas } = await db.query(
    'SELECT compra_id, compra_parcela, ordem FROM movimento_compras WHERE movimento_id = $1 ORDER BY ordem',
    [movimentoId]
  );

  // primeiro vínculo: a decisão de sempre, com a confirmação do valor em outra moeda
  if (ligadas.length === 0) {
    const { avisos } = await registrarDecisao(
      db, pessoaId, movimentoId, { compra_id: entrada.compra_id, parcela: entrada.parcela ?? null }, { semAvisoDeValor: true }
    );
    return resumoDaLinha(db, movimentoId, valorDaLinha, await comAvisoDeExcesso(db, movimentoId, valorDaLinha, avisos));
  }

  const { parcela, despesa } = await lerDespesaParaLinha(db, pessoaId, true, entrada.compra_id, entrada.parcela ?? null);
  if (ligadas.some((l) => l.compra_id === entrada.compra_id && (l.compra_parcela ?? 0) === (parcela ?? 0))) {
    return resumoDaLinha(db, movimentoId, valorDaLinha); // já estava ligada: sem efeito
  }

  const avisos: string[] = [];
  if (despesa.moeda_original && despesa.conversao === 'estimada' && parcela === null) {
    avisos.push('A despesa está em outra moeda com valor estimado; a conversão só se confirma quando a linha tem uma despesa só.');
  }
  try {
    await db.query(
      `INSERT INTO movimento_compras (movimento_id, compra_id, compra_parcela, ordem, criado_por_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [movimentoId, entrada.compra_id, parcela, Math.max(...ligadas.map((l) => Number(l.ordem))) + 1, pessoaId]
    );
  } catch (err) {
    if ((err as { code?: string }).code === '23505') {
      throw new ErroDecisao(409, 'Este registro já está vinculado a outro movimento do extrato.');
    }
    throw err;
  }
  return resumoDaLinha(db, movimentoId, valorDaLinha, await comAvisoDeExcesso(db, movimentoId, valorDaLinha, avisos));
}

/** Acrescenta o aviso quando as despesas ligadas passam do valor da linha. */
async function comAvisoDeExcesso(db: Consulta, movimentoId: number, valorDaLinha: number, avisos: string[]): Promise<string[]> {
  const vinculos = (await lerVinculos(db, [movimentoId])).get(movimentoId) ?? [];
  return resumirVinculos(valorDaLinha, vinculos).diferenca < 0
    ? [...avisos, 'A soma das despesas é maior que o valor do extrato.']
    : avisos;
}

/** Solta uma despesa da linha, sem apagá-la. Soltar a última devolve a linha a pendente. */
export async function soltarDespesaDaLinha(
  db: Consulta,
  pessoaId: number,
  movimentoId: number,
  compraId: number,
  parcela: number | null = null
) {
  const movimento = await lerMovimento(db, pessoaId, movimentoId);
  if (!movimento) throw new ErroDecisao(404, 'Movimento não encontrado');
  await db.query('SELECT 1 FROM movimentos_bancarios WHERE id = $1 FOR UPDATE', [movimentoId]);
  const { rows } = await db.query(
    `DELETE FROM movimento_compras WHERE movimento_id = $1 AND compra_id = $2 AND COALESCE(compra_parcela, 0) = $3 RETURNING id`,
    [movimentoId, compraId, parcela ?? 0]
  );
  if (rows.length === 0) throw new ErroDecisao(404, 'Esta despesa não está ligada a esta linha.');
  const { rows: restam } = await db.query('SELECT 1 FROM movimento_compras WHERE movimento_id = $1 LIMIT 1', [movimentoId]);
  if (restam.length === 0) {
    await db.query(
      'UPDATE movimentos_bancarios SET nota = NULL, decidido_por_id = NULL, decidido_em = NULL WHERE id = $1',
      [movimentoId]
    );
  }
  return resumoDaLinha(db, movimentoId, Number(movimento.valor));
}

/** Janela, em dias, em torno da linha para a busca sem texto. Com texto, só ordena. */
const JANELA_BUSCA_DIAS = 60;
const LIMITE_BUSCA = 30;

/** "49,90", "1.234,50" ou "200" viram número; qualquer outro texto não é valor. */
function valorDaBusca(texto: string): number | null {
  const s = texto.replace(/\s/g, '');
  if (/^\d+([.,]\d{1,2})?$/.test(s)) return Number(s.replace(',', '.'));
  if (/^\d{1,3}(\.\d{3})+,\d{1,2}$/.test(s)) return Number(s.replace(/\./g, '').replace(',', '.'));
  return null;
}

/**
 * Despesas das casas da pessoa que ainda podem explicar parte desta linha de
 * saída: sem vínculo (parcela a parcela, nas parceladas) e em reais. Sem texto,
 * as de até 60 dias da data da linha; com texto ou valor, qualquer data, as mais
 * próximas primeiro. As de valor igual à diferença que falta vêm primeiro.
 */
export async function despesasParaVincular(db: Consulta, pessoaId: number, movimentoId: number, busca: string | null) {
  const movimento = await lerMovimento(db, pessoaId, movimentoId);
  if (!movimento) throw new ErroDecisao(404, 'Movimento não encontrado');
  if (Number(movimento.valor) >= 0) throw new ErroDecisao(400, 'Só uma saída de dinheiro pode ser explicada por despesas.');

  const { rows: linhas } = await db.query(
    'SELECT COALESCE(data_original, data_lancamento)::text AS data, parcela_numero FROM movimentos_bancarios WHERE id = $1',
    [movimentoId]
  );
  const { data: dataDaLinha, parcela_numero: parcelaDaLinha } = linhas[0];
  const ligadas = (await lerVinculos(db, [movimentoId])).get(movimentoId) ?? [];
  const falta = resumirVinculos(Number(movimento.valor), ligadas).diferenca;

  const texto = busca?.trim() || null;
  const valorBuscado = texto ? valorDaBusca(texto) : null;
  const { rows } = await db.query(
    `SELECT c.id, c.data::text AS data, c.descricao, c.total_parcelas, ca.nome AS casa_nome, cat.nome AS categoria_nome,
            c.moeda_original, c.valor_original, c.conversao,
            EXISTS (SELECT 1 FROM acerto_despesas ad WHERE ad.origem_id = c.id AND ad.contada) AS acertada,
            (SELECT sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id) AS valor,
            (SELECT coalesce(json_agg(json_build_object('numero', p.numero_parcela, 'valor', p.valor) ORDER BY p.numero_parcela), '[]')
               FROM parcelas p
              WHERE p.compra_id = c.id
                AND NOT EXISTS (SELECT 1 FROM movimento_compras mc
                                 WHERE mc.compra_id = c.id AND (mc.compra_parcela IS NULL OR mc.compra_parcela = p.numero_parcela))) AS livres
       FROM compras c
       JOIN casas ca ON ca.id = c.casa_id
       LEFT JOIN categorias cat ON cat.id = c.categoria_id
      WHERE c.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1)
        AND ca.moeda = 'BRL' AND c.status = 'ativa' AND NOT ${ehEstornoSql()}
        AND NOT EXISTS (SELECT 1 FROM movimento_compras mc WHERE mc.compra_id = c.id AND mc.movimento_id = $2)
        AND ($3::text IS NOT NULL OR c.data BETWEEN $4::date - $5::int AND $4::date + $5::int)
        AND ($3::text IS NULL
             OR c.descricao ILIKE '%' || $3 || '%'
             OR ($6::numeric IS NOT NULL
                 AND ((SELECT sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id) = $6
                      OR EXISTS (SELECT 1 FROM parcelas p WHERE p.compra_id = c.id AND p.valor = $6))))
      ORDER BY abs(c.data - $4::date), c.id
      LIMIT 200`,
    [pessoaId, movimentoId, texto ? texto.replace(/[\\%_]/g, '\\$&') : null, dataDaLinha, JANELA_BUSCA_DIAS, valorBuscado]
  );

  const alvo = Math.round(falta * 100);
  return rows
    .filter((r) => r.livres.length > 0)
    .map((r) => {
      const livres: { numero: number; valor: string }[] = r.livres;
      const sugerida = parcelaDaLinha && Number(r.total_parcelas) > 1 && livres.some((p) => p.numero === parcelaDaLinha) ? parcelaDaLinha : null;
      const valorLigavel = sugerida ? Number(livres.find((p) => p.numero === sugerida)!.valor) : Number(r.valor);
      return {
        id: r.id,
        data: r.data,
        descricao: r.descricao,
        casa_nome: r.casa_nome,
        categoria_nome: r.categoria_nome,
        valor: Number(r.valor),
        total_parcelas: Number(r.total_parcelas),
        parcelas_livres: livres.map((p) => p.numero),
        parcela_sugerida: sugerida,
        dias_de_diferenca: diasEntre(r.data, dataDaLinha),
        valor_igual_a_diferenca: alvo > 0 && Math.round(valorLigavel * 100) === alvo,
        // já entrou num acerto: corrigir o valor é "substituir", não editar
        acertada: Boolean(r.acertada),
        ...(r.moeda_original
          ? { moeda_original: r.moeda_original, valor_original: Number(r.valor_original), conversao: r.conversao }
          : {}),
      };
    })
    .sort((a, b) => Number(b.valor_igual_a_diferenca) - Number(a.valor_igual_a_diferenca) || a.dias_de_diferenca - b.dias_de_diferenca || a.id - b.id)
    .slice(0, LIMITE_BUSCA);
}

/** Janela, em dias, em torno da linha para as despesas da sugestão por soma. */
const JANELA_SOMA_DIAS = 15;

/**
 * Sugestão por soma: pares e trios de despesas sem vínculo, da mesma conta (ou sem
 * conta) e perto da data da linha, cuja soma fecha o que ainda falta na linha de
 * saída. Só sugere; quem liga é a pessoa. Em fatura, a linha "Parcela N" entra com
 * a parcela N das compras parceladas.
 */
export async function sugerirPorSoma(db: Consulta, pessoaId: number, movimentoId: number) {
  const movimento = await lerMovimento(db, pessoaId, movimentoId);
  if (!movimento) throw new ErroDecisao(404, 'Movimento não encontrado');
  if (Number(movimento.valor) >= 0) throw new ErroDecisao(400, 'Só uma saída de dinheiro pode ser explicada por despesas.');

  const { rows: linhas } = await db.query(
    `SELECT COALESCE(data_original, data_lancamento)::text AS data, parcela_numero, receita_id, acerto_pagamento_id, motivo_sem_lancamento
       FROM movimentos_bancarios WHERE id = $1`,
    [movimentoId]
  );
  const linha = linhas[0];
  if (linha.receita_id || linha.acerto_pagamento_id || movimento.transferencia_id) return [];

  const ligadas = (await lerVinculos(db, [movimentoId])).get(movimentoId) ?? [];
  const falta = Math.round(resumirVinculos(Number(movimento.valor), ligadas).diferenca * 100);
  if (falta <= 0) return [];

  const { rows } = await db.query(
    `SELECT c.id, p.numero_parcela, c.total_parcelas, c.data::text AS data, c.descricao, ca.nome AS casa_nome, cat.nome AS categoria_nome, p.valor
       FROM compras c
       JOIN casas ca ON ca.id = c.casa_id
       LEFT JOIN categorias cat ON cat.id = c.categoria_id
       JOIN parcelas p ON p.compra_id = c.id
      WHERE c.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1)
        AND ca.moeda = 'BRL' AND c.status = 'ativa' AND NOT ${ehEstornoSql()}
        AND (c.cartao_conta_id = $2 OR c.cartao_conta_id IS NULL)
        AND c.data BETWEEN $3::date - $4::int AND $3::date + $4::int
        AND (CASE WHEN c.total_parcelas = 1 THEN true ELSE p.numero_parcela = $5::int END)
        AND NOT EXISTS (SELECT 1 FROM movimento_compras mc
                         WHERE mc.compra_id = c.id AND (mc.compra_parcela IS NULL OR mc.compra_parcela = p.numero_parcela))
      ORDER BY abs(c.data - $3::date), c.id
      LIMIT 200`,
    [pessoaId, movimento.cartao_conta_id, linha.data, JANELA_SOMA_DIAS, linha.parcela_numero ?? null]
  );

  const porChave = new Map<string, any>();
  const itens = rows.map((r) => {
    const chave = `${r.id}-${r.total_parcelas > 1 ? r.numero_parcela : 0}`;
    porChave.set(chave, r);
    return { chave, centavos: Math.round(Number(r.valor) * 100), dias: diasEntre(r.data, linha.data) };
  });

  return combinacoesQueSomam(itens, falta).map((chaves) => {
    const despesas = chaves.map((chave) => {
      const r = porChave.get(chave);
      return {
        id: r.id,
        parcela: r.total_parcelas > 1 ? r.numero_parcela : null,
        descricao: r.descricao,
        data: r.data,
        valor: Number(r.valor),
        casa_nome: r.casa_nome,
        categoria_nome: r.categoria_nome,
        total_parcelas: Number(r.total_parcelas),
      };
    });
    return { despesas, total: falta / 100 };
  });
}

// ---------------------------------------------------------------------------
// Pagamento de fatura ligado à fatura que pagou (entrega 1). Plano:
// se-controle-workspace, docs/planos/pagamento-de-fatura-unido.md.
// ---------------------------------------------------------------------------

/** As faturas que a saída pode ter pago, para escolher à mão. */
export async function faturasParaLinha(db: Consulta, pessoaId: number, movimentoId: number) {
  const movimento = await lerMovimento(db, pessoaId, movimentoId);
  if (!movimento) throw new ErroDecisao(404, 'Movimento não encontrado');
  const credito = movimento.conta_tipo === 'credito';
  if (credito ? Number(movimento.valor) <= 0 : Number(movimento.valor) >= 0) {
    throw new ErroDecisao(400, 'Só a saída de uma conta, ou o crédito do pagamento no cartão, se liga à fatura paga.');
  }
  // no cartão, e na saída que faz par com um crédito, só as faturas do cartão do crédito
  const outra = outraPontaLigada(movimento);
  const ponta = !credito && outra ? await lerPonta(db, outra) : null;
  const linha = { ...movimento, so_cartao_id: credito ? movimento.cartao_conta_id : ponta?.cartao_conta_id ?? null };
  return (await faturasCandidatas(db, [linha])).get(movimentoId)!;
}

/**
 * Liga (ou, com null, solta) a fatura de uma saída já marcada como pagamento de
 * fatura, sem mexer no resto da decisão. Precisa de transação.
 */
export async function ligarFaturaPaga(db: Consulta, pessoaId: number, movimentoId: number, faturaId: unknown) {
  const movimento = await lerMovimento(db, pessoaId, movimentoId);
  if (!movimento) throw new ErroDecisao(404, 'Movimento não encontrado');
  if (movimento.motivo_sem_lancamento !== 'fatura') {
    throw new ErroDecisao(409, 'Esta linha não está marcada como pagamento de fatura.');
  }
  await db.query('SELECT 1 FROM movimentos_bancarios WHERE id = $1 FOR UPDATE', [movimentoId]);
  // com par, a fatura vale para as duas pontas e precisa ser do cartão do crédito
  const outra = outraPontaLigada(movimento);
  const ponta = outra ? await lerPonta(db, outra) : null;
  const cartaoDoCredito = movimento.conta_tipo === 'credito' ? movimento.cartao_conta_id : ponta?.cartao_conta_id ?? null;
  let id: number | null = null;
  if (faturaId !== null) {
    try {
      id = await validarFaturaParaLinha(db, movimento, faturaId, cartaoDoCredito);
    } catch (err) {
      if (err instanceof ErroPagamentoDeFatura) throw new ErroDecisao(err.status, err.message);
      throw err;
    }
  }
  await db.query('UPDATE movimentos_bancarios SET fatura_paga_id = $2 WHERE id = ANY($1::int[])', [[movimentoId, ...(outra ? [outra] : [])], id]);
  return { avisos: id !== null && id !== movimento.fatura_paga_id ? await avisoDaFatura(db, id) : [] };
}

/** Uma ponta do pagamento de fatura, com o que a decisão precisa. */
async function lerPonta(db: Consulta, id: number) {
  const { rows } = await db.query(
    `SELECT mb.id, mb.valor, mb.cartao_conta_id, cc.tipo AS conta_tipo, cc.titular_id, cc.nome AS conta_nome, mb.motivo_sem_lancamento,
            mb.fatura_paga_id, mb.data_lancamento::text AS data_lancamento, mb.descricao
       FROM movimentos_bancarios mb JOIN cartoes_contas cc ON cc.id = mb.cartao_conta_id WHERE mb.id = $1`,
    [id]
  );
  return (rows[0] ?? null) as
    | { id: number; valor: string; cartao_conta_id: number; conta_tipo: string; titular_id: number; conta_nome: string; motivo_sem_lancamento: string | null; fatura_paga_id: number | null; data_lancamento: string; descricao: string | null }
    | null;
}

/**
 * A outra ponta que fica com a decisão: a informada (precisa ainda formar par), a
 * que já estava (sem o campo: a APK antiga não solta o par) ou nenhuma (null).
 */
async function outraPontaDaDecisao(db: Consulta, movimento: any, informado: unknown) {
  if (informado === null) return null;
  if (informado === undefined) {
    const atual = movimento.motivo_sem_lancamento === 'fatura' ? movimento.par_pagamento_id ?? movimento.espelhado_por : null;
    return atual ? lerPonta(db, atual) : null;
  }
  if (!Number.isInteger(informado) || (informado as number) < 1) throw new ErroDecisao(400, 'par_movimento_id inválido');
  await db.query('SELECT 1 FROM movimentos_bancarios WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE', [[movimento.id, informado]]);
  const par = (await paresDeFatura(db, [movimento.id])).get(movimento.id)?.find((p) => p.movimento_id === informado);
  // já ligadas uma à outra: continua valendo
  const jaLigadas = movimento.par_pagamento_id === informado || movimento.espelhado_por === informado;
  if (!par && !jaLigadas) throw new ErroDecisao(409, 'Essas duas linhas não formam mais um par. Atualize a tela.');
  return lerPonta(db, informado as number);
}

/** As duas pontas ligadas: a outra, se houver. */
function outraPontaLigada(m: { par_pagamento_id: number | null; espelhado_por: number | null }): number | null {
  return m.par_pagamento_id ?? m.espelhado_por ?? null;
}
