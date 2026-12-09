// Dívidas, parcelamento de fatura (parte 1): o tipo 'fatura' (a fatura de um cartão de crédito foi parcelada), com o
// cartão em cartao_conta_id e, opcionalmente, a fatura parcelada. Só acrescenta; roda ANTES do deploy.
// Plano: docs/planos/emprestimos-e-parcelamento-de-fatura.md (workspace).

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE dividas DROP CONSTRAINT dividas_tipo_check;
    ALTER TABLE dividas ADD CONSTRAINT dividas_tipo_check CHECK (tipo IN ('consignado', 'banco', 'fatura', 'outro'));
    ALTER TABLE dividas DROP CONSTRAINT dividas_banco_tem_conta;
    ALTER TABLE dividas ADD CONSTRAINT dividas_banco_tem_conta CHECK (tipo NOT IN ('banco', 'fatura') OR cartao_conta_id IS NOT NULL);
    ALTER TABLE dividas ADD COLUMN fatura_id integer REFERENCES faturas ON DELETE SET NULL;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE dividas DROP COLUMN fatura_id;
    ALTER TABLE dividas DROP CONSTRAINT dividas_banco_tem_conta;
    ALTER TABLE dividas ADD CONSTRAINT dividas_banco_tem_conta CHECK (tipo <> 'banco' OR cartao_conta_id IS NOT NULL);
    ALTER TABLE dividas DROP CONSTRAINT dividas_tipo_check;
    ALTER TABLE dividas ADD CONSTRAINT dividas_tipo_check CHECK (tipo IN ('consignado', 'banco', 'outro'));
  `);
};
