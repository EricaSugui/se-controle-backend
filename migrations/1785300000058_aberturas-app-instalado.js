// Último dia em que a pessoa abriu o Tenência pelo app instalado na tela de início, por tipo de
// aparelho (iPhone ou iPad). Serve para a web não sugerir a instalação a quem já tem o app naquele
// tipo de aparelho. Sem identificar o aparelho: só a pessoa e o tipo. Plano: se-controle-workspace,
// docs/planos/instalar-no-iphone.md. Só acrescenta; roda ANTES do deploy.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE aberturas_app_instalado (
      pessoa_id integer NOT NULL REFERENCES pessoas(id) ON DELETE CASCADE,
      aparelho text NOT NULL CHECK (aparelho IN ('iphone', 'ipad')),
      ultimo_dia date NOT NULL,
      PRIMARY KEY (pessoa_id, aparelho)
    );
    ALTER TABLE aberturas_app_instalado ENABLE ROW LEVEL SECURITY;
  `);
};

exports.down = (pgm) => {
  pgm.sql('DROP TABLE aberturas_app_instalado;');
};
