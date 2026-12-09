// Dívidas, entrega 2b: a linha de entrada do extrato pode ser o crédito de uma dívida (o dinheiro do empréstimo
// que caiu na conta). Vira uma decisão "sem lançamento" com o motivo 'divida' e a ligação com a dívida; não é
// receita. Só acrescenta; roda ANTES do deploy.
// Plano: docs/planos/emprestimos-e-parcelamento-de-fatura.md (workspace).

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE movimentos_bancarios DROP CONSTRAINT movimentos_bancarios_motivo_sem_lancamento_check;
    ALTER TABLE movimentos_bancarios ADD CONSTRAINT movimentos_bancarios_motivo_sem_lancamento_check
      CHECK (motivo_sem_lancamento IN ('fatura', 'transferencia', 'estorno', 'outro', 'divida'));
    ALTER TABLE movimentos_bancarios ADD COLUMN divida_id integer REFERENCES dividas ON DELETE SET NULL;
    CREATE INDEX movimentos_bancarios_divida_idx ON movimentos_bancarios (divida_id) WHERE divida_id IS NOT NULL;
  `);
};

// as linhas com o motivo novo voltam a pendentes
exports.down = (pgm) => {
  pgm.sql(`
    UPDATE movimentos_bancarios SET motivo_sem_lancamento = NULL, nota = NULL, decidido_por_id = NULL, decidido_em = NULL
     WHERE motivo_sem_lancamento = 'divida';
    DROP INDEX movimentos_bancarios_divida_idx;
    ALTER TABLE movimentos_bancarios DROP COLUMN divida_id;
    ALTER TABLE movimentos_bancarios DROP CONSTRAINT movimentos_bancarios_motivo_sem_lancamento_check;
    ALTER TABLE movimentos_bancarios ADD CONSTRAINT movimentos_bancarios_motivo_sem_lancamento_check
      CHECK (motivo_sem_lancamento IN ('fatura', 'transferencia', 'estorno', 'outro'));
  `);
};
