// Pagamento de acerto ligado à linha do extrato (se-controle-workspace,
// docs/planos/estorno-e-transferencias.md): quem paga e quem recebe ligam, cada
// um, a linha do próprio extrato ao mesmo pagamento. A linha ligada mexe no
// saldo da conta e não é gasto nem receita. Só acrescenta.

const decisoes = (colunas) => `
  ALTER TABLE movimentos_bancarios
    DROP CONSTRAINT movimentos_bancarios_uma_decisao,
    ADD CONSTRAINT movimentos_bancarios_uma_decisao CHECK (
      ${colunas.map((c) => `(${c} IS NOT NULL)::int`).join(' + ')} <= 1
    )
`;

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE movimentos_bancarios
      ADD COLUMN acerto_pagamento_id integer REFERENCES acerto_pagamentos(id) ON DELETE SET NULL
  `);
  pgm.sql(decisoes(['compra_id', 'receita_id', 'motivo_sem_lancamento', 'acerto_pagamento_id']));
  // no máximo uma saída (de quem paga) e uma entrada (de quem recebe) por pagamento
  pgm.sql(`
    CREATE UNIQUE INDEX movimentos_bancarios_acerto_unico
      ON movimentos_bancarios (acerto_pagamento_id, (valor < 0))
      WHERE acerto_pagamento_id IS NOT NULL
  `);
};

exports.down = (pgm) => {
  pgm.sql('DROP INDEX movimentos_bancarios_acerto_unico');
  pgm.sql(decisoes(['compra_id', 'receita_id', 'motivo_sem_lancamento']));
  pgm.sql('ALTER TABLE movimentos_bancarios DROP COLUMN acerto_pagamento_id');
};
