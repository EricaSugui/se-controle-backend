import { Router } from 'express';
import pool from '../db';
import { autenticar } from '../middleware/auth';

const router = Router({ mergeParams: true });

// Mudar quem paga muda o acerto: só quem lançou a compra ou administra a casa,
// e nunca depois que ela entrou num acerto confirmado (como no PUT da compra).
async function impedimento(pessoaId: number, compraId: string): Promise<{ status: number; erro: string } | null> {
  const { rows } = await pool.query(
    `SELECT c.casa_id,
            (c.lancado_por_id = $2 OR cp.papel = 'admin') AS pode,
            EXISTS (SELECT 1 FROM acerto_despesas a WHERE a.origem_id = c.id AND a.contada) AS em_acerto,
            (c.estorno_de_id IS NOT NULL OR c.estorno_a_identificar
             OR EXISTS (SELECT 1 FROM compras e WHERE e.estorno_de_id = c.id AND e.status = 'ativa')) AS com_estorno
       FROM compras c JOIN casa_pessoas cp ON cp.casa_id = c.casa_id AND cp.pessoa_id = $2
      WHERE c.id = $1`,
    [compraId, pessoaId]
  );
  if (rows.length === 0) return { status: 404, erro: 'Compra não encontrada' };
  if (!rows[0].pode) return { status: 403, erro: 'Você não tem permissão para mudar quem paga esta compra' };
  if (rows[0].em_acerto) return { status: 409, erro: 'Compra já incluída em acerto confirmado; cancele-a para gerar um estorno' };
  if (rows[0].com_estorno) return { status: 409, erro: 'Despesa com estorno: exclua o estorno antes de mudar quem paga' };
  return null;
}

async function compraVisivel(pessoaId: number, compraId: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM compras WHERE id = $1 AND casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $2)`,
    [compraId, pessoaId]
  );
  return rows.length > 0;
}

router.get('/', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const compraId = (req.params as any).compraId;

    if (!(await compraVisivel(pessoaId, compraId))) {
      return res.status(404).json({ erro: 'Compra não encontrada' });
    }

    const { rows } = await pool.query(
      `SELECT cp.id, cp.pessoa_id, cp.percentual, cp.created_at, p.nome
       FROM compra_pagadores cp
       JOIN pessoas p ON p.id = cp.pessoa_id
       WHERE cp.compra_id = $1
       ORDER BY p.nome`,
      [compraId]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

router.post('/', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const compraId = (req.params as any).compraId;
    const { pessoa_id, percentual } = req.body;

    if (!pessoa_id) return res.status(400).json({ erro: 'pessoa_id é obrigatório' });
    const barrado = await impedimento(pessoaId, compraId);
    if (barrado) return res.status(barrado.status).json({ erro: barrado.erro });

    const { rows: membro } = await pool.query(
      'SELECT 1 FROM casa_pessoas WHERE pessoa_id = $1 AND casa_id = (SELECT casa_id FROM compras WHERE id = $2)',
      [pessoa_id, compraId]
    );
    if (membro.length === 0) return res.status(400).json({ erro: 'Quem paga precisa ser membro desta casa' });

    const { rows } = await pool.query(
      `INSERT INTO compra_pagadores (compra_id, pessoa_id, percentual) VALUES ($1, $2, $3) RETURNING *`,
      [compraId, pessoa_id, percentual === undefined ? null : percentual]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if ((err as any).code === '23505') return res.status(409).json({ erro: 'Pessoa já registrada como pagadora desta compra' });
    if ((err as any).code === '23503') return res.status(404).json({ erro: 'Compra ou pessoa não encontrada' });
    next(err);
  }
});

router.patch('/:pessoaId', autenticar, async (req, res, next) => {
  try {
    const pessoaIdAutenticado = (req as any).usuario.id;
    const compraId = (req.params as any).compraId;
    const { percentual } = req.body;

    const barrado = await impedimento(pessoaIdAutenticado, compraId);
    if (barrado) return res.status(barrado.status).json({ erro: barrado.erro });

    const { rows } = await pool.query(
      `UPDATE compra_pagadores SET percentual = $1 WHERE compra_id = $2 AND pessoa_id = $3 RETURNING *`,
      [percentual === undefined ? null : percentual, compraId, req.params.pessoaId]
    );

    if (rows.length === 0) return res.status(404).json({ erro: 'Pagador não encontrado nesta compra' });
    res.json(rows[0]);
  } catch (err) {
    next(err);
  }
});

router.delete('/:pessoaId', autenticar, async (req, res, next) => {
  try {
    const pessoaIdAutenticado = (req as any).usuario.id;
    const compraId = (req.params as any).compraId;

    const barrado = await impedimento(pessoaIdAutenticado, compraId);
    if (barrado) return res.status(barrado.status).json({ erro: barrado.erro });

    const { rows } = await pool.query(
      `DELETE FROM compra_pagadores WHERE compra_id = $1 AND pessoa_id = $2 RETURNING id`,
      [compraId, req.params.pessoaId]
    );

    if (rows.length === 0) return res.status(404).json({ erro: 'Pagador não encontrado nesta compra' });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

export default router;
