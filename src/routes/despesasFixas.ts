import { erroContaDeOutraMoeda, erroContaDoContrato } from '../services/moedaDaConta';
import { Router } from 'express';
import pool from '../db';
import { ErroIdempotencia, executarIdempotente, lerChave } from '../services/idempotencia';
import { autenticar } from '../middleware/auth';
import { ehCompetenciaValida } from '../utils/competencia';
import { hojeNoFuso } from '../utils/fuso';
import { erroMoedaIgualACasa } from '../services/moedaDaCasa';
import { lerMoedaOriginalContrato } from '../utils/moedaOriginal';
import { ehNumeroValido } from '../utils/numero';
import { calcularStatusDespesasFixas } from '../services/despesasFixasStatus';
import createExcecoesRouter from './excecoesFixasRouter';
import { erroSemAcessoAConta } from '../services/acessoLancamento';

const router = Router();
const orNull = (value: unknown) => (value === undefined ? null : value);

const TIPOS_VALOR = ['fixo', 'variavel_estimado'];
const PERIODICIDADES = ['mensal', 'anual'];

function validarPessoaOuCasa(pessoa_id: unknown, casa_id: unknown): string | null {
  const temPessoa = pessoa_id !== undefined && pessoa_id !== null;
  const temCasa = casa_id !== undefined && casa_id !== null;
  if (temPessoa === temCasa) return 'informe exatamente um entre pessoa_id e casa_id';
  return null;
}

function ehDataValida(valor: unknown): valor is string {
  return typeof valor === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(valor) && !isNaN(Date.parse(valor));
}

function validarCampos(body: any): string | null {
  const { descricao, tipo_valor, valor_referencia, periodicidade, dia_esperado, vigente_desde, vigente_ate } = body;

  if (!descricao) return 'descricao é obrigatória';
  if (!TIPOS_VALOR.includes(tipo_valor)) return `tipo_valor deve ser um de: ${TIPOS_VALOR.join(', ')}`;
  if (!ehNumeroValido(valor_referencia)) return 'valor_referencia deve ser um número';
  if (!PERIODICIDADES.includes(periodicidade)) return `periodicidade deve ser uma de: ${PERIODICIDADES.join(', ')}`;
  if (!Number.isInteger(dia_esperado) || dia_esperado < 1 || dia_esperado > 31) return 'dia_esperado deve ser um inteiro entre 1 e 31';
  if (!ehDataValida(vigente_desde)) return 'vigente_desde é obrigatória (formato AAAA-MM-DD)';
  if (vigente_ate !== undefined && vigente_ate !== null) {
    if (!ehDataValida(vigente_ate)) return 'vigente_ate deve estar no formato AAAA-MM-DD';
    if (vigente_ate < vigente_desde) return 'vigente_ate deve ser maior ou igual a vigente_desde';
  }
  return null;
}

async function categoriaExiste(categoriaId: unknown): Promise<boolean> {
  const { rows } = await pool.query('SELECT 1 FROM categorias WHERE id = $1', [categoriaId]);
  return rows.length > 0;
}

// meio de pagamento default do contrato (qualquer tipo: cartão de crédito,
// conta débito ou aplicação) — herdado pela compra vinculada quando omitido
async function cartaoContaExiste(cartaoContaId: unknown): Promise<boolean> {
  if (cartaoContaId === undefined || cartaoContaId === null) return true;
  const { rows } = await pool.query('SELECT 1 FROM cartoes_contas WHERE id = $1', [cartaoContaId]);
  return rows.length > 0;
}

async function autorizarLeitura(pessoaId: number, casaId: number | null, donoPessoaId: number | null): Promise<boolean> {
  if (donoPessoaId !== null) return donoPessoaId === pessoaId;
  const { rows } = await pool.query('SELECT 1 FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = $2', [casaId, pessoaId]);
  return rows.length > 0;
}

async function autorizarEscrita(pessoaId: number, casaId: number | null, donoPessoaId: number | null): Promise<boolean> {
  if (donoPessoaId !== null) return donoPessoaId === pessoaId;
  const { rows } = await pool.query(
    `SELECT 1 FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = $2 AND papel = 'admin'`,
    [casaId, pessoaId]
  );
  return rows.length > 0;
}

