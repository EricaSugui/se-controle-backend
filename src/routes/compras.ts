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
import { ErroSubstituicao, substituirCompra } from '../services/substituirCompra';
import { ErroIdempotencia, executarIdempotente, guardarResposta, lerChave, reservar, resumoDaRequisicao } from '../services/idempotencia';

const router = Router();
function orNull<T>(value: T | undefined): T | null {
  return value === undefined ? null : value;
}

class ErroValidacaoCompra extends Error {}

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

// Cria as N parcelas de uma compra, atribuindo fatura (lazy, find-or-create) quando o
// cartão é de crédito, ou data_propria quando não há cartão de crédito envolvido.
async function criarParcelas(
  client: PoolClient,
  compraId: number,
  data: string,
  cartaoContaId: number | null,
  totalParcelas: number,
  valorParcela: number
): Promise<any[]> {
  let cartao: { tipo: string; dia_fechamento: number | null; dia_vencimento: number | null } | null = null;

  if (cartaoContaId !== null) {
    const { rows } = await client.query(
      'SELECT tipo, dia_fechamento, dia_vencimento FROM cartoes_contas WHERE id = $1',
      [cartaoContaId]
    );
    if (rows.length === 0) throw new ErroValidacaoCompra('Cartão/conta não encontrado');
    cartao = rows[0];
    if (cartao!.tipo === 'credito' && (cartao!.dia_fechamento === null || cartao!.dia_vencimento === null)) {
      throw new ErroValidacaoCompra('Cartão de crédito sem dia_fechamento/dia_vencimento configurado');
    }
  }

  const usaFatura = cartao !== null && cartao.tipo === 'credito';
  const parcelas: any[] = [];
  let mesReferenciaAtual: string | null = null;

  for (let i = 1; i <= totalParcelas; i++) {
    if (usaFatura) {
      const diaFechamento = cartao!.dia_fechamento as number;
      const diaVencimento = cartao!.dia_vencimento as number;

      const mesReferencia: string = i === 1
        ? calcularMesReferenciaFatura(data, diaFechamento, diaVencimento)
        : adicionarMesesCompetencia(mesReferenciaAtual as string, 1);
      mesReferenciaAtual = mesReferencia;

      let datasFatura;
      try {
        datasFatura = calcularDatasFatura(mesReferencia, diaFechamento, diaVencimento);
      } catch (e) {
        throw new ErroValidacaoCompra((e as Error).message);
      }

      const insertFatura = await client.query(
        `INSERT INTO faturas (cartao_conta_id, mes_referencia, data_fechamento, data_vencimento)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (cartao_conta_id, mes_referencia) DO NOTHING
         RETURNING id`,
        [cartaoContaId, mesReferencia, datasFatura.data_fechamento, datasFatura.data_vencimento]
      );

      let faturaId: number;
      if (insertFatura.rows.length > 0) {
        faturaId = insertFatura.rows[0].id;
      } else {
        const { rows } = await client.query(
          'SELECT id FROM faturas WHERE cartao_conta_id = $1 AND mes_referencia = $2',
          [cartaoContaId, mesReferencia]
        );
        faturaId = rows[0].id;
      }

      const { rows: parcelaRows } = await client.query(
        `INSERT INTO parcelas (compra_id, numero_parcela, valor, fatura_id) VALUES ($1, $2, $3, $4) RETURNING *`,
        [compraId, i, valorParcela, faturaId]
      );
      parcelas.push(parcelaRows[0]);
    } else {
      const dataPropria = adicionarMesesData(data, i - 1);
      const { rows: parcelaRows } = await client.query(
        `INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, $2, $3, $4) RETURNING *`,
        [compraId, i, valorParcela, dataPropria]
      );
      parcelas.push(parcelaRows[0]);
    }
  }

  return parcelas;
}

