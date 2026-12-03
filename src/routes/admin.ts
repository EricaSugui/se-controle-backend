// Painel de administradora. Só admin_sistema. Nada aqui consulta lançamentos,
// valores ou comprovantes de ninguém (routes/admin.test.ts confere).

import { Router, type NextFunction, type Request, type Response } from 'express';
import pool from '../db';
import { adminSistema, autenticar } from '../middleware/auth';
import { leitorDoAmbiente } from '../services/comprovantes/leitura/azure';
import { lidosDaConfiguracao } from '../services/comprovantes/leitura/liberados';
import {
  RECURSOS,
  adicionarMembro,
  criarGrupo,
  definirRecurso,
  ehRecurso,
  excluirGrupo,
  grupoExiste,
  listarGrupos,
  normalizarEmail,
  normalizarNome,
  removerMembro,
  usosNoMes,
} from '../services/painel/grupos';

const router = Router();

router.use(autenticar, adminSistema);

const lerId = (v: unknown) => (/^\d+$/.test(String(v)) ? Number(v) : null);
const adminId = (req: Request) => (req as any).usuario.id as number;
const naoHaGrupo = (res: Response) => res.status(404).json({ erro: 'Grupo não encontrado' });

const rota = (fazer: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    await fazer(req, res);
  } catch (err) {
    next(err);
  }
};

router.get('/grupos', rota(async (_req, res) => {
  res.json({
    recursos: RECURSOS,
    leitura: { ambiente_le: leitorDoAmbiente() !== null, configuracao: lidosDaConfiguracao(), leituras_no_mes: await usosNoMes(pool, 'leitura_nota') },
    grupos: await listarGrupos(pool),
  });
}));

router.post('/grupos', rota(async (req, res) => {
  const nome = normalizarNome(req.body?.nome);
  if (!nome) return res.status(400).json({ erro: 'Informe um nome de até 60 letras' });
  const grupo = await criarGrupo(pool, nome, adminId(req));
  if (!grupo) return res.status(409).json({ erro: 'Já existe um grupo com esse nome' });
  res.status(201).json(grupo);
}));

router.delete('/grupos/:id', rota(async (req, res) => {
  const id = lerId(req.params.id);
  if (id === null || !(await excluirGrupo(pool, id, adminId(req)))) return naoHaGrupo(res);
  res.status(204).end();
}));

router.post('/grupos/:id/membros', rota(async (req, res) => {
  const email = normalizarEmail(req.body?.email);
  if (!email) return res.status(400).json({ erro: 'Informe um e-mail válido' });
  const id = lerId(req.params.id);
  if (id === null || !(await grupoExiste(pool, id))) return naoHaGrupo(res);
  const membro = await adicionarMembro(pool, id, email, adminId(req));
  if (!membro) return res.status(409).json({ erro: 'Este e-mail já está no grupo' });
  res.status(201).json(membro);
}));

router.delete('/grupos/:id/membros/:membroId', rota(async (req, res) => {
  const id = lerId(req.params.id);
  const membroId = lerId(req.params.membroId);
  if (id === null || membroId === null || !(await removerMembro(pool, id, membroId, adminId(req)))) {
    return res.status(404).json({ erro: 'Pessoa não encontrada neste grupo' });
  }
  res.status(204).end();
}));

router.put('/grupos/:id/recursos/:recurso', rota(async (req, res) => {
  const { recurso } = req.params;
  if (!ehRecurso(recurso) || typeof req.body?.ligado !== 'boolean') return res.status(400).json({ erro: 'Informe um recurso conhecido e ligado: true ou false' });
  const id = lerId(req.params.id);
  if (id === null || !(await grupoExiste(pool, id))) return naoHaGrupo(res);
  await definirRecurso(pool, id, recurso, req.body.ligado, adminId(req));
  res.status(204).end();
}));

export default router;
