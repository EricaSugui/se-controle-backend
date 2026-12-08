// Carteira: guarda a hora em que o valor na mão foi informado, para o gasto
// lançado depois, ainda no mesmo dia, já descontar. Só acrescenta.
// "timestamp without time zone" como compras.created_at e receitas.created_at.

exports.up = (pgm) => {
  pgm.sql('ALTER TABLE cartoes_contas ADD COLUMN saldo_base_em timestamp;');
};

exports.down = (pgm) => {
  pgm.sql('ALTER TABLE cartoes_contas DROP COLUMN saldo_base_em;');
};
