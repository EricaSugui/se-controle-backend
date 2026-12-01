// Descarte definitivo e retenção dos comprovantes (LGPD, decisão de 01/12/2026).
// - O usuário pode apagar o arquivo para sempre; a regra de retenção apaga o
//   arquivo depois de N anos completos depois do ano da despesa (padrão 5).
// - Só o ARQUIVO e os dados lidos da nota saem; a linha fica (ligada à despesa,
//   que continua). `descartado_em` marca o que foi apagado.
// - A retenção é por casa: 5 anos como padrão, 7 se a casa americana pedir.
//
// Aditiva.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE comprovantes
      ADD COLUMN descartado_em timestamptz,
      ADD COLUMN descartado_motivo varchar(10) CHECK (descartado_motivo IN ('usuario', 'retencao')),
      ADD CONSTRAINT comprovantes_descarte_coerente CHECK (
        (descartado_em IS NULL AND descartado_motivo IS NULL)
        OR (descartado_em IS NOT NULL AND descartado_motivo IS NOT NULL AND NOT ativo)
      );

    -- a rotina de retenção procura só o que ainda tem arquivo
    CREATE INDEX comprovantes_com_arquivo_idx ON comprovantes (casa_id) WHERE descartado_em IS NULL;

    ALTER TABLE casas
      ADD COLUMN retencao_comprovantes_anos smallint NOT NULL DEFAULT 5
      CHECK (retencao_comprovantes_anos BETWEEN 1 AND 20);
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE casas DROP COLUMN retencao_comprovantes_anos;
    DROP INDEX comprovantes_com_arquivo_idx;
    ALTER TABLE comprovantes
      DROP CONSTRAINT comprovantes_descarte_coerente,
      DROP COLUMN descartado_motivo,
      DROP COLUMN descartado_em;
  `);
};
