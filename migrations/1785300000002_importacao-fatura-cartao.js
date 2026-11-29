// Importação da fatura de cartão (P4b).
// Especificação: se-controle-workspace, docs/planos/importacao-extrato-p4a.md, seção 14.
//
// - Lote ganha o vencimento e o total da fatura segundo o banco (para
//   conferir com a fatura que o Tenência calcula).
// - Linha ganha o número da parcela que o banco informa ("Parcela 5 de 12").
// - Vínculo com parcela: compra_id + compra_parcela (número), e não o id da
//   parcela, porque editar uma compra apaga e recria as parcelas
//   (src/routes/compras.ts) e o vínculo por id se perderia em silêncio.
//   Unicidade passa a ser por (compra, parcela): a mesma compra parcelada
//   aparece numa linha de cada fatura. Compra à vista continua com uma linha só.
//
// Aditiva: colunas novas aceitam nulo; o código anterior não as usa.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE importacoes_extrato DROP CONSTRAINT importacoes_extrato_formato_check;
    ALTER TABLE importacoes_extrato ADD CONSTRAINT importacoes_extrato_formato_check
      CHECK (formato IN ('ofx', 'itau_txt', 'btg_xls', 'nubank_csv', 'itau_fatura'));
    ALTER TABLE importacoes_extrato
      ADD COLUMN fatura_vencimento date,
      ADD COLUMN fatura_total numeric(12,2);

    ALTER TABLE movimentos_bancarios
      ADD COLUMN parcela_numero smallint CHECK (parcela_numero >= 1),
      ADD COLUMN parcela_total smallint CHECK (parcela_total >= 1),
      ADD COLUMN compra_parcela smallint CHECK (compra_parcela >= 1);

    -- o número da parcela só faz sentido com a compra
    ALTER TABLE movimentos_bancarios ADD CONSTRAINT movimentos_bancarios_compra_parcela_com_compra
      CHECK (compra_parcela IS NULL OR compra_id IS NOT NULL);

    DROP INDEX movimentos_bancarios_compra_unique;
    CREATE UNIQUE INDEX movimentos_bancarios_compra_unique
      ON movimentos_bancarios (compra_id, COALESCE(compra_parcela, 0)) WHERE compra_id IS NOT NULL;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX movimentos_bancarios_compra_unique;
    -- volta a uma linha por compra; falha se já houver parcelas vinculadas
    CREATE UNIQUE INDEX movimentos_bancarios_compra_unique
      ON movimentos_bancarios (compra_id) WHERE compra_id IS NOT NULL;
    ALTER TABLE movimentos_bancarios DROP CONSTRAINT movimentos_bancarios_compra_parcela_com_compra;
    ALTER TABLE movimentos_bancarios
      DROP COLUMN compra_parcela,
      DROP COLUMN parcela_total,
      DROP COLUMN parcela_numero;

    ALTER TABLE importacoes_extrato DROP COLUMN fatura_total, DROP COLUMN fatura_vencimento;
    ALTER TABLE importacoes_extrato DROP CONSTRAINT importacoes_extrato_formato_check;
    ALTER TABLE importacoes_extrato ADD CONSTRAINT importacoes_extrato_formato_check
      CHECK (formato IN ('ofx', 'itau_txt', 'btg_xls', 'nubank_csv'));
  `);
};
