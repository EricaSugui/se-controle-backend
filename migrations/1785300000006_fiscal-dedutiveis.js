// P3 (C4a) — despesas dedutíveis do imposto de renda: base agnóstica por país.
// Plano: se-controle-workspace, docs/planos/comprovantes.md, seção 13.
//
// Hoje só o Brasil (saúde e educação), mas nada aqui é brasileiro por
// acidente: a natureza fiscal é um catálogo por país, a casa tem país (separado
// da moeda, que é o P2) e a categoria sugere a natureza por uma tabela de
// ligação. EUA e Japão entram depois como novas linhas, não como refação.
//
// Aditiva: colunas novas aceitam nulo (ou têm padrão) e tabelas são novas.

exports.up = (pgm) => {
  pgm.sql(`
    -- catálogo curado, por país (ISO 3166-1 alfa-2)
    CREATE TABLE naturezas_fiscais (
      id serial PRIMARY KEY,
      pais char(2) NOT NULL CHECK (pais ~ '^[A-Z]{2}$'),
      codigo varchar(40) NOT NULL CHECK (codigo ~ '^[a-z0-9_]+$'),
      nome varchar(100) NOT NULL,
      ativo boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (pais, codigo)
    );

    -- a categoria SUGERE a natureza; a mesma categoria pode sugerir naturezas
    -- diferentes em países diferentes. Dedutível não é categoria.
    CREATE TABLE categorias_naturezas_fiscais (
      categoria_id integer NOT NULL REFERENCES categorias ON DELETE CASCADE,
      natureza_fiscal_id integer NOT NULL REFERENCES naturezas_fiscais ON DELETE CASCADE,
      PRIMARY KEY (categoria_id, natureza_fiscal_id)
    );
    CREATE INDEX categorias_naturezas_natureza_idx ON categorias_naturezas_fiscais (natureza_fiscal_id);

    -- Brasil: as duas que o brief cita (a declaração pede CPF/CNPJ do prestador,
    -- valor e beneficiário). Limites de dedução ficam fora.
    INSERT INTO naturezas_fiscais (pais, codigo, nome) VALUES
      ('BR', 'saude', 'Saúde'),
      ('BR', 'educacao', 'Educação');
    INSERT INTO categorias_naturezas_fiscais (categoria_id, natureza_fiscal_id)
      SELECT c.id, n.id FROM categorias c JOIN naturezas_fiscais n ON n.pais = 'BR' AND n.codigo = 'saude' WHERE c.nome = 'Saúde';
    INSERT INTO categorias_naturezas_fiscais (categoria_id, natureza_fiscal_id)
      SELECT c.id, n.id FROM categorias c JOIN naturezas_fiscais n ON n.pais = 'BR' AND n.codigo = 'educacao' WHERE c.nome = 'Educação';

    -- país fiscal da casa (padrão BR: todas as de hoje); separado da moeda
    ALTER TABLE casas ADD COLUMN pais char(2) NOT NULL DEFAULT 'BR' CHECK (pais ~ '^[A-Z]{2}$');

    -- a decisão final fica na despesa; sem revisão = nulo
    ALTER TABLE compras
      ADD COLUMN fiscal_status varchar(15) CHECK (fiscal_status IN ('dedutivel', 'nao_dedutivel')),
      ADD COLUMN natureza_fiscal_id integer REFERENCES naturezas_fiscais ON DELETE RESTRICT,
      ADD COLUMN beneficiario_id integer REFERENCES pessoas ON DELETE SET NULL;
    -- dedutível pede a natureza; natureza e beneficiário só existem em dedutível.
    -- CASE, não AND/OR: com fiscal_status nulo, "fiscal_status = 'dedutivel'" é
    -- nulo e o CHECK deixaria passar uma natureza solta.
    ALTER TABLE compras ADD CONSTRAINT compras_fiscal_coerente CHECK (
      CASE WHEN fiscal_status = 'dedutivel' THEN natureza_fiscal_id IS NOT NULL
           ELSE natureza_fiscal_id IS NULL AND beneficiario_id IS NULL END
    );
    CREATE INDEX compras_fiscal_idx ON compras (casa_id, data) WHERE fiscal_status IS NOT NULL;
    CREATE INDEX compras_beneficiario_idx ON compras (beneficiario_id) WHERE beneficiario_id IS NOT NULL;

    -- mesmo padrão das outras tabelas: RLS ligado, leitura e escrita só pelo backend
    ALTER TABLE naturezas_fiscais ENABLE ROW LEVEL SECURITY;
    ALTER TABLE categorias_naturezas_fiscais ENABLE ROW LEVEL SECURITY;
    CREATE POLICY naturezas_fiscais_backend_only ON naturezas_fiscais
      FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
    CREATE POLICY categorias_naturezas_fiscais_backend_only ON categorias_naturezas_fiscais
      FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX IF EXISTS compras_beneficiario_idx;
    DROP INDEX IF EXISTS compras_fiscal_idx;
    ALTER TABLE compras DROP CONSTRAINT compras_fiscal_coerente;
    ALTER TABLE compras DROP COLUMN beneficiario_id, DROP COLUMN natureza_fiscal_id, DROP COLUMN fiscal_status;
    ALTER TABLE casas DROP COLUMN pais;
    DROP TABLE categorias_naturezas_fiscais;
    DROP TABLE naturezas_fiscais;
  `);
};
