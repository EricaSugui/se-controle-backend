// Pagamento de fatura ligado à fatura que ele paga (entregas 1 e 3). A saída da conta
// marcada "não é gasto nem receita: pagamento de fatura" pode apontar a fatura do
// Tenência; uma fatura recebe várias saídas (pagamento antecipado, em partes). O
// crédito "PAGAMENTO" na fatura do cartão aponta a mesma fatura e, pelo par, a saída
// da conta que espelha (as duas pontas do mesmo dinheiro).
// Complementa a decisão, não é decisão nova: fica fora da CHECK de uma decisão só.
// Plano: se-controle-workspace, docs/planos/pagamento-de-fatura-unido.md. Só
// acrescenta; roda ANTES do deploy.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE movimentos_bancarios
      ADD COLUMN fatura_paga_id integer REFERENCES faturas(id) ON DELETE SET NULL,
      -- no crédito do cartão: a saída da conta que pagou (a outra ponta)
      ADD COLUMN par_pagamento_id integer REFERENCES movimentos_bancarios(id) ON DELETE SET NULL,
      -- os SET NULL não violam: zeradas, a linha continua só "pagamento de fatura"
      ADD CONSTRAINT movimentos_bancarios_fatura_paga_so_pagamento
        CHECK (fatura_paga_id IS NULL OR motivo_sem_lancamento = 'fatura'),
      ADD CONSTRAINT movimentos_bancarios_par_pagamento_so_pagamento
        CHECK (par_pagamento_id IS NULL OR motivo_sem_lancamento = 'fatura');
    CREATE INDEX movimentos_bancarios_fatura_paga_idx ON movimentos_bancarios (fatura_paga_id)
      WHERE fatura_paga_id IS NOT NULL;
    -- uma saída espelha um crédito só
    CREATE UNIQUE INDEX movimentos_bancarios_par_pagamento_unico ON movimentos_bancarios (par_pagamento_id)
      WHERE par_pagamento_id IS NOT NULL;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX IF EXISTS movimentos_bancarios_par_pagamento_unico;
    DROP INDEX IF EXISTS movimentos_bancarios_fatura_paga_idx;
    ALTER TABLE movimentos_bancarios
      DROP CONSTRAINT IF EXISTS movimentos_bancarios_par_pagamento_so_pagamento,
      DROP CONSTRAINT IF EXISTS movimentos_bancarios_fatura_paga_so_pagamento,
      DROP COLUMN IF EXISTS par_pagamento_id,
      DROP COLUMN IF EXISTS fatura_paga_id;
  `);
};
