// Transferência entre contas, registrada a partir do extrato
// (se-controle-workspace, docs/planos/estorno-e-transferencias.md, seção 2).
// A conta do arquivo e o sinal dizem um lado e a direção; a pessoa escolhe o
// outro. Vale desde o primeiro lado: os dois saldos mudam. Quando o outro
// extrato chega, a linha dele se liga à mesma transferência. Entre contas de
// titulares diferentes é um repasse: por enquanto só quem tem acesso às duas
// registra, num passo só (quem registrou é quem confirmou).

import { semDespesaSql } from './vinculos';

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/** Entre as datas dos dois bancos. */
export const JANELA_TRANSFERENCIA_DIAS = 3;

export type ContaDeTransferencia = { id: number; nome: string; tipo: string; titular_id: number; titular_nome: string; repasse: boolean };

export type TransferenciaCandidata = {
  id: number;
  /** null: quem consulta não é titular nem gestor da outra conta. */
  outra_conta_nome: string | null;
  outra_titular_nome: string;
  /** As duas contas são de titulares diferentes. */
  repasse: boolean;
  valor: number;
  data: string;
  dias_de_diferenca: number;
};

/** Entre as datas, ao ligar à mão (valores ou datas diferentes). */
export const JANELA_MANUAL_DIAS = 15;

export type EventoDeTransferencia = 'criada' | 'linha_ligada' | 'linha_solta' | 'confirmada' | 'contestada' | 'desfeita';

/** SQL: o lado da transferência `t` que serve à linha `m` (conta `cc`): a conta dela, ou o lado em branco esperando quem é titular. */
export const esperaALinha = (t: string, m: string, cc: string) =>
  `(CASE WHEN ${m}.valor < 0 THEN ${t}.conta_origem_id ELSE ${t}.conta_destino_id END = ${m}.cartao_conta_id
    OR (CASE WHEN ${m}.valor < 0 THEN ${t}.conta_origem_id ELSE ${t}.conta_destino_id END IS NULL AND ${t}.pessoa_pendente_id = ${cc}.titular_id))`;

export async function registrarEvento(
  db: Consulta,
  transferenciaId: number,
  tipo: EventoDeTransferencia,
  pessoaId: number,
  movimentoId: number | null = null
): Promise<void> {
  await db.query(
    `INSERT INTO transferencia_eventos (transferencia_id, tipo, pessoa_id, cartao_conta_id)
     VALUES ($1, $2, $3, (SELECT cartao_conta_id FROM movimentos_bancarios WHERE id = $4))`,
    [transferenciaId, tipo, pessoaId, movimentoId]
  );
}

export class ErroTransferencia extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}

/** Condição SQL: a pessoa `pessoa` é titular ou gestora da conta `conta`. */
export const podeConta = (conta: string, pessoa: string) =>
  `(${conta}.titular_id = ${pessoa} OR EXISTS (SELECT 1 FROM cartao_conta_gestores g WHERE g.cartao_conta_id = ${conta}.id AND g.pessoa_id = ${pessoa}))`;

/**
 * Contas para onde (ou de onde) o dinheiro da conta pode ter ido: ativas, que
 * não sejam cartão, e que quem consulta também importa. Primeiro as da mesma
 * pessoa titular; as de outra são repasse.
 */
/**
 * comCarteira: a carteira de dinheiro vivo da própria titular da conta também serve de destino (saque) ou origem
 * (depósito); ela não tem extrato do outro lado.
 */
export async function contasParaTransferencia(db: Consulta, pessoaId: number, contaId: number, comCarteira = true): Promise<ContaDeTransferencia[]> {
  const { rows } = await db.query(
    `SELECT outra.id, outra.nome, outra.tipo, outra.titular_id, p.nome AS titular_nome, outra.titular_id <> cc.titular_id AS repasse
       FROM cartoes_contas cc
       JOIN cartoes_contas outra ON outra.id <> cc.id
       JOIN pessoas p ON p.id = outra.titular_id
      WHERE cc.id = $2 AND cc.tipo <> 'credito' AND (outra.tipo NOT IN ('credito', 'dinheiro') OR ($3::boolean AND outra.tipo = 'dinheiro' AND outra.titular_id = cc.titular_id))
        AND outra.ativo AND outra.moeda = cc.moeda
        AND ${podeConta('cc', '$1')} AND ${podeConta('outra', '$1')}
      ORDER BY repasse, p.nome, outra.nome, outra.id`,
    [pessoaId, contaId, comCarteira]
  );
  return rows;
}

