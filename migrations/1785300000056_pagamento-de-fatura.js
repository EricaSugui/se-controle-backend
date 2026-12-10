// Pagamento de fatura ligado à fatura que ele paga (entrega 1). A saída da conta
// marcada "não é gasto nem receita: pagamento de fatura" pode apontar a fatura do
// Tenência; uma fatura recebe várias saídas (pagamento antecipado, em partes).
// Complementa a decisão, não é decisão nova: fica fora da CHECK de uma decisão só.
// Plano: se-controle-workspace, docs/planos/pagamento-de-fatura-unido.md. Só
// acrescenta; roda ANTES do deploy.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE movimentos_bancarios
      ADD COLUMN fatura_paga_id integer REFERENCES faturas(id) ON DELETE SET NULL,
      -- o SET NULL da fatura não viola: zerada, a linha continua só "pagamento de fatura"
      ADD CONSTRAINT movimentos_bancarios_fatura_paga_so_pagamento
        CHECK (fatura_paga_id IS NULL OR motivo_sem_lancamento = 'fatura');
    CREATE INDEX movimentos_bancarios_fatura_paga_idx ON movimentos_bancarios (fatura_paga_id)
      WHERE fatura_paga_id IS NOT NULL;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX IF EXISTS movimentos_bancarios_fatura_paga_idx;
    ALTER TABLE movimentos_bancarios
      DROP CONSTRAINT IF EXISTS movimentos_bancarios_fatura_paga_so_pagamento,
      DROP COLUMN IF EXISTS fatura_paga_id;
  `);
};