// Valida o vínculo compra → despesa fixa e resolve a competencia_referencia
// efetiva (default: a competência da própria compra).
async function validarVinculoDespesaFixa(
  despesaFixaId: unknown,
  competenciaReferencia: unknown,
  casaId: unknown,
  pessoaCompraId: unknown,
  competenciaCompra: string
): Promise<{ despesaFixaId: number | null; competenciaReferencia: string | null; cartaoContaPadrao: number | null }> {
  if (despesaFixaId === undefined || despesaFixaId === null) {
    if (competenciaReferencia !== undefined && competenciaReferencia !== null) {
      throw new ErroValidacaoCompra('competencia_referencia exige despesa_fixa_id');
    }
    return { despesaFixaId: null, competenciaReferencia: null, cartaoContaPadrao: null };
  }

  const { rows } = await pool.query(
    `SELECT id, casa_id, pessoa_id, periodicidade, cartao_conta_padrao_id,
            vigente_desde::text AS vigente_desde, vigente_ate::text AS vigente_ate
     FROM despesas_fixas WHERE id = $1`,
    [despesaFixaId]
  );
  if (rows.length === 0) throw new ErroValidacaoCompra('Despesa fixa não encontrada');
  const despesa = rows[0];

  const escopoCompativel = despesa.casa_id !== null
    ? despesa.casa_id === Number(casaId)
    : despesa.pessoa_id === Number(pessoaCompraId);
  if (!escopoCompativel) {
    throw new ErroValidacaoCompra('despesa fixa não pertence ao escopo desta compra (casa ou pessoa diferente)');
  }

  const referencia = (competenciaReferencia ?? competenciaCompra) as string;
  if (!ehCompetenciaValida(referencia)) {
    throw new ErroValidacaoCompra(`competencia_referencia inválida: ${referencia}`);
  }

  const competenciaInicio = dataParaCompetencia(despesa.vigente_desde);
  const mesesDesdeInicio = mesesEntre(competenciaInicio, referencia);
  const foraDoFim = despesa.vigente_ate !== null && mesesEntre(referencia, dataParaCompetencia(despesa.vigente_ate)) < 0;
  if (mesesDesdeInicio < 0 || foraDoFim) {
    throw new ErroValidacaoCompra('competencia_referencia fora da vigência da despesa fixa');
  }

  if (despesa.periodicidade === 'anual' && mesesDesdeInicio % 12 !== 0) {
    throw new ErroValidacaoCompra('para despesa fixa anual, competencia_referencia deve usar o mês de início da vigência');
  }

  return { despesaFixaId: despesa.id, competenciaReferencia: referencia, cartaoContaPadrao: despesa.cartao_conta_padrao_id };
}

// PIX exige conta, dinheiro não: forma de pagamento com exige_conta = true
// rejeita compra sem cartao_conta_id (roda APÓS a herança do padrão do
// contrato — só falha se nem o default resolveu a conta).
async function validarFormaPagamento(formaPagamentoId: unknown, cartaoContaEfetivo: number | null): Promise<void> {
  if (formaPagamentoId === undefined || formaPagamentoId === null) return;

  const { rows } = await pool.query('SELECT nome, exige_conta FROM formas_pagamento WHERE id = $1', [formaPagamentoId]);
  if (rows.length === 0) throw new ErroValidacaoCompra('forma_pagamento_id inválido');
  if (rows[0].exige_conta && cartaoContaEfetivo === null) {
    throw new ErroValidacaoCompra(`a forma de pagamento "${rows[0].nome}" exige uma conta/cartão (informe cartao_conta_id)`);
  }
}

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

router.get('/', autenticar, async (req, res, next) => {
  try {
    const { competencia, de, ate, despesa_fixa_id } = req.query;
    const pessoaId = (req as any).usuario.id;
    const params: unknown[] = [pessoaId];
    let query = `
      SELECT c.*, p.nome AS pessoa_nome, cat.nome AS categoria_nome, CASE WHEN cc.tipo = 'dinheiro' AND cc.titular_id <> $1 THEN 'Carteira de ' || (SELECT dono.nome FROM pessoas dono WHERE dono.id = cc.titular_id) ELSE cc.nome END AS cartao_conta_nome,
             ${VALOR_PARCELA_EXPR}, ${ESTORNADO_EXPR} AS estornado, ${PARCELAS_CANCELADAS_EXPR} AS parcelas_canceladas,
             ${podeEditarExpr(1)}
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
              ${PARCELAS_CANCELADAS_EXPR} AS parcelas_canceladas,
              p.nome AS pessoa_nome, cat.nome AS categoria_nome, CASE WHEN cc.tipo = 'dinheiro' AND cc.titular_id <> $1 THEN 'Carteira de ' || (SELECT dono.nome FROM pessoas dono WHERE dono.id = cc.titular_id) ELSE cc.nome END AS cartao_conta_nome,
              ${podeEditarExpr(1)}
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

router.get('/:id', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const { rows } = await pool.query(
      `SELECT c.*, p.nome AS pessoa_nome, cat.nome AS categoria_nome, CASE WHEN cc.tipo = 'dinheiro' AND cc.titular_id <> $2 THEN 'Carteira de ' || (SELECT dono.nome FROM pessoas dono WHERE dono.id = cc.titular_id) ELSE cc.nome END AS cartao_conta_nome,
              ${VALOR_PARCELA_EXPR}, ${ESTORNADO_EXPR} AS estornado, ${PARCELAS_CANCELADAS_EXPR} AS parcelas_canceladas,
              EXISTS (SELECT 1 FROM acerto_despesas a WHERE a.origem_id = c.id AND a.contada) AS em_acerto, ${podeEditarExpr(2)}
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