/** A outra conta da transferência mais recente que envolveu esta. */
export async function ultimaContaUsada(db: Consulta, contaId: number): Promise<number | null> {
  const { rows } = await db.query(
    `SELECT CASE WHEN conta_origem_id = $1 THEN conta_destino_id ELSE conta_origem_id END AS outra
       FROM transferencias
      WHERE desfeita_em IS NULL AND (conta_origem_id = $1 OR conta_destino_id = $1)
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [contaId]
  );
  return rows[0]?.outra ?? null;
}

/**
 * Transferências já registradas que esperam a linha: a conta no lado que o
 * sinal indica, mesmo valor, data próxima e sem linha desse lado.
 */
export async function transferenciasCandidatas(
  db: Consulta,
  pessoaId: number,
  contaId: number,
  movimentoIds: number[]
): Promise<Map<number, TransferenciaCandidata[]>> {
  const porMovimento = new Map<number, TransferenciaCandidata[]>();
  if (movimentoIds.length === 0) return porMovimento;
  const { rows } = await db.query(
    `SELECT m.id AS movimento_id, t.id, t.valor, t.data::text AS data, abs(t.data - m.data_lancamento) AS dias,
            CASE WHEN ${podeConta('outra', '$1')} THEN outra.nome END AS outra_conta_nome,
            p.nome AS outra_titular_nome, outra.titular_id <> cc.titular_id AS repasse
       FROM movimentos_bancarios m
       JOIN cartoes_contas cc ON cc.id = m.cartao_conta_id AND cc.tipo <> 'credito'
       JOIN transferencias t
         ON t.desfeita_em IS NULL AND t.valor = abs(m.valor)
        AND ${esperaALinha('t', 'm', 'cc')}
        AND abs(t.data - m.data_lancamento) <= $4
       JOIN cartoes_contas outra ON outra.id = CASE WHEN m.valor < 0 THEN t.conta_destino_id ELSE t.conta_origem_id END
       JOIN pessoas p ON p.id = outra.titular_id
      WHERE m.cartao_conta_id = $2 AND m.id = ANY($3::int[])
        AND NOT EXISTS (SELECT 1 FROM movimentos_bancarios o
                         WHERE o.transferencia_id = t.id AND (o.valor < 0) = (m.valor < 0))
      ORDER BY m.id, dias, t.id`,
    [pessoaId, contaId, movimentoIds, JANELA_TRANSFERENCIA_DIAS]
  );
  for (const r of rows) {
    const lista = porMovimento.get(r.movimento_id) ?? [];
    lista.push({
      id: r.id, outra_conta_nome: r.outra_conta_nome, outra_titular_nome: r.outra_titular_nome, repasse: r.repasse,
      valor: Number(r.valor), data: r.data, dias_de_diferenca: Number(r.dias),
    });
    porMovimento.set(r.movimento_id, lista);
  }
  return porMovimento;
}

async function linhaDeConta(db: Consulta, movimentoId: number) {
  const { rows } = await db.query(
    `SELECT m.valor, m.data_lancamento::text AS data, m.cartao_conta_id, cc.tipo, cc.titular_id
       FROM movimentos_bancarios m
       JOIN cartoes_contas cc ON cc.id = m.cartao_conta_id
      WHERE m.id = $1`,
    [movimentoId]
  );
  const linha = rows[0];
  if (linha.tipo === 'credito') throw new ErroTransferencia(400, 'Transferência só se liga a linha de conta, não de fatura.');
  const centavos = Math.round(Number(linha.valor) * 100);
  return { ...linha, saida: centavos < 0, centavos: Math.abs(centavos) };
}

/** Confere que a transferência já registrada serve para a linha, e a trava. */
export async function transferenciaParaLigar(db: Consulta, movimentoId: number, transferenciaId: number): Promise<number> {
  const linha = await linhaDeConta(db, movimentoId);
  const { rows } = await db.query(
    'SELECT id, conta_origem_id, conta_destino_id, pessoa_pendente_id, valor, desfeita_em FROM transferencias WHERE id = $1 FOR UPDATE',
    [transferenciaId]
  );
  const t = rows[0];
  // de outra conta, para esta linha, é como se não existisse
  const lado = t && (linha.saida ? t.conta_origem_id : t.conta_destino_id);
  if (!t || !(lado === linha.cartao_conta_id || (lado === null && t.pessoa_pendente_id === linha.titular_id))) {
    throw new ErroTransferencia(404, 'Transferência não encontrada para esta linha');
  }
  if (t.desfeita_em) throw new ErroTransferencia(409, 'Essa transferência foi desfeita. Atualize a tela.');
  if (Math.round(Number(t.valor) * 100) !== linha.centavos) {
    throw new ErroTransferencia(400, 'O valor da transferência é diferente do valor do extrato.');
  }
  return t.id;
}

/** Registra a transferência que a linha mostra: valor e data do banco. */
export async function criarTransferenciaDaLinha(db: Consulta, pessoaId: number, movimentoId: number, outraContaId: number): Promise<number> {
  const linha = await linhaDeConta(db, movimentoId);
  const contas = await contasParaTransferencia(db, pessoaId, linha.cartao_conta_id);
  if (!contas.some((c) => c.id === outraContaId)) {
    throw new ErroTransferencia(400, 'Escolha outra conta que você também acompanha, que não seja cartão de crédito.');
  }
  const [origem, destino] = linha.saida ? [linha.cartao_conta_id, outraContaId] : [outraContaId, linha.cartao_conta_id];
  const { rows } = await db.query(
    `INSERT INTO transferencias (conta_origem_id, conta_destino_id, valor, data, criada_por_id)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [origem, destino, linha.centavos / 100, linha.data, pessoaId]
  );
  await registrarEvento(db, rows[0].id, 'criada', pessoaId);
  return rows[0].id;
}

