// Painel de administradora. Só admin_sistema. Nada aqui consulta lançamentos,
// valores ou comprovantes de ninguém (routes/admin.test.ts confere).

import { Router } from 'express';
import pool from '../db';
import { adminSistema, autenticar } from '../middleware/auth';
import { leitorDoAmbiente } from '../services/comprovantes/leitura/azure';
import { lidosDaConfiguracao } from '../services/comprovantes/leitura/liberados';
import { liberar, listarLiberacoes, normalizarEmail, revogar, usosNoMes } from '../services/painel/liberacoes';

const router = Router();

router.use(autenticar, adminSistema);

router.get('/leitura-da-nota', async (_req, res, next) => {
  try {
    res.json({
      ambiente_le: leitorDoAmbiente() !== null,
      configuracao: lidosDaConfiguracao(),
      liberacoes: await listarLiberacoes(pool, 'leitura_nota'),
      leituras_no_mes: await usosNoMes(pool, 'leitura_nota'),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/leitura-da-nota/liberacoes', async (req, res, next) => {
  try {
    const email = normalizarEmail(req.body?.email);
    if (!email) return res.status(400).json({ erro: 'Informe um e-mail válido' });
    const criada = await liberar(pool, 'leitura_nota', email, (req as any).usuario.id);
    if (!criada) return res.status(409).json({ erro: 'Este e-mail já está liberado' });
    res.status(201).json(criada);
  } catch (err) {
    next(err);
  }
});

router.delete('/leitura-da-nota/liberacoes/:id', async (req, res, next) => {
  try {
    const id = /^\d+$/.test(req.params.id) ? Number(req.params.id) : null;
    if (id === null || !(await revogar(pool, 'leitura_nota', id, (req as any).usuario.id))) {
      return res.status(404).json({ erro: 'Liberação não encontrada' });
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

export default router;
