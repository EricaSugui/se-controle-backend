// Quitação antecipada de uma dívida (total ou parcial). Plano: docs/planos/emprestimos-e-parcelamento-de-fatura.md
// (workspace), entrega 3. A conta é de calculoDivida.calcularAntecipacao; aqui entram os dados, a gravação e o desfazer.

import { calcularAntecipacao, ErroDivida, type ResultadoAntecipacao } from './calculoDivida';
import { comprasEmAcerto, criarDespesaDeJuros } from './jurosDeDivida';
import { ehNumeroValido } from '../utils/numero';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

export class ErroAntecipacao extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}

export type EntradaDaAntecipacao = {
  data: string;
  valor_pago: number;
  novo?: { parcelas: number; valor_parcela: number };
};

/** Lê e confere o corpo: sem `parcelas` e `valor_parcela`, a quitação é total; com os dois, parcial. */
export function lerEntradaDaAntecipacao(corpo: any, hoje: string): EntradaDaAntecipacao {
  const { data, valor_pago, parcelas, valor_parcela } = corpo ?? {};
  if (typeof data !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new ErroAntecipacao(400, 'data deve ser YYYY-MM-DD');
  if (data > hoje) throw new ErroAntecipacao(400, 'A data da quitação não pode ser no futuro');
  if (!ehNumeroValido(valor_pago) || valor_pago <= 0) throw new ErroAntecipacao(400, 'valor_pago deve ser um número maior que zero');
  const temParcelas = parcelas !== undefined && parcelas !== null;
  const temValor = valor_parcela !== undefined && valor_parcela !== null;
  if (temParcelas !== temValor) throw new ErroAntecipacao(400, 'Na quitação parcial, informe parcelas e valor_parcela');
  if (temParcelas && (!ehNumeroValido(valor_parcela) || !Number.isInteger(parcelas))) {
    throw new ErroAntecipacao(400, 'parcelas deve ser inteiro e valor_parcela um número');
  }
  return { data, valor_pago, novo: temParcelas ? { parcelas, valor_parcela } : undefined };
}

async function lerDividaDoDono(db: Db, dividaId: number, pessoaId: number) {
  const { rows } = await db.query('SELECT * FROM dividas WHERE id = $1 AND pessoa_id = $2 FOR UPDATE', [dividaId, pessoaId]);
  if (rows.length === 0) throw new ErroAntecipacao(404, 'Dívida não encontrada');
  return rows[0];
}

/** As parcelas ainda não pagas (pela marca da pessoa ou pela data da quitação) e não encerradas. */
async function abertasDaDivida(db: Db, dividaId: number, data: string) {
  const { rows } = await db.query(
    `SELECT p.id, p.numero, to_char(p.vencimento, 'YYYY-MM-DD') AS vencimento, p.valor, p.principal
       FROM divida_parcelas p
      WHERE p.divida_id = $1 AND p.encerrada_por_id IS NULL AND NOT COALESCE(p.paga_manual, p.vencimento <= $2::date)
      ORDER BY p.vencimento, p.numero`,
    [dividaId, data]
  );
  return rows.map((r) => ({ id: r.id as number, numero: r.numero as number, vencimento: r.vencimento as string, valor: Number(r.valor), principal: Number(r.principal) }));
}

async function simular(db: Db, pessoaId: number, dividaId: number, e: EntradaDaAntecipacao) {
  const divida = await lerDividaDoDono(db, dividaId, pessoaId);
  const abertas = await abertasDaDivida(db, dividaId, e.data);
  let resultado: ResultadoAntecipacao;
  try {
    resultado = calcularAntecipacao({
      abertas,
      contrato: { principal: Number(divida.principal), parcelas: divida.parcelas, valor_parcela: Number(divida.valor_parcela) },
      valor_pago: e.valor_pago,
      novo: e.novo,
    });
  } catch (err) {
    if (err instanceof ErroDivida) throw new ErroAntecipacao(400, err.message);
    throw err;
  }
  return { divida, abertas, resultado };
}

/** O que a quitação faria, sem gravar. */
export async function preverAntecipacao(db: Db, pessoaId: number, dividaId: number, e: EntradaDaAntecipacao) {
  const { abertas, resultado } = await simular(db, pessoaId, dividaId, e);
  return { ...resultado, parcelas_encerradas: abertas.length };
}

/** Grava a quitação. Chamar dentro de uma transação. */
export async function registrarAntecipacao(db: Db, pessoaId: number, dividaId: number, e: EntradaDaAntecipacao): Promise<number> {
  const { divida, abertas, resultado: r } = await simular(db, pessoaId, dividaId, e);
  const { rows } = await db.query(
    `INSERT INTO divida_antecipacoes
       (divida_id, data, valor_pago, total, principal_antes, principal_depois, juros, economia, novas_parcelas, novo_valor_parcela)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [dividaId, e.data, e.valor_pago, r.total, r.principal_antes, r.principal_depois, r.juros, r.economia, e.novo?.parcelas ?? null, e.novo?.valor_parcela ?? null]
  );
  const id = rows[0].id as number;
  await db.query('UPDATE divida_parcelas SET encerrada_por_id = $1 WHERE id = ANY($2::int[])', [id, abertas.map((a) => a.id)]);

  if (r.novas.length > 0) {
    const { rows: m } = await db.query('SELECT COALESCE(max(numero), 0) AS ultimo FROM divida_parcelas WHERE divida_id = $1', [dividaId]);
    let numero = Number(m[0].ultimo);
    for (const p of r.novas) {
      numero += 1;
      await db.query(
        `INSERT INTO divida_parcelas (divida_id, numero, vencimento, valor, principal, juros, criada_por_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [dividaId, numero, p.vencimento, p.valor, p.principal, p.juros, id]
      );
    }
  }
  if (r.juros > 0) {
    const compraId = await criarDespesaDeJuros(db, pessoaId, {
      descricao: `Juros da quitação: ${divida.descricao}`,
      data: e.data,
      valor: r.juros,
      contaId: divida.cartao_conta_id,
      casaId: divida.casa_id,
    });
    await db.query('UPDATE divida_antecipacoes SET juros_compra_id = $1 WHERE id = $2', [compraId, id]);
  }
  return id;
}

