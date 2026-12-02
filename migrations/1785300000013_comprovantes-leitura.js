// Estado da leitura automática (OCR) do comprovante (02/12/2026). A leitura gasta uma
// página da cota, então o que foi lido é salvo na hora e a nota não é lida de novo:
//   - lido_em: quando a leitura rodou (o botão "Ler a nota" some);
//   - leitura_preencheu: quais campos a leitura preencheu (só os que estavam vazios),
//     para "descartar a leitura" apagar exatamente isso;
//   - leitura_conferida_em: quando a pessoa conferiu (salvou ou descartou).
// Aditiva.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE comprovantes
      ADD COLUMN lido_em timestamptz,
      ADD COLUMN leitura_preencheu text[] NOT NULL DEFAULT '{}',
      ADD COLUMN leitura_conferida_em timestamptz,
      ADD CONSTRAINT comprovantes_leitura_coerente CHECK (leitura_conferida_em IS NULL OR lido_em IS NOT NULL);
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE comprovantes
      DROP CONSTRAINT comprovantes_leitura_coerente,
      DROP COLUMN leitura_conferida_em,
      DROP COLUMN leitura_preencheu,
      DROP COLUMN lido_em;
  `);
};
