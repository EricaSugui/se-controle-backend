import { Router } from 'express';
import pool from '../db';
import { autenticar } from '../middleware/auth';
import { definirPais, ehPais, ErroFiscal, PAISES } from '../services/fiscal/servico';
import { CAPACIDADE_ESPACO_POR_MOEDA, ehNomeDeEspacoPorMoeda, SQL_ESPACO_EXTRA } from '../services/espacoPorMoeda';
import { clienteSuporta, clienteSuportaMoedaPorCasa, definirMoeda, ehMoedaDaCasa, ErroMoeda, MOEDAS_DA_CASA } from '../services/moedaDaCasa';
import { ERRO_CASA_PESSOAL, NOME_CASA_PESSOAL, ehCasaPessoal } from '../services/casaPessoal';

const router = Router();

async function adminCasa(pessoaId: number, casaId: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = $2 AND papel = 'admin'`,
    [casaId, pessoaId]
  );
  return rows.length > 0;
}

router.get('/', autenticar, async (req, res, next) => {
  try {
    const { ativo } = req.query;
    // Só as casas de que a pessoa participa. Antes listava todas as casas do
    // sistema para qualquer usuário logado (nomes de outras famílias e, com
    // o espaço pessoal, as Casas Pessoais dos outros).
    const params: unknown[] = [(req as any).usuario.id];
    let query = 'SELECT * FROM casas WHERE id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1)';
    // P1: versão antiga do app não vê casa que não é em reais (mostraria R$ num valor em outra moeda)
    if (!clienteSuportaMoedaPorCasa(req)) query += " AND moeda = 'BRL'";
    // espaço pessoal extra ("Espaço dólar"): app que não o conhece mostraria um segundo "Pessoal"
    if (!clienteSuporta(req, CAPACIDADE_ESPACO_POR_MOEDA)) query += ` AND NOT ${SQL_ESPACO_EXTRA('casas')}`;

    if (ativo !== undefined) {
      params.push(ativo === 'true');
      query += ` AND ativo = $${params.length}`;
    }

    query += ' ORDER BY nome';
    const { rows } = await pool.query(query, params);
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

router.post('/', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const { nome, moeda, pais } = req.body;
    if (!nome) return res.status(400).json({ erro: 'nome é obrigatório' });
    if (moeda !== undefined && !ehMoedaDaCasa(moeda)) {
      return res.status(400).json({ erro: `moeda deve ser uma de: ${MOEDAS_DA_CASA.join(', ')}` });
    }
    if (pais !== undefined && !ehPais(pais)) {
      return res.status(400).json({ erro: `pais deve ser um de: ${PAISES.join(', ')}` });
    }
    // "Pessoal" é o nome do espaço pessoal; uma casa compartilhada com o
    // mesmo nome confundiria os seletores
    if (String(nome).trim().toLowerCase() === NOME_CASA_PESSOAL.toLowerCase() || ehNomeDeEspacoPorMoeda(String(nome))) {
      return res.status(409).json({ erro: 'Esse nome é reservado. Escolha outro nome para a casa.' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows: casaRows } = await client.query(
        'INSERT INTO casas (nome, moeda, pais) VALUES ($1, COALESCE($2, \'BRL\'), COALESCE($3, \'BR\')) RETURNING *',
        [nome, moeda ?? null, pais ?? null]
      );
      const casa = casaRows[0];

      await client.query(
        `INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin')`,
        [casa.id, pessoaId]
      );

      await client.query('COMMIT');
      res.status(201).json(casa);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    if ((err as any).code === '23505') return res.status(409).json({ erro: 'Já existe uma casa com esse nome' });
    next(err);
  }
});

router.put('/:id', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    if (!(await adminCasa(pessoaId, req.params.id))) {
      return res.status(403).json({ erro: 'Apenas admins da casa podem editá-la' });
    }
    // o espaço pessoal tem nome fixo e não tem rateio
    if (await ehCasaPessoal(pool, req.params.id)) return res.status(409).json({ erro: ERRO_CASA_PESSOAL });

    const { nome, acerto_eixo, usa_custeio } = req.body;
    if (!nome) return res.status(400).json({ erro: 'nome é obrigatório' });
    if (acerto_eixo !== undefined && acerto_eixo !== 'competencia' && acerto_eixo !== 'caixa') {
      return res.status(400).json({ erro: "acerto_eixo deve ser 'competencia' ou 'caixa'" });
    }
    if (usa_custeio !== undefined && typeof usa_custeio !== 'boolean') {
      return res.status(400).json({ erro: 'usa_custeio deve ser booleano' });
    }

    // acerto_eixo omitido preserva o valor atual (padrão do PUT /pessoas com email)
    const { rows } = await pool.query(
      `UPDATE casas SET nome = $1, acerto_eixo = COALESCE($2, acerto_eixo),
       usa_custeio = COALESCE($3, usa_custeio) WHERE id = $4 RETURNING *`,
      [nome, acerto_eixo ?? null, usa_custeio ?? null, req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ erro: 'Casa não encontrada' });
    res.json(rows[0]);
  } catch (err) {
    next(err);
  }
});

async function setAtivo(req: any, res: any, next: any, ativo: boolean) {
  try {
    const pessoaId = req.usuario.id;
    if (!(await adminCasa(pessoaId, req.params.id))) {
      return res.status(403).json({ erro: 'Apenas admins da casa podem ativá-la/desativá-la' });
    }
    // o espaço pessoal não é desativado
    if (!ativo && (await ehCasaPessoal(pool, req.params.id))) {
      return res.status(409).json({ erro: ERRO_CASA_PESSOAL });
    }

    const { rows } = await pool.query('UPDATE casas SET ativo = $1 WHERE id = $2 RETURNING *', [ativo, req.params.id]);
    if (rows.length === 0) return res.status(404).json({ erro: 'Casa não encontrada' });
    // Ao desativar, os convites pendentes da casa expiram: ninguém entra
    // numa casa desativada. Reativar não ressuscita convites.
    if (!ativo) {
      await pool.query(
        "UPDATE convites SET status = 'expirado' WHERE casa_id = $1 AND status = 'pendente'",
        [req.params.id]
      );
    }
    res.json(rows[0]);
  } catch (err) {
    next(err);
  }
}

// País fiscal da casa (separado da moeda). Só admin; vale também para o
// espaço pessoal, que não passa pelo PUT. Trocar de país desfaz as marcações
// de dedutível feitas com as naturezas do país antigo.
router.patch('/:id/pais', autenticar, async (req, res, next) => {
  try {
    const casaId = Number(req.params.id);
    if (!Number.isInteger(casaId)) return res.status(400).json({ erro: 'id inválido' });
    res.json(await definirPais(pool, (req as any).usuario.id, casaId, req.body?.pais));
  } catch (err) {
    if (err instanceof ErroFiscal) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

// Moeda da casa. Só admin; só antes do primeiro lançamento. Vale também para o
// espaço pessoal. Plano: docs/planos/p1-p2-moeda-por-casa.md.
router.patch('/:id/moeda', autenticar, async (req, res, next) => {
  try {
    const casaId = Number(req.params.id);
    if (!Number.isInteger(casaId)) return res.status(400).json({ erro: 'id inválido' });
    res.json(await definirMoeda(pool, (req as any).usuario.id, casaId, req.body?.moeda));
  } catch (err) {
    if (err instanceof ErroMoeda) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

router.patch('/:id/ativar', autenticar, (req, res, next) => setAtivo(req, res, next, true));
router.patch('/:id/desativar', autenticar, (req, res, next) => setAtivo(req, res, next, false));

export default router;
