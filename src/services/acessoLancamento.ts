// Em que conta ou cartão a pessoa pode lançar: os que ela enxerga na própria
// lista (GET /cartoes-contas): é titular, gerencia, ou está compartilhado numa
// casa dela. Vale também manter a conta que o lançamento ou o contrato já tinha
// (quem administra a casa edita o que outra pessoa lançou).

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export const SEM_ACESSO_A_CONTA = 'Você não tem acesso a esta conta ou cartão.';

/**
 * Mensagem de erro se a pessoa não pode usar a conta; null se pode, se não há
 * conta, se ela já estava em `jaEstava`, ou se o id não existe (cada rota trata
 * o id inválido).
 */
export async function erroSemAcessoAConta(
  db: Consulta,
  pessoaId: number,
  contaId: unknown,
  jaEstava: (number | null | undefined)[] = []
): Promise<string | null> {
  if (contaId === undefined || contaId === null || !Number.isInteger(Number(contaId))) return null;
  if (jaEstava.includes(Number(contaId))) return null;
  const { rows } = await db.query(
    `SELECT cc.titular_id = $2
            OR EXISTS (SELECT 1 FROM cartao_conta_gestores g WHERE g.cartao_conta_id = cc.id AND g.pessoa_id = $2)
            OR EXISTS (
              SELECT 1 FROM cartao_casa_visibilidade v
              JOIN casa_pessoas cp ON cp.casa_id = v.casa_id AND cp.pessoa_id = $2
              WHERE v.cartao_id = cc.id AND v.compartilhado = true
            ) AS pode
       FROM cartoes_contas cc WHERE cc.id = $1`,
    [Number(contaId), pessoaId]
  );
  return rows.length === 0 || rows[0].pode === true ? null : SEM_ACESSO_A_CONTA;
}
