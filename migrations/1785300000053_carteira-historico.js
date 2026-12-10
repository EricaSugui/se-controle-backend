// Histórico das correções do valor na mão da carteira
// (se-controle-workspace, docs/planos/carteira-dinheiro-vivo.md, entrega 5):
// reaproveita ajustes_saldo_base com a opção 'carteira'. Em saldo_calculado fica
// o que o Tenência esperava na mão naquela hora. Só acrescenta.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE ajustes_saldo_base DROP CONSTRAINT ajustes_saldo_base_opcao_check;
    ALTER TABLE ajustes_saldo_base ADD CONSTRAINT ajustes_saldo_base_opcao_check
      CHECK (opcao IN ('inicio_extrato', 'dia_conferido', 'carteira'));
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DELETE FROM ajustes_saldo_base WHERE opcao = 'carteira';
    ALTER TABLE ajustes_saldo_base DROP CONSTRAINT ajustes_saldo_base_opcao_check;
    ALTER TABLE ajustes_saldo_base ADD CONSTRAINT ajustes_saldo_base_opcao_check
      CHECK (opcao IN ('inicio_extrato', 'dia_conferido'));
  `);
};
