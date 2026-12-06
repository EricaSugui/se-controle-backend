// Passa a máscara de CPF no que foi importado antes dela. As chaves que
// reconhecem a linha repetida são refeitas junto: importar o mesmo arquivo de
// novo continua sem duplicar. Chamar dentro de uma transação.

import { mascararCpf } from './cpf';
import { normalizarDescricao } from './normalizar';

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

// peneira no banco; quem decide se é CPF é mascararCpf
const PARECE = '\\d{3}[. ]?\\d{3}[. ]?\\d{3}[- ]?\\d{2}';

/** Na chave, a descrição é o terceiro campo: data | centavos | descrição | [parcela |] ordinal [| fitid]. */
function chaveSemCpf(chave: string, descricao: string): string[] {
  const campos = chave.split('|');
  if (campos.length < 4) return campos;
  campos[2] = normalizarDescricao(descricao) === campos[2] ? normalizarDescricao(mascararCpf(descricao)) : mascararCpf(campos[2]);
  return campos;
}

const opcional = (t: string | null) => (t === null ? null : mascararCpf(t));

export async function limparCpfImportado(db: Consulta) {
  const total = { movimentos: 0, despesas: 0, receitas: 0 };
  const { rows } = await db.query(
    `SELECT id, cartao_conta_id, chave_natural, descricao, acao, contraparte, chave_memoria, linha_original, compra_id, receita_id
       FROM movimentos_bancarios
      WHERE concat_ws(' # ', chave_natural, descricao, acao, contraparte, chave_memoria, linha_original) ~ $1
      ORDER BY id`,
    [PARECE]
  );
  for (const m of rows) {
    const campos = chaveSemCpf(m.chave_natural, m.descricao);
    const novo = [campos.join('|'), mascararCpf(m.descricao), opcional(m.acao), opcional(m.contraparte), opcional(m.chave_memoria), opcional(m.linha_original)];
    const antigo = [m.chave_natural, m.descricao, m.acao, m.contraparte, m.chave_memoria, m.linha_original];
    if (novo.every((v, i) => v === antigo[i])) continue;
    if (novo[0] !== m.chave_natural) {
      // duas linhas que só diferiam pelo CPF: a segunda ganha o ordinal seguinte
      const ordinal = campos[3]?.startsWith('p') ? 4 : 3;
      while ((await db.query('SELECT 1 FROM movimentos_bancarios WHERE cartao_conta_id = $1 AND chave_natural = $2 AND id <> $3', [m.cartao_conta_id, campos.join('|'), m.id])).rows.length > 0) {
        campos[ordinal] = String(Number(campos[ordinal]) + 1);
      }
      novo[0] = campos.join('|');
    }
    await db.query(
      'UPDATE movimentos_bancarios SET chave_natural = $2, descricao = $3, acao = $4, contraparte = $5, chave_memoria = $6, linha_original = $7 WHERE id = $1',
      [m.id, ...novo]
    );
    total.movimentos++;
  }

  // o que foi lançado a partir do extrato levou a descrição junto
  // (as despesas ficam em movimento_compras, que guarda todos os vínculos da linha, não só o primeiro)
  const lancamentos = [
    ['compras', 'descricao', 'movimento_compras', 'compra_id', 'despesas'],
    ['receitas', 'observacao', 'movimentos_bancarios', 'receita_id', 'receitas'],
  ] as const;
  for (const [tabela, texto, ligacao, coluna, chave] of lancamentos) {
    const { rows: lancados } = await db.query(
      `SELECT l.id, l.${texto} AS texto FROM ${tabela} l
        WHERE l.${texto} ~ $1 AND EXISTS (SELECT 1 FROM ${ligacao} m WHERE m.${coluna} = l.id)`,
      [PARECE]
    );
    for (const l of lancados) {
      const mascarado = mascararCpf(l.texto);
      if (mascarado === l.texto) continue;
      await db.query(`UPDATE ${tabela} SET ${texto} = $2 WHERE id = $1`, [l.id, mascarado]);
      total[chave]++;
    }
  }
  return total;
}
