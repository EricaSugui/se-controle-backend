// Quem pode importar e ver o extrato de uma conta: o titular e quem gerencia
// a conta (cartao_conta_gestores). Estar visível numa casa não basta.

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export type AcessoConta = {
  conta: { id: number; nome: string; tipo: string; titular_id: number | null; ativo: boolean; moeda: string };
  papel: 'titular' | 'gestor';
};

export async function acessoConta(db: Consulta, pessoaId: number, cartaoContaId: number): Promise<AcessoConta | null> {
  const { rows } = await db.query(
    `SELECT cc.id, cc.nome, cc.tipo, cc.titular_id, cc.ativo, cc.moeda,
            EXISTS (
              SELECT 1 FROM cartao_conta_gestores g
              WHERE g.cartao_conta_id = cc.id AND g.pessoa_id = $2
            ) AS gerencia
       FROM cartoes_contas cc
      WHERE cc.id = $1`,
    [cartaoContaId, pessoaId]
  );
  if (rows.length === 0) return null;

  const { gerencia, ...conta } = rows[0];
  if (conta.titular_id === pessoaId) return { conta, papel: 'titular' };
  if (gerencia) return { conta, papel: 'gestor' };
  return null;
}
