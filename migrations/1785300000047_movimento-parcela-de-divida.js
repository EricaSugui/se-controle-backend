// Dívidas, entrega 2c: a linha de saída do extrato (a parcela debitada da conta, no empréstimo do banco) pode ser
// ligada a uma parcela da dívida. Usa o motivo 'divida' (migration 046) mais a parcela ligada; uma parcela só
// pode estar em uma linha. Só acrescenta; roda ANTES do deploy.
// Plano: docs/planos/emprestimos-e-parcelamento-de-fatura.md (workspace).

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE movimentos_bancarios ADD COLUMN divida_parcela_id integer REFERENCES divida_parcelas ON DELETE SET NULL;
    CREATE UNIQUE INDEX movimentos_bancarios_divida_parcela_unica
      ON movimentos_bancarios (divida_parcela_id) WHERE divida_parcela_id IS NOT NULL;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX movimentos_bancarios_divida_parcela_unica;
    ALTER TABLE movimentos_bancarios DROP COLUMN divida_parcela_id;
  `);
};
