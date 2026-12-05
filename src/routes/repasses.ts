// Repasses esperando confirmação. O registro parte da linha do extrato
// (movimentosBancarios.ts); aqui a outra pessoa confirma ou contesta.

import { Router, type NextFunction, type Request, type Response } from 'express';
import pool from '../db';
import { autenticar } from '../middleware/auth';
import { confirmarRepasse, contestarRepasse, listarRepasses } from '../services/extrato/repasse';
import { desfazerTransferencia, ErroTransferencia } from '../services/extrato/transferencia';

const router = Router();

router.get('/', autenticar, async (req, res, next) => {
  try {
    res.json(await listarRepasses(pool, (req as any).usuario.id));
  } catch (err) {
    next(err);
  }
});

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };
type Acao = (db: Consulta, pessoaId: number, id: number, req: Request) => Promise<void>;

const agir = (acao: Acao) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ erro: 'id inválido' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await acao(client, (req as any).usuario.id, id, req);
      await client.query('COMMIT');
      res.status(204).send();
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    if (err instanceof ErroTransferencia) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
};

router.post('/:id/confirmacao', autenticar, agir(async (db, pessoaId, id, req) => {
  const contaId = req.body?.conta_id;
  if (!Number.isInteger(contaId)) throw new ErroTransferencia(400, 'Informe a conta (conta_id)');
  await confirmarRepasse(db, pessoaId, id, contaId);
}));

router.post('/:id/contestacao', autenticar, agir(async (db, pessoaId, id, req) => {
  const motivo = req.body?.motivo;
  if (motivo !== undefined && motivo !== null && typeof motivo !== 'string') throw new ErroTransferencia(400, 'motivo deve ser texto');
  await contestarRepasse(db, pessoaId, id, motivo ?? null);
}));

router.delete('/:id', autenticar, agir(async (db, pessoaId, id) => {
  await desfazerTransferencia(db, pessoaId, id);
}));

export default router;
