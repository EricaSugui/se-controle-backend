import { erroContaDeOutraMoeda } from '../services/moedaDaConta';
import { ErroIdempotencia, guardarResposta, lerChave, reservar, resumoDaRequisicao } from '../services/idempotencia';
import { Router } from 'express';
import pool from '../db';
import { autenticar } from '../middleware/auth';
import { dataParaCompetencia, ehCompetenciaValida, mesesEntre } from '../utils/competencia';
import { ehNumeroValido } from '../utils/numero';
import { erroMoedaIgualACasa } from '../services/moedaDaCasa';
import { lerMoedaOriginal } from '../utils/moedaOriginal';
import { erroSemAcessoAConta } from '../services/acessoLancamento';

const router = Router();
const orNull = (value: unknown) => (value === undefined ? null : value);

// Valida o vínculo receita → receita fixa e resolve a competencia_referencia
// efetiva (default: a competência da própria receita, quando presente).
async function validarVinculoReceitaFixa(
  receitaFixaId: unknown,
  competenciaReferencia: unknown,
  casaId: unknown,
  pessoaReceitaId: unknown,
  competenciaReceita: unknown
): Promise<{ erro: string } | { erro: null; receitaFixaId: number | null; competenciaReferencia: string | null; contaDestinoPadrao: number | null }> {
  if (receitaFixaId === undefined || receitaFixaId === null) {
    if (competenciaReferencia !== undefined && competenciaReferencia !== null) {
      return { erro: 'competencia_referencia exige receita_fixa_id' };
    }
    return { erro: null, receitaFixaId: null, competenciaReferencia: null, contaDestinoPadrao: null };
  }

  const { rows } = await pool.query(
    `SELECT id, casa_id, pessoa_id, periodicidade, conta_destino_id,
            vigente_desde::text AS vigente_desde, vigente_ate::text AS vigente_ate
     FROM receitas_fixas WHERE id = $1`,
    [receitaFixaId]
  );
  if (rows.length === 0) return { erro: 'Receita fixa não encontrada' };
  const receitaFixa = rows[0];

  if (receitaFixa.casa_id !== null) {
    if (receitaFixa.casa_id !== Number(casaId)) {
      return { erro: 'receita fixa não pertence ao escopo desta receita (casa diferente)' };
    }
  } else {
    if (pessoaReceitaId === undefined || pessoaReceitaId === null) {
      return { erro: 'para vincular a uma receita fixa pessoal, informe pessoa_id na receita' };
    }
    if (receitaFixa.pessoa_id !== Number(pessoaReceitaId)) {
      return { erro: 'receita fixa não pertence ao escopo desta receita (pessoa diferente)' };
    }
  }

  const referencia = competenciaReferencia ?? competenciaReceita;
  if (referencia === undefined || referencia === null) {
    return { erro: 'informe competencia_referencia (ou competencia na receita) para vincular à receita fixa' };
  }
  if (!ehCompetenciaValida(referencia)) {
    return { erro: `competencia_referencia inválida: ${referencia}` };
  }

  const competenciaInicio = dataParaCompetencia(receitaFixa.vigente_desde);
  const mesesDesdeInicio = mesesEntre(competenciaInicio, referencia);
  const foraDoFim = receitaFixa.vigente_ate !== null && mesesEntre(referencia, dataParaCompetencia(receitaFixa.vigente_ate)) < 0;
  if (mesesDesdeInicio < 0 || foraDoFim) {
    return { erro: 'competencia_referencia fora da vigência da receita fixa' };
  }

  if (receitaFixa.periodicidade === 'anual' && mesesDesdeInicio % 12 !== 0) {
    return { erro: 'para receita fixa anual, competencia_referencia deve usar o mês de início da vigência' };
  }

  return { erro: null, receitaFixaId: receitaFixa.id, competenciaReferencia: referencia, contaDestinoPadrao: receitaFixa.conta_destino_id };
}

