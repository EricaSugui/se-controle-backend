import { randomUUID } from 'crypto';
import type { PoolClient } from 'pg';
import { erroSemAcessoAConta } from './acessoLancamento';
import { contaDaDespesa, ErroCarteira } from './carteira';
import { criarParcelas, ErroValidacaoCompra, validarFormaPagamento } from './gravarCompra';
import { erroContaDeOutraMoeda } from './moedaDaConta';
import { cancelarCompra } from './relatorioAcerto';
import { erroNosPagadores, gravarPagadores, lerPagadores } from './rateioDaCompra';
import { ehCompetenciaValida } from '../utils/competencia';
import { ehNumeroValido } from '../utils/numero';

// Compra paga por mais de um meio: uma despesa por meio, ligadas por `grupo_id`
// (docs/planos/compra-paga-por-dois-meios.md, no workspace). Cada parte é uma
// despesa comum; o total é a soma das partes, nunca gravado.

export class ErroGrupo extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}

export const MAXIMO_DE_MEIOS = 3;

const emCentavos = (v: number) => Math.round(v * 100);

/** Divide em N parcelas; a primeira absorve os centavos que sobram (33,34 + 33,33 + 33,33). */
export function dividirEmParcelas(centavos: number, quantas: number): number[] {
  const base = Math.floor(centavos / quantas);
  return Array.from({ length: quantas }, (_, i) => (i === 0 ? centavos - base * (quantas - 1) : base) / 100);
}

type Meio = {
  cartao_conta_id?: number | null;
  forma_pagamento_id?: number | null;
  dinheiro_de_pessoa_id?: number | null;
  valor: number;
  total_parcelas?: number;
  parcelas?: number[];
};