/**
 * O que dá para ligar à mão a uma linha: linhas de outras contas que a pessoa
 * importa e transferências esperando este lado, com qualquer valor, até 15
 * dias. As de valor mais próximo vêm primeiro.
 */
export async function opcoesManuais(db: Consulta, pessoaId: number, movimentoId: number) {
  const linha = await linhaDeConta(db, movimentoId);
  const { rows: linhas } = await db.query(
    `SELECT o.id AS movimento_id, outra.id AS conta_id, outra.nome AS conta_nome, p.nome AS titular_nome,
            outra.titular_id <> cc.titular_id AS repasse, o.data_lancamento::text AS data, o.valor,
            COALESCE(o.contraparte, o.descricao) AS titulo, abs(o.data_lancamento - m.data_lancamento) AS dias
       FROM movimentos_bancarios m
       JOIN cartoes_contas cc ON cc.id = m.cartao_conta_id
       JOIN movimentos_bancarios o ON sign(o.valor) = -sign(m.valor)
        AND abs(o.data_lancamento - m.data_lancamento) <= $3
       JOIN cartoes_contas outra ON outra.id = o.cartao_conta_id AND outra.id <> cc.id AND outra.tipo <> 'credito' AND outra.ativo AND outra.moeda = cc.moeda
       JOIN pessoas p ON p.id = outra.titular_id
      WHERE m.id = $2 AND ${podeConta('outra', '$1')}
        AND ${semDespesaSql('o')} AND o.receita_id IS NULL AND o.acerto_pagamento_id IS NULL AND o.transferencia_id IS NULL
        AND (o.motivo_sem_lancamento IS NULL OR o.motivo_sem_lancamento = 'transferencia')
      ORDER BY abs(abs(o.valor) - abs(m.valor)), dias, o.id
      LIMIT 30`,
    [pessoaId, movimentoId, JANELA_MANUAL_DIAS]
  );
  const { rows: registradas } = await db.query(
    `SELECT t.id, t.valor, t.data::text AS data, abs(t.data - m.data_lancamento) AS dias,
            CASE WHEN ${podeConta('outra', '$1')} THEN outra.nome END AS outra_conta_nome,
            p.nome AS outra_titular_nome, outra.titular_id <> cc.titular_id AS repasse
       FROM movimentos_bancarios m
       JOIN cartoes_contas cc ON cc.id = m.cartao_conta_id
       JOIN transferencias t ON t.desfeita_em IS NULL AND abs(t.data - m.data_lancamento) <= $3
        AND ${esperaALinha('t', 'm', 'cc')}
       JOIN cartoes_contas outra ON outra.id = CASE WHEN m.valor < 0 THEN t.conta_destino_id ELSE t.conta_origem_id END
       JOIN pessoas p ON p.id = outra.titular_id
      WHERE m.id = $2
        AND NOT EXISTS (SELECT 1 FROM movimentos_bancarios o WHERE o.transferencia_id = t.id AND (o.valor < 0) = (m.valor < 0))
      ORDER BY abs(t.valor - abs(m.valor)), dias, t.id`,
    [pessoaId, movimentoId, JANELA_MANUAL_DIAS]
  );
  return {
    valor: (linha.saida ? -linha.centavos : linha.centavos) / 100,
    linhas: linhas.map((r) => ({ ...r, valor: Number(r.valor), dias: undefined, dias_de_diferenca: Number(r.dias) })),
    transferencias: registradas.map((r) => ({
      id: r.id, outra_conta_nome: r.outra_conta_nome, outra_titular_nome: r.outra_titular_nome, repasse: r.repasse,
      valor: Number(r.valor), data: r.data, dias_de_diferenca: Number(r.dias),
    })),
  };
}

/**
 * Solta uma linha de uma transferência que tem as duas: a linha volta para
 * revisão, a outra ponta e a operação ficam. O lado solto passa a valer o da
 * linha que ficou. Precisa de transação.
 */
