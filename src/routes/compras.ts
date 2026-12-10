import { erroContaDeOutraMoeda } from '../services/moedaDaConta';
import { Router, type NextFunction, type Response } from 'express';
import { PoolClient } from 'pg';
import pool from '../db';
import { autenticar } from '../middleware/auth';
import {
  adicionarMesesCompetencia, adicionarMesesData, dataParaCompetencia, ehCompetenciaValida, mesesEntre,
} from '../utils/competencia';
import { calcularDatasFatura, calcularMesReferenciaFatura } from '../utils/fatura';
import { ehNumeroValido } from '../utils/numero';
import { erroMoedaIgualACasa } from '../services/moedaDaCasa';
import { lerMoedaOriginal } from '../utils/moedaOriginal';
import { cancelarCompra } from '../services/relatorioAcerto';
import {
  cancelarParcelas, desfazerCancelamentoDeParcelas, ErroEstorno, ESTORNADO_EXPR, estornosDaCompra, identificarEstorno,
  PARCELAS_CANCELADAS_EXPR, registrarEstorno, temEstornoAtivo,
} from '../services/estorno';
import { comprasParaIdentificar, ErroDecisao } from '../services/extrato/revisao';
import { descartarPagadoresDeFora, erroNosPagadores, gravarPagadores, lerPagadores, pagadoresDaCompra } from '../services/rateioDaCompra';
import { erroSemAcessoAConta } from '../services/acessoLancamento';
import { contaDaDespesa, ErroCarteira } from '../services/carteira';
import { criarParcelas, ErroValidacaoCompra, validarFormaPagamento, validarVinculoDespesaFixa } from '../services/gravarCompra';
import { cancelarGrupo, criarGrupo, editarGrupo, ErroGrupo, lerGrupo } from '../services/compraEmGrupo';
import { juntarCompras, previaDeJuntar } from '../services/juntarCompras';
import { decidir as decidirFiscal, ErroFiscal } from '../services/fiscal/servico';
import { ErroSubstituicao, substituirCompra } from '../services/substituirCompra';
import { ErroIdempotencia, executarIdempotente, guardarResposta, lerChave, reservar, resumoDaRequisicao } from '../services/idempotencia';

const router = Router();

function orNull<T>(value: T | undefined): T | null {
  return value === undefined ? null : value;
}

// null/omitido = segue o padrão da casa (casas.acerto_eixo); valor explícito
// sobrepõe o eixo do acerto só para esta compra (docs/acerto-contas.md)
function ehAcertoEixoValido(valor: unknown): boolean {
  return valor === undefined || valor === null || valor === 'competencia' || valor === 'caixa';
}

function podeEditarExpr(paramIndex: number): string {
  return `(c.lancado_por_id = $${paramIndex} OR EXISTS (
    SELECT 1 FROM casa_pessoas WHERE casa_id = c.casa_id AND pessoa_id = $${paramIndex} AND papel = 'admin'
  )) AS pode_editar`;
}

// "parte 1 de 2": só conta as partes ativas; com uma só ativa o front não mostra a marca
const GRUPO_EXPR = `
  (SELECT count(*)::int FROM compras g WHERE g.grupo_id = c.grupo_id AND g.status = 'ativa') AS grupo_partes,
  (SELECT count(*)::int FROM compras g WHERE g.grupo_id = c.grupo_id AND g.status = 'ativa' AND g.id <= c.id) AS grupo_posicao
`;

const FROM_BASE = `
  FROM compras c
  LEFT JOIN pessoas p ON p.id = c.pessoa_id
  LEFT JOIN categorias cat ON cat.id = c.categoria_id
  LEFT JOIN cartoes_contas cc ON cc.id = c.cartao_conta_id
`;

// A tabela compras não armazena valor_parcela (vive nas parcelas, todas com o
// mesmo valor) — o contrato expõe o campo em Compra, então derivamos aqui.
const VALOR_PARCELA_EXPR = `
  (SELECT p2.valor FROM parcelas p2 WHERE p2.compra_id = c.id ORDER BY p2.numero_parcela LIMIT 1) AS valor_parcela
`;

// Total real da compra: com parcelas de valores diferentes (conjunto, centavos) valor_parcela x parcelas erra
const VALOR_TOTAL_EXPR = `
  (SELECT sum(p3.valor) FROM parcelas p3 WHERE p3.compra_id = c.id) AS valor_total
`;

