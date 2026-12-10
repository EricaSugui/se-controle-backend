// Manutenção parcial: durante uma migration em PROD, o back recusa as gravações e a
// leitura continua. Liga e desliga por SQL na tabela `manutencao` (migration 055).
// Plano: se-controle-workspace, docs/planos/manutencao-parcial.md.

import type { NextFunction, Request, Response } from 'express';
import pool from '../db';

const AVISO = 'O Tenência está em manutenção: dá para consultar, mas não para lançar ou alterar agora.';

/** O texto para quem tenta gravar: o aviso e a mensagem da tabela (por exemplo, "Voltamos às 21h") ou um "tente de novo". */
export function textoDaManutencao(mensagem: string | null): string {
  return `${AVISO} ${mensagem?.trim() || 'Tente de novo em alguns minutos.'}`;
}

export type EstadoDaManutencao = { ativa: boolean; mensagem: string | null; desde: string | null };

const DESLIGADA: EstadoDaManutencao = { ativa: false, mensagem: null, desde: null };
// cada pedido não precisa ir ao banco: ligar ou desligar vale em até 10 segundos
const VALIDADE_MS = 10_000;

let guardado: { estado: EstadoDaManutencao; ate: number } | null = null;

/** O estado atual. Se a tabela não puder ser lida, não trava: o banco fora do ar já impede a gravação. */
export async function estadoDaManutencao(agora = Date.now()): Promise<EstadoDaManutencao> {
  if (guardado && guardado.ate > agora) return guardado.estado;
  let estado = DESLIGADA;
  try {
    const { rows } = await pool.query('SELECT ativa, mensagem, desde FROM manutencao LIMIT 1');
    if (rows[0]?.ativa === true) {
      estado = { ativa: true, mensagem: rows[0].mensagem ?? null, desde: rows[0].desde ? new Date(rows[0].desde).toISOString() : null };
    }
  } catch (err) {
    console.error('[manutencao] não foi possível ler o estado; segue sem travar', err);
  }
  guardado = { estado, ate: agora + VALIDADE_MS };
  return estado;
}

/** Para os testes. */
export function esquecerEstadoDaManutencao() {
  guardado = null;
}

const GRAVACOES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Recusa as gravações durante a manutenção, com 503 e `codigo: 'manutencao'`. Saúde fica de fora. */
export async function bloquearGravacaoEmManutencao(req: Request, res: Response, next: NextFunction) {
  if (!GRAVACOES.has(req.method) || req.path.startsWith('/health')) return next();
  try {
    const estado = await estadoDaManutencao();
    if (!estado.ativa) return next();
    res.status(503).json({ erro: textoDaManutencao(estado.mensagem), codigo: 'manutencao' });
  } catch (err) {
    next(err);
  }
}

/** Gravações escondidas em leituras (juros em dia, espaço pessoal e carteira) esperam a manutenção acabar. */
export async function emManutencao(): Promise<boolean> {
  return (await estadoDaManutencao()).ativa;
}
