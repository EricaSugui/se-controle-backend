// Boleto pago em dinheiro (na lotérica): a forma Boleto passa a aceitar a carteira de
// dinheiro vivo, escolhida na despesa. Diferente de usa_carteira (Dinheiro), sem conta
// a despesa fica sem conta. Só acrescenta; roda ANTES do deploy.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE formas_pagamento ADD COLUMN aceita_carteira boolean NOT NULL DEFAULT false;
    UPDATE formas_pagamento SET aceita_carteira = true WHERE usa_carteira OR lower(nome) = 'boleto';
  `);
};

exports.down = (pgm) => {
  pgm.sql('ALTER TABLE formas_pagamento DROP COLUMN aceita_carteira;');
};
