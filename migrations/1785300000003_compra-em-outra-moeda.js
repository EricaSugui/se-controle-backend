// P2b-1 — lançar compra e despesa fixa em outra moeda.
// Plano: se-controle-workspace, docs/planos/p2b-outra-moeda.md.
//
// O valor oficial continua na moeda da casa (parcelas.valor e
// despesas_fixas.valor_referencia); o valor original fica ao lado, só para
// mostrar e para casar com a fatura. A taxa não é gravada: é valor oficial ÷
// valor original. Enquanto não existe moeda por casa (P2), a casa é BRL.
//
// Aditiva: colunas novas aceitam nulo; versões antigas do app não as usam.

const MOEDAS = "'USD', 'EUR', 'GBP', 'JPY'";

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE compras
      ADD COLUMN moeda_original char(3) CHECK (moeda_original IN (${MOEDAS})),
      ADD COLUMN valor_original numeric(12,2) CHECK (valor_original > 0),
      ADD COLUMN conversao varchar(12) CHECK (conversao IN ('estimada', 'confirmada')),
      ADD COLUMN conversao_fonte varchar(20)
        CHECK (conversao_fonte IN ('ultima_confirmada', 'ptax', 'fatura', 'extrato', 'manual'));

    -- os três andam juntos; a fonte só existe com eles
    ALTER TABLE compras ADD CONSTRAINT compras_moeda_original_completa CHECK (
      (moeda_original IS NULL AND valor_original IS NULL AND conversao IS NULL AND conversao_fonte IS NULL)
      OR (moeda_original IS NOT NULL AND valor_original IS NOT NULL AND conversao IS NOT NULL)
    );
    -- só à vista em outra moeda nesta etapa
    ALTER TABLE compras ADD CONSTRAINT compras_moeda_original_a_vista CHECK (
      moeda_original IS NULL OR total_parcelas = 1
    );

    ALTER TABLE despesas_fixas
      ADD COLUMN moeda_original char(3) CHECK (moeda_original IN (${MOEDAS})),
      ADD COLUMN valor_original_referencia numeric(12,2) CHECK (valor_original_referencia > 0);
    ALTER TABLE despesas_fixas ADD CONSTRAINT despesas_fixas_moeda_original_completa CHECK (
      (moeda_original IS NULL) = (valor_original_referencia IS NULL)
    );

    -- linha do extrato ou da fatura com valor em outra moeda (a fatura do
    -- Itaú traz "USD 7,99 (cotação R$ 4,99)"): é por ela que a importação
    -- casa e confirma a compra estimada
    ALTER TABLE movimentos_bancarios
      ADD COLUMN moeda_original char(3),
      ADD COLUMN valor_original numeric(12,2);

    -- cotação sugerida: última compra confirmada da casa na moeda
    CREATE INDEX compras_cotacao_idx ON compras (casa_id, moeda_original, data DESC)
      WHERE moeda_original IS NOT NULL AND conversao = 'confirmada';
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX IF EXISTS compras_cotacao_idx;
    ALTER TABLE movimentos_bancarios DROP COLUMN valor_original, DROP COLUMN moeda_original;
    ALTER TABLE despesas_fixas DROP CONSTRAINT despesas_fixas_moeda_original_completa;
    ALTER TABLE despesas_fixas DROP COLUMN valor_original_referencia, DROP COLUMN moeda_original;
    ALTER TABLE compras DROP CONSTRAINT compras_moeda_original_a_vista;
    ALTER TABLE compras DROP CONSTRAINT compras_moeda_original_completa;
    ALTER TABLE compras
      DROP COLUMN conversao_fonte, DROP COLUMN conversao, DROP COLUMN valor_original, DROP COLUMN moeda_original;
  `);
};
