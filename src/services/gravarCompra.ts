import type { PoolClient } from 'pg';
import pool from '../db';
import { adicionarMesesCompetencia, adicionarMesesData, dataParaCompetencia, ehCompetenciaValida, mesesEntre } from '../utils/competencia';
import { calcularDatasFatura, calcularMesReferenciaFatura } from '../utils/fatura';

// Gravação de uma despesa (parcelas, vínculo com conta recorrente, forma de pagamento),
// usada pela rota de uma despesa e pelas do conjunto "paga por dois meios"
// (docs/planos/compra-paga-por-dois-meios.md, no workspace).

export class ErroValidacaoCompra extends Error {}

// Cria as N parcelas de uma compra, atribuindo fatura (lazy, find-or-create) quando o
// cartão é de crédito, ou data_propria quando não há cartão de crédito envolvido.
function valorDaParcela(valor: number | number[], numero: number): number {
  return Array.isArray(valor) ? valor[numero - 1] : valor;
}

// Cria as N parcelas (ver acima)
export async function criarParcelas(
  client: PoolClient,
  compraId: number,
  data: string,
  cartaoContaId: number | null,
  totalParcelas: number,
  // um valor para todas as parcelas, ou a lista (conjunto: a pessoa pode acertar cada uma)
  valorParcela: number | number[]
): Promise<any[]> {
  let cartao: { tipo: string; dia_fechamento: number | null; dia_vencimento: number | null } | null = null;

  if (cartaoContaId !== null) {
    const { rows } = await client.query(
      'SELECT tipo, dia_fechamento, dia_vencimento FROM cartoes_contas WHERE id = $1',
      [cartaoContaId]
    );
    if (rows.length === 0) throw new ErroValidacaoCompra('Cartão/conta não encontrado');
    cartao = rows[0];
    if (cartao!.tipo === 'credito' && (cartao!.dia_fechamento === null || cartao!.dia_vencimento === null)) {
      throw new ErroValidacaoCompra('Cartão de crédito sem dia_fechamento/dia_vencimento configurado');
    }
  }

  const usaFatura = cartao !== null && cartao.tipo === 'credito';
  const parcelas: any[] = [];
  let mesReferenciaAtual: string | null = null;

  for (let i = 1; i <= totalParcelas; i++) {
    if (usaFatura) {
      const diaFechamento = cartao!.dia_fechamento as number;
      const diaVencimento = cartao!.dia_vencimento as number;

      const mesReferencia: string = i === 1
        ? calcularMesReferenciaFatura(data, diaFechamento, diaVencimento)
        : adicionarMesesCompetencia(mesReferenciaAtual as string, 1);
      mesReferenciaAtual = mesReferencia;

      let datasFatura;
      try {
        datasFatura = calcularDatasFatura(mesReferencia, diaFechamento, diaVencimento);
      } catch (e) {
        throw new ErroValidacaoCompra((e as Error).message);
      }

      const insertFatura = await client.query(
        `INSERT INTO faturas (cartao_conta_id, mes_referencia, data_fechamento, data_vencimento)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (cartao_conta_id, mes_referencia) DO NOTHING
         RETURNING id`,
        [cartaoContaId, mesReferencia, datasFatura.data_fechamento, datasFatura.data_vencimento]
      );

      let faturaId: number;
      if (insertFatura.rows.length > 0) {
        faturaId = insertFatura.rows[0].id;
      } else {
        const { rows } = await client.query(
          'SELECT id FROM faturas WHERE cartao_conta_id = $1 AND mes_referencia = $2',
          [cartaoContaId, mesReferencia]
        );
        faturaId = rows[0].id;
      }

      const { rows: parcelaRows } = await client.query(
        `INSERT INTO parcelas (compra_id, numero_parcela, valor, fatura_id) VALUES ($1, $2, $3, $4) RETURNING *`,
        [compraId, i, valorDaParcela(valorParcela, i), faturaId]
      );
      parcelas.push(parcelaRows[0]);
    } else {
      const dataPropria = adicionarMesesData(data, i - 1);
      const { rows: parcelaRows } = await client.query(
        `INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, $2, $3, $4) RETURNING *`,
        [compraId, i, valorDaParcela(valorParcela, i), dataPropria]
      );
      parcelas.push(parcelaRows[0]);
    }
  }

  return parcelas;
}

