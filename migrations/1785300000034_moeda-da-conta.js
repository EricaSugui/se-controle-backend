// Conta com moeda. Plano: se-controle-workspace, docs/planos/conta-com-moeda.md.
// Cada conta ou cartão tem a moeda em que opera. Aditiva: as existentes ficam em BRL.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE cartoes_contas
      ADD COLUMN moeda varchar(3) NOT NULL DEFAULT 'BRL'
        CONSTRAINT cartoes_contas_moeda_check CHECK (moeda IN ('BRL','USD','EUR','GBP','JPY'));
  `);
};

exports.down = (pgm) => {
  pgm.sql(`ALTER TABLE cartoes_contas DROP COLUMN moeda;`);
};
