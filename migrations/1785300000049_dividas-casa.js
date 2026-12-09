// Dívidas, entrega 4: o empréstimo do banco pode ter os juros numa casa (em vez do espaço pessoal): a despesa de
// juros nasce nessa casa, na conta do titular, e entra no acerto como qualquer outra. Nulo = juros pessoais.
// Só acrescenta; roda ANTES do deploy. Plano: docs/planos/emprestimos-e-parcelamento-de-fatura.md (workspace).

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE dividas ADD COLUMN casa_id integer REFERENCES casas ON DELETE SET NULL;
    ALTER TABLE dividas ADD CONSTRAINT dividas_casa_so_no_banco CHECK (casa_id IS NULL OR tipo = 'banco');
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE dividas DROP CONSTRAINT dividas_casa_so_no_banco;
    ALTER TABLE dividas DROP COLUMN casa_id;
  `);
};
