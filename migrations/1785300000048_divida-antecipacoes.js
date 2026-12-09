// Dívidas, entrega 3: quitação antecipada (total ou parcial). Cada antecipação guarda o que foi pago, o principal
// antes e depois, o juro e a economia; as parcelas em aberto que ela encerra ficam marcadas (saem do saldo e da
// lista), e na parcial as parcelas do novo cronograma entram marcadas com a antecipação que as criou. Desfazer a
// antecipação devolve tudo. A coluna em movimentos_bancarios liga a saída do extrato à antecipação (3b).
// Só acrescenta; roda ANTES do deploy. Plano: docs/planos/emprestimos-e-parcelamento-de-fatura.md (workspace).

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE divida_antecipacoes (
      id serial PRIMARY KEY,
      divida_id integer NOT NULL REFERENCES dividas ON DELETE CASCADE,
      data date NOT NULL,
      valor_pago numeric(14, 2) NOT NULL CHECK (valor_pago > 0),
      total boolean NOT NULL,
      principal_antes numeric(14, 2) NOT NULL,
      principal_depois numeric(14, 2) NOT NULL,
      juros numeric(14, 2) NOT NULL CHECK (juros >= 0),
      economia numeric(14, 2) NOT NULL,
      novas_parcelas integer,
      novo_valor_parcela numeric(14, 2),
      juros_compra_id integer REFERENCES compras ON DELETE SET NULL,
      criada_em timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX divida_antecipacoes_divida_idx ON divida_antecipacoes (divida_id);

    ALTER TABLE divida_parcelas
      ADD COLUMN encerrada_por_id integer REFERENCES divida_antecipacoes ON DELETE SET NULL,
      ADD COLUMN criada_por_id integer REFERENCES divida_antecipacoes ON DELETE CASCADE;

    ALTER TABLE movimentos_bancarios
      ADD COLUMN divida_antecipacao_id integer REFERENCES divida_antecipacoes ON DELETE SET NULL;
    CREATE UNIQUE INDEX movimentos_bancarios_divida_antecipacao_unica
      ON movimentos_bancarios (divida_antecipacao_id) WHERE divida_antecipacao_id IS NOT NULL;

    ALTER TABLE divida_antecipacoes ENABLE ROW LEVEL SECURITY;
    CREATE POLICY divida_antecipacoes_dono ON divida_antecipacoes
      FOR ALL TO authenticated
      USING (EXISTS (SELECT 1 FROM dividas d WHERE d.id = divida_id AND d.pessoa_id = private.pessoa_id()))
      WITH CHECK (EXISTS (SELECT 1 FROM dividas d WHERE d.id = divida_id AND d.pessoa_id = private.pessoa_id()));
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX movimentos_bancarios_divida_antecipacao_unica;
    ALTER TABLE movimentos_bancarios DROP COLUMN divida_antecipacao_id;
    ALTER TABLE divida_parcelas DROP COLUMN criada_por_id, DROP COLUMN encerrada_por_id;
    DROP TABLE divida_antecipacoes;
  `);
};
