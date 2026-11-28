// Catálogo fixo de categorias e formas de pagamento, igual ao de PROD
// (conferido na base de PROD em 28/11/2026: nomes, ícones, cores, ativo e
// exige_conta). Garante o mesmo catálogo no DEV local, no TCC e em qualquer
// banco novo; antes ele só existia em PROD, e o DEV tinha só as fixtures.
//
// Só cria o que não existe pelo nome (ON CONFLICT DO NOTHING): em PROD não
// muda nada, e nada que já exista é sobrescrito. O down não apaga: compras e
// recorrências referenciam essas linhas, e o catálogo de PROD é anterior a
// esta migration.

const CATEGORIAS = [
  ['Alimentação', 'food', '#FF7043'],
  ['Assinaturas e serviços digitais', 'credit-card-sync-outline', '#5C6BC0'],
  ['Compras pessoais', 'shopping-outline', '#EC407A'],
  ['Cuidados pessoais', 'spa-outline', '#AB47BC'],
  ['Dívidas e financiamentos', 'hand-coin-outline', '#8D6E63'],
  ['Educação', 'school-outline', '#42A5F5'],
  ['Filhos e dependentes', 'human-male-child', '#26A69A'],
  ['Impostos e taxas', 'file-document-outline', '#78909C'],
  ['Lazer e entretenimento', 'movie-open-outline', '#FFA726'],
  ['Moradia', 'home-outline', '#66BB6A'],
  ['Outros', 'dots-horizontal-circle-outline', '#9E9E9E'],
  ['Pets', 'paw-outline', '#8D6E63'],
  ['Presentes e doações', 'gift-outline', '#EF5350'],
  ['Saúde', 'medical-bag', '#EF5350'],
  ['Transporte', 'car-outline', '#29B6F6'],
];

// [nome, ícone, cor, exige_conta]
const FORMAS_PAGAMENTO = [
  ['Boleto', 'barcode', '#8D6E63', false],
  ['Crédito', 'credit-card-outline', '#5C6BC0', false],
  ['Débito', 'bank-outline', '#42A5F5', false],
  ['Dinheiro', 'cash', '#43A047', false],
  ['PIX', 'pix', '#00BFA5', false],
];

const texto = (valor) => `'${String(valor).replace(/'/g, "''")}'`;

exports.up = (pgm) => {
  pgm.sql(`
    INSERT INTO categorias (nome, icone, cor, ativo)
    VALUES ${CATEGORIAS.map(([nome, icone, cor]) => `(${texto(nome)}, ${texto(icone)}, ${texto(cor)}, true)`).join(',\n           ')}
    ON CONFLICT (nome) DO NOTHING;

    INSERT INTO formas_pagamento (nome, icone, cor, ativo, exige_conta)
    VALUES ${FORMAS_PAGAMENTO.map(([nome, icone, cor, exige]) => `(${texto(nome)}, ${texto(icone)}, ${texto(cor)}, true, ${exige})`).join(',\n           ')}
    ON CONFLICT (nome) DO NOTHING;
  `);
};

exports.down = () => {
  // intencionalmente vazio (ver o comentário do topo)
};
