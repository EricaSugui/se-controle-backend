// Conciliar uma linha do extrato com várias despesas (P6, 1:N).
// Plano: se-controle-workspace, docs/planos/conciliacao-1n.md.
//
// - movimento_compras: uma linha por despesa (ou parcela) ligada a uma linha do
//   extrato. É a verdade do vínculo de despesa. `ordem` 1 é o primeiro vínculo.
// - Espelho: movimentos_bancarios.compra_id e compra_parcela continuam existindo e
//   passam a guardar o PRIMEIRO vínculo, mantidos por trigger. Servem ao código
//   antigo (a migration roda antes do deploy, ver docs/ambiente/release.md) e ao
//   rollback. Uma migration seguinte remove as colunas, o índice e o trigger.
// - Os vínculos que já existem são copiados (ordem 1).
//
// A regra "uma despesa (ou parcela) por linha" continua: índice único em
// (compra_id, parcela). Aditiva: nada existente muda de forma.
//
// Tabela só do backend (RLS nega tudo a anon e authenticated, como as outras do
// extrato): extrato é dado sensível, e a casa de outra pessoa não vê a linha
// bancária só porque uma despesa dela foi conciliada.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE movimento_compras (
      id serial PRIMARY KEY,
      movimento_id integer NOT NULL REFERENCES movimentos_bancarios(id) ON DELETE CASCADE,
      compra_id integer NOT NULL REFERENCES compras(id) ON DELETE CASCADE,
      compra_parcela smallint CHECK (compra_parcela >= 1),
      ordem smallint NOT NULL CHECK (ordem >= 1),
      criado_por_id integer REFERENCES pessoas(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT movimento_compras_ordem_unique UNIQUE (movimento_id, ordem)
    );
    -- a regra de hoje: uma linha por despesa, ou por parcela na fatura
    CREATE UNIQUE INDEX movimento_compras_compra_unique
      ON movimento_compras (compra_id, COALESCE(compra_parcela, 0));
    CREATE INDEX movimento_compras_movimento_idx ON movimento_compras (movimento_id);

    ALTER TABLE movimento_compras ENABLE ROW LEVEL SECURITY;
    CREATE POLICY movimento_compras_backend_only ON movimento_compras
      FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

    -- o primeiro vínculo espelhado nas colunas antigas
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

    -- os vínculos que já existem (o trigger não muda nada: o espelho já está igual)
    INSERT INTO movimento_compras (movimento_id, compra_id, compra_parcela, ordem, criado_por_id)
    SELECT id, compra_id, compra_parcela, 1, decidido_por_id
      FROM movimentos_bancarios
     WHERE compra_id IS NOT NULL;
  `);
};

exports.down = (pgm) => {
  // o primeiro vínculo já está nas colunas antigas; os demais se perdem
  pgm.sql(`
    DROP TRIGGER IF EXISTS movimento_compras_espelho ON movimento_compras;
    DROP FUNCTION IF EXISTS private.espelhar_vinculo_de_compra();
    DROP TABLE movimento_compras;
  `);
};
