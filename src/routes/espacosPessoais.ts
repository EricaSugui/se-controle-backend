// Espaços pessoais por moeda: o "Espaço dólar", "Espaço real" etc. de quem tem
// conta numa moeda em que ainda não tem casa. Plano: se-controle-workspace,
// docs/planos/espaco-por-moeda.md.

import { Router } from 'express';
import pool from '../db';
import { autenticar } from '../middleware/auth';
import { criarEspacoDaMoeda, ErroEspaco } from '../services/espacoPorMoeda';

const router = Router();

// Cria (ou devolve) o espaço pessoal da pessoa na moeda. Idempotente: o segundo
// pedido na mesma moeda devolve o mesmo espaço, com 200.
router.post('/', autenticar, async (req, res, next) => {
  try {
    const r = await criarEspacoDaMoeda(pool, (req as any).usuario.id, req.body?.moeda);
    res.status(r.criado ? 201 : 200).json(r);
  } catch (err) {
    if (err instanceof ErroEspaco) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

export default router;
