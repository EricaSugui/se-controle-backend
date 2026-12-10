// Manutenção parcial: com `ativa`, o back recusa as gravações (a leitura continua).
// Uma linha só; a autora liga e desliga com UPDATE no Supabase, antes e depois de uma
// migration. Plano: se-controle-workspace, docs/planos/manutencao-parcial.md. Só
// acrescenta; roda ANTES do deploy.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE manutencao (
      id boolean PRIMARY KEY DEFAULT true CHECK (id),
      ativa boolean NOT NULL DEFAULT false,
      mensagem text,
      desde timestamptz
    );
    INSERT INTO manutencao (id) VALUES (true);
    ALTER TABLE manutencao ENABLE ROW LEVEL SECURITY;
  `);
};

exports.down = (pgm) => {
  pgm.sql('DROP TABLE manutencao;');
};