/** Desfaz a quitação: as parcelas encerradas voltam, as novas saem e a despesa de juros dela é apagada. */
export async function desfazerAntecipacao(db: Db, pessoaId: number, dividaId: number, antecipacaoId: number): Promise<void> {
  await lerDividaDoDono(db, dividaId, pessoaId);
  const { rows } = await db.query('SELECT id, juros_compra_id FROM divida_antecipacoes WHERE id = $1 AND divida_id = $2 FOR UPDATE', [antecipacaoId, dividaId]);
  if (rows.length === 0) throw new ErroAntecipacao(404, 'Quitação não encontrada');
  const { rows: ligadas } = await db.query(
    `SELECT 1 FROM movimentos_bancarios mb
      WHERE mb.divida_antecipacao_id = $1
         OR mb.divida_parcela_id IN (SELECT id FROM divida_parcelas WHERE criada_por_id = $1)`,
    [antecipacaoId]
  );
  if (ligadas.length > 0) throw new ErroAntecipacao(409, 'Esta quitação está ligada a uma linha do extrato. Desfaça a ligação antes.');
  if (rows[0].juros_compra_id && (await comprasEmAcerto(db, [rows[0].juros_compra_id])).size > 0) {
    throw new ErroAntecipacao(409, 'O juro desta quitação já entrou num acerto confirmado da casa. Cancele a despesa no acerto antes.');
  }
  if (rows[0].juros_compra_id) await db.query('DELETE FROM compras WHERE id = $1', [rows[0].juros_compra_id]);
  // as parcelas novas saem junto (cascata); as encerradas voltam (a marca é solta pela chave estrangeira)
  await db.query('DELETE FROM divida_antecipacoes WHERE id = $1', [antecipacaoId]);
}