// Valida o vínculo compra → despesa fixa e resolve a competencia_referencia
// efetiva (default: a competência da própria compra).
export async function validarVinculoDespesaFixa(
  despesaFixaId: unknown,
  competenciaReferencia: unknown,
  casaId: unknown,
  pessoaCompraId: unknown,
  competenciaCompra: string
): Promise<{ despesaFixaId: number | null; competenciaReferencia: string | null; cartaoContaPadrao: number | null }> {
  if (despesaFixaId === undefined || despesaFixaId === null) {
    if (competenciaReferencia !== undefined && competenciaReferencia !== null) {
      throw new ErroValidacaoCompra('competencia_referencia exige despesa_fixa_id');
    }
    return { despesaFixaId: null, competenciaReferencia: null, cartaoContaPadrao: null };
  }

  const { rows } = await pool.query(
    `SELECT id, casa_id, pessoa_id, periodicidade, cartao_conta_padrao_id,
            vigente_desde::text AS vigente_desde, vigente_ate::text AS vigente_ate
     FROM despesas_fixas WHERE id = $1`,
    [despesaFixaId]
  );
  if (rows.length === 0) throw new ErroValidacaoCompra('Despesa fixa não encontrada');
  const despesa = rows[0];

  const escopoCompativel = despesa.casa_id !== null
    ? despesa.casa_id === Number(casaId)
    : despesa.pessoa_id === Number(pessoaCompraId);
  if (!escopoCompativel) {
    throw new ErroValidacaoCompra('despesa fixa não pertence ao escopo desta compra (casa ou pessoa diferente)');
  }

  const referencia = (competenciaReferencia ?? competenciaCompra) as string;
  if (!ehCompetenciaValida(referencia)) {
    throw new ErroValidacaoCompra(`competencia_referencia inválida: ${referencia}`);
  }

  const competenciaInicio = dataParaCompetencia(despesa.vigente_desde);
  const mesesDesdeInicio = mesesEntre(competenciaInicio, referencia);
  const foraDoFim = despesa.vigente_ate !== null && mesesEntre(referencia, dataParaCompetencia(despesa.vigente_ate)) < 0;
  if (mesesDesdeInicio < 0 || foraDoFim) {
    throw new ErroValidacaoCompra('competencia_referencia fora da vigência da despesa fixa');
  }

  if (despesa.periodicidade === 'anual' && mesesDesdeInicio % 12 !== 0) {
    throw new ErroValidacaoCompra('para despesa fixa anual, competencia_referencia deve usar o mês de início da vigência');
  }

  return { despesaFixaId: despesa.id, competenciaReferencia: referencia, cartaoContaPadrao: despesa.cartao_conta_padrao_id };
}

// PIX exige conta, dinheiro não: forma de pagamento com exige_conta = true
// rejeita compra sem cartao_conta_id (roda APÓS a herança do padrão do
// contrato — só falha se nem o default resolveu a conta).
export async function validarFormaPagamento(formaPagamentoId: unknown, cartaoContaEfetivo: number | null): Promise<void> {
  if (formaPagamentoId === undefined || formaPagamentoId === null) return;

  const { rows } = await pool.query('SELECT nome, exige_conta FROM formas_pagamento WHERE id = $1', [formaPagamentoId]);
  if (rows.length === 0) throw new ErroValidacaoCompra('forma_pagamento_id inválido');
  if (rows[0].exige_conta && cartaoContaEfetivo === null) {
    throw new ErroValidacaoCompra(`a forma de pagamento "${rows[0].nome}" exige uma conta/cartão (informe cartao_conta_id)`);
  }
}
