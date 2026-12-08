// Espaço pessoal por moeda: o base ("Pessoal", na moeda do país de residência) e
// os extras ("Espaço dólar" etc.), um por pessoa e moeda. Plano:
// se-controle-workspace, docs/planos/espaco-por-moeda.md.

import { NOME_CASA_PESSOAL } from './casaPessoal';
import { ehMoedaDaCasa, MOEDAS_DA_CASA } from './moedaDaCasa';

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export class ErroEspaco extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}

export const CAPACIDADE_ESPACO_POR_MOEDA = 'espaco-por-moeda';

const NOME_POR_MOEDA: Record<string, string> = {
  BRL: 'Espaço real',
  USD: 'Espaço dólar',
  EUR: 'Espaço euro',
  GBP: 'Espaço libra',
  JPY: 'Espaço iene',
};

// país da casa (fiscal) de cada moeda; euro e libra não têm catálogo: "várias"
const PAIS_POR_MOEDA: Record<string, string> = { BRL: 'BR', USD: 'US', JPY: 'JP', EUR: 'ZZ', GBP: 'ZZ' };

export const nomeDoEspaco = (moeda: string): string => NOME_POR_MOEDA[moeda];

/** Nomes que só o espaço pessoal extra pode ter: uma casa compartilhada com eles confundiria os seletores. */
export function ehNomeDeEspacoPorMoeda(nome: string): boolean {
  const normal = (t: string) => t.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return Object.values(NOME_POR_MOEDA).some((n) => normal(n) === normal(nome));
}

/** SQL: o espaço pessoal extra (não é o base "Pessoal"). */
export const SQL_ESPACO_EXTRA = (alias: string) => `(${alias}.pessoal AND ${alias}.nome <> '${NOME_CASA_PESSOAL}')`;

/**
 * O espaço pessoal da pessoa na moeda: o que já existe (base ou extra) ou um
 * novo extra. Idempotente por pessoa e moeda.
 */
export async function criarEspacoDaMoeda(db: Consulta, pessoaId: number, moeda: unknown): Promise<{ id: number; criado: boolean; nome: string }> {
  if (!ehMoedaDaCasa(moeda)) throw new ErroEspaco(400, `moeda deve ser uma de: ${MOEDAS_DA_CASA.join(', ')}`);

  const { rows: existente } = await db.query(
    'SELECT id, nome FROM casas WHERE pessoal AND dono_pessoa_id = $1 AND moeda = $2',
    [pessoaId, moeda]
  );
  if (existente.length > 0) return { id: existente[0].id, criado: false, nome: existente[0].nome };

  const nome = nomeDoEspaco(moeda);
  const { rows } = await db.query(
    `INSERT INTO casas (nome, pessoal, dono_pessoa_id, usa_custeio, moeda, pais)
     VALUES ($1, true, $2, false, $3, $4)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [nome, pessoaId, moeda, PAIS_POR_MOEDA[moeda]]
  );
  if (rows.length === 0) {
    // corrida: outro pedido criou na mesma hora
    const { rows: outra } = await db.query('SELECT id, nome FROM casas WHERE pessoal AND dono_pessoa_id = $1 AND moeda = $2', [pessoaId, moeda]);
    return { id: outra[0].id, criado: false, nome: outra[0].nome };
  }
  await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin') ON CONFLICT (casa_id, pessoa_id) DO NOTHING`, [rows[0].id, pessoaId]);
  return { id: rows[0].id, criado: true, nome };
}
