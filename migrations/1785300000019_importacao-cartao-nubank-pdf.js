// Fatura do cartão Nubank em PDF: formato novo no lote de importação.
// Aditiva: o código anterior não grava o valor novo.

const ANTES = "'ofx', 'itau_txt', 'btg_xls', 'nubank_csv', 'itau_fatura', 'btg_fatura', 'mercadopago_pdf', 'mp_conta_pdf', 'itau_pdf', 'itau_fatura_pdf', 'nubank_cartao_csv'";

const restringir = (valores) => `
  ALTER TABLE importacoes_extrato DROP CONSTRAINT importacoes_extrato_formato_check;
  ALTER TABLE importacoes_extrato ADD CONSTRAINT importacoes_extrato_formato_check
    CHECK (formato IN (${valores}));
`;

exports.up = (pgm) => {
  pgm.sql(restringir(ANTES + ", 'nubank_cartao_pdf'"));
};

// falha se já houver lote do formato novo
exports.down = (pgm) => {
  pgm.sql(restringir(ANTES));
};
