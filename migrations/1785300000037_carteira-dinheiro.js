// Carteira de dinheiro vivo (se-controle-workspace,
// docs/planos/carteira-dinheiro-vivo.md): uma conta do tipo 'dinheiro' por
// pessoa e moeda, e a marca na forma de pagamento que sai dela. Só acrescenta;
// as carteiras nascem pelo back, sem carga em massa.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE cartoes_contas DROP CONSTRAINT cartoes_contas_tipo_check;
    ALTER TABLE cartoes_contas ADD CONSTRAINT cartoes_contas_tipo_check
      CHECK (tipo IN ('credito', 'debito', 'aplicacao', 'dinheiro'));
    CREATE UNIQUE INDEX cartoes_contas_carteira_unica
      ON cartoes_contas (titular_id, moeda) WHERE tipo = 'dinheiro';

    ALTER TABLE formas_pagamento ADD COLUMN usa_carteira boolean NOT NULL DEFAULT false;
    UPDATE formas_pagamento SET usa_carteira = true WHERE nome = 'Dinheiro';
  `);
};

// falha se alguma carteira já tem lançamento: aí a volta é decisão à mão
exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE formas_pagamento DROP COLUMN usa_carteira;
    DELETE FROM cartoes_contas WHERE tipo = 'dinheiro';
    DROP INDEX cartoes_contas_carteira_unica;
    ALTER TABLE cartoes_contas DROP CONSTRAINT cartoes_contas_tipo_check;
    ALTER TABLE cartoes_contas ADD CONSTRAINT cartoes_contas_tipo_check
      CHECK (tipo IN ('credito', 'debito', 'aplicacao'));
  `);
};