export async function criarGrupo(client: PoolClient, pessoaId: number, corpo: any) {
  const { casa_id, pessoa_id, categoria_id, descricao, data, competencia, acerto_eixo, total, meios } = corpo ?? {};
  if (!casa_id || !pessoa_id || !categoria_id || !data || !competencia) {
    throw new ErroGrupo(400, 'casa_id, pessoa_id, categoria_id, data e competencia são obrigatórios');
  }
  if (!ehCompetenciaValida(competencia)) throw new ErroGrupo(400, `competencia inválida: ${competencia}`);
  if (!(acerto_eixo === undefined || acerto_eixo === null || acerto_eixo === 'competencia' || acerto_eixo === 'caixa')) {
    throw new ErroGrupo(400, "acerto_eixo deve ser 'competencia', 'caixa' ou null");
  }
  if (corpo.moeda_original != null) throw new ErroGrupo(400, 'Compra em outra moeda não pode ser paga por mais de um meio');
  if (!ehNumeroValido(total) || Number(total) <= 0) throw new ErroGrupo(400, 'total deve ser um número maior que zero');
  if (!Array.isArray(meios) || meios.length < 2 || meios.length > MAXIMO_DE_MEIOS) {
    throw new ErroGrupo(400, `meios deve ter de 2 a ${MAXIMO_DE_MEIOS} itens`);
  }

  const { rows: membro } = await client.query('SELECT 1 FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = $2', [casa_id, pessoaId]);
  if (membro.length === 0) throw new ErroGrupo(403, 'Você não é membro desta casa');

  const pagadores = lerPagadores(corpo);
  if (typeof pagadores === 'object' && 'erro' in pagadores) throw new ErroGrupo(400, pagadores.erro);
  if (pagadores !== 'manter') {
    const erro = await erroNosPagadores(client, casa_id, pagadores);
    if (erro) throw new ErroGrupo(400, erro);
  }

  // valores: cada meio fecha em centavos e a soma dos meios fecha com o total
  let somaDosMeios = 0;
  const plano = (meios as Meio[]).map((meio, i) => {
    if (!ehNumeroValido(meio?.valor) || Number(meio.valor) <= 0) throw new ErroGrupo(400, `Meio ${i + 1}: valor deve ser maior que zero`);
    const parcelas = meio.total_parcelas ?? 1;
    if (!Number.isInteger(parcelas) || parcelas < 1) throw new ErroGrupo(400, `Meio ${i + 1}: total_parcelas inválido`);
    const centavos = emCentavos(Number(meio.valor));
    somaDosMeios += centavos;
    let valores: number[];
    if (meio.parcelas !== undefined) {
      if (!Array.isArray(meio.parcelas) || meio.parcelas.length !== parcelas || meio.parcelas.some((v) => !ehNumeroValido(v) || Number(v) <= 0)) {
        throw new ErroGrupo(400, `Meio ${i + 1}: informe o valor de cada uma das ${parcelas} parcelas`);
      }
      valores = meio.parcelas.map(Number);
      if (valores.reduce((s, v) => s + emCentavos(v), 0) !== centavos) {
        throw new ErroGrupo(400, `Meio ${i + 1}: a soma das parcelas não fecha com o valor do meio`);
      }
    } else {
      valores = dividirEmParcelas(centavos, parcelas);
    }
    return { meio, parcelas, valores };
  });
  if (somaDosMeios !== emCentavos(Number(total))) {
    throw new ErroGrupo(400, 'A soma dos meios não fecha com o total da compra');
  }

  const grupoId = randomUUID();
  const contasUsadas = new Set<string>();
  const partes: any[] = [];
  try {
    for (const { meio, parcelas, valores } of plano) {
      const contaPedida = meio.cartao_conta_id ?? null;
      const erroAcesso = await erroSemAcessoAConta(client, pessoaId, contaPedida, []);
      if (erroAcesso) throw new ErroValidacaoCompra(erroAcesso);
      const conta = await contaDaDespesa(client, {
        casaId: Number(casa_id), formaPagamentoId: meio.forma_pagamento_id, contaId: contaPedida,
        lancadorId: pessoaId, dinheiroDePessoaId: meio.dinheiro_de_pessoa_id,
      });
      await validarFormaPagamento(meio.forma_pagamento_id, conta);
      const erroMoeda = await erroContaDeOutraMoeda(client, conta, casa_id);
      if (erroMoeda) throw new ErroValidacaoCompra(erroMoeda);
      const chaveDaConta = String(conta);
      if (contasUsadas.has(chaveDaConta)) throw new ErroGrupo(400, 'Cada meio precisa ser uma conta ou cartão diferente');
      contasUsadas.add(chaveDaConta);

      const { rows } = await client.query(
        `INSERT INTO compras
           (casa_id, pessoa_id, lancado_por_id, categoria_id, descricao, cartao_conta_id, forma_pagamento_id,
            data, competencia, total_parcelas, acerto_eixo, grupo_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
        [casa_id, pessoa_id, pessoaId, categoria_id, descricao ?? null, conta, meio.forma_pagamento_id ?? null,
          data, competencia, parcelas, acerto_eixo ?? null, grupoId]
      );
      const compra = rows[0];
      const criadas = await criarParcelas(client, compra.id, data, conta, parcelas, valores);
      if (pagadores !== 'manter' && pagadores.length > 0) await gravarPagadores(client, compra.id, pagadores);
      partes.push({ ...compra, valor_parcela: valores[0], parcelas: criadas });
    }
  } catch (e) {
    if (e instanceof ErroValidacaoCompra || e instanceof ErroCarteira) throw new ErroGrupo(400, e.message);
    throw e;
  }
  return { grupo_id: grupoId, total: Number(total), partes };
}

/** O conjunto (só as partes ativas), para quem é da casa. Nulo se não existe ou não é da casa. */
export async function lerGrupo(client: Pick<PoolClient, 'query'>, pessoaId: number, grupoId: string) {
  const { rows } = await client.query(
    `SELECT c.id, c.casa_id, c.pessoa_id, c.categoria_id, c.descricao, c.data::text AS data, c.competencia,
            c.acerto_eixo, c.cartao_conta_id, c.forma_pagamento_id, c.total_parcelas,
            CASE WHEN cc.tipo = 'dinheiro' AND cc.titular_id <> $2 THEN 'Carteira de ' || (SELECT dono.nome FROM pessoas dono WHERE dono.id = cc.titular_id) ELSE cc.nome END AS cartao_conta_nome,
            (SELECT coalesce(json_agg(json_build_object('numero', p.numero_parcela, 'valor', p.valor) ORDER BY p.numero_parcela), '[]')
               FROM parcelas p WHERE p.compra_id = c.id) AS parcelas,
            EXISTS (SELECT 1 FROM acerto_despesas a WHERE a.origem_id = c.id AND a.contada) AS em_acerto,
            (c.lancado_por_id = $2 OR EXISTS (SELECT 1 FROM casa_pessoas WHERE casa_id = c.casa_id AND pessoa_id = $2 AND papel = 'admin')) AS pode_editar
       FROM compras c
       LEFT JOIN cartoes_contas cc ON cc.id = c.cartao_conta_id
      WHERE c.grupo_id = $1 AND c.status = 'ativa'
        AND c.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $2)
      ORDER BY c.id`,
    [grupoId, pessoaId]
  );
  if (rows.length === 0) return null;
  const partes = rows.map((r) => {
    const parcelas = (r.parcelas as { numero: number; valor: string | number }[]).map((p) => ({ numero: p.numero, valor: Number(p.valor) }));
    return {
      id: r.id, cartao_conta_id: r.cartao_conta_id, cartao_conta_nome: r.cartao_conta_nome,
      forma_pagamento_id: r.forma_pagamento_id, total_parcelas: r.total_parcelas, parcelas,
      valor: Math.round(parcelas.reduce((s, p) => s + p.valor * 100, 0)) / 100,
      em_acerto: r.em_acerto, pode_editar: r.pode_editar,
    };
  });
  const c = rows[0];
  return {
    grupo_id: grupoId, casa_id: c.casa_id, pessoa_id: c.pessoa_id, categoria_id: c.categoria_id,
    descricao: c.descricao, data: c.data, competencia: c.competencia, acerto_eixo: c.acerto_eixo,
    total: Math.round(partes.reduce((s, p) => s + p.valor * 100, 0)) / 100,
    partes,
  };
}

/** Cancela todas as partes ativas, numa transação (a que participou de acerto gera estorno, como hoje). */
export async function cancelarGrupo(client: PoolClient, pessoaId: number, grupoId: string, motivo?: string) {
  const grupo = await lerGrupo(client, pessoaId, grupoId);
  if (!grupo) throw new ErroGrupo(404, 'Compra não encontrada');
  if (grupo.partes.some((p) => !p.pode_editar)) throw new ErroGrupo(403, 'Você não tem permissão para excluir esta compra');
  let estornadas = 0;
  for (const parte of grupo.partes) {
    const r = await cancelarCompra(parte.id, pessoaId, motivo, client);
    if (r.estornada) estornadas++;
  }
  return { partes: grupo.partes.length, estornadas };
}
