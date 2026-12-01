// Importação de extrato e fatura enxuta (LGPD, decisão de 01/12/2026).
// O app deixa de gravar o que não usa:
//   - linha_original (texto bruto da linha do banco; nunca foi lido);
//   - nome_arquivo (pode trazer o nome do titular);
//   - o texto das linhas ilegíveis (fica só posição e motivo);
//   - no Nubank, a descrição vira "Tipo - Favorecido" (sai o CPF mascarado,
//     o banco e a agência/conta).
// Esta migration limpa o que já está gravado. É de LIMPEZA: o down recoloca a
// estrutura, mas não devolve o texto apagado (faça o backup antes).

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE movimentos_bancarios ALTER COLUMN linha_original DROP NOT NULL;
    UPDATE movimentos_bancarios SET linha_original = NULL WHERE linha_original IS NOT NULL;

    UPDATE importacoes_extrato SET nome_arquivo = NULL WHERE nome_arquivo IS NOT NULL;

    UPDATE importacoes_extrato
       SET linhas_ilegiveis = (SELECT COALESCE(jsonb_agg(e - 'texto'), '[]'::jsonb) FROM jsonb_array_elements(linhas_ilegiveis) e)
     WHERE jsonb_array_length(linhas_ilegiveis) > 0;

    UPDATE movimentos_bancarios m
       SET descricao = m.acao || ' - ' || m.contraparte
      FROM importacoes_extrato i
     WHERE i.id = m.primeira_importacao_id AND i.banco = '0260'
       AND m.acao IS NOT NULL AND m.contraparte IS NOT NULL
       AND m.descricao <> m.acao || ' - ' || m.contraparte;
  `);
};

exports.down = (pgm) => {
  // o texto apagado não volta; só devolve a restrição para o que existir
  pgm.sql(`
    UPDATE movimentos_bancarios SET linha_original = '' WHERE linha_original IS NULL;
    ALTER TABLE movimentos_bancarios ALTER COLUMN linha_original SET NOT NULL;
  `);
};