export async function soltarLinha(db: Consulta, pessoaId: number, movimentoId: number, transferenciaId: number): Promise<void> {
  await db.query('SELECT 1 FROM transferencias WHERE id = $1 FOR UPDATE', [transferenciaId]);
  const { rows } = await db.query(
    `SELECT abs(valor) AS valor, data_lancamento::text AS data FROM movimentos_bancarios WHERE transferencia_id = $1 AND id <> $2`,
    [transferenciaId, movimentoId]
  );
  if (rows.length === 0) {
    throw new ErroTransferencia(409, 'Esta é a única linha da transferência. Para tirar, desfaça a operação.');
  }
  await db.query('UPDATE movimentos_bancarios SET transferencia_id = NULL, decidido_por_id = NULL, decidido_em = NULL WHERE id = $1', [movimentoId]);
  await db.query('UPDATE transferencias SET valor = $2, data = $3 WHERE id = $1', [transferenciaId, rows[0].valor, rows[0].data]);
  await registrarEvento(db, transferenciaId, 'linha_solta', pessoaId, movimentoId);
}

/** O que aconteceu com a transferência, para quem alcança um dos dois lados. */
export async function historicoDaTransferencia(db: Consulta, pessoaId: number, transferenciaId: number) {
  const { rows: acesso } = await db.query(
    `SELECT 1 FROM transferencias t
       LEFT JOIN cartoes_contas o ON o.id = t.conta_origem_id
       LEFT JOIN cartoes_contas d ON d.id = t.conta_destino_id
      WHERE t.id = $2 AND (${podeConta('o', '$1')} OR ${podeConta('d', '$1')} OR t.pessoa_pendente_id = $1)`,
    [pessoaId, transferenciaId]
  );
  if (acesso.length === 0) throw new ErroTransferencia(404, 'Transferência não encontrada');
  const { rows } = await db.query(
    `SELECT e.tipo, p.nome AS pessoa_nome, CASE WHEN ${podeConta('cc', '$1')} THEN cc.nome END AS conta_nome, e.created_at AS em
       FROM transferencia_eventos e
       LEFT JOIN pessoas p ON p.id = e.pessoa_id
       LEFT JOIN cartoes_contas cc ON cc.id = e.cartao_conta_id
      WHERE e.transferencia_id = $2
      ORDER BY e.created_at, e.id`,
    [pessoaId, transferenciaId]
  );
  return rows;
}

/**
 * Desfaz a transferência inteira: os dois saldos voltam e as linhas ligadas
 * voltam para revisão. Como mexe nas duas contas, pede acesso às duas (ou ter
 * registrado). No repasse, quem é titular de qualquer um dos lados também
 * desfaz. Um comando só: vale com ou sem transação.
 */
export async function desfazerTransferencia(db: Consulta, pessoaId: number, transferenciaId: number): Promise<void> {
  const { rows } = await db.query(
    `SELECT t.criada_por_id = $1 OR (${podeConta('o', '$1')} AND ${podeConta('d', '$1')})
            OR (COALESCE(o.titular_id, t.pessoa_pendente_id) <> COALESCE(d.titular_id, t.pessoa_pendente_id)
                AND ($1 = COALESCE(o.titular_id, t.pessoa_pendente_id) OR $1 = COALESCE(d.titular_id, t.pessoa_pendente_id))) AS pode
       FROM transferencias t
       LEFT JOIN cartoes_contas o ON o.id = t.conta_origem_id
       LEFT JOIN cartoes_contas d ON d.id = t.conta_destino_id
      WHERE t.id = $2`,
    [pessoaId, transferenciaId]
  );
  if (rows[0]?.pode !== true) {
    throw new ErroTransferencia(403, 'Desfazer muda o saldo das duas contas: peça a quem é titular delas.');
  }
  await db.query(
    `WITH ligadas AS (
       SELECT COALESCE(array_agg(id ORDER BY id), '{}') AS ids FROM movimentos_bancarios WHERE transferencia_id = $2
     ), soltas AS (
       UPDATE movimentos_bancarios SET transferencia_id = NULL, decidido_por_id = NULL, decidido_em = NULL
        WHERE transferencia_id = $2
     ), pagamento AS (
       SELECT acerto_pagamento_id AS id FROM transferencias WHERE id = $2 AND desfeita_em IS NULL
     ), desfeita AS (
       UPDATE transferencias SET desfeita_em = now(), desfeita_por_id = $1, linhas_ao_desfazer = (SELECT ids FROM ligadas),
              acerto_pagamento_id = NULL
        WHERE id = $2 AND desfeita_em IS NULL
       RETURNING id
     ), sem_acerto AS (
       -- o repasse que quitou o acerto leva o pagamento junto
       DELETE FROM acerto_pagamentos WHERE id IN (SELECT id FROM pagamento)
     )
     INSERT INTO transferencia_eventos (transferencia_id, tipo, pessoa_id) SELECT id, 'desfeita', $1 FROM desfeita`,
    [pessoaId, transferenciaId]
  );
}
