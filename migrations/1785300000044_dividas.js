// Dívidas de parcelas iguais (consignado): a dívida e suas parcelas, cada uma com o principal e o juro separados.
// Só do titular (sem casa). Só acrescenta; roda ANTES do deploy.
// Plano: docs/planos/emprestimos-e-parcelamento-de-fatura.md (workspace).
//
// `paga_manual` nulo = automática (paga quando o vencimento chega); true/false = a pessoa decidiu.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE dividas (
      id serial PRIMARY KEY,
      pessoa_id integer NOT NULL REFERENCES pessoas ON DELETE CASCADE,
      tipo varchar(20) NOT NULL DEFAULT 'consignado' CHECK (tipo IN ('consignado', 'outro')),
      descricao varchar(120) NOT NULL,
      moeda char(3) NOT NULL DEFAULT 'BRL',
      principal numeric(14, 2) NOT NULL CHECK (principal > 0),
      parcelas integer NOT NULL CHECK (parcelas BETWEEN 1 AND 600),
      valor_parcela numeric(14, 2) NOT NULL CHECK (valor_parcela > 0),
      primeiro_vencimento date NOT NULL,
      criada_em timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX dividas_pessoa_idx ON dividas (pessoa_id);

    CREATE TABLE divida_parcelas (
      id serial PRIMARY KEY,
      divida_id integer NOT NULL REFERENCES dividas ON DELETE CASCADE,
      numero integer NOT NULL,
      vencimento date NOT NULL,
      valor numeric(14, 2) NOT NULL,
      principal numeric(14, 2) NOT NULL,
      juros numeric(14, 2) NOT NULL,
      paga_manual boolean,
      UNIQUE (divida_id, numero)
    );

    ALTER TABLE dividas ENABLE ROW LEVEL SECURITY;
    ALTER TABLE divida_parcelas ENABLE ROW LEVEL SECURITY;
    CREATE POLICY dividas_dono ON dividas
      FOR ALL TO authenticated
      USING (pessoa_id = private.pessoa_id())
      WITH CHECK (pessoa_id = private.pessoa_id());
    CREATE POLICY divida_parcelas_dono ON divida_parcelas
      FOR ALL TO authenticated
      USING (EXISTS (SELECT 1 FROM dividas d WHERE d.id = divida_id AND d.pessoa_id = private.pessoa_id()))
      WITH CHECK (EXISTS (SELECT 1 FROM dividas d WHERE d.id = divida_id AND d.pessoa_id = private.pessoa_id()));
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TABLE divida_parcelas;
    DROP TABLE dividas;
  `);
};
