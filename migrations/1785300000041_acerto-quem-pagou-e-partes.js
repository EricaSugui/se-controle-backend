// Acerto: o snapshot de cada despesa passa a guardar quem PAGOU (o titular do
// cartão ou da conta na hora da confirmação) e a parte de cada pessoa (valor e
// percentual), para o relatório mostrar quem pagou e quanto cabe a cada um.
// Acertos já confirmados ficam sem esses dados (nulos / sem partes). Só
// acrescenta; roda ANTES do deploy. Plano: docs/planos/acerto-relatorio-e-avisos.md.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE acerto_despesas
      ADD COLUMN pagou_pessoa_id integer REFERENCES pessoas ON DELETE RESTRICT,
      ADD COLUMN pagou_nome_snapshot varchar(100);

    CREATE TABLE acerto_despesa_partes (
      id serial PRIMARY KEY,
      acerto_despesa_id integer NOT NULL REFERENCES acerto_despesas ON DELETE CASCADE,
      pessoa_id integer NOT NULL REFERENCES pessoas ON DELETE RESTRICT,
      nome_snapshot varchar(100) NOT NULL,
      percentual numeric(8, 4) NOT NULL,
      valor numeric(14, 2) NOT NULL
    );
    CREATE INDEX acerto_despesa_partes_despesa_idx ON acerto_despesa_partes (acerto_despesa_id);

    ALTER TABLE acerto_despesa_partes ENABLE ROW LEVEL SECURITY;
    CREATE POLICY acerto_despesa_partes_select_membros ON acerto_despesa_partes
      FOR SELECT TO authenticated
      USING (EXISTS (
        SELECT 1 FROM acerto_despesas d JOIN acertos a ON a.id = d.acerto_id
        WHERE d.id = acerto_despesa_partes.acerto_despesa_id
          AND private.participa_casa(a.casa_id)
      ));
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP POLICY IF EXISTS acerto_despesa_partes_select_membros ON acerto_despesa_partes;
    DROP TABLE acerto_despesa_partes;
    ALTER TABLE acerto_despesas DROP COLUMN pagou_nome_snapshot, DROP COLUMN pagou_pessoa_id;
  `);
};
