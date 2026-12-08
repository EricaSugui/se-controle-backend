// Saque e depósito registrados à mão: transferência entre uma conta do banco e a
// carteira, sem linha de extrato. Se o extrato for importado depois, a revisão
// oferece a linha para esta mesma transferência (não nasce outra).
// Plano: se-controle-workspace, docs/planos/carteira-dinheiro-vivo.md, entrega 3.

import { desfazerTransferencia, ErroTransferencia, podeConta, registrarEvento } from './extrato/transferencia';

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export type PedidoDeSaque = {
  contaOrigemId: number;
  contaDestinoId: number;
  centavos: number;
  data: string;
};

/**
 * Saque (banco → carteira) ou depósito (carteira → banco). Quem registra precisa
 * ser titular ou gestor das duas contas.
 */
export async function registrarSaqueOuDeposito(db: Consulta, pessoaId: number, pedido: PedidoDeSaque): Promise<number> {
  const { contaOrigemId, contaDestinoId, centavos, data } = pedido;
  const { rows: contas } = await db.query(
    `SELECT cc.tipo, cc.moeda, cc.ativo FROM cartoes_contas cc
      WHERE cc.id IN ($1, $2) AND ${podeConta('cc', '$3')}`,
    [contaOrigemId, contaDestinoId, pessoaId]
  );
  if (contas.length !== 2) throw new ErroTransferencia(404, 'Conta não encontrada');
  const carteiras = contas.filter((c) => c.tipo === 'dinheiro');
  const doBanco = contas.filter((c) => c.tipo === 'debito' || c.tipo === 'aplicacao');
  if (carteiras.length !== 1 || doBanco.length !== 1) {
    throw new ErroTransferencia(400, 'Saque e depósito são entre uma conta do banco e uma carteira.');
  }
  if (contas.some((c) => !c.ativo)) throw new ErroTransferencia(400, 'Esta conta está desativada.');
  if (contas[0].moeda !== contas[1].moeda) {
    throw new ErroTransferencia(400, 'A conta e a carteira precisam ser da mesma moeda.');
  }

  const { rows } = await db.query(
    `INSERT INTO transferencias (conta_origem_id, conta_destino_id, valor, data, criada_por_id)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [contaOrigemId, contaDestinoId, centavos / 100, data, pessoaId]
  );
  await registrarEvento(db, rows[0].id, 'criada', pessoaId);
  return rows[0].id;
}

// os saques e depósitos de uma carteira que a pessoa alcança
const DA_CARTEIRA = `
  transferencias t
  JOIN cartoes_contas carteira ON carteira.id IN (t.conta_origem_id, t.conta_destino_id) AND carteira.tipo = 'dinheiro'
  JOIN cartoes_contas outra ON outra.id IN (t.conta_origem_id, t.conta_destino_id) AND outra.id <> carteira.id`;

export async function listarSaquesEDepositos(db: Consulta, pessoaId: number, carteiraId: number) {
  const { rows: acesso } = await db.query(
    `SELECT 1 FROM cartoes_contas cc WHERE cc.id = $2 AND cc.tipo = 'dinheiro' AND ${podeConta('cc', '$1')}`,
    [pessoaId, carteiraId]
  );
  if (acesso.length === 0) throw new ErroTransferencia(404, 'Carteira não encontrada');
  const { rows } = await db.query(
    `SELECT t.id, CASE WHEN t.conta_destino_id = carteira.id THEN 'saque' ELSE 'deposito' END AS tipo,
            t.valor, t.data::text AS data,
            CASE WHEN ${podeConta('outra', '$1')} THEN outra.nome END AS conta_nome,
            p.nome AS criada_por_nome,
            EXISTS (SELECT 1 FROM movimentos_bancarios m WHERE m.transferencia_id = t.id) AS no_extrato,
            -- a mesma regra de desfazerTransferencia
            COALESCE(t.criada_por_id = $1, false)
              OR (${podeConta('carteira', '$1')} AND ${podeConta('outra', '$1')})
              OR (outra.titular_id <> carteira.titular_id AND $1 IN (outra.titular_id, carteira.titular_id)) AS pode_desfazer
       FROM ${DA_CARTEIRA}
       LEFT JOIN pessoas p ON p.id = t.criada_por_id
      WHERE carteira.id = $2 AND t.desfeita_em IS NULL
      ORDER BY t.data DESC, t.id DESC
      LIMIT 20`,
    [pessoaId, carteiraId]
  );
  return rows;
}

export async function desfazerSaqueOuDeposito(db: Consulta, pessoaId: number, transferenciaId: number): Promise<void> {
  const { rows } = await db.query(
    `SELECT 1 FROM ${DA_CARTEIRA}
      WHERE t.id = $2 AND t.desfeita_em IS NULL AND ${podeConta('carteira', '$1')}`,
    [pessoaId, transferenciaId]
  );
  if (rows.length === 0) throw new ErroTransferencia(404, 'Saque ou depósito não encontrado');
  await desfazerTransferencia(db, pessoaId, transferenciaId);
}
