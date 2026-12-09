// Substituir uma despesa já acertada por outra com o valor corrigido (acerto,
// entrega 4). A nova guarda de qual despesa veio; uma despesa só é substituída
// uma vez. Só acrescenta; roda ANTES do deploy.
// Plano: docs/planos/acerto-relatorio-e-avisos.md (workspace).

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE compras ADD COLUMN substitui_compra_id integer REFERENCES compras(id) ON DELETE SET NULL;
    CREATE UNIQUE INDEX compras_substitui_compra_unico ON compras (substitui_compra_id)
      WHERE substitui_compra_id IS NOT NULL;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX compras_substitui_compra_unico;
    ALTER TABLE compras DROP COLUMN substitui_compra_id;
  `);
};
