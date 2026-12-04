// Estorno, parte 2 (se-controle-workspace, docs/planos/estorno-e-transferencias.md,
// seção 1): estorno cuja compra ainda não se sabe qual é, e parcelas que a loja
// deixou de cobrar. Só acrescenta.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE compras
      ADD COLUMN estorno_a_identificar boolean NOT NULL DEFAULT false,
      -- estorno criado no lugar das parcelas canceladas de uma compra já acertada
      ADD COLUMN estorno_de_parcelas boolean NOT NULL DEFAULT false,
      -- parcelas retiradas, guardadas para o desfazer
      ADD COLUMN parcelas_canceladas_detalhe jsonb,
      ADD CONSTRAINT compras_estorno_identificado_ou_nao
        CHECK (NOT (estorno_a_identificar AND estorno_de_id IS NOT NULL));
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE compras
      DROP CONSTRAINT compras_estorno_identificado_ou_nao,
      DROP COLUMN estorno_a_identificar,
      DROP COLUMN estorno_de_parcelas,
      DROP COLUMN parcelas_canceladas_detalhe;
  `);
};
