// Índices para as chaves estrangeiras que o código usa para filtrar ou juntar, ou cujo
// pai é apagado com frequência (lint "unindexed_foreign_keys" do Supabase, 08/12/2026).
// As colunas de auditoria (quem criou, quem desfez...) ficam sem índice de propósito:
// ninguém filtra por elas e pessoa não é apagada. Parciais onde a coluna é quase
// sempre nula. Só acrescenta; pode rodar antes ou depois do deploy.

exports.up = (pgm) => {
  pgm.sql(`
    -- a maior tabela: lista de importações (linhas de cada lote), excluir importação e o CASCADE dela
    CREATE INDEX IF NOT EXISTS movimentos_bancarios_primeira_importacao_idx
      ON movimentos_bancarios (primeira_importacao_id);
    -- projeção (fatura parcelada) e situação da fatura: subconsulta por fatura
    CREATE INDEX IF NOT EXISTS dividas_fatura_idx
      ON dividas (fatura_id) WHERE fatura_id IS NOT NULL;
    -- repasses esperando a outra pessoa
    CREATE INDEX IF NOT EXISTS transferencias_pessoa_pendente_idx
      ON transferencias (pessoa_pendente_id) WHERE pessoa_pendente_id IS NOT NULL;
    -- excluir um pagamento de acerto solta a transferência que quitava
    CREATE INDEX IF NOT EXISTS transferencias_acerto_pagamento_idx
      ON transferencias (acerto_pagamento_id) WHERE acerto_pagamento_id IS NOT NULL;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX IF EXISTS transferencias_acerto_pagamento_idx;
    DROP INDEX IF EXISTS transferencias_pessoa_pendente_idx;
    DROP INDEX IF EXISTS dividas_fatura_idx;
    DROP INDEX IF EXISTS movimentos_bancarios_primeira_importacao_idx;
  `);
};
