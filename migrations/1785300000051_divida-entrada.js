// Parcelamento de fatura com entrada: a entrada é cobrada na fatura a vencer e não é gasto novo (o principal já
// estava na fatura parcelada). A linha do extrato do cartão se liga à dívida marcada como entrada; uma entrada por dívida.
// Só acrescenta; roda ANTES do deploy. Plano: docs/planos/emprestimos-e-parcelamento-de-fatura.md (workspace).

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE movimentos_bancarios ADD COLUMN divida_entrada boolean NOT NULL DEFAULT false;
    ALTER TABLE movimentos_bancarios ADD CONSTRAINT movimentos_bancarios_entrada_com_divida CHECK (NOT divida_entrada OR divida_id IS NOT NULL);
    CREATE UNIQUE INDEX movimentos_bancarios_divida_entrada_unica ON movimentos_bancarios (divida_id) WHERE divida_entrada;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX movimentos_bancarios_divida_entrada_unica;
    ALTER TABLE movimentos_bancarios DROP CONSTRAINT movimentos_bancarios_entrada_com_divida;
    ALTER TABLE movimentos_bancarios DROP COLUMN divida_entrada;
  `);
};
