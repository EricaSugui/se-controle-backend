import type { PoolClient } from 'pg';
import { cancelarCompra } from './relatorioAcerto';

export class ErroSubstituicao extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}

/**
 * Substitui uma despesa já acertada por outra com o valor corrigido: cancela a
 * antiga (estorno no próximo acerto) e cria a nova com os mesmos dados, mudando
 * só o valor da parcela. Tudo na transação de quem chama. O comprovante (e as
 * etiquetas, que moram nele) passa para a nova. A nova guarda `substitui_compra_id`.
 * Plano: docs/planos/acerto-relatorio-e-avisos.md (entrega 4).
 */
export async function substituirCompra(
  client: PoolClient,
  pessoaId: number,
  compraId: number,
  valorParcela: number,
  motivo?: string
) {
  const { rows } = await client.query('SELECT * FROM compras WHERE id = $1 FOR UPDATE', [compraId]);
  const antiga = rows[0];
  if (!antiga) throw new ErroSubstituicao(404, 'Compra não encontrada');
  if (antiga.status === 'cancelada') throw new ErroSubstituicao(409, 'Compra já está cancelada');
  if (antiga.estorno_de_id || antiga.estorno_a_identificar) {
    throw new ErroSubstituicao(409, 'Um estorno não se substitui: exclua e registre de novo');
  }
  if (Number(antiga.total_parcelas) > 1) {
    throw new ErroSubstituicao(400, 'Despesa parcelada não se substitui: exclua e lance de novo');
  }
  if (antiga.moeda_original) {
    throw new ErroSubstituicao(400, 'Despesa em outra moeda: exclua e registre de novo');
  }
  if (antiga.parcelas_canceladas_detalhe) {
    throw new ErroSubstituicao(409, 'A despesa tem parcelas canceladas: desfaça o cancelamento antes');
  }
  const { rows: jaSubstituida } = await client.query(
    'SELECT id FROM compras WHERE substitui_compra_id = $1',
    [compraId]
  );
  if (jaSubstituida.length > 0) throw new ErroSubstituicao(409, 'Esta despesa já foi substituída');
  const { rows: acertada } = await client.query(
    'SELECT 1 FROM acerto_despesas WHERE origem_id = $1 AND contada LIMIT 1',
    [compraId]
  );
  if (acertada.length === 0) {
    throw new ErroSubstituicao(409, 'Esta despesa ainda não foi acertada: edite o valor direto nela');
  }

  const { rows: comprovantes } = await client.query('SELECT id FROM comprovantes WHERE compra_id = $1', [compraId]);
  const { rows: pagadores } = await client.query(
    'SELECT pessoa_id, percentual FROM compra_pagadores WHERE compra_id = $1 ORDER BY id',
    [compraId]
  );
  await cancelarCompra(compraId, pessoaId, motivo ?? 'Substituída por valor corrigido', client);

  const { rows: nova } = await client.query(
    `INSERT INTO compras
       (casa_id, pessoa_id, lancado_por_id, categoria_id, descricao, cartao_conta_id, forma_pagamento_id,
        data, competencia, total_parcelas, despesa_fixa_id, competencia_referencia, acerto_eixo,
        beneficiario_id, natureza_fiscal_id, fiscal_status, substitui_compra_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     RETURNING *`,
    [antiga.casa_id, antiga.pessoa_id, pessoaId, antiga.categoria_id, antiga.descricao,
      antiga.cartao_conta_id, antiga.forma_pagamento_id, antiga.data, antiga.competencia,
      antiga.total_parcelas, antiga.despesa_fixa_id, antiga.competencia_referencia, antiga.acerto_eixo,
      antiga.beneficiario_id, antiga.natureza_fiscal_id, antiga.fiscal_status, compraId]
  );
  const novaId = nova[0].id;

  // mesmas parcelas (datas e faturas), só com o valor novo
  await client.query(
    `INSERT INTO parcelas (compra_id, numero_parcela, valor, fatura_id, data_propria)
     SELECT $1, numero_parcela, $3, fatura_id, data_propria
       FROM parcelas WHERE compra_id = $2`,
    [novaId, compraId, valorParcela]
  );
  for (const p of pagadores) {
    await client.query(
      'INSERT INTO compra_pagadores (compra_id, pessoa_id, percentual) VALUES ($1, $2, $3)',
      [novaId, p.pessoa_id, p.percentual]
    );
  }
  if (comprovantes.length > 0) {
    await client.query('UPDATE comprovantes SET compra_id = $1 WHERE id = ANY($2::int[])', [
      novaId, comprovantes.map((c: { id: number }) => c.id),
    ]);
  }
  return { ...nova[0], valor_parcela: valorParcela, substitui_compra_id: compraId };
}
