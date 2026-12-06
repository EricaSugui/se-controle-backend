/* eslint-disable camelcase */

// P6, passo final (contrair): os vínculos da linha do extrato moram só em
// movimento_compras. Remove o espelho (trigger e função) e as colunas antigas
// compra_id e compra_parcela de movimentos_bancarios, com o índice, a chave
// estrangeira e as restrições que dependiam delas.
//
// SÓ DEPOIS de a 032 e o código que lê movimento_compras estarem em PROD: o código
// anterior à P6 lê essas colunas. Regra em docs/ambiente/release.md.
// Plano: se-controle-workspace, docs/planos/conciliacao-1n.md, seção 4.

exports.up = (pgm) => {
  pgm.sql(`
    DROP TRIGGER IF EXISTS movimento_compras_espelho ON movimento_compras;
    DROP FUNCTION IF EXISTS private.espelhar_vinculo_de_compra();

    ALTER TABLE movimentos_bancarios DROP CONSTRAINT movimentos_bancarios_uma_decisao;
    DROP INDEX IF EXISTS movimentos_bancarios_compra_unique;
    ALTER TABLE movimentos_bancarios
      DROP COLUMN compra_parcela,
      DROP COLUMN compra_id;

    -- uma só decisão por linha; a despesa (várias) mora em movimento_compras e o
    -- código recusa misturar com as outras
    ALTER TABLE movimentos_bancarios ADD CONSTRAINT movimentos_bancarios_uma_decisao CHECK (
      (receita_id IS NOT NULL)::int + (motivo_sem_lancamento IS NOT NULL)::int
        + (acerto_pagamento_id IS NOT NULL)::int + (transferencia_id IS NOT NULL)::int <= 1
    );
  `);
};

exports.down = (pgm) => {
  // volta as colunas com o primeiro vínculo de cada linha; os demais continuam
  // só em movimento_compras
  pgm.sql(`
    ALTER TABLE movimentos_bancarios DROP CONSTRAINT movimentos_bancarios_uma_decisao;

    ALTER TABLE movimentos_bancarios
      ADD COLUMN compra_id integer REFERENCES compras(id) ON DELETE SET NULL,
      ADD COLUMN compra_parcela smallint CONSTRAINT movimentos_bancarios_compra_parcela_check CHECK (compra_parcela >= 1);

    UPDATE movimentos_bancarios mb
       SET compra_id = mc.compra_id, compra_parcela = mc.compra_parcela
      FROM movimento_compras mc
     WHERE mc.movimento_id = mb.id
       AND mc.ordem = (SELECT min(ordem) FROM movimento_compras WHERE movimento_id = mb.id);

    CREATE UNIQUE INDEX movimentos_bancarios_compra_unique
      ON movimentos_bancarios (compra_id, COALESCE(compra_parcela::integer, 0)) WHERE compra_id IS NOT NULL;
    ALTER TABLE movimentos_bancarios ADD CONSTRAINT movimentos_bancarios_uma_decisao CHECK (
      (compra_id IS NOT NULL)::int + (receita_id IS NOT NULL)::int + (motivo_sem_lancamento IS NOT NULL)::int
        + (acerto_pagamento_id IS NOT NULL)::int + (transferencia_id IS NOT NULL)::int <= 1
    );

    CREATE OR REPLACE FUNCTION private.espelhar_vinculo_de_compra()
    RETURNS trigger LANGUAGE plpgsql SET search_path = public
    AS $$
    DECLARE
      alvo integer := COALESCE(NEW.movimento_id, OLD.movimento_id);
    BEGIN
      UPDATE movimentos_bancarios mb
         SET compra_id = primeiro.compra_id, compra_parcela = primeiro.compra_parcela
        FROM (SELECT (SELECT compra_id FROM movimento_compras WHERE movimento_id = alvo ORDER BY ordem LIMIT 1) AS compra_id,
                     (SELECT compra_parcela FROM movimento_compras WHERE movimento_id = alvo ORDER BY ordem LIMIT 1) AS compra_parcela) primeiro
       WHERE mb.id = alvo
         AND (mb.compra_id IS DISTINCT FROM primeiro.compra_id OR mb.compra_parcela IS DISTINCT FROM primeiro.compra_parcela);
      RETURN NULL;
    END;
    $$;
    CREATE TRIGGER movimento_compras_espelho
      AFTER INSERT OR DELETE ON movimento_compras
      FOR EACH ROW EXECUTE FUNCTION private.espelhar_vinculo_de_compra();
  `);
};
