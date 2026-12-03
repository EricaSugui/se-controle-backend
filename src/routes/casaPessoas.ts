import { Router } from 'express';
import pool from '../db';
import { autenticar } from '../middleware/auth';
import { ERRO_CASA_PESSOAL, ehCasaPessoal } from '../services/casaPessoal';

const router = Router({ mergeParams: true });

async function participaCasa(pessoaId: number, casaId: string): Promise<boolean> {
  const { rows } = await pool.query(
    'SELECT 1 FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = $2',
    [casaId, pessoaId]
  );
  return rows.length > 0;
}

async function adminCasa(pessoaId: number, casaId: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = $2 AND papel = 'admin'`,
    [casaId, pessoaId]
  );
  return rows.length > 0;
}

router.get('/', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const casaId = (req.params as any).casaId;
    if (!(await participaCasa(pessoaId, casaId))) {
      return res.status(403).json({ erro: 'Você não participa desta casa' });
    }

    const { rows } = await pool.query(
      `SELECT cp.id, cp.pessoa_id, cp.papel, cp.created_at, p.nome, p.email, p.ativo,
              (p.supabase_user_id IS NULL) AS sem_login
       FROM casa_pessoas cp
       JOIN pessoas p ON p.id = cp.pessoa_id
       WHERE cp.casa_id = $1
       ORDER BY p.nome`,
      [casaId]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

router.post('/', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const casaId = (req.params as any).casaId;
    if (!(await adminCasa(pessoaId, casaId))) {
      return res.status(403).json({ erro: 'Apenas admins da casa podem adicionar pessoas' });
    }
    if (await ehCasaPessoal(pool, casaId)) return res.status(409).json({ erro: ERRO_CASA_PESSOAL });

    const { pessoa_id, papel } = req.body;
    if (!pessoa_id) return res.status(400).json({ erro: 'pessoa_id é obrigatório' });

    const papelValido = papel === 'admin' ? 'admin' : 'membro';

    const { rows } = await pool.query(
      `INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, $3) RETURNING *`,
      [casaId, pessoa_id, papelValido]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if ((err as any).code === '23505') return res.status(409).json({ erro: 'Pessoa já associada a esta casa' });
    next(err);
  }
});

// Pessoa que não usa o app (ex.: quem pede uma compra e paga depois): só o
// nome. Sem e-mail, nenhum login consegue assumir o cadastro.
router.post('/sem-login', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const casaId = (req.params as any).casaId;
    if (!(await adminCasa(pessoaId, casaId))) {
      return res.status(403).json({ erro: 'Apenas admins da casa podem adicionar pessoas' });
    }
    if (await ehCasaPessoal(pool, casaId)) return res.status(409).json({ erro: ERRO_CASA_PESSOAL });

    const nome = typeof req.body?.nome === 'string' ? req.body.nome.trim().replace(/\s+/g, ' ') : '';
    if (!nome || nome.length > 80) return res.status(400).json({ erro: 'Informe o nome (até 80 caracteres)' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: repetida } = await client.query(
        `SELECT 1 FROM casa_pessoas cp JOIN pessoas p ON p.id = cp.pessoa_id
          WHERE cp.casa_id = $1 AND lower(p.nome) = lower($2)`,
        [casaId, nome]
      );
      if (repetida.length > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({ erro: 'Já existe alguém com esse nome nesta casa' });
      }
      const { rows: pessoa } = await client.query('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id, nome', [nome]);
      await client.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'membro')`, [casaId, pessoa[0].id]);
      await client.query('COMMIT');
      res.status(201).json({ pessoa_id: pessoa[0].id, nome: pessoa[0].nome, papel: 'membro', sem_login: true });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

router.patch('/:pessoaId/papel', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const casaId = (req.params as any).casaId;
    if (!(await adminCasa(pessoaId, casaId))) {
      return res.status(403).json({ erro: 'Apenas admins da casa podem alterar papéis' });
    }
    if (await ehCasaPessoal(pool, casaId)) return res.status(409).json({ erro: ERRO_CASA_PESSOAL });

    const { papel } = req.body;
    if (papel !== 'admin' && papel !== 'membro') return res.status(400).json({ erro: "papel deve ser 'admin' ou 'membro'" });

    const { rows } = await pool.query(
      `UPDATE casa_pessoas SET papel = $1 WHERE casa_id = $2 AND pessoa_id = $3 RETURNING *`,
      [papel, casaId, req.params.pessoaId]
    );

    if (rows.length === 0) return res.status(404).json({ erro: 'Associação não encontrada' });
    res.json(rows[0]);
  } catch (err) {
    next(err);
  }
});

router.delete('/:pessoaId', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const casaId = (req.params as any).casaId;
    if (!(await adminCasa(pessoaId, casaId))) {
      return res.status(403).json({ erro: 'Apenas admins da casa podem remover pessoas' });
    }
    if (await ehCasaPessoal(pool, casaId)) return res.status(409).json({ erro: ERRO_CASA_PESSOAL });

    const { rows } = await pool.query(
      'DELETE FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = $2 RETURNING id',
      [casaId, req.params.pessoaId]
    );

    if (rows.length === 0) return res.status(404).json({ erro: 'Associação não encontrada' });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

export default router;