// Conta em que a receita entra: campo OMITIDO (undefined) herda o default do
// contrato vinculado; null explícito = sem conta (não sobrescrever intenção).
async function resolverContaDestino(
  contaDestinoId: unknown,
  contaDestinoPadrao: number | null,
  casaId: unknown,
  pessoaId: number,
  contaAnterior: number | null = null
): Promise<{ erro: string } | { erro: null; contaDestinoId: number | null }> {
  const efetiva = contaDestinoId === undefined ? contaDestinoPadrao : (contaDestinoId as number | null);
  if (efetiva === null || efetiva === undefined) return { erro: null, contaDestinoId: null };
  const erroAcesso = await erroSemAcessoAConta(pool, pessoaId, efetiva, [contaDestinoPadrao, contaAnterior]);
  if (erroAcesso) return { erro: erroAcesso };

  const { rows } = await pool.query('SELECT tipo FROM cartoes_contas WHERE id = $1', [efetiva]);
  if (rows.length === 0) return { erro: 'conta_destino_id inválido' };
  if (rows[0].tipo === 'credito') return { erro: 'conta_destino_id deve ser uma conta (débito/aplicação), não um cartão de crédito' };
  const erroMoeda = await erroContaDeOutraMoeda(pool, efetiva, casaId);
  if (erroMoeda) return { erro: erroMoeda };
  return { erro: null, contaDestinoId: efetiva };
}

function validarValoresReceita(valor_liquido: unknown, valor_bruto: unknown, descontos: unknown): string | null {
  if (!ehNumeroValido(valor_liquido)) return 'valor_liquido deve ser um número';
  if (valor_bruto !== undefined && valor_bruto !== null && !ehNumeroValido(valor_bruto)) return 'valor_bruto deve ser um número';
  if (descontos !== undefined && descontos !== null && !ehNumeroValido(descontos)) return 'descontos deve ser um número';
  return null;
}

const FROM_BASE = `
  FROM receitas r
  LEFT JOIN pessoas p ON p.id = r.pessoa_id
  LEFT JOIN origens_receita o ON o.id = r.origem_id
`;

function podeEditarExpr(paramIndex: number): string {
  return `(r.lancado_por_id = $${paramIndex} OR EXISTS (
    SELECT 1 FROM casa_pessoas WHERE casa_id = r.casa_id AND pessoa_id = $${paramIndex} AND papel = 'admin'
  )) AS pode_editar`;
}

// Para a leitura da receita no app: quem lançou e a conta onde o dinheiro entrou.
const NOMES_EXPR = `
  (SELECT lp.nome FROM pessoas lp WHERE lp.id = r.lancado_por_id) AS lancado_por_nome,
  (SELECT cd.nome FROM cartoes_contas cd WHERE cd.id = r.conta_destino_id) AS conta_destino_nome
`;

