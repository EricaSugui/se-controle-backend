// Correção do saldo de partida a partir da conferência com o banco
// (se-controle-workspace, docs/planos/estorno-e-transferencias.md, seção 3):
// cada correção fica registrada, com o que havia antes, para poder desfazer.
// Só acrescenta.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE ajustes_saldo_base (
      id serial PRIMARY KEY,
      cartao_conta_id integer NOT NULL REFERENCES cartoes_contas(id) ON DELETE CASCADE,
      opcao varchar(20) NOT NULL CHECK (opcao IN ('inicio_extrato', 'dia_conferido')),
      saldo_anterior numeric(12,2),
      data_anterior date,
      saldo_novo numeric(12,2) NOT NULL,
      data_nova date NOT NULL,
      -- o que o Tenência calculava para data_nova com o saldo de antes (nulo se não dava para calcular)
      saldo_calculado numeric(12,2),
      feito_por_id integer REFERENCES pessoas(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      desfeito_por_id integer REFERENCES pessoas(id) ON DELETE SET NULL,
      desfeito_em timestamptz
    );
    CREATE INDEX ajustes_saldo_base_conta_idx ON ajustes_saldo_base (cartao_conta_id, id DESC);

    ALTER TABLE ajustes_saldo_base ENABLE ROW LEVEL SECURITY;
    CREATE POLICY ajustes_saldo_base_backend_only ON ajustes_saldo_base
      FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
  `);
};

exports.down = (pgm) => {
  pgm.sql('DROP TABLE ajustes_saldo_base;');
};
