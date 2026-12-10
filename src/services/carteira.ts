// Carteira de dinheiro vivo: uma conta 'dinheiro' por pessoa com login e por
// moeda, que só a própria pessoa vê, além de quem ela autorizar a lançar por
// ela. O gasto numa forma de pagamento que usa a carteira sai dela. Plano: se-controle-workspace,
// docs/planos/carteira-dinheiro-vivo.md.

import { moedaDaCasa } from './moedaDaCasa';

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export const TIPO_CARTEIRA = 'dinheiro';
export const CAPACIDADE_CARTEIRA = 'carteira';
export const ERRO_CARTEIRA_FIXA = 'A carteira não pode ser alterada, desativada nem compartilhada.';

export class ErroCarteira extends Error {}

/**
 * A carteira da pessoa na moeda pedida (criada se faltar). Sem `moeda`, usa a
 * do país de residência. Devolve null para quem não tem login, ou sem `moeda`
 * para quem ainda não disse onde mora.
 */
export async function garantirCarteira(db: Consulta, pessoaId: number, moeda: string | null = null): Promise<number | null> {
  const { rows: pessoa } = await db.query(
    `SELECT COALESCE($2::varchar, CASE pais_residencia WHEN 'US' THEN 'USD' WHEN 'JP' THEN 'JPY' WHEN 'BR' THEN 'BRL' END) AS moeda
       FROM pessoas WHERE id = $1 AND supabase_user_id IS NOT NULL`,
    [pessoaId, moeda]
  );
  const daCarteira: string | null = pessoa[0]?.moeda ?? null;
  if (daCarteira === null) return null;

  await db.query(
    `INSERT INTO cartoes_contas (nome, tipo, titular_id, moeda)
     VALUES (CASE WHEN $2::varchar = 'BRL' THEN 'Carteira' ELSE 'Carteira (' || $2::varchar || ')' END, 'dinheiro', $1, $2::varchar)
     ON CONFLICT (titular_id, moeda) WHERE tipo = 'dinheiro' DO NOTHING`,
    [pessoaId, daCarteira]
  );
  const { rows } = await db.query(
    `SELECT id FROM cartoes_contas WHERE titular_id = $1 AND moeda = $2 AND tipo = 'dinheiro'`,
    [pessoaId, daCarteira]
  );
  return rows[0].id;
}

export async function ehCarteira(db: Consulta, contaId: unknown): Promise<boolean> {
  if (!Number.isInteger(Number(contaId)) || contaId === null) return false;
  const { rows } = await db.query(`SELECT 1 FROM cartoes_contas WHERE id = $1 AND tipo = 'dinheiro'`, [Number(contaId)]);
  return rows.length > 0;
}

type Anterior = { cartao_conta_id: number | null; forma_pagamento_id: number | null; lancado_por_id: number | null };

export type PedidoDeDespesa = {
  casaId: number;
  formaPagamentoId: unknown;
  /** Conta pedida (ou herdada do contrato), com o acesso já conferido. */
  contaId: number | null;
  lancadorId: number;
  /** "Dinheiro de quem": troca a carteira escolhida por padrão. */
  dinheiroDePessoaId?: unknown;
  /** Na edição: como a despesa estava. */
  anterior?: Anterior;
};

/** usa: sem conta, sai da carteira (Dinheiro). aceita: a carteira pode ser escolhida (Dinheiro e Boleto, pago na lotérica). */
async function carteiraNaForma(db: Consulta, formaId: unknown): Promise<{ usa: boolean; aceita: boolean }> {
  if (formaId === undefined || formaId === null) return { usa: false, aceita: false };
  const { rows } = await db.query('SELECT usa_carteira, aceita_carteira FROM formas_pagamento WHERE id = $1', [formaId]);
  const usa = rows[0]?.usa_carteira === true;
  return { usa, aceita: usa || rows[0]?.aceita_carteira === true };
}

async function formaUsaCarteira(db: Consulta, formaId: unknown): Promise<boolean> {
  return (await carteiraNaForma(db, formaId)).usa;
}

async function titularDaCarteira(db: Consulta, contaId: number | null | undefined): Promise<number | null> {
  if (contaId === null || contaId === undefined) return null;
  const { rows } = await db.query(`SELECT titular_id FROM cartoes_contas WHERE id = $1 AND tipo = 'dinheiro'`, [contaId]);
  return rows[0]?.titular_id ?? null;
}