const SELECT_BASE = `
  SELECT df.*, cat.nome AS categoria_nome
  FROM despesas_fixas df
  JOIN categorias cat ON cat.id = df.categoria_id
`;

router.get('/', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const { casa_id, pessoa_id, vigente } = req.query;

    const params: unknown[] = [pessoaId];
    let query =
      SELECT_BASE +
      ` WHERE (df.pessoa_id = $1
           OR df.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1))`;

    if (casa_id !== undefined) {
      params.push(casa_id);
      query += ` AND df.casa_id = $${params.length}`;
    }
    if (pessoa_id !== undefined) {
      params.push(pessoa_id);
      query += ` AND df.pessoa_id = $${params.length}`;
    }
    if (vigente === 'true') {
      params.push(hojeNoFuso((req as any).usuario.fuso_horario));
      query += ` AND (df.vigente_ate IS NULL OR df.vigente_ate >= $${params.length})`;
    } else if (vigente === 'false') {
      params.push(hojeNoFuso((req as any).usuario.fuso_horario));
      query += ` AND df.vigente_ate < $${params.length}`;
    }

    query += ' ORDER BY df.descricao, df.id';
    const { rows } = await pool.query(query, params);
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// Precisa vir antes de GET /:id — senão o Express casa "status" como :id
router.get('/status', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const { competencia, folga_dias } = req.query;

    let folgaDias: number | undefined;
    if (folga_dias !== undefined) {
      folgaDias = Number(folga_dias);
      if (!Number.isInteger(folgaDias) || folgaDias < 0) {
        return res.status(400).json({ erro: 'folga_dias deve ser um inteiro maior ou igual a zero' });
      }
    }

    if (competencia !== undefined && !ehCompetenciaValida(competencia)) {
      return res.status(400).json({ erro: `competencia inválida: ${competencia}` });
    }

    const itens = await calcularStatusDespesasFixas(pessoaId, {
      competencia: competencia as string | undefined,
      folgaDias,
      fusoHorario: (req as any).usuario.fuso_horario,
    });
    res.json(itens);
  } catch (err) {
    next(err);
  }
});

router.get('/:id', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const { rows } = await pool.query(SELECT_BASE + ' WHERE df.id = $1', [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ erro: 'Despesa fixa não encontrada' });

    const despesa = rows[0];
    if (!(await autorizarLeitura(pessoaId, despesa.casa_id, despesa.pessoa_id))) {
      return res.status(404).json({ erro: 'Despesa fixa não encontrada' });
    }
    res.json(despesa);
  } catch (err) {
    next(err);
  }
});

