// Acerto: a despesa que ficou FORA DA CONTA (sem conta, mês sem combinado ou
// divisão inválida) não conta como "já acertada" e volta a ser editável.
// `contada` = false marca a linha do snapshot que não vale como acerto; a linha
// fica (os relatórios antigos não mudam). Padrão verdadeiro: o código antigo
// continua certo. Plano: docs/planos/acerto-relatorio-e-avisos.md (workspace).
// Só acrescenta; roda ANTES do deploy.

exports.up = (pgm) => {
  pgm.sql('ALTER TABLE acerto_despesas ADD COLUMN contada boolean NOT NULL DEFAULT true;');
};

exports.down = (pgm) => {
  pgm.sql('ALTER TABLE acerto_despesas DROP COLUMN contada;');
};
