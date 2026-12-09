// Compra paga por dois meios (ou três): uma despesa por meio, ligadas por um
// identificador de grupo. Sem tabela nova e sem total gravado: o total é a soma
// das partes. Só acrescenta; roda ANTES do deploy.
// Plano: docs/planos/compra-paga-por-dois-meios.md (workspace).

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE compras ADD COLUMN grupo_id uuid;
    CREATE INDEX compras_grupo_idx ON compras (grupo_id) WHERE grupo_id IS NOT NULL;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX compras_grupo_idx;
    ALTER TABLE compras DROP COLUMN grupo_id;
  `);
};
