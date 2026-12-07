// País onde a pessoa mora (espaço por moeda). Decide a moeda do espaço pessoal
// base. Plano: se-controle-workspace, docs/planos/espaco-por-moeda.md.

import { garantirCasaPessoal } from './casaPessoal';
import { casaTemLancamentos } from './moedaDaCasa';
import { ehPaisDeResidencia, ErroPaisDeResidencia, MOEDA_DO_PAIS_DE_RESIDENCIA, PAISES_DE_RESIDENCIA, type PaisDeResidencia } from './moedaDoPais';

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/** O espaço tem conta compartilhada em moeda diferente da nova? Aí a moeda do espaço não troca. */
async function temContaDeOutraMoeda(db: Consulta, casaId: number, moeda: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM cartao_casa_visibilidade v JOIN cartoes_contas cc ON cc.id = v.cartao_id
      WHERE v.casa_id = $1 AND v.compartilhado AND cc.moeda <> $2 LIMIT 1`,
    [casaId, moeda]
  );
  return rows.length > 0;
}

/**
 * Grava o país de residência e acerta o espaço pessoal base: se ele ainda não
 * tem lançamento nem conta em outra moeda, passa a ser do país e da moeda dele.
 * Com lançamentos, o espaço fica como está (a moeda não muda depois do primeiro
 * lançamento) e só a resposta é guardada.
 */
export async function definirPaisDeResidencia(db: Consulta, pessoaId: number, pais: unknown): Promise<{ pais: PaisDeResidencia; espaco_atualizado: boolean }> {
  if (!ehPaisDeResidencia(pais)) {
    throw new ErroPaisDeResidencia(400, `pais deve ser um de: ${PAISES_DE_RESIDENCIA.join(', ')}`);
  }
  await db.query('UPDATE pessoas SET pais_residencia = $2 WHERE id = $1', [pessoaId, pais]);

  const base = await garantirCasaPessoal(db, pessoaId);
  const moeda = MOEDA_DO_PAIS_DE_RESIDENCIA[pais];
  const { rows } = await db.query('SELECT pais, moeda FROM casas WHERE id = $1', [base]);
  if (rows[0].pais === pais && rows[0].moeda === moeda) return { pais, espaco_atualizado: false };
  // já existe um espaço extra nessa moeda: o base fica como está
  const { rows: extra } = await db.query('SELECT 1 FROM casas WHERE pessoal AND dono_pessoa_id = $1 AND moeda = $2 AND id <> $3', [pessoaId, moeda, base]);
  if (extra.length > 0) return { pais, espaco_atualizado: false };
  if ((await casaTemLancamentos(db, base)) || (await temContaDeOutraMoeda(db, base, moeda))) {
    return { pais, espaco_atualizado: false };
  }
  await db.query('UPDATE casas SET pais = $2, moeda = $3 WHERE id = $1', [base, pais, moeda]);
  return { pais, espaco_atualizado: true };
}
