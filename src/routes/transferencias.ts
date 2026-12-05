// Transferência entre contas: o histórico. Criar, ligar e desfazer passam pela
// linha do extrato (movimentosBancarios.ts).

import { Router } from 'express';
import pool from '../db';
import { autenticar } from '../middleware/auth';
import { ErroTransferencia, historicoDaTransferencia } from '../services/extrato/transferencia';

const router = Router();

router.get('/:id/historico', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ erro: 'id inválido' });
    res.json(await historicoDaTransferencia(pool, pessoaId, id));
  } catch (err) {
    if (err instanceof ErroTransferencia) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

export default router;
