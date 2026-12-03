// Painel de administradora (03/12/2026): quem pode usar um recurso restrito (hoje
// só a leitura da nota) e quantas vezes ele foi usado.
//   - liberacoes: por e-mail de login. Revogar não apaga a linha: a tabela é o
//     registro de quem liberou e revogou, e quando;
//   - usos_de_recurso: só o recurso e a hora, sem pessoa, casa ou arquivo. O
//     painel conta o gasto da cota sem olhar os comprovantes de ninguém.
// Só o back acessa (RLS ligado, sem policy de acesso). Aditiva.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE liberacoes (
      id serial PRIMARY KEY,
      recurso varchar(40) NOT NULL CHECK (recurso IN ('leitura_nota')),
      email varchar(254) NOT NULL CHECK (email = lower(btrim(email)) AND email <> ''),
      liberado_por_id integer REFERENCES pessoas ON DELETE SET NULL,
      liberado_em timestamptz NOT NULL DEFAULT now(),
      revogado_por_id integer REFERENCES pessoas ON DELETE SET NULL,
      revogado_em timestamptz,
      CONSTRAINT liberacoes_revogacao_coerente CHECK (revogado_por_id IS NULL OR revogado_em IS NOT NULL)
    );
    CREATE UNIQUE INDEX liberacoes_ativa_unica ON liberacoes (recurso, email) WHERE revogado_em IS NULL;

    CREATE TABLE usos_de_recurso (
      id serial PRIMARY KEY,
      recurso varchar(40) NOT NULL,
      usado_em timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX usos_de_recurso_por_data ON usos_de_recurso (recurso, usado_em);

    ALTER TABLE liberacoes ENABLE ROW LEVEL SECURITY;
    ALTER TABLE usos_de_recurso ENABLE ROW LEVEL SECURITY;
    CREATE POLICY liberacoes_backend_only ON liberacoes
      FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
    CREATE POLICY usos_de_recurso_backend_only ON usos_de_recurso
      FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TABLE usos_de_recurso;
    DROP TABLE liberacoes;
  `);
};
