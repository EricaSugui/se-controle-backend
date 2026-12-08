// Repasse entre pessoas (se-controle-workspace, docs/planos/
// estorno-e-transferencias.md). Quem não acessa a conta do outro lado escolhe
// só a pessoa: até ela confirmar, só o saldo de quem registrou muda. Confirmar
// é dizer em que conta foi (aqui ou ligando a linha do próprio extrato).
// "Quita o acerto" é opcional e só abate a dívida depois de confirmado.

import { ErroTransferencia, podeConta, registrarEvento } from './transferencia';

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export type CasaParaQuitar = { id: number; nome: string };
export type PessoaParaRepasse = { id: number; nome: string; casas_para_quitar: CasaParaQuitar[] };

/** Casas em reais, com custeio, em que as duas pessoas participam. */
export async function casasParaQuitar(db: Consulta, umaId: number, outraId: number): Promise<CasaParaQuitar[]> {
  const { rows } = await db.query(
    `SELECT ca.id, ca.nome FROM casas ca
       JOIN casa_pessoas a ON a.casa_id = ca.id AND a.pessoa_id = $1
       JOIN casa_pessoas b ON b.casa_id = ca.id AND b.pessoa_id = $2
      WHERE ca.ativo AND ca.moeda = 'BRL' AND ca.usa_custeio IS NOT FALSE
      ORDER BY ca.nome, ca.id`,
    [umaId, outraId]
  );
  return rows;
}

/** SQL: a pessoa é a própria pendente, ou é titular ou gestora de alguma conta dela. */
const respondePor = (pendente: string, pessoa: string) =>
  `(${pendente} = ${pessoa} OR EXISTS (SELECT 1 FROM cartoes_contas c WHERE c.titular_id = ${pendente} AND c.tipo NOT IN ('credito', 'dinheiro') AND ${podeConta('c', pessoa)}))`;

/**
 * Para quem (ou de quem) o dinheiro da conta pode ter ido sem escolher a conta:
 * quem divide uma casa com quem é titular e com quem consulta, e tem como
 * confirmar (tem login ou alguém gerencia uma conta sua).
 */
export async function pessoasParaRepasse(db: Consulta, pessoaId: number, contaId: number): Promise<PessoaParaRepasse[]> {
  const { rows } = await db.query(
    `SELECT DISTINCT p.id, p.nome, cc.titular_id
       FROM cartoes_contas cc
       JOIN casa_pessoas titular ON titular.pessoa_id = cc.titular_id
       JOIN casas ca ON ca.id = titular.casa_id AND ca.ativo
       JOIN casa_pessoas eu ON eu.casa_id = ca.id AND eu.pessoa_id = $1
       JOIN casa_pessoas outra ON outra.casa_id = ca.id AND outra.pessoa_id NOT IN (cc.titular_id, $1)
       JOIN pessoas p ON p.id = outra.pessoa_id
      WHERE cc.id = $2 AND cc.tipo <> 'credito' AND ${podeConta('cc', '$1')}
        AND (p.supabase_user_id IS NOT NULL
             OR EXISTS (SELECT 1 FROM cartoes_contas c JOIN cartao_conta_gestores g ON g.cartao_conta_id = c.id WHERE c.titular_id = p.id))
      ORDER BY p.nome, p.id`,
    [pessoaId, contaId]
  );
  const pessoas: PessoaParaRepasse[] = [];
  for (const r of rows) pessoas.push({ id: r.id, nome: r.nome, casas_para_quitar: await casasParaQuitar(db, r.titular_id, r.id) });
  return pessoas;
}

/** Confere a casa de "quita o acerto" para quem é titular dos dois lados. */
export async function validarQuitacao(db: Consulta, umaId: number, outraId: number, casaId: number | null | undefined): Promise<number | null> {
  if (casaId === null || casaId === undefined) return null;
  if (umaId === outraId || !(await casasParaQuitar(db, umaId, outraId)).some((c) => c.id === casaId)) {
    throw new ErroTransferencia(400, 'Quitar o acerto só vale numa casa com custeio em que as duas pessoas participam.');
  }
  return casaId;
}

