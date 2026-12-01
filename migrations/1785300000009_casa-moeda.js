// Moeda da casa (P2, plano docs/planos/p1-p2-moeda-por-casa.md). Cada casa tem
// uma moeda: todo valor oficial dela é nessa moeda. Padrão BRL (todas as casas
// de hoje). A moeda trava depois do primeiro lançamento (regra no serviço, não
// no banco).
//
// Também libera BRL como moeda ORIGINAL de um lançamento (numa casa em dólar,
// uma despesa em reais é "em outra moeda"). A regra "não pode ser a moeda da
// casa" fica no serviço. O país "ZZ" (várias / automático) já passa no CHECK de
// país (duas letras maiúsculas).
//
// Aditiva. O down tira a coluna e volta a lista sem BRL (falha se já existir
// lançamento com moeda original BRL: nesse caso, apagar ou corrigir antes).

const TABELAS = ['compras', 'despesas_fixas', 'receitas', 'receitas_fixas'];
const COM_BRL = "'USD', 'EUR', 'GBP', 'JPY', 'BRL'";
const SEM_BRL = "'USD', 'EUR', 'GBP', 'JPY'";

const trocarLista = (lista) =>
  TABELAS.map(
    (t) => `
    ALTER TABLE ${t} DROP CONSTRAINT IF EXISTS ${t}_moeda_original_check;
    ALTER TABLE ${t} ADD CONSTRAINT ${t}_moeda_original_check CHECK (moeda_original IN (${lista}));`
  ).join('\n');

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE casas
      ADD COLUMN moeda char(3) NOT NULL DEFAULT 'BRL'
      CHECK (moeda IN ('BRL', 'USD', 'EUR', 'GBP', 'JPY'));
    ${trocarLista(COM_BRL)}
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ${trocarLista(SEM_BRL)}
    ALTER TABLE casas DROP COLUMN moeda;
  `);
};