router.get('/', autenticar, async (req, res, next) => {
  try {
    const { competencia, receita_fixa_id, de, ate } = req.query;
    // Visão de caixa da lista de receitas: o que entrou entre `de` e `ate`
    // (pela data do recebimento). Receitas sem data ficam de fora.
    for (const [nome, valor] of [['de', de], ['ate', ate]] as const) {
      if (valor !== undefined && (typeof valor !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(valor))) {
        return res.status(400).json({ erro: `${nome} deve estar no formato AAAA-MM-DD` });
      }
    }
    const pessoaId = (req as any).usuario.id;
    const params: unknown[] = [pessoaId];
    let query = `
      SELECT r.*, p.nome AS pessoa_nome, o.nome AS origem_nome, ${NOMES_EXPR}, ${podeEditarExpr(1)}
      FROM receitas r
      LEFT JOIN pessoas p ON p.id = r.pessoa_id
      LEFT JOIN origens_receita o ON o.id = r.origem_id
      WHERE r.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1)
    `;

    if (competencia !== undefined) {
      params.push(competencia);
      query += ` AND r.competencia = $${params.length}`;
    }

    if (receita_fixa_id !== undefined) {
      params.push(receita_fixa_id);
      query += ` AND r.receita_fixa_id = $${params.length}`;
    }

    if (de !== undefined) {
      params.push(de);
      query += ` AND r.data >= $${params.length}`;
    }

    if (ate !== undefined) {
      params.push(ate);
      query += ` AND r.data <= $${params.length}`;
    }

    query += ' ORDER BY r.data';
    const { rows } = await pool.query(query, params);
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

router.get('/:id', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const { rows } = await pool.query(
      `SELECT r.*, p.nome AS pessoa_nome, o.nome AS origem_nome, ${NOMES_EXPR}, ${podeEditarExpr(2)}
       ${FROM_BASE}
       WHERE r.id = $1
         AND r.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $2)`,
      [req.params.id, pessoaId]
    );
    if (rows.length === 0) return res.status(404).json({ erro: 'Receita não encontrada' });
    res.json(rows[0]);
  } catch (err) {
    next(err);
  }
});

router.post('/', autenticar, async (req, res, next) => {
  try {
    const { casa_id, pessoa_id, origem_id, observacao, valor_bruto, descontos, valor_liquido, data, competencia, receita_fixa_id, competencia_referencia, conta_destino_id } = req.body;
    const pessoaId = (req as any).usuario.id;
    const chaveIdempotencia = lerChave(req);

    if (!casa_id || valor_liquido === undefined) {
      return res.status(400).json({ erro: 'casa_id e valor_liquido são obrigatórios' });
    }

    const erroValores = validarValoresReceita(valor_liquido, valor_bruto, descontos);
    if (erroValores) return res.status(400).json({ erro: erroValores });

    // competencia é opcional, mas se vier precisa estar no formato canônico
    if (competencia !== undefined && competencia !== null && !ehCompetenciaValida(competencia)) {
      return res.status(400).json({ erro: `competencia inválida: ${competencia}` });
    }

    const vinculo = await validarVinculoReceitaFixa(receita_fixa_id, competencia_referencia, casa_id, pessoa_id, competencia);
    if (vinculo.erro !== null) return res.status(400).json({ erro: vinculo.erro });

    const contaDestino = await resolverContaDestino(conta_destino_id, vinculo.contaDestinoPadrao, casa_id, pessoaId);
    if (contaDestino.erro !== null) return res.status(400).json({ erro: contaDestino.erro });

    // outra moeda (P2b-2): o valor original corresponde ao valor_liquido
    const moeda = lerMoedaOriginal(req.body, 1);
    if (typeof moeda === 'object' && 'erro' in moeda) return res.status(400).json({ erro: moeda.erro });
    const erroMoedaDaCasa = await erroMoedaIgualACasa(pool, (req.body as any)?.casa_id, moeda);
    if (erroMoedaDaCasa) return res.status(400).json({ erro: erroMoedaDaCasa });
    const original = typeof moeda === 'object' ? moeda : null;

    const { rows: membroRows } = await pool.query(
      'SELECT 1 FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = $2',
      [casa_id, pessoaId]
    );
    if (membroRows.length === 0) return res.status(403).json({ erro: 'Você não é membro desta casa' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const reserva = await reservar(client, pessoaId, chaveIdempotencia, resumoDaRequisicao(req));
      if (reserva.tipo === 'repetida') {
        await client.query('ROLLBACK');
        return res.status(reserva.status).json(reserva.resposta);
      }

      // lancado_por_id é sempre o usuário autenticado, nunca o valor enviado pelo cliente
      const { rows } = await client.query(
        `INSERT INTO receitas
           (casa_id, pessoa_id, lancado_por_id, origem_id, observacao, valor_bruto, descontos, valor_liquido, data, competencia, receita_fixa_id, competencia_referencia, conta_destino_id,
            moeda_original, valor_original, conversao, conversao_fonte)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING *`,
        [casa_id, orNull(pessoa_id), pessoaId, orNull(origem_id), orNull(observacao), orNull(valor_bruto), orNull(descontos), valor_liquido, orNull(data), orNull(competencia), vinculo.receitaFixaId, vinculo.competenciaReferencia, contaDestino.contaDestinoId,
         original?.moeda_original ?? null, original?.valor_original ?? null, original?.conversao ?? null, original?.conversao_fonte ?? null]
      );
      await guardarResposta(client, pessoaId, reserva, 201, rows[0]);
      await client.query('COMMIT');
      res.status(201).json(rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    if (err instanceof ErroIdempotencia) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

// Confere se `pessoaId` registrou a receita ou é admin na casa dela.
async function autorizarGerenciamento(
  pessoaId: number,
  receitaId: string
): Promise<'ok' | 'nao_encontrado' | 'sem_permissao'> {
  const { rows } = await pool.query('SELECT casa_id, lancado_por_id FROM receitas WHERE id = $1', [receitaId]);
  if (rows.length === 0) return 'nao_encontrado';

  const { casa_id, lancado_por_id } = rows[0];
  if (lancado_por_id === pessoaId) return 'ok';

  const { rows: permRows } = await pool.query(
    `SELECT EXISTS (
       SELECT 1 FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = $2 AND papel = 'admin'
     ) AS pode`,
    [casa_id, pessoaId]
  );
  return permRows[0].pode ? 'ok' : 'sem_permissao';
}

router.put('/:id', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const autorizacao = await autorizarGerenciamento(pessoaId, req.params.id);
    if (autorizacao === 'nao_encontrado') return res.status(404).json({ erro: 'Receita não encontrada' });
    if (autorizacao === 'sem_permissao') return res.status(403).json({ erro: 'Você não tem permissão para editar esta receita' });

    const { casa_id, pessoa_id, origem_id, observacao, valor_bruto, descontos, valor_liquido, data, competencia, receita_fixa_id, competencia_referencia, conta_destino_id } = req.body;

    if (!casa_id || valor_liquido === undefined) {
      return res.status(400).json({ erro: 'casa_id e valor_liquido são obrigatórios' });
    }

    const erroValores = validarValoresReceita(valor_liquido, valor_bruto, descontos);
    if (erroValores) return res.status(400).json({ erro: erroValores });

    // competencia é opcional, mas se vier precisa estar no formato canônico
    if (competencia !== undefined && competencia !== null && !ehCompetenciaValida(competencia)) {
      return res.status(400).json({ erro: `competencia inválida: ${competencia}` });
    }

    const vinculo = await validarVinculoReceitaFixa(receita_fixa_id, competencia_referencia, casa_id, pessoa_id, competencia);
    if (vinculo.erro !== null) return res.status(400).json({ erro: vinculo.erro });

    const { rows: antes } = await pool.query('SELECT conta_destino_id FROM receitas WHERE id = $1', [req.params.id]);
    const contaDestino = await resolverContaDestino(conta_destino_id, vinculo.contaDestinoPadrao, casa_id, pessoaId, antes[0]?.conta_destino_id);
    if (contaDestino.erro !== null) return res.status(400).json({ erro: contaDestino.erro });

    // outra moeda: omitido mantém (PUT de app antigo); null limpa
    const moeda = lerMoedaOriginal(req.body, 1);
    if (typeof moeda === 'object' && 'erro' in moeda) return res.status(400).json({ erro: moeda.erro });
    const erroMoedaDaCasa = await erroMoedaIgualACasa(pool, (req.body as any)?.casa_id, moeda);
    if (erroMoedaDaCasa) return res.status(400).json({ erro: erroMoedaDaCasa });
    const original = typeof moeda === 'object' ? moeda : null;

    // lancado_por_id não é alterável — permanece com quem registrou originalmente
    const { rows } = await pool.query(
      `UPDATE receitas
       SET casa_id = $1, pessoa_id = $2, origem_id = $3, observacao = $4,
           valor_bruto = $5, descontos = $6, valor_liquido = $7, data = $8, competencia = $9,
           receita_fixa_id = $10, competencia_referencia = $11, conta_destino_id = $12,
           moeda_original = CASE WHEN $14 THEN moeda_original ELSE $15 END,
           valor_original = CASE WHEN $14 THEN valor_original ELSE $16 END,
           conversao = CASE WHEN $14 THEN conversao ELSE $17 END,
           conversao_fonte = CASE WHEN $14 THEN conversao_fonte ELSE $18 END
       WHERE id = $13 RETURNING *`,
      [casa_id, orNull(pessoa_id), orNull(origem_id), orNull(observacao), orNull(valor_bruto), orNull(descontos), valor_liquido, orNull(data), orNull(competencia), vinculo.receitaFixaId, vinculo.competenciaReferencia, contaDestino.contaDestinoId, req.params.id,
       moeda === 'manter', original?.moeda_original ?? null, original?.valor_original ?? null, original?.conversao ?? null, original?.conversao_fonte ?? null]
    );

    res.json(rows[0]);
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const autorizacao = await autorizarGerenciamento(pessoaId, req.params.id);
    if (autorizacao === 'nao_encontrado') return res.status(404).json({ erro: 'Receita não encontrada' });
    if (autorizacao === 'sem_permissao') return res.status(403).json({ erro: 'Você não tem permissão para excluir esta receita' });

    await pool.query('DELETE FROM receitas WHERE id = $1', [req.params.id]);
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

export default router;
