import { Router } from 'express';
import { getSupabaseUser } from '../config/supabase';
import pool from '../db';
import { autenticar } from '../middleware/auth';
import { garantirCasaPessoal } from '../services/casaPessoal';
import { garantirCarteira } from '../services/carteira';
import { definirPaisDeResidencia } from '../services/paisDeResidencia';
import { emManutencao } from '../services/manutencao';
import { aberturasDoAppInstalado, aparelhoDoCabecalho, registrarAbertura } from '../services/appInstalado';
import { ErroPaisDeResidencia } from '../services/moedaDoPais';

const router = Router();

router.get('/me', autenticar, async (req, res, next) => {
  try {
    // Rede de segurança: quem tem login e ainda não tem espaço pessoal ganha
    // o seu aqui (o app chama /auth/me ao abrir). Idempotente.
    // Durante a manutenção, espera: a leitura não grava.
    const usuario = (req as any).usuario;
    // aberto pelo app instalado na tela de início (iPhone ou iPad): anota o dia
    const aparelho = aparelhoDoCabecalho(req.get('X-App-Instalado'));
    if (!(await emManutencao())) {
      await garantirCasaPessoal(pool, usuario.id);
      // a carteira nasce depois que a pessoa diz onde mora (a moeda dela)
      await garantirCarteira(pool, usuario.id);
      if (aparelho) await registrarAbertura(pool, usuario.id, aparelho, usuario.fuso_horario);
    }
    // a web aberta pelo navegador usa para não sugerir a instalação a quem já tem o app
    res.json({ ...usuario, app_instalado: await aberturasDoAppInstalado(pool, usuario.id) });
  } catch (err) {
    next(err);
  }
});

// País onde a pessoa mora: decide a moeda do espaço pessoal. O app pergunta no
// primeiro acesso de quem ainda não respondeu (`pais_residencia` nulo em /auth/me).
router.put('/me/pais-residencia', autenticar, async (req, res, next) => {
  try {
    res.json(await definirPaisDeResidencia(pool, (req as any).usuario.id, req.body?.pais));
  } catch (err) {
    if (err instanceof ErroPaisDeResidencia) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

router.post('/vincular', async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ erro: 'Token não fornecido' });
    }

    const user = await getSupabaseUser(authHeader.slice(7));
    if (!user || !user.id) return res.status(401).json({ erro: 'Token inválido ou expirado' });

    const { pessoa_id } = req.body;
    if (!pessoa_id) return res.status(400).json({ erro: 'pessoa_id é obrigatório' });

    const { rows: existente } = await pool.query(
      'SELECT id FROM pessoas WHERE supabase_user_id = $1',
      [user.id]
    );

    if (existente.length > 0) return res.status(409).json({ erro: 'Este usuário já está vinculado a uma pessoa' });

    const { rows } = await pool.query(
      // só o cadastro com o e-mail do próprio login: sem isso, uma conta nova
      // assumiria qualquer pessoa sem login informando o número dela
      `UPDATE pessoas SET supabase_user_id = $1
        WHERE id = $2 AND supabase_user_id IS NULL AND lower(email) = lower($3) RETURNING *`,
      [user.id, pessoa_id, user.email ?? null]
    );

    if (rows.length === 0) return res.status(404).json({ erro: 'Pessoa não encontrada ou já vinculada a outro usuário' });

    // a pessoa passou a ter login: ganha o espaço pessoal
    await garantirCasaPessoal(pool, rows[0].id);
    res.json(rows[0]);
  } catch (err) {
    next(err);
  }
});

export default router;
