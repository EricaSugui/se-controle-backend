// O juro de cada parcela de uma dívida vira despesa pessoal ("Juros e encargos") no vencimento, sozinho.
// Não há rotina agendada: a despesa é lançada no primeiro acesso depois do vencimento (middleware `jurosEmDia`,
// montado nas rotas de dívidas, lançamentos, dashboard e relatórios). Desmarcar a parcela desfaz. O principal nunca
// vira despesa. Plano: docs/planos/emprestimos-e-parcelamento-de-fatura.md (workspace).

import type { NextFunction, Request, Response } from 'express';
import pool from '../db';
import { dataParaCompetencia } from '../utils/competencia';
import { hojeNoFuso } from '../utils/fuso';
import { garantirCasaPessoal } from './casaPessoal';
import { emManutencao } from './manutencao';
import { criarParcelas } from './gravarCompra';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export const CATEGORIA_JUROS = 'Juros e encargos';

const PAGA = `COALESCE(p.paga_manual, p.vencimento <= $2::date)`;

/** Quais destas despesas já entraram num acerto confirmado. */
export async function comprasEmAcerto(db: Db, ids: number[]): Promise<Set<number>> {
  if (ids.length === 0) return new Set();
  const { rows } = await db.query('SELECT DISTINCT origem_id FROM acerto_despesas WHERE origem_id = ANY($1::int[]) AND contada', [ids]);
  return new Set(rows.map((x) => x.origem_id as number));
}

/** Lança a despesa de juros (espaço pessoal, categoria Juros e encargos). Devolve o id da despesa, ou null se não há categoria. */
export async function criarDespesaDeJuros(
  client: any,
  pessoaId: number,
  d: { descricao: string; data: string; valor: number; contaId: number | null; casaId?: number | null }
): Promise<number | null> {
  const db = client as Db;
  const { rows: cat } = await db.query('SELECT id FROM categorias WHERE nome = $1', [CATEGORIA_JUROS]);
  if (cat.length === 0) return null;
  // sem casa escolhida na dívida, o juro é pessoal
  const casaId = d.casaId ?? (await garantirCasaPessoal(db, pessoaId));
  const { rows } = await db.query(
    `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, descricao, cartao_conta_id, data, competencia, total_parcelas)
     VALUES ($1, $2, $2, $3, $4, $5, $6, $7, 1) RETURNING id`,
    [casaId, pessoaId, cat[0].id, d.descricao.slice(0, 255), d.contaId, d.data, dataParaCompetencia(d.data)]
  );
  await criarParcelas(client, rows[0].id, d.data, d.contaId, 1, d.valor);
  return rows[0].id;
}

/** Lança os juros das parcelas pagas que ainda não têm despesa e desfaz os das que deixaram de ser pagas. */
export async function sincronizarJuros(client: any, pessoaId: number, hoje: string): Promise<void> {
  const db = client as Db;
  const { rows: faltam } = await db.query(
    `SELECT p.id, p.numero, to_char(p.vencimento, 'YYYY-MM-DD') AS vencimento, p.juros, d.descricao, d.cartao_conta_id, d.casa_id
       FROM divida_parcelas p JOIN dividas d ON d.id = p.divida_id
      WHERE d.pessoa_id = $1 AND p.juros > 0 AND p.juros_compra_id IS NULL AND p.encerrada_por_id IS NULL AND ${PAGA}
      ORDER BY p.divida_id, p.numero`,
    [pessoaId, hoje]
  );
  const { rows: sobram } = await db.query(
    `SELECT p.id, p.juros_compra_id FROM divida_parcelas p JOIN dividas d ON d.id = p.divida_id
      WHERE d.pessoa_id = $1 AND p.juros_compra_id IS NOT NULL AND NOT (${PAGA})`,
    [pessoaId, hoje]
  );
  if (faltam.length === 0 && sobram.length === 0) return;

  // juros já incluído num acerto confirmado não se apaga por baixo dele: a despesa fica como está
  const emAcerto = await comprasEmAcerto(db, sobram.map((x) => x.juros_compra_id));
  for (const s of sobram) {
    if (emAcerto.has(s.juros_compra_id)) continue;
    await db.query('UPDATE divida_parcelas SET juros_compra_id = NULL WHERE id = $1', [s.id]);
    await db.query('DELETE FROM compras WHERE id = $1', [s.juros_compra_id]);
  }
  if (faltam.length === 0) return;

  for (const f of faltam) {
    const compraId = await criarDespesaDeJuros(client, pessoaId, {
      descricao: `Juros: ${f.descricao} (${f.numero}ª parcela)`,
      data: f.vencimento,
      valor: Number(f.juros),
      contaId: f.cartao_conta_id,
      casaId: f.casa_id,
    });
    if (compraId === null) return; // migration 045 ainda não rodou: nada a lançar
    await db.query('UPDATE divida_parcelas SET juros_compra_id = $1 WHERE id = $2', [compraId, f.id]);
  }
}

/** Faz a sincronização numa transação própria. Falha aqui não pode derrubar a leitura. */
export async function sincronizarJurosAgora(pessoaId: number, fuso?: string | null): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await sincronizarJuros(client, pessoaId, hojeNoFuso(fuso));
    await client.query('COMMIT');
  } catch {
    await client.query('ROLLBACK').catch(() => {});
  } finally {
    client.release();
  }
}

/** Middleware: antes de ler lançamentos, dashboard ou relatórios, põe os juros vencidos em dia. */
export function jurosEmDia(req: Request, _res: Response, next: NextFunction) {
  const usuario = (req as any).usuario;
  if (req.method !== 'GET' || !usuario) return next();
  // durante a manutenção, os juros esperam: a leitura não grava
  emManutencao()
    .then((parada) => (parada ? undefined : sincronizarJurosAgora(usuario.id, usuario.fuso_horario)))
    .catch(() => undefined)
    .finally(() => next());
}
