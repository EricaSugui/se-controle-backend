// Parcelamento de fatura com entrada: guarda o valor da entrada e a data em que ela entra numa fatura, para a projeção
// (a entrada é cobrada na fatura a vencer e as parcelas começam na seguinte). Só acrescenta; roda ANTES do deploy.
// Plano: docs/planos/emprestimos-e-parcelamento-de-fatura.md (workspace).

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE dividas ADD COLUMN entrada numeric(14, 2) CHECK (entrada IS NULL OR entrada > 0), ADD COLUMN entrada_data date;
    ALTER TABLE dividas ADD CONSTRAINT dividas_entrada_so_fatura CHECK (entrada IS NULL OR (tipo = 'fatura' AND entrada_data IS NOT NULL));
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE dividas DROP CONSTRAINT dividas_entrada_so_fatura;
    ALTER TABLE dividas DROP COLUMN entrada, DROP COLUMN entrada_data;
  `);
};