// Pode usar a própria carteira, a de quem autorizou ("quem pode lançar por mim",
// gravado em cartao_conta_gestores) e a que a despesa já tinha.
async function donoPedido(db: Consulta, casaId: number, pessoaId: unknown, lancadorId: number, donoAtual: number | null): Promise<number> {
  const { rows } = await db.query(
    `SELECT p.id,
            p.id = $3 OR EXISTS (SELECT 1 FROM cartoes_contas cc
                                   JOIN cartao_conta_gestores g ON g.cartao_conta_id = cc.id AND g.pessoa_id = $3
                                   JOIN casas ca ON ca.id = $1 AND ca.moeda = cc.moeda
                                  WHERE cc.titular_id = p.id AND cc.tipo = 'dinheiro') AS autorizado
       FROM casa_pessoas cp JOIN pessoas p ON p.id = cp.pessoa_id
      WHERE cp.casa_id = $1 AND p.id = $2 AND p.supabase_user_id IS NOT NULL`,
    [casaId, Number.isInteger(pessoaId) ? pessoaId : null, lancadorId]
  );
  if (rows.length === 0) throw new ErroCarteira('Dinheiro de quem: escolha alguém desta casa que use o app.');
  if (!rows[0].autorizado && rows[0].id !== donoAtual) {
    throw new ErroCarteira('Essa pessoa ainda não autorizou você a lançar na carteira dela.');
  }
  return rows[0].id;
}

/** Em que conta a despesa fica, depois da regra da carteira. */
export async function contaDaDespesa(db: Consulta, pedido: PedidoDeDespesa): Promise<number | null> {
  const { casaId, formaPagamentoId, contaId, lancadorId, dinheiroDePessoaId, anterior } = pedido;
  const escolheuDono = dinheiroDePessoaId !== undefined && dinheiroDePessoaId !== null;

  const forma = await carteiraNaForma(db, formaPagamentoId);
  if (!forma.usa) {
    const naCarteira = forma.aceita && (escolheuDono || (await ehCarteira(db, contaId)));
    if (!naCarteira) {
      if (escolheuDono) throw new ErroCarteira('"Dinheiro de quem" só vale para dinheiro ou boleto.');
      // a forma não aceita a carteira: a carteira sai
      return (await ehCarteira(db, contaId)) ? null : contaId;
    }
    // boleto pago em dinheiro: a carteira escolhida; sem conta, fica sem conta (nunca a carteira por padrão)
    const dono = escolheuDono
      ? await donoPedido(db, casaId, dinheiroDePessoaId, lancadorId, await titularDaCarteira(db, anterior?.cartao_conta_id))
      : await titularDaCarteira(db, contaId);
    const moeda = await moedaDaCasa(db, casaId);
    return moeda === null || dono === null ? null : garantirCarteira(db, dono, moeda);
  }

  // Conta informada que não é carteira é respeitada. Exceção: na edição, quando
  // a forma passa a ser dinheiro e o app só reenvia a conta que já estava.
  if (!escolheuDono && contaId !== null && !(await ehCarteira(db, contaId))) {
    const soReenviada =
      anterior !== undefined && contaId === anterior.cartao_conta_id && !(await formaUsaCarteira(db, anterior.forma_pagamento_id));
    if (!soReenviada) return contaId;
  }

  let dono: number | null;
  if (escolheuDono) {
    dono = await donoPedido(db, casaId, dinheiroDePessoaId, lancadorId, await titularDaCarteira(db, anterior?.cartao_conta_id));
  } else {
    dono = (await titularDaCarteira(db, contaId)) ?? (await titularDaCarteira(db, anterior?.cartao_conta_id));
    if (dono === null) {
      // despesa em dinheiro lançada antes da carteira continua como estava
      if (anterior && (await formaUsaCarteira(db, anterior.forma_pagamento_id)) && contaId === anterior.cartao_conta_id) {
        return contaId;
      }
      dono = anterior?.lancado_por_id ?? lancadorId;
    }
  }
  const moeda = await moedaDaCasa(db, casaId);
  return moeda === null ? null : garantirCarteira(db, dono, moeda);
}
