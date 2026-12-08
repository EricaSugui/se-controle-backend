// País de residência da pessoa (espaço por moeda, release A). Plano:
// se-controle-workspace, docs/planos/espaco-por-moeda.md.
// Aditiva e nula: quem já existe responde no próximo acesso. O espaço pessoal
// base nasce na moeda do país; sem resposta, em reais, como hoje.

exports.up = (pgm) => {
  pgm.sql(`ALTER TABLE pessoas ADD COLUMN pais_residencia varchar(2) NULL;`);
};

exports.down = (pgm) => {
  pgm.sql(`ALTER TABLE pessoas DROP COLUMN pais_residencia;`);
};
