// Conta com moeda. Plano: se-controle-workspace, docs/planos/conta-com-moeda.md.
// A moeda da conta tem de ser a da casa de todo lançamento ligado a ela.

import { clienteSuporta, moedaDaCasa } from './moedaDaCasa';

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export const CAPACIDADE_CONTA_COM_MOEDA = 'conta-com-moeda';

export const clienteSuportaContaComMoeda = (req: Parameters<typeof clienteSuporta>[0]) => clienteSuporta(req, CAPACIDADE_CONTA_COM_MOEDA);

/** Moeda da conta, ou null se não existe. */
export async function moedaDaConta(db: Consulta, contaId: number | string): Promise<string | null> {
  const { rows } = await db.query('SELECT moeda FROM cartoes_contas WHERE id = $1', [contaId]);
  return rows.length === 0 ? null : rows[0].moeda;
}

/** A conta já tem lançamento ou vínculo? Aí a moeda não troca mais. */
export async function contaTemLancamentos(db: Consulta, contaId: number): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT EXISTS (SELECT 1 FROM compras WHERE cartao_conta_id = $1)
         OR EXISTS (SELECT 1 FROM receitas WHERE conta_destino_id = $1)
         OR EXISTS (SELECT 1 FROM despesas_fixas WHERE cartao_conta_padrao_id = $1)
         OR EXISTS (SELECT 1 FROM receitas_fixas WHERE conta_destino_id = $1)
         OR EXISTS (SELECT 1 FROM transferencias WHERE conta_origem_id = $1 OR conta_destino_id = $1)
         OR EXISTS (SELECT 1 FROM cartao_casa_visibilidade WHERE cartao_id = $1 AND compartilhado) AS tem`,
    [contaId]
  );
  return rows[0].tem === true;
}

/**
 * Mensagem de erro se a conta for de moeda diferente da casa; null se combinam
 * (ou se não há conta/casa a conferir).
 */
export async function erroContaDeOutraMoeda(db: Consulta, contaId: unknown, casaId: unknown): Promise<string | null> {
  if (!Number.isInteger(Number(contaId)) || contaId == null || !Number.isInteger(Number(casaId)) || casaId == null) return null;
  const conta = await moedaDaConta(db, Number(contaId));
  const casa = await moedaDaCasa(db, Number(casaId));
  if (conta == null || casa == null || conta === casa) return null;
  return `Esta conta opera em ${conta} e a casa em ${casa}. Use uma conta na mesma moeda da casa.`;
}

/** Contas de moedas diferentes não se misturam (pagar fatura, transferir). */
export async function erroContasDeMoedasDiferentes(db: Consulta, contaA: number, contaB: number): Promise<string | null> {
  const [a, b] = [await moedaDaConta(db, contaA), await moedaDaConta(db, contaB)];
  if (a == null || b == null || a === b) return null;
  return `As contas operam em moedas diferentes (${a} e ${b}).`;
}

/** Igual a `erroContaDeOutraMoeda`, para o contrato (despesa ou receita fixa) já existente, que guarda a casa. */
export async function erroContaDoContrato(db: Consulta, tabela: 'despesas_fixas' | 'receitas_fixas', contratoId: unknown, contaId: unknown): Promise<string | null> {
  if (contaId == null) return null;
  const { rows } = await db.query(`SELECT casa_id FROM ${tabela} WHERE id = $1`, [contratoId]);
  return erroContaDeOutraMoeda(db, contaId, rows[0]?.casa_id);
}
