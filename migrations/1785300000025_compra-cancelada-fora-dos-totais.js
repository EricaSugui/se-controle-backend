// Despesa excluída depois de entrar num acerto fica marcada como 'cancelada'
// (o acerto guarda o registro). Para listas, totais e projeções ela não existe:
// a view deixa de trazer as parcelas dela, e o que ainda apontava para ela
// (linha do extrato, comprovante) é solto, como já acontece na exclusão.
const criarView = (filtro) => `
  CREATE OR REPLACE VIEW parcelas_com_caixa WITH (security_invoker = true) AS
  SELECT
    p.id, p.compra_id, p.numero_parcela, p.valor, p.fatura_id, p.data_propria,
    c.casa_id, c.pessoa_id, c.categoria_id, c.descricao, c.cartao_conta_id, c.forma_pagamento_id,
    c.data AS data_compra, c.competencia AS competencia_compra, c.lancado_por_id,
    f.mes_referencia AS fatura_mes_referencia, f.data_vencimento AS fatura_data_vencimento,
    COALESCE(f.data_vencimento, p.data_propria) AS data_caixa
  FROM parcelas p
  JOIN compras c ON c.id = p.compra_id
  LEFT JOIN faturas f ON f.id = p.fatura_id
  ${filtro};
`;

exports.up = (pgm) => {
  pgm.sql(criarView("WHERE c.status = 'ativa'"));
  pgm.sql(`
    UPDATE movimentos_bancarios
       SET compra_id = NULL, compra_parcela = NULL, nota = NULL, decidido_por_id = NULL, decidido_em = NULL
     WHERE compra_id IN (SELECT id FROM compras WHERE status = 'cancelada')
  `);
  pgm.sql("UPDATE comprovantes SET compra_id = NULL WHERE compra_id IN (SELECT id FROM compras WHERE status = 'cancelada')");
};

// os vínculos soltos não voltam
exports.down = (pgm) => {
  pgm.sql(criarView(''));
};
