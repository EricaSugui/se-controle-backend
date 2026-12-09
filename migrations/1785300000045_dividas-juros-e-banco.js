// Dívidas, entrega 2a: o tipo "banco" (parcela debitada de uma conta), a ligação de cada parcela com a despesa de
// juros que ela gera, e a categoria "Juros e encargos". Só acrescenta; roda ANTES do deploy.
// Plano: docs/planos/emprestimos-e-parcelamento-de-fatura.md (workspace).

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE dividas DROP CONSTRAINT dividas_tipo_check;
    ALTER TABLE dividas ADD CONSTRAINT dividas_tipo_check CHECK (tipo IN ('consignado', 'banco', 'outro'));
    ALTER TABLE dividas ADD COLUMN cartao_conta_id integer REFERENCES cartoes_contas ON DELETE RESTRICT;
    ALTER TABLE dividas ADD CONSTRAINT dividas_banco_tem_conta CHECK (tipo <> 'banco' OR cartao_conta_id IS NOT NULL);

    ALTER TABLE divida_parcelas ADD COLUMN juros_compra_id integer REFERENCES compras ON DELETE SET NULL;
    CREATE INDEX divida_parcelas_juros_compra_idx ON divida_parcelas (juros_compra_id) WHERE juros_compra_id IS NOT NULL;

    INSERT INTO categorias (nome) VALUES ('Juros e encargos') ON CONFLICT (nome) DO NOTHING;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX divida_parcelas_juros_compra_idx;
    ALTER TABLE divida_parcelas DROP COLUMN juros_compra_id;
    ALTER TABLE dividas DROP CONSTRAINT dividas_banco_tem_conta;
    ALTER TABLE dividas DROP COLUMN cartao_conta_id;
    ALTER TABLE dividas DROP CONSTRAINT dividas_tipo_check;
    ALTER TABLE dividas ADD CONSTRAINT dividas_tipo_check CHECK (tipo IN ('consignado', 'outro'));
  `);
};
