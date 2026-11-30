// P2b-2 — receita e receita fixa em outra moeda.
// Plano: se-controle-workspace, docs/planos/p2b-outra-moeda.md.
//
// Mesma mecânica da compra (1785300000003), no sentido entrada: o valor
// oficial continua na moeda da casa (receitas.valor_liquido e
// receitas_fixas.valor_esperado); o original fica ao lado.
//
// Aditiva: colunas novas aceitam nulo; versões antigas do app não as usam.

const MOEDAS = "'USD', 'EUR', 'GBP', 'JPY'";

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE receitas
      ADD COLUMN moeda_original char(3) CHECK (moeda_original IN (${MOEDAS})),
      ADD COLUMN valor_original numeric(12,2) CHECK (valor_original > 0),
      ADD COLUMN conversao varchar(12) CHECK (conversao IN ('estimada', 'confirmada')),
      ADD COLUMN conversao_fonte varchar(20)
        CHECK (conversao_fonte IN ('ultima_confirmada', 'ptax', 'fatura', 'extrato', 'manual'));

    ALTER TABLE receitas ADD CONSTRAINT receitas_moeda_original_completa CHECK (
      (moeda_original IS NULL AND valor_original IS NULL AND conversao IS NULL AND conversao_fonte IS NULL)
      OR (moeda_original IS NOT NULL AND valor_original IS NOT NULL AND conversao IS NOT NULL)
    );

    -- o valor em reais (valor_esperado) continua opcional, como hoje
    ALTER TABLE receitas_fixas
      ADD COLUMN moeda_original char(3) CHECK (moeda_original IN (${MOEDAS})),
      ADD COLUMN valor_original_esperado numeric(12,2) CHECK (valor_original_esperado > 0);
    ALTER TABLE receitas_fixas ADD CONSTRAINT receitas_fixas_moeda_original_completa CHECK (
      (moeda_original IS NULL) = (valor_original_esperado IS NULL)
    );

    -- cotação sugerida no sentido entrada: última receita confirmada da casa
    CREATE INDEX receitas_cotacao_idx ON receitas (casa_id, moeda_original, data DESC)
      WHERE moeda_original IS NOT NULL AND conversao = 'confirmada';
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX IF EXISTS receitas_cotacao_idx;
    ALTER TABLE receitas_fixas DROP CONSTRAINT receitas_fixas_moeda_original_completa;
    ALTER TABLE receitas_fixas DROP COLUMN valor_original_esperado, DROP COLUMN moeda_original;
    ALTER TABLE receitas DROP CONSTRAINT receitas_moeda_original_completa;
    ALTER TABLE receitas
      DROP COLUMN conversao_fonte, DROP COLUMN conversao, DROP COLUMN valor_original, DROP COLUMN moeda_original;
  `);
};