// Se a compra já entrou num acerto confirmado e quando: o app troca o Editar
// por "Corrigir valor" (à vista) e avisa na exclusão que ela vira estorno.
const ACERTO_EXPR = `
  EXISTS (SELECT 1 FROM acerto_despesas ad WHERE ad.origem_id = c.id AND ad.contada) AS em_acerto,
  (SELECT max(a.confirmado_em) FROM acerto_despesas ad JOIN acertos a ON a.id = ad.acerto_id
    WHERE ad.origem_id = c.id AND ad.contada) AS acerto_em
`;

const LANCADO_POR_EXPR = `
  (SELECT lp.nome FROM pessoas lp WHERE lp.id = c.lancado_por_id) AS lancado_por_nome
`;

router.get('/', autenticar, async (req, res, next) => {
  try {
    const { competencia, de, ate, despesa_fixa_id } = req.query;
    const pessoaId = (req as any).usuario.id;
    const params: unknown[] = [pessoaId];
    let query = `
      SELECT c.*, p.nome AS pessoa_nome, cat.nome AS categoria_nome, CASE WHEN cc.tipo = 'dinheiro' AND cc.titular_id <> $1 THEN 'Carteira de ' || (SELECT dono.nome FROM pessoas dono WHERE dono.id = cc.titular_id) ELSE cc.nome END AS cartao_conta_nome,
             ${VALOR_PARCELA_EXPR}, ${VALOR_TOTAL_EXPR}, ${ESTORNADO_EXPR} AS estornado, ${PARCELAS_CANCELADAS_EXPR} AS parcelas_canceladas,
             ${GRUPO_EXPR}, ${ACERTO_EXPR}, ${LANCADO_POR_EXPR}, ${podeEditarExpr(1)}
      ${FROM_BASE}
      WHERE c.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1)
        AND c.status = 'ativa'
    `;

    if (despesa_fixa_id !== undefined) {
      params.push(despesa_fixa_id);
      query += ` AND c.despesa_fixa_id = $${params.length}`;
    }

    if (competencia !== undefined) {
      params.push(competencia);
      query += ` AND c.competencia = $${params.length}`;
    }

    if (de !== undefined) {
      params.push(de);
      query += ` AND c.id IN (SELECT compra_id FROM parcelas_com_caixa WHERE data_caixa >= $${params.length})`;
    }

    if (ate !== undefined) {
      params.push(ate);
      query += ` AND c.id IN (SELECT compra_id FROM parcelas_com_caixa WHERE data_caixa <= $${params.length})`;
    }

    query += ' ORDER BY c.data DESC';
    const { rows } = await pool.query(query, params);
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

const DATA_ISO = /^\d{4}-\d{2}-\d{2}$/;

// Visão de caixa da lista de despesas: as PARCELAS que saem do caixa entre
// `de` e `ate` (data_caixa = vencimento da fatura no cartão de crédito, ou a
// data própria da parcela), com os dados da compra de origem. A lista mostra
// cada parcela pela data da compra, como a fatura do cartão nos apps de banco.
// Registrada antes de '/:id', senão "caixa" seria lido como um id.
router.get('/caixa', autenticar, async (req, res, next) => {
  try {
    const { de, ate } = req.query;
    if (typeof de !== 'string' || typeof ate !== 'string' || !DATA_ISO.test(de) || !DATA_ISO.test(ate)) {
      return res.status(400).json({ erro: 'de e ate são obrigatórios, no formato AAAA-MM-DD' });
    }
    const pessoaId = (req as any).usuario.id;
    const { rows } = await pool.query(
      `SELECT pc.id AS parcela_id, pc.compra_id, pc.numero_parcela, c.total_parcelas,
              pc.valor, pc.data_caixa, pc.fatura_id,
              c.casa_id, c.pessoa_id, c.categoria_id, c.descricao, c.cartao_conta_id,
              c.data, c.competencia, c.despesa_fixa_id, c.competencia_referencia,
              c.moeda_original, c.valor_original, c.conversao,
              c.estorno_de_id, c.estorno_a_identificar, ${ESTORNADO_EXPR} AS estornado,
              ${PARCELAS_CANCELADAS_EXPR} AS parcelas_canceladas, c.grupo_id, ${GRUPO_EXPR}, ${VALOR_TOTAL_EXPR},
              p.nome AS pessoa_nome, cat.nome AS categoria_nome, CASE WHEN cc.tipo = 'dinheiro' AND cc.titular_id <> $1 THEN 'Carteira de ' || (SELECT dono.nome FROM pessoas dono WHERE dono.id = cc.titular_id) ELSE cc.nome END AS cartao_conta_nome,
              c.lancado_por_id, ${ACERTO_EXPR}, ${LANCADO_POR_EXPR}, ${podeEditarExpr(1)}
       FROM parcelas_com_caixa pc
       JOIN compras c ON c.id = pc.compra_id
       LEFT JOIN pessoas p ON p.id = c.pessoa_id
       LEFT JOIN categorias cat ON cat.id = c.categoria_id
       LEFT JOIN cartoes_contas cc ON cc.id = c.cartao_conta_id
       WHERE c.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1)
         AND pc.data_caixa BETWEEN $2 AND $3
       ORDER BY c.data DESC, pc.compra_id DESC, pc.numero_parcela`,
      [pessoaId, de, ate]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// Compra paga por mais de um meio. Registradas antes de '/:id'.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.post('/grupos', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    lerChave(req);
    const r = await executarIdempotente(pool as any, req, pessoaId, async (client) => ({
      status: 201,
      corpo: await criarGrupo(client, pessoaId, req.body),
    }));
    res.status(r.status).json(r.corpo);
  } catch (err) {
    if (err instanceof ErroIdempotencia || err instanceof ErroGrupo) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

router.get('/grupos/:grupoId', autenticar, async (req, res, next) => {
  try {
    if (!UUID.test(req.params.grupoId)) return res.status(400).json({ erro: 'grupoId inválido' });
    const grupo = await lerGrupo(pool, (req as any).usuario.id, req.params.grupoId);
    if (!grupo) return res.status(404).json({ erro: 'Compra não encontrada' });
    res.json(grupo);
  } catch (err) {
    next(err);
  }
});

// Juntar despesas já lançadas num conjunto (a principal manda; a prévia mostra o que muda nas outras).
router.get('/grupos/juntar/previa', autenticar, async (req, res, next) => {
  try {
    const ids = String(req.query.ids ?? '').split(',').filter(Boolean).map(Number);
    res.json(await previaDeJuntar(pool, (req as any).usuario.id, ids, Number(req.query.principal)));
  } catch (err) {
    if (err instanceof ErroGrupo) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

router.post('/grupos/juntar', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    lerChave(req);
    const { compra_ids, principal_id } = req.body ?? {};
    const r = await executarIdempotente(pool as any, req, pessoaId, async (client) => ({
      status: 200,
      corpo: await juntarCompras(client, pessoaId, compra_ids, Number(principal_id)),
    }));
    res.status(r.status).json(r.corpo);
  } catch (err) {
    if (err instanceof ErroIdempotencia || err instanceof ErroGrupo) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

router.put('/grupos/:grupoId', autenticar, async (req, res, next) => {
  if (!UUID.test(req.params.grupoId)) return res.status(400).json({ erro: 'grupoId inválido' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await editarGrupo(client, (req as any).usuario.id, req.params.grupoId, req.body);
    await client.query('COMMIT');
    res.json(r);
  } catch (err) {
    await client.query('ROLLBACK');
    if (err instanceof ErroGrupo) return res.status(err.status).json({ erro: err.message });
    next(err);
  } finally {
    client.release();
  }
});

// A decisão de dedutível vale para todas as partes do conjunto (a rota por despesa segue valendo para uma só).
router.put('/grupos/:grupoId/fiscal', autenticar, async (req, res, next) => {
  if (!UUID.test(req.params.grupoId)) return res.status(400).json({ erro: 'grupoId inválido' });
  const corpo = req.body ?? {};
  if (!('fiscal_status' in corpo)) return res.status(400).json({ erro: 'fiscal_status é obrigatório (use null para voltar a "sem revisão")' });
  const inteiroOuNulo = (v: unknown) => v === undefined || v === null || Number.isInteger(v);
  if (!inteiroOuNulo(corpo.natureza_fiscal_id) || !inteiroOuNulo(corpo.beneficiario_id)) {
    return res.status(400).json({ erro: 'natureza_fiscal_id e beneficiario_id devem ser números' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const pessoaId = (req as any).usuario.id;
    const grupo = await lerGrupo(client, pessoaId, req.params.grupoId);
    if (!grupo) {
      await client.query('ROLLBACK');
      return res.status(404).json({ erro: 'Compra não encontrada' });
    }
    const salvas = [];
    for (const parte of grupo.partes) {
      salvas.push(await decidirFiscal(client, pessoaId, parte.id, {
        fiscal_status: corpo.fiscal_status, natureza_fiscal_id: corpo.natureza_fiscal_id, beneficiario_id: corpo.beneficiario_id,
      }));
    }
    await client.query('COMMIT');
    res.json({ grupo_id: req.params.grupoId, partes: salvas });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err instanceof ErroFiscal) return res.status(err.status).json({ erro: err.message });
    next(err);
  } finally {
    client.release();
  }
});

router.delete('/grupos/:grupoId', autenticar, async (req, res, next) => {
  if (!UUID.test(req.params.grupoId)) return res.status(400).json({ erro: 'grupoId inválido' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await cancelarGrupo(client, (req as any).usuario.id, req.params.grupoId, req.body?.motivo);
    await client.query('COMMIT');
    res.status(204).send();
  } catch (err) {
    await client.query('ROLLBACK');
    if (err instanceof ErroGrupo) return res.status(err.status).json({ erro: err.message });
    next(err);
  } finally {
    client.release();
  }
});

router.get('/:id', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const { rows } = await pool.query(
      `SELECT c.*, p.nome AS pessoa_nome, cat.nome AS categoria_nome, CASE WHEN cc.tipo = 'dinheiro' AND cc.titular_id <> $2 THEN 'Carteira de ' || (SELECT dono.nome FROM pessoas dono WHERE dono.id = cc.titular_id) ELSE cc.nome END AS cartao_conta_nome,
              ${VALOR_PARCELA_EXPR}, ${VALOR_TOTAL_EXPR}, ${ESTORNADO_EXPR} AS estornado, ${PARCELAS_CANCELADAS_EXPR} AS parcelas_canceladas, ${GRUPO_EXPR},
              ${ACERTO_EXPR}, ${LANCADO_POR_EXPR}, ${podeEditarExpr(2)}
       ${FROM_BASE}
       WHERE c.id = $1
         AND c.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $2)`,
      [req.params.id, pessoaId]
    );
    if (rows.length === 0) return res.status(404).json({ erro: 'Compra não encontrada' });
    res.json({
      ...rows[0],
      pagadores: await pagadoresDaCompra(pool, rows[0].id),
      estornos: await estornosDaCompra(pool, rows[0].id, pessoaId),
      partes_do_grupo: rows[0].grupo_id ? (await lerGrupo(pool, pessoaId, rows[0].grupo_id))?.partes ?? null : null,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/parcelas', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const { rows } = await pool.query(
      `SELECT pcc.* FROM parcelas_com_caixa pcc
       WHERE pcc.compra_id = $1
         AND pcc.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $2)
       ORDER BY pcc.numero_parcela`,
      [req.params.id, pessoaId]
    );

    if (rows.length === 0) {
      const { rows: compraRows } = await pool.query(
        `SELECT 1 FROM compras WHERE id = $1 AND casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $2)`,
        [req.params.id, pessoaId]
      );
      if (compraRows.length === 0) return res.status(404).json({ erro: 'Compra não encontrada' });
    }

    res.json(rows);
  } catch (err) {
    next(err);
  }
});

router.post('/', autenticar, async (req, res, next) => {
  try {
    const {
      casa_id, pessoa_id, categoria_id, descricao, cartao_conta_id,
      forma_pagamento_id, data, competencia, total_parcelas, valor_parcela,
      despesa_fixa_id, competencia_referencia, acerto_eixo, dinheiro_de_pessoa_id,
    } = req.body;
    const pessoaId = (req as any).usuario.id;
    const chaveIdempotencia = lerChave(req);

    if (!casa_id || !pessoa_id || !categoria_id || !data || !competencia || valor_parcela === undefined) {
      return res.status(400).json({
        erro: 'casa_id, pessoa_id, categoria_id, data, competencia e valor_parcela são obrigatórios',
      });
    }

    if (!ehNumeroValido(valor_parcela)) {
      return res.status(400).json({ erro: 'valor_parcela deve ser um número' });
    }

    if (!ehCompetenciaValida(competencia)) {
      return res.status(400).json({ erro: `competencia inválida: ${competencia}` });
    }

    if (!ehAcertoEixoValido(acerto_eixo)) {
      return res.status(400).json({ erro: "acerto_eixo deve ser 'competencia', 'caixa' ou null" });
    }

    const totalParcelas = total_parcelas || 1;

    // outra moeda (P2b): o valor oficial é valor_parcela, na moeda da casa
    const moeda = lerMoedaOriginal(req.body, totalParcelas);
    if (typeof moeda === 'object' && 'erro' in moeda) return res.status(400).json({ erro: moeda.erro });
    const erroMoedaDaCasa = await erroMoedaIgualACasa(pool, (req.body as any)?.casa_id, moeda);
    if (erroMoedaDaCasa) return res.status(400).json({ erro: erroMoedaDaCasa });
    const original = typeof moeda === 'object' ? moeda : null;

    const { rows: membroRows } = await pool.query(
      'SELECT 1 FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = $2',
      [casa_id, pessoaId]
    );
    if (membroRows.length === 0) return res.status(403).json({ erro: 'Você não é membro desta casa' });

    const pagadores = lerPagadores(req.body);
    if (typeof pagadores === 'object' && 'erro' in pagadores) return res.status(400).json({ erro: pagadores.erro });
    if (pagadores !== 'manter') {
      const erroPagadores = await erroNosPagadores(pool, casa_id, pagadores);
      if (erroPagadores) return res.status(400).json({ erro: erroPagadores });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const reserva = await reservar(client, pessoaId, chaveIdempotencia, resumoDaRequisicao(req));
      if (reserva.tipo === 'repetida') {
        await client.query('ROLLBACK');
        return res.status(reserva.status).json(reserva.resposta);
      }

      const vinculo = await validarVinculoDespesaFixa(despesa_fixa_id, competencia_referencia, casa_id, pessoa_id, competencia);

      // cartão/conta OMITIDO (undefined) herda o padrão do contrato vinculado;
      // null explícito = sem cartão (dinheiro deliberado, não sobrescrever)
      const contaPedida = cartao_conta_id === undefined ? vinculo.cartaoContaPadrao : orNull(cartao_conta_id);

      const erroAcesso = await erroSemAcessoAConta(client, pessoaId, contaPedida, [vinculo.cartaoContaPadrao]);
      if (erroAcesso) throw new ErroValidacaoCompra(erroAcesso);
      const cartaoContaEfetivo = await contaDaDespesa(client, {
        casaId: Number(casa_id), formaPagamentoId: forma_pagamento_id, contaId: contaPedida as number | null,
        lancadorId: pessoaId, dinheiroDePessoaId: dinheiro_de_pessoa_id,
      });
      await validarFormaPagamento(forma_pagamento_id, cartaoContaEfetivo);
      const erroMoedaConta = await erroContaDeOutraMoeda(client, cartaoContaEfetivo, casa_id);
      if (erroMoedaConta) throw new ErroValidacaoCompra(erroMoedaConta);

      // lancado_por_id é sempre o usuário autenticado, nunca o valor enviado pelo cliente
      const { rows: compraRows } = await client.query(
        `INSERT INTO compras
           (casa_id, pessoa_id, lancado_por_id, categoria_id, descricao, cartao_conta_id, forma_pagamento_id, data, competencia, total_parcelas,
            despesa_fixa_id, competencia_referencia, acerto_eixo,
            moeda_original, valor_original, conversao, conversao_fonte)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING *`,
        [
          casa_id, pessoa_id, pessoaId, categoria_id, orNull(descricao),
          cartaoContaEfetivo, orNull(forma_pagamento_id), data, competencia, totalParcelas,
          vinculo.despesaFixaId, vinculo.competenciaReferencia, orNull(acerto_eixo),
          original?.moeda_original ?? null, original?.valor_original ?? null,
          original?.conversao ?? null, original?.conversao_fonte ?? null,
        ]
      );
      const compra = compraRows[0];

      const parcelas = await criarParcelas(client, compra.id, data, cartaoContaEfetivo, totalParcelas, valor_parcela);
      if (pagadores !== 'manter' && pagadores.length > 0) await gravarPagadores(client, compra.id, pagadores);

      const corpo = { ...compra, valor_parcela, parcelas };
      await guardarResposta(client, pessoaId, reserva, 201, corpo);
      await client.query('COMMIT');
      res.status(201).json(corpo);
    } catch (err) {
      await client.query('ROLLBACK');
      if (err instanceof ErroValidacaoCompra || err instanceof ErroCarteira) {
        return res.status(400).json({ erro: err.message });
      }
      if (err instanceof ErroIdempotencia) return res.status(err.status).json({ erro: err.message });
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    if (err instanceof ErroIdempotencia) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

// Confere se `pessoaId` registrou a compra ou é admin na casa dela.
async function autorizarGerenciamento(
  pessoaId: number,
  compraId: string
): Promise<'ok' | 'nao_encontrado' | 'sem_permissao'> {
  const { rows } = await pool.query('SELECT casa_id, lancado_por_id FROM compras WHERE id = $1', [compraId]);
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
    if (autorizacao === 'nao_encontrado') return res.status(404).json({ erro: 'Compra não encontrada' });
    if (autorizacao === 'sem_permissao') return res.status(403).json({ erro: 'Você não tem permissão para editar esta compra' });
    const { rows: acertoRows } = await pool.query(
      'SELECT 1 FROM acerto_despesas WHERE origem_id = $1 AND contada LIMIT 1',
      [req.params.id]
    );
    if (acertoRows.length > 0) {
      return res.status(409).json({ erro: 'Compra já incluída em acerto confirmado; cancele-a para gerar um estorno' });
    }

    const { rows: estornoRows } = await pool.query(
      'SELECT estorno_de_id, estorno_a_identificar, parcelas_canceladas_detalhe FROM compras WHERE id = $1',
      [req.params.id]
    );
    if (estornoRows[0]?.estorno_de_id || estornoRows[0]?.estorno_a_identificar) {
      return res.status(409).json({ erro: 'Um estorno não se edita: exclua e registre de novo' });
    }
    if (estornoRows[0]?.parcelas_canceladas_detalhe) {
      return res.status(409).json({ erro: 'A despesa tem parcelas canceladas: desfaça o cancelamento antes de editar' });
    }
    if (await temEstornoAtivo(pool, Number(req.params.id))) {
      return res.status(409).json({ erro: 'A despesa tem estorno: exclua o estorno antes de editar' });
    }

    const {
      casa_id, pessoa_id, categoria_id, descricao, cartao_conta_id,
      forma_pagamento_id, data, competencia, total_parcelas, valor_parcela,
      despesa_fixa_id, competencia_referencia, acerto_eixo, dinheiro_de_pessoa_id,
    } = req.body;

    if (!casa_id || !pessoa_id || !categoria_id || !data || !competencia || valor_parcela === undefined) {
      return res.status(400).json({
        erro: 'casa_id, pessoa_id, categoria_id, data, competencia e valor_parcela são obrigatórios',
      });
    }

    if (!ehNumeroValido(valor_parcela)) {
      return res.status(400).json({ erro: 'valor_parcela deve ser um número' });
    }

    if (!ehCompetenciaValida(competencia)) {
      return res.status(400).json({ erro: `competencia inválida: ${competencia}` });
    }

    if (!ehAcertoEixoValido(acerto_eixo)) {
      return res.status(400).json({ erro: "acerto_eixo deve ser 'competencia', 'caixa' ou null" });
    }

    const totalParcelas = total_parcelas || 1;

    // outra moeda: omitido mantém o que existe (o PUT de um app antigo não
    // apaga o valor original); null limpa
    const moeda = lerMoedaOriginal(req.body, totalParcelas);
    if (typeof moeda === 'object' && 'erro' in moeda) return res.status(400).json({ erro: moeda.erro });
    const erroMoedaDaCasa = await erroMoedaIgualACasa(pool, (req.body as any)?.casa_id, moeda);
    if (erroMoedaDaCasa) return res.status(400).json({ erro: erroMoedaDaCasa });
    if (moeda === 'manter' && totalParcelas !== 1) {
      const { rows: atual } = await pool.query('SELECT moeda_original FROM compras WHERE id = $1', [req.params.id]);
      if (atual[0]?.moeda_original) return res.status(400).json({ erro: 'Compra em outra moeda é só à vista, por enquanto' });
    }

    const pagadores = lerPagadores(req.body);
    if (typeof pagadores === 'object' && 'erro' in pagadores) return res.status(400).json({ erro: pagadores.erro });
    if (pagadores !== 'manter') {
      const erroPagadores = await erroNosPagadores(pool, casa_id, pagadores);
      if (erroPagadores) return res.status(400).json({ erro: erroPagadores });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const vinculo = await validarVinculoDespesaFixa(despesa_fixa_id, competencia_referencia, casa_id, pessoa_id, competencia);

      // cartão/conta OMITIDO (undefined) herda o padrão do contrato vinculado;
      // null explícito = sem cartão (dinheiro deliberado, não sobrescrever)
      const contaPedida = cartao_conta_id === undefined ? vinculo.cartaoContaPadrao : orNull(cartao_conta_id);

      const { rows: anterior } = await client.query('SELECT cartao_conta_id, forma_pagamento_id, lancado_por_id FROM compras WHERE id = $1', [req.params.id]);
      const erroAcesso = await erroSemAcessoAConta(client, pessoaId, contaPedida, [anterior[0]?.cartao_conta_id, vinculo.cartaoContaPadrao]);
      if (erroAcesso) throw new ErroValidacaoCompra(erroAcesso);
      const cartaoContaEfetivo = await contaDaDespesa(client, {
        casaId: Number(casa_id), formaPagamentoId: forma_pagamento_id, contaId: contaPedida as number | null,
        lancadorId: pessoaId, dinheiroDePessoaId: dinheiro_de_pessoa_id, anterior: anterior[0],
      });
      await validarFormaPagamento(forma_pagamento_id, cartaoContaEfetivo);
      const erroMoedaConta = await erroContaDeOutraMoeda(client, cartaoContaEfetivo, casa_id);
      if (erroMoedaConta) throw new ErroValidacaoCompra(erroMoedaConta);

      // limpa antes de mudar o número de parcelas (outra moeda só à vista) e
      // grava a moeda nova depois da atualização principal
      if (moeda !== 'manter') {
        await client.query(
          `UPDATE compras SET moeda_original = NULL, valor_original = NULL, conversao = NULL, conversao_fonte = NULL WHERE id = $1`,
          [req.params.id]
        );
      }

      // lancado_por_id não é alterável — permanece com quem registrou originalmente
      const { rows: compraRows } = await client.query(
        `UPDATE compras
         SET casa_id = $1, pessoa_id = $2, categoria_id = $3, descricao = $4, cartao_conta_id = $5,
             forma_pagamento_id = $6, data = $7, competencia = $8, total_parcelas = $9,
             despesa_fixa_id = $10, competencia_referencia = $11, acerto_eixo = $12
         WHERE id = $13 RETURNING *`,
        [
          casa_id, pessoa_id, categoria_id, orNull(descricao), cartaoContaEfetivo,
          orNull(forma_pagamento_id), data, competencia, totalParcelas,
          vinculo.despesaFixaId, vinculo.competenciaReferencia, orNull(acerto_eixo), req.params.id,
        ]
      );
      let compra = compraRows[0];
      if (typeof moeda === 'object') {
        const original = moeda;
        const { rows } = await client.query(
          `UPDATE compras SET moeda_original = $2, valor_original = $3, conversao = $4, conversao_fonte = $5 WHERE id = $1 RETURNING *`,
          [compra.id, original.moeda_original, original.valor_original, original.conversao, original.conversao_fonte]
        );
        compra = rows[0];
      }

      await client.query('DELETE FROM parcelas WHERE compra_id = $1', [compra.id]);
      const parcelas = await criarParcelas(client, compra.id, data, cartaoContaEfetivo, totalParcelas, valor_parcela);
      if (pagadores === 'manter') await descartarPagadoresDeFora(client, compra.id, casa_id);
      else await gravarPagadores(client, compra.id, pagadores);

      await client.query('COMMIT');
      res.json({ ...compra, valor_parcela, parcelas });
    } catch (err) {
      await client.query('ROLLBACK');
      if (err instanceof ErroValidacaoCompra || err instanceof ErroCarteira) {
        return res.status(400).json({ erro: err.message });
      }
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// Estorno registrado a partir da própria despesa (sem importação).
router.post('/:id/estornos', autenticar, async (req, res, next) => {
  const pessoaId = (req as any).usuario.id;
  const compraId = Number(req.params.id);
  const { valor, data, cartao_conta_id } = req.body ?? {};
  if (!Number.isInteger(compraId) || compraId <= 0) return res.status(400).json({ erro: 'id inválido' });
  if (typeof valor !== 'number' || !Number.isFinite(valor)) return res.status(400).json({ erro: 'valor deve ser um número' });
  if (typeof data !== 'string') return res.status(400).json({ erro: 'data é obrigatória' });
  if (cartao_conta_id !== undefined && cartao_conta_id !== null && !Number.isInteger(cartao_conta_id)) {
    return res.status(400).json({ erro: 'cartao_conta_id inválido' });
  }
  try {
    lerChave(req);
    const r = await executarIdempotente(pool as any, req, pessoaId, async (client) => {
      const { rows: original } = await client.query('SELECT cartao_conta_id FROM compras WHERE id = $1', [compraId]);
      const erroAcesso = await erroSemAcessoAConta(client, pessoaId, cartao_conta_id, [original[0]?.cartao_conta_id]);
      if (erroAcesso) throw new ErroEstorno(400, erroAcesso);
      const estorno = await registrarEstorno(client, pessoaId, {
        compraId, centavos: Math.round(valor * 100), data, cartaoContaId: cartao_conta_id,
      });
      return { status: 201, corpo: estorno };
    });
    res.status(r.status).json(r.corpo);
  } catch (err) {
    if (err instanceof ErroIdempotencia) return res.status(err.status).json({ erro: err.message });
    if (err instanceof ErroEstorno) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

/** Roda numa transação e traduz os erros de estorno em resposta. */
async function comTransacao(res: Response, next: NextFunction, fazer: (client: PoolClient) => Promise<void>) {
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await fazer(client);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    if (err instanceof ErroEstorno) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
}

const idValido = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;

router.post('/:id/cancelar-parcelas', autenticar, async (req, res, next) => {
  const pessoaId = (req as any).usuario.id;
  const compraId = Number(req.params.id);
  const { a_partir_de, data } = req.body ?? {};
  if (!idValido(compraId)) return res.status(400).json({ erro: 'id inválido' });
  if (!idValido(a_partir_de)) return res.status(400).json({ erro: 'a_partir_de deve ser o número de uma parcela' });
  if (typeof data !== 'string') return res.status(400).json({ erro: 'data é obrigatória' });
  let resultado: unknown;
  await comTransacao(res, next, async (client) => {
    resultado = await cancelarParcelas(client, pessoaId, { compraId, aPartirDe: a_partir_de, data });
  });
  if (!res.headersSent && resultado) res.json(resultado);
});

router.delete('/:id/cancelar-parcelas', autenticar, async (req, res, next) => {
  const pessoaId = (req as any).usuario.id;
  const compraId = Number(req.params.id);
  if (!idValido(compraId)) return res.status(400).json({ erro: 'id inválido' });
  let feito = false;
  await comTransacao(res, next, async (client) => {
    await desfazerCancelamentoDeParcelas(client, pessoaId, compraId);
    feito = true;
  });
  if (!res.headersSent && feito) res.status(204).send();
});

router.get('/:id/compras-para-estorno', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const estornoId = Number(req.params.id);
    if (!idValido(estornoId)) return res.status(400).json({ erro: 'id inválido' });
    const busca = typeof req.query.busca === 'string' && req.query.busca.trim() ? req.query.busca.trim().slice(0, 100) : null;
    res.json(await comprasParaIdentificar(pool, pessoaId, estornoId, busca));
  } catch (err) {
    if (err instanceof ErroDecisao) return res.status(err.status).json({ erro: err.message });
    next(err);
  }
});

router.post('/:id/identificar-estorno', autenticar, async (req, res, next) => {
  const pessoaId = (req as any).usuario.id;
  const estornoId = Number(req.params.id);
  const { estorno_de } = req.body ?? {};
  if (!idValido(estornoId)) return res.status(400).json({ erro: 'id inválido' });
  if (!idValido(estorno_de)) return res.status(400).json({ erro: 'estorno_de deve ser o id da despesa' });
  let feito = false;
  await comTransacao(res, next, async (client) => {
    await identificarEstorno(client, pessoaId, estornoId, estorno_de);
    feito = true;
  });
  if (!res.headersSent && feito) res.status(204).send();
});

router.post('/:id/substituir', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const compraId = Number(req.params.id);
    if (!idValido(compraId)) return res.status(400).json({ erro: 'id inválido' });
    const { valor_parcela, motivo } = req.body ?? {};
    if (!ehNumeroValido(valor_parcela) || Number(valor_parcela) <= 0) {
      return res.status(400).json({ erro: 'valor_parcela deve ser um número maior que zero' });
    }
    const autorizacao = await autorizarGerenciamento(pessoaId, req.params.id);
    if (autorizacao === 'nao_encontrado') return res.status(404).json({ erro: 'Compra não encontrada' });
    if (autorizacao === 'sem_permissao') return res.status(403).json({ erro: 'Você não tem permissão para substituir esta compra' });
    lerChave(req);
    const r = await executarIdempotente(pool as any, req, pessoaId, async (client) => ({
      status: 201,
      corpo: await substituirCompra(client, pessoaId, compraId, Number(valor_parcela), typeof motivo === 'string' ? motivo : undefined),
    }));
    res.status(r.status).json(r.corpo);
  } catch (err) {
    if (err instanceof ErroIdempotencia || err instanceof ErroSubstituicao) {
      return res.status(err.status).json({ erro: err.message });
    }
    next(err);
  }
});

router.delete('/:id', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const autorizacao = await autorizarGerenciamento(pessoaId, req.params.id);
    if (autorizacao === 'nao_encontrado') return res.status(404).json({ erro: 'Compra não encontrada' });
    if (autorizacao === 'sem_permissao') return res.status(403).json({ erro: 'Você não tem permissão para excluir esta compra' });

    await cancelarCompra(Number(req.params.id), pessoaId, req.body?.motivo);
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

export default router;
