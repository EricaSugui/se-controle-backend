// Estorno que abate o gasto: um lançamento negativo ligado à compra original
// (se-controle-workspace, docs/planos/estorno-e-transferencias.md, seção 1).
// Só acrescenta: compra sem estorno_de_id continua como antes.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE compras
      ADD COLUMN estorno_de_id integer REFERENCES compras(id) ON DELETE SET NULL,
      ADD CONSTRAINT compras_estorno_de_outra CHECK (estorno_de_id <> id);
    CREATE INDEX compras_estorno_de_idx ON compras (estorno_de_id) WHERE estorno_de_id IS NOT NULL;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX compras_estorno_de_idx;
    ALTER TABLE compras DROP CONSTRAINT compras_estorno_de_outra, DROP COLUMN estorno_de_id;
  `);
};
