// Etiquetas do comprovante (01/12/2026): palavras livres da pessoa para separar as
// notas (a irmã separa as dedutíveis para o contador). Até 5 por comprovante.
// Seguem a vida do comprovante: privadas com ele e apagadas no descarte e na
// retenção. O app não dá significado a elas. Aditiva.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE comprovantes
      ADD COLUMN etiquetas text[] NOT NULL DEFAULT '{}'
      CHECK (cardinality(etiquetas) <= 5);
  `);
};

exports.down = (pgm) => {
  pgm.sql('ALTER TABLE comprovantes DROP COLUMN etiquetas;');
};
