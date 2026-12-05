// Conferência com o saldo do banco (se-controle-workspace,
// docs/planos/estorno-e-transferencias.md, seção 3): o lote guarda o saldo
// por dia que o arquivo informa. Só acrescenta.

exports.up = (pgm) => {
  pgm.sql(`ALTER TABLE importacoes_extrato ADD COLUMN saldos jsonb NOT NULL DEFAULT '[]'::jsonb;`);
};

exports.down = (pgm) => {
  pgm.sql(`ALTER TABLE importacoes_extrato DROP COLUMN saldos;`);
};
