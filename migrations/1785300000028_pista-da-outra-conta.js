// O banco e o final da conta do outro lado que o Nubank informa (plano
// estorno-e-transferencias.md, seção 2): pista para achar o par de uma
// transferência. Só é gravado quando a outra conta é de quem importa; dados de
// terceiros continuam descartados. Só acrescenta.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE movimentos_bancarios
      ADD COLUMN outro_banco text,
      ADD COLUMN outra_conta_final text,
      ADD CONSTRAINT movimentos_bancarios_outra_conta CHECK ((outro_banco IS NULL) = (outra_conta_final IS NULL))
  `);
};

exports.down = (pgm) => {
  pgm.sql('ALTER TABLE movimentos_bancarios DROP COLUMN outro_banco, DROP COLUMN outra_conta_final');
};
