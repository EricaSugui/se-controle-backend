// Cotação sugerida para lançar em outra moeda (P2b, plano seção 4).

import { Router } from 'express';
import pool from '../db';
import { autenticar } from '../middleware/auth';
import { sugerirCotacao } from '../services/cotacao';
import { moedaDaCasa } from '../services/moedaDaCasa';
import { MOEDAS_ACEITAS } from '../utils/moedaOriginal';

const router = Router();

router.get('/sugerida', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const casaId = Number(req.query.casa_id);
    const moeda = String(req.query.moeda ?? '');
    const sentido = String(req.query.sentido ?? 'saida');

    if (!Number.isInteger(casaId)) return res.status(400).json({ erro: 'casa_id é obrigatório' });
    if (!(MOEDAS_ACEITAS as readonly string[]).includes(moeda)) {
      return res.status(400).json({ erro: `moeda deve ser uma de: ${MOEDAS_ACEITAS.join(', ')}` });
    }
    // saída: compra; entrada: receita (P2b-2)
    if (sentido !== 'saida' && sentido !== 'entrada') return res.status(400).json({ erro: "sentido deve ser 'saida' ou 'entrada'" });

    const { rows } = await pool.query('SELECT 1 FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = $2', [casaId, pessoaId]);
    if (rows.length === 0) return res.status(403).json({ erro: 'Você não é membro desta casa' });

    const casaMoeda = (await moedaDaCasa(pool, casaId)) ?? 'BRL';
    if (moeda === casaMoeda) return res.status(400).json({ erro: 'A moeda do lançamento é a mesma da casa' });
    res.json(await sugerirCotacao(pool, casaId, moeda, { sentido, casaMoeda }));
  } catch (err) {
    next(err);
  }
});

export default router;