/** Cria no acerto o pagamento do repasse já confirmado, se ele foi marcado para quitar. */
export async function quitarAcerto(db: Consulta, pessoaId: number, transferenciaId: number): Promise<void> {
  await db.query(
    `WITH alvo AS (
       SELECT t.id, t.quita_casa_id, o.titular_id AS de, d.titular_id AS para, t.valor, t.data
         FROM transferencias t
         JOIN cartoes_contas o ON o.id = t.conta_origem_id
         JOIN cartoes_contas d ON d.id = t.conta_destino_id
        WHERE t.id = $1 AND t.quita_casa_id IS NOT NULL AND t.acerto_pagamento_id IS NULL AND t.desfeita_em IS NULL
     ), pago AS (
       INSERT INTO acerto_pagamentos (casa_id, de_pessoa_id, para_pessoa_id, valor, data, observacao, lancado_por_id)
       SELECT quita_casa_id, de, para, valor, data, 'Repasse', $2 FROM alvo
       RETURNING id
     )
     UPDATE transferencias t SET acerto_pagamento_id = pago.id FROM pago WHERE t.id = $1`,
    [transferenciaId, pessoaId]
  );
}

/** Repasse pela linha, escolhendo só a pessoa. Fica pendente. */
export async function criarRepasseParaPessoa(
  db: Consulta,
  pessoaId: number,
  movimentoId: number,
  { outraPessoaId, quitaCasaId }: { outraPessoaId: number; quitaCasaId?: number | null }
): Promise<number> {
  const { rows: linhas } = await db.query(
    `SELECT m.valor, m.data_lancamento::text AS data, m.cartao_conta_id, cc.tipo, cc.titular_id
       FROM movimentos_bancarios m JOIN cartoes_contas cc ON cc.id = m.cartao_conta_id WHERE m.id = $1`,
    [movimentoId]
  );
  const linha = linhas[0];
  if (linha.tipo === 'credito') throw new ErroTransferencia(400, 'Repasse só se liga a linha de conta, não de fatura.');
  if (!(await pessoasParaRepasse(db, pessoaId, linha.cartao_conta_id)).some((p) => p.id === outraPessoaId)) {
    throw new ErroTransferencia(400, 'Escolha alguém que divide uma casa com vocês e possa confirmar.');
  }
  const quita = await validarQuitacao(db, linha.titular_id, outraPessoaId, quitaCasaId);
  const saida = Number(linha.valor) < 0;
  const { rows } = await db.query(
    `INSERT INTO transferencias (conta_origem_id, conta_destino_id, pessoa_pendente_id, valor, data, criada_por_id, quita_casa_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [saida ? linha.cartao_conta_id : null, saida ? null : linha.cartao_conta_id, outraPessoaId,
     Math.abs(Number(linha.valor)), linha.data, pessoaId, quita]
  );
  await registrarEvento(db, rows[0].id, 'criada', pessoaId);
  return rows[0].id;
}

async function travarPendente(db: Consulta, pessoaId: number, transferenciaId: number) {
  const { rows } = await db.query(
    `SELECT t.pessoa_pendente_id, t.conta_origem_id, t.desfeita_em, ${respondePor('t.pessoa_pendente_id', '$1')} AS responde
       FROM transferencias t WHERE t.id = $2 FOR UPDATE`,
    [pessoaId, transferenciaId]
  );
  const t = rows[0];
  if (!t || (t.pessoa_pendente_id !== null && t.responde !== true)) throw new ErroTransferencia(404, 'Repasse não encontrado');
  if (t.desfeita_em) throw new ErroTransferencia(409, 'Esse repasse foi desfeito. Atualize a tela.');
  if (t.pessoa_pendente_id === null) throw new ErroTransferencia(409, 'Esse repasse já foi confirmado.');
  return t;
}

/** Confirmar é dizer em que conta foi. Precisa de transação. */
export async function confirmarRepasse(
  db: Consulta,
  pessoaId: number,
  transferenciaId: number,
  contaId: number,
  movimentoId: number | null = null
): Promise<void> {
  const t = await travarPendente(db, pessoaId, transferenciaId);
  const { rows } = await db.query(
    `SELECT 1 FROM cartoes_contas c WHERE c.id = $2 AND c.titular_id = $3 AND c.tipo NOT IN ('credito', 'dinheiro') AND c.ativo AND ${podeConta('c', '$1')}`,
    [pessoaId, contaId, t.pessoa_pendente_id]
  );
  if (rows.length === 0) throw new ErroTransferencia(400, 'Escolha uma conta dessa pessoa que você acompanha, que não seja cartão de crédito.');
  const coluna = t.conta_origem_id === null ? 'conta_origem_id' : 'conta_destino_id';
  await db.query(
    `UPDATE transferencias SET ${coluna} = $2, pessoa_pendente_id = NULL,
            contestada_em = NULL, contestada_por_id = NULL, contestacao = NULL
      WHERE id = $1`,
    [transferenciaId, contaId]
  );
  await registrarEvento(db, transferenciaId, 'confirmada', pessoaId, movimentoId);
  await quitarAcerto(db, pessoaId, transferenciaId);
}

/** "Não reconheço": continua pendente; quem registrou vê o aviso, e só desfazer reverte. */
export async function contestarRepasse(db: Consulta, pessoaId: number, transferenciaId: number, motivo: string | null): Promise<void> {
  await travarPendente(db, pessoaId, transferenciaId);
  await db.query(
    'UPDATE transferencias SET contestada_em = now(), contestada_por_id = $2, contestacao = $3 WHERE id = $1',
    [transferenciaId, pessoaId, motivo?.trim().slice(0, 300) || null]
  );
  await registrarEvento(db, transferenciaId, 'contestada', pessoaId);
}

/** Os pendentes: os que esperam resposta de quem consulta e os que registrou (ou que mexem nas contas dela). */
export async function listarRepasses(db: Consulta, pessoaId: number) {
  const { rows } = await db.query(
    `SELECT t.id, t.valor, t.data::text AS data, pend.nome AS pendente_nome, outro.nome AS outro_nome,
            pend.id AS pendente_id, outro.id AS outro_id,
            t.conta_origem_id IS NULL AS pendente_envia,
            criador.nome AS criada_por_nome, casa.nome AS quita_casa_nome,
            t.contestada_em IS NOT NULL AS contestado, t.contestacao,
            ${respondePor('t.pessoa_pendente_id', '$1')} AS posso_responder,
            (t.criada_por_id = $1 OR ${podeConta('c', '$1')}) AS registrei,
            (t.criada_por_id = $1 OR $1 IN (c.titular_id, t.pessoa_pendente_id)) AS posso_desfazer,
            (SELECT coalesce(json_agg(json_build_object('id', x.id, 'nome', x.nome) ORDER BY x.nome, x.id), '[]')
               FROM cartoes_contas x
              WHERE x.titular_id = t.pessoa_pendente_id AND x.tipo NOT IN ('credito', 'dinheiro') AND x.ativo AND ${podeConta('x', '$1')}) AS contas
       FROM transferencias t
       JOIN cartoes_contas c ON c.id = COALESCE(t.conta_origem_id, t.conta_destino_id)
       JOIN pessoas pend ON pend.id = t.pessoa_pendente_id
       JOIN pessoas outro ON outro.id = c.titular_id
       LEFT JOIN pessoas criador ON criador.id = t.criada_por_id
       LEFT JOIN casas casa ON casa.id = t.quita_casa_id
      WHERE t.desfeita_em IS NULL AND t.pessoa_pendente_id IS NOT NULL
      ORDER BY t.data, t.id`,
    [pessoaId]
  );
  const item = (r: any) => ({
    id: r.id as number,
    valor: Number(r.valor),
    data: r.data as string,
    de_id: (r.pendente_envia ? r.pendente_id : r.outro_id) as number,
    para_id: (r.pendente_envia ? r.outro_id : r.pendente_id) as number,
    de_nome: (r.pendente_envia ? r.pendente_nome : r.outro_nome) as string,
    para_nome: (r.pendente_envia ? r.outro_nome : r.pendente_nome) as string,
    esperando_nome: r.pendente_nome as string,
    /** Quem responde é quem enviou (o registro partiu de quem recebeu). */
    esperando_envia: r.pendente_envia as boolean,
    criada_por_nome: r.criada_por_nome as string | null,
    quita_casa_nome: r.quita_casa_nome as string | null,
    contestado: r.contestado as boolean,
    contestacao: r.contestacao as string | null,
    posso_desfazer: r.posso_desfazer === true,
  });
  return {
    para_responder: rows.filter((r) => r.posso_responder === true).map((r) => ({ ...item(r), contas: r.contas })),
    aguardando: rows.filter((r) => r.posso_responder !== true && r.registrei === true).map(item),
  };
}
