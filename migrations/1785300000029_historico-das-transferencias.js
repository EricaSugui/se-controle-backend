// Quem fez o quê em cada transferência (plano estorno-e-transferencias.md,
// seção 2): criar, ligar linha, soltar linha e desfazer. Preenche o que já dá
// para saber das que existem. Só acrescenta.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE transferencia_eventos (
      id serial PRIMARY KEY,
      transferencia_id integer NOT NULL REFERENCES transferencias(id) ON DELETE CASCADE,
      tipo text NOT NULL CHECK (tipo IN ('criada', 'linha_ligada', 'linha_solta', 'desfeita')),
      pessoa_id integer REFERENCES pessoas(id) ON DELETE SET NULL,
      -- a conta da linha ligada ou solta
      cartao_conta_id integer REFERENCES cartoes_contas(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX transferencia_eventos_idx ON transferencia_eventos (transferencia_id, id);

    ALTER TABLE transferencia_eventos ENABLE ROW LEVEL SECURITY;
    CREATE POLICY transferencia_eventos_backend_only ON transferencia_eventos
      FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

    INSERT INTO transferencia_eventos (transferencia_id, tipo, pessoa_id, cartao_conta_id, created_at)
    SELECT transferencia_id, tipo, pessoa_id, cartao_conta_id, em FROM (
      SELECT id AS transferencia_id, 'criada' AS tipo, criada_por_id AS pessoa_id, NULL::int AS cartao_conta_id, created_at AS em, 1 AS ordem
        FROM transferencias
      UNION ALL
      SELECT transferencia_id, 'linha_ligada', decidido_por_id, cartao_conta_id, decidido_em, 2
        FROM movimentos_bancarios WHERE transferencia_id IS NOT NULL AND decidido_em IS NOT NULL
      UNION ALL
      SELECT id, 'desfeita', desfeita_por_id, NULL, desfeita_em, 3 FROM transferencias WHERE desfeita_em IS NOT NULL
    ) x ORDER BY em, ordem
  `);
};

exports.down = (pgm) => {
  pgm.sql('DROP TABLE transferencia_eventos');
};
