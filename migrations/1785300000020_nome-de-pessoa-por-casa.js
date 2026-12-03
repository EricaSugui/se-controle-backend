// O nome da pessoa deixa de ser único no sistema inteiro: duas famílias podem
// ter, cada uma, a sua "Mamãe". A regra de não repetir passa a ser por casa e
// é conferida na aplicação (cadastro sem login e aceite de convite).
// Aditiva para o código anterior, que só deixa de receber a recusa.

exports.up = (pgm) => {
  pgm.sql('ALTER TABLE pessoas DROP CONSTRAINT pessoas_nome_key');
};

// falha se já houver nomes repetidos
exports.down = (pgm) => {
  pgm.sql('ALTER TABLE pessoas ADD CONSTRAINT pessoas_nome_key UNIQUE (nome)');
};
