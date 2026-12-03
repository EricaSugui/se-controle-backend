// Painel de administradora (03/12/2026): grupos de pessoas (o primeiro é o VIP) e
// os recursos que cada grupo usa (hoje só a leitura da nota).
//   - grupo_membros: por e-mail de login, para incluir quem ainda não criou conta;
//   - em membros e recursos nada é apagado ao sair ou desligar: as linhas são o
//     registro de quem fez o quê, e quando;
//   - usos_de_recurso: só o recurso e a hora, sem pessoa, casa ou arquivo. O
//     painel conta o gasto da cota sem olhar os comprovantes de ninguém.
// Estes grupos não têm relação com os grupos de testadores do Firebase (quem
// recebe a APK). Só o back acessa (RLS com negação explícita). Aditiva.

const TABELAS = ['grupos', 'grupo_membros', 'grupo_recursos', 'usos_de_recurso'];

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE grupos (
      id serial PRIMARY KEY,
      nome varchar(60) NOT NULL CHECK (nome = btrim(nome) AND nome <> ''),
      criado_por_id integer REFERENCES pessoas ON DELETE SET NULL,
      criado_em timestamptz NOT NULL DEFAULT now(),
      excluido_por_id integer REFERENCES pessoas ON DELETE SET NULL,
      excluido_em timestamptz
    );
    CREATE UNIQUE INDEX grupos_nome_unico ON grupos (lower(nome)) WHERE excluido_em IS NULL;

    CREATE TABLE grupo_membros (
      id serial PRIMARY KEY,
      grupo_id integer NOT NULL REFERENCES grupos ON DELETE CASCADE,
      email varchar(254) NOT NULL CHECK (email = lower(btrim(email)) AND email <> ''),
      adicionado_por_id integer REFERENCES pessoas ON DELETE SET NULL,
      adicionado_em timestamptz NOT NULL DEFAULT now(),
      removido_por_id integer REFERENCES pessoas ON DELETE SET NULL,
      removido_em timestamptz
    );
    CREATE UNIQUE INDEX grupo_membros_ativo_unico ON grupo_membros (grupo_id, email) WHERE removido_em IS NULL;
    CREATE INDEX grupo_membros_por_email ON grupo_membros (email) WHERE removido_em IS NULL;

    CREATE TABLE grupo_recursos (
      id serial PRIMARY KEY,
      grupo_id integer NOT NULL REFERENCES grupos ON DELETE CASCADE,
      recurso varchar(40) NOT NULL CHECK (recurso IN ('leitura_nota')),
      ligado_por_id integer REFERENCES pessoas ON DELETE SET NULL,
      ligado_em timestamptz NOT NULL DEFAULT now(),
      desligado_por_id integer REFERENCES pessoas ON DELETE SET NULL,
      desligado_em timestamptz
    );
    CREATE UNIQUE INDEX grupo_recursos_ligado_unico ON grupo_recursos (grupo_id, recurso) WHERE desligado_em IS NULL;

    CREATE TABLE usos_de_recurso (
      id serial PRIMARY KEY,
      recurso varchar(40) NOT NULL,
      usado_em timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX usos_de_recurso_por_data ON usos_de_recurso (recurso, usado_em);

    -- o grupo inicial, vazio: ninguém ganha acesso sem ser incluído
    INSERT INTO grupos (nome) VALUES ('VIP');
    INSERT INTO grupo_recursos (grupo_id, recurso) SELECT id, 'leitura_nota' FROM grupos WHERE nome = 'VIP';
  `);
  for (const tabela of TABELAS) {
    pgm.sql(`
      ALTER TABLE ${tabela} ENABLE ROW LEVEL SECURITY;
      CREATE POLICY ${tabela}_backend_only ON ${tabela}
        FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
    `);
  }
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TABLE usos_de_recurso;
    DROP TABLE grupo_recursos;
    DROP TABLE grupo_membros;
    DROP TABLE grupos;
  `);
};