router.post('/', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    lerChave(req);
    const {
      casa_id, pessoa_id, categoria_id, descricao, tipo_valor, valor_referencia,
      periodicidade, dia_esperado, vigente_desde, vigente_ate, despesa_fixa_anterior_id,
      cartao_conta_padrao_id,
    } = req.body;

    const erroXor = validarPessoaOuCasa(pessoa_id, casa_id);
    if (erroXor) return res.status(400).json({ erro: erroXor });

    const erroCampos = validarCampos(req.body);
    if (erroCampos) return res.status(400).json({ erro: erroCampos });

    if (!(await categoriaExiste(categoria_id))) {
      return res.status(400).json({ erro: 'categoria_id inválido' });
    }

    if (!(await cartaoContaExiste(cartao_conta_padrao_id))) {
      return res.status(400).json({ erro: 'cartao_conta_padrao_id inválido' });
    }
    {
      // nova versão de um contrato pode manter a conta do anterior
      const { rows: antes } = await pool.query('SELECT cartao_conta_padrao_id AS conta FROM despesas_fixas WHERE id = $1', [despesa_fixa_anterior_id ?? null]);
      const erroAcesso = await erroSemAcessoAConta(pool, pessoaId, cartao_conta_padrao_id, [antes[0]?.conta]);
      if (erroAcesso) return res.status(400).json({ erro: erroAcesso });
    }
    {
      const erroMoeda = await erroContaDeOutraMoeda(pool, cartao_conta_padrao_id, casa_id);
      if (erroMoeda) return res.status(400).json({ erro: erroMoeda });
    }

    // outra moeda (P2b): valor_referencia em reais vira estimativa
    const moeda = lerMoedaOriginalContrato(req.body);
    if (typeof moeda === 'object' && 'erro' in moeda) return res.status(400).json({ erro: moeda.erro });
    const erroMoedaDaCasa = await erroMoedaIgualACasa(pool, (req.body as any)?.casa_id, moeda);
    if (erroMoedaDaCasa) return res.status(400).json({ erro: erroMoedaDaCasa });
    const original = typeof moeda === 'object' ? moeda : null;

    if (!(await autorizarEscrita(pessoaId, casa_id ?? null, pessoa_id ?? null))) {
      return res.status(403).json({ erro: 'Você não tem permissão para criar despesa fixa neste escopo' });
    }

    if (despesa_fixa_anterior_id !== undefined && despesa_fixa_anterior_id !== null) {
      const { rows: anteriores } = await pool.query('SELECT * FROM despesas_fixas WHERE id = $1', [despesa_fixa_anterior_id]);
      if (anteriores.length === 0) return res.status(400).json({ erro: 'despesa_fixa_anterior_id inválido' });

      const anterior = anteriores[0];
      const mesmoEscopo =
        (anterior.casa_id !== null && anterior.casa_id === (casa_id ?? null)) ||
        (anterior.pessoa_id !== null && anterior.pessoa_id === (pessoa_id ?? null));
      if (!mesmoEscopo) return res.status(400).json({ erro: 'a despesa fixa anterior deve pertencer ao mesmo escopo (mesma casa ou mesma pessoa)' });
      if (anterior.vigente_ate === null) return res.status(400).json({ erro: 'encerre a despesa fixa anterior antes de criar a nova versão' });
    }

    // lancado_por_id é sempre o usuário autenticado — nunca vem do body
    const r = await executarIdempotente(pool as any, req, pessoaId, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO despesas_fixas
           (casa_id, pessoa_id, categoria_id, descricao, tipo_valor, valor_referencia,
            periodicidade, dia_esperado, vigente_desde, vigente_ate, despesa_fixa_anterior_id, lancado_por_id, cartao_conta_padrao_id,
            moeda_original, valor_original_referencia)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *`,
        [
          orNull(casa_id), orNull(pessoa_id), categoria_id, descricao, tipo_valor, valor_referencia,
          periodicidade, dia_esperado, vigente_desde, orNull(vigente_ate), orNull(despesa_fixa_anterior_id), pessoaId, orNull(cartao_conta_padrao_id),
          original?.moeda_original ?? null, original?.valor_original_referencia ?? null,
        ]
      );
      return { status: 201, corpo: rows[0] };
    });
    res.status(r.status).json(r.corpo);
  } catch (err) {
    if (err instanceof ErroIdempotencia) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

router.put('/:id', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const { rows: existentes } = await pool.query('SELECT * FROM despesas_fixas WHERE id = $1', [req.params.id]);
    if (existentes.length === 0) return res.status(404).json({ erro: 'Despesa fixa não encontrada' });

    const atual = existentes[0];
    if (!(await autorizarEscrita(pessoaId, atual.casa_id, atual.pessoa_id))) {
      return res.status(403).json({ erro: 'Você não tem permissão para editar esta despesa fixa' });
    }

    // casa_id/pessoa_id, despesa_fixa_anterior_id e lancado_por_id não são
    // alteráveis via PUT — escopo e sucessão são fixos desde a criação
    const { categoria_id, descricao, tipo_valor, valor_referencia, periodicidade, dia_esperado, vigente_desde, vigente_ate, cartao_conta_padrao_id } = req.body;

    const erroCampos = validarCampos(req.body);
    if (erroCampos) return res.status(400).json({ erro: erroCampos });

    if (!(await categoriaExiste(categoria_id))) {
      return res.status(400).json({ erro: 'categoria_id inválido' });
    }

    if (!(await cartaoContaExiste(cartao_conta_padrao_id))) {
      return res.status(400).json({ erro: 'cartao_conta_padrao_id inválido' });
    }
    {
      const erroAcesso = await erroSemAcessoAConta(pool, pessoaId, cartao_conta_padrao_id, [atual.cartao_conta_padrao_id]);
      if (erroAcesso) return res.status(400).json({ erro: erroAcesso });
    }
    {
      const erroMoeda = await erroContaDoContrato(pool, 'despesas_fixas', req.params.id, cartao_conta_padrao_id);
      if (erroMoeda) return res.status(400).json({ erro: erroMoeda });
    }

    // outra moeda: omitido mantém (PUT de app antigo); null limpa
    const moeda = lerMoedaOriginalContrato(req.body);
    if (typeof moeda === 'object' && 'erro' in moeda) return res.status(400).json({ erro: moeda.erro });
    const erroMoedaDaCasa = await erroMoedaIgualACasa(pool, (req.body as any)?.casa_id, moeda);
    if (erroMoedaDaCasa) return res.status(400).json({ erro: erroMoedaDaCasa });
    const original = typeof moeda === 'object' ? moeda : null;

    const { rows } = await pool.query(
      `UPDATE despesas_fixas
       SET categoria_id = $1, descricao = $2, tipo_valor = $3, valor_referencia = $4,
           periodicidade = $5, dia_esperado = $6, vigente_desde = $7, vigente_ate = $8,
           cartao_conta_padrao_id = $9,
           moeda_original = CASE WHEN $11 THEN moeda_original ELSE $12 END,
           valor_original_referencia = CASE WHEN $11 THEN valor_original_referencia ELSE $13 END
       WHERE id = $10 RETURNING *`,
      [categoria_id, descricao, tipo_valor, valor_referencia, periodicidade, dia_esperado, vigente_desde, orNull(vigente_ate), orNull(cartao_conta_padrao_id), req.params.id,
       moeda === 'manter', original?.moeda_original ?? null, original?.valor_original_referencia ?? null]
    );
    res.json(rows[0]);
  } catch (err) {
    next(err);
  }
});

router.use('/:id/excecoes', createExcecoesRouter({
  tabelaPai: 'despesas_fixas',
  tabelaExcecao: 'despesa_fixa_excecoes',
  fkPai: 'despesa_fixa_id',
  campoValorEsperadoPai: 'valor_referencia',
  nomePai: 'Despesa fixa',
}));

// Reajuste atômico (docs/backlog.md): encerra o contrato vigente em
// vigente_desde − 1 dia e cria o sucessor com despesa_fixa_anterior_id, na
// MESMA transação — elimina o risco do fluxo em 2 chamadas (encerrar +
// criar) deixar um contrato encerrado sem sucessor se a segunda falhar.
router.post('/:id/reajustar', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const { rows: existentes } = await pool.query(
      'SELECT *, vigente_desde::text AS vigente_desde_txt FROM despesas_fixas WHERE id = $1',
      [req.params.id]
    );
    if (existentes.length === 0) return res.status(404).json({ erro: 'Despesa fixa não encontrada' });

    const atual = existentes[0];
    if (!(await autorizarEscrita(pessoaId, atual.casa_id, atual.pessoa_id))) {
      return res.status(403).json({ erro: 'Você não tem permissão para reajustar esta despesa fixa' });
    }
    if (atual.vigente_ate !== null) {
      return res.status(400).json({ erro: 'despesa fixa já encerrada — reajuste só vale para contrato vigente' });
    }

    const { valor_referencia, vigente_desde, dia_esperado, valor_original_referencia } = req.body;
    if (!ehNumeroValido(valor_referencia)) {
      return res.status(400).json({ erro: 'valor_referencia deve ser um número' });
    }
    // contrato em outra moeda: o reajuste é na moeda original (USD 20 → 25);
    // variação de câmbio não é reajuste
    if (valor_original_referencia !== undefined && valor_original_referencia !== null) {
      if (!atual.moeda_original) return res.status(400).json({ erro: 'valor_original_referencia só vale para despesa fixa em outra moeda' });
      if (!ehNumeroValido(valor_original_referencia) || valor_original_referencia <= 0) {
        return res.status(400).json({ erro: 'valor_original_referencia deve ser um número maior que zero' });
      }
    }
    if (!ehDataValida(vigente_desde)) {
      return res.status(400).json({ erro: 'vigente_desde é obrigatória (formato AAAA-MM-DD)' });
    }
    if (vigente_desde <= atual.vigente_desde_txt) {
      return res.status(400).json({ erro: 'vigente_desde da nova versão deve ser posterior ao vigente_desde do contrato atual' });
    }
    if (dia_esperado !== undefined && dia_esperado !== null &&
        (!Number.isInteger(dia_esperado) || dia_esperado < 1 || dia_esperado > 31)) {
      return res.status(400).json({ erro: 'dia_esperado deve ser um inteiro entre 1 e 31' });
    }

    // o contrato antigo termina no dia anterior ao início do novo — sem
    // sobreposição e sem buraco na linha do tempo
    const fimAnterior = new Date(vigente_desde);
    fimAnterior.setUTCDate(fimAnterior.getUTCDate() - 1);
    const vigenteAteAnterior = fimAnterior.toISOString().slice(0, 10);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: encerradas } = await client.query(
        'UPDATE despesas_fixas SET vigente_ate = $1 WHERE id = $2 RETURNING *',
        [vigenteAteAnterior, req.params.id]
      );
      const { rows: novas } = await client.query(
        `INSERT INTO despesas_fixas
           (casa_id, pessoa_id, categoria_id, descricao, tipo_valor, valor_referencia,
            periodicidade, dia_esperado, vigente_desde, vigente_ate, despesa_fixa_anterior_id, lancado_por_id, cartao_conta_padrao_id,
            moeda_original, valor_original_referencia)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, $10, $11, $12, $13, $14) RETURNING *`,
        [
          atual.casa_id, atual.pessoa_id, atual.categoria_id, atual.descricao, atual.tipo_valor, valor_referencia,
          atual.periodicidade, dia_esperado ?? atual.dia_esperado, vigente_desde, atual.id, pessoaId, atual.cartao_conta_padrao_id,
          atual.moeda_original, atual.moeda_original ? (valor_original_referencia ?? atual.valor_original_referencia) : null,
        ]
      );
      await client.query('COMMIT');
      res.status(201).json({ anterior: encerradas[0], nova: novas[0] });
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

router.patch('/:id/encerrar', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const { rows: existentes } = await pool.query('SELECT * FROM despesas_fixas WHERE id = $1', [req.params.id]);
    if (existentes.length === 0) return res.status(404).json({ erro: 'Despesa fixa não encontrada' });

    const atual = existentes[0];
    if (!(await autorizarEscrita(pessoaId, atual.casa_id, atual.pessoa_id))) {
      return res.status(403).json({ erro: 'Você não tem permissão para encerrar esta despesa fixa' });
    }
    if (atual.vigente_ate !== null) return res.status(400).json({ erro: 'despesa fixa já encerrada' });

    const { vigente_ate } = req.body ?? {};
    if (vigente_ate !== undefined && vigente_ate !== null && !ehDataValida(vigente_ate)) {
      return res.status(400).json({ erro: 'vigente_ate deve estar no formato AAAA-MM-DD' });
    }

    // default: hoje no fuso de quem encerra (não o CURRENT_DATE do servidor)
    const vigenteAteEfetiva = orNull(vigente_ate) ?? hojeNoFuso((req as any).usuario.fuso_horario);
    const { rows } = await pool.query(
      'UPDATE despesas_fixas SET vigente_ate = $1 WHERE id = $2 RETURNING *',
      [vigenteAteEfetiva, req.params.id]
    );
    res.json(rows[0]);
  } catch (err) {
    if ((err as any).code === '23514') {
      return res.status(400).json({ erro: 'vigente_ate deve ser maior ou igual a vigente_desde' });
    }
    next(err);
  }
});

export default router;
