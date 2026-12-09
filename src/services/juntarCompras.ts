import { randomUUID } from 'crypto';
import type { PoolClient } from 'pg';
import { ErroGrupo, MAXIMO_DE_MEIOS } from './compraEmGrupo';
import { criarParcelas } from './gravarCompra';
import { ehEstornoSql, temEstornoAtivo } from './estorno';

// "Juntar com outra despesa": duas (ou três) despesas já lançadas viram um conjunto de compra paga por
// mais de um meio. A principal manda: categoria, descrição, data, competência, eixo e quem paga dela
// valem para as outras, o que MUDA despesas já lançadas, por isso há uma prévia e a recusa de quem já
// entrou num acerto. Plano: docs/planos/compra-paga-por-dois-meios.md (workspace).

type Consulta = Pick<PoolClient, 'query'>;

export type MudancaDaJuncao = { compra_id: number; campo: string; rotulo: string; de: string; para: string };

type Despesa = {
  id: number; casa_id: number; pessoa_id: number; categoria_id: number; descricao: string | null; data: string;
  competencia: string; acerto_eixo: string | null; cartao_conta_id: number | null; total_parcelas: number;
  grupo_id: string | null; pessoa_nome: string; categoria_nome: string | null; conta_nome: string | null;
  pagadores: string; lancado_por_id: number | null; pode_editar: boolean;
};

async function lerDespesas(db: Consulta, pessoaId: number, ids: number[]): Promise<Despesa[]> {
  const { rows } = await db.query(
    `SELECT c.id, c.casa_id, c.pessoa_id, c.categoria_id, c.descricao, c.data::text AS data, c.competencia, c.acerto_eixo,
            c.cartao_conta_id, c.total_parcelas, c.grupo_id, c.lancado_por_id,
            p.nome AS pessoa_nome, cat.nome AS categoria_nome, cc.nome AS conta_nome,
            COALESCE((SELECT string_agg(pg.nome || ' ' || COALESCE(cp.percentual::text, ''), ', ' ORDER BY cp.id)
                        FROM compra_pagadores cp JOIN pessoas pg ON pg.id = cp.pessoa_id WHERE cp.compra_id = c.id), '') AS pagadores,
            (c.lancado_por_id = $2 OR EXISTS (SELECT 1 FROM casa_pessoas WHERE casa_id = c.casa_id AND pessoa_id = $2 AND papel = 'admin')) AS pode_editar
       FROM compras c
       JOIN pessoas p ON p.id = c.pessoa_id
       LEFT JOIN categorias cat ON cat.id = c.categoria_id
       LEFT JOIN cartoes_contas cc ON cc.id = c.cartao_conta_id
      WHERE c.id = ANY($1::int[]) AND c.status = 'ativa'
        AND c.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $2)`,
    [ids, pessoaId]
  );
  return rows;
}

const ROTULOS: [keyof Despesa, string][] = [
  ['categoria_nome', 'Categoria'], ['descricao', 'Descrição'], ['data', 'Data'], ['competencia', 'Competência'],
  ['acerto_eixo', 'Quando entra no acerto'], ['pessoa_nome', 'Quem gastou'], ['pagadores', 'Quem paga'],
];
const CAMPO_DE_COMPARACAO: Record<string, keyof Despesa> = {
  categoria_nome: 'categoria_id', pessoa_nome: 'pessoa_id',
};
const texto = (v: unknown, campo: string) => (v === null || v === undefined || v === '' ? (campo === 'pagadores' ? 'padrão da casa' : campo === 'acerto_eixo' ? 'padrão da casa' : '—') : String(v));

/** Confere tudo o que impede juntar e devolve o que vai mudar nas despesas que entram. */
export async function previaDeJuntar(db: Consulta, pessoaId: number, ids: number[], principalId: number) {
  if (!Array.isArray(ids) || ids.length < 2 || new Set(ids).size !== ids.length || ids.some((i) => !Number.isInteger(i))) {
    throw new ErroGrupo(400, 'Informe de 2 a 3 despesas diferentes para juntar');
  }
  if (!ids.includes(principalId)) throw new ErroGrupo(400, 'A despesa principal precisa estar entre as escolhidas');
  const despesas = await lerDespesas(db, pessoaId, ids);
  if (despesas.length !== ids.length) throw new ErroGrupo(404, 'Despesa não encontrada');
  if (new Set(despesas.map((d) => d.casa_id)).size !== 1) throw new ErroGrupo(400, 'As despesas precisam ser da mesma casa');
  if (despesas.some((d) => !d.pode_editar)) throw new ErroGrupo(403, 'Você não tem permissão para alterar uma das despesas');

  // despesas de um conjunto que já existe entram juntas: o grupo final tem as partes ativas de todos
  const gruposExistentes = [...new Set(despesas.map((d) => d.grupo_id).filter((g): g is string => g !== null))];
  if (gruposExistentes.length > 1) throw new ErroGrupo(400, 'Só uma das despesas pode já fazer parte de um conjunto');
  const grupoId = gruposExistentes[0] ?? null;
  const { rows: ativasDoGrupo } = grupoId
    ? await db.query("SELECT id FROM compras WHERE grupo_id = $1 AND status = 'ativa'", [grupoId])
    : { rows: [] as { id: number }[] };
  const todas = new Set<number>([...ids, ...ativasDoGrupo.map((r) => r.id)]);
  if (todas.size > MAXIMO_DE_MEIOS) throw new ErroGrupo(400, `Um conjunto tem no máximo ${MAXIMO_DE_MEIOS} meios`);
  if (grupoId && despesas.filter((d) => d.grupo_id === grupoId).length > 1) throw new ErroGrupo(400, 'Essas despesas já são do mesmo conjunto');
  const todasAsDespesas = grupoId ? await lerDespesas(db, pessoaId, [...todas]) : despesas;
  // entrando num conjunto que já existe, vale o que o conjunto já tem: a principal é uma das partes dele
  if (grupoId && despesas.find((d) => d.id === principalId)?.grupo_id !== grupoId) {
    throw new ErroGrupo(400, 'Para juntar a um conjunto que já existe, a principal é uma das partes dele');
  }

  const contas = todasAsDespesas.map((d) => String(d.cartao_conta_id));
  if (new Set(contas).size !== contas.length) throw new ErroGrupo(400, 'Cada meio precisa ser uma conta ou cartão diferente');

  for (const d of todasAsDespesas) {
    const nome = d.conta_nome ?? 'sem conta';
    const { rows } = await db.query(
      `SELECT EXISTS (SELECT 1 FROM acerto_despesas a WHERE a.origem_id = c.id AND a.contada) AS em_acerto,
              ${ehEstornoSql()} AS eh_estorno, c.moeda_original, c.parcelas_canceladas_detalhe
         FROM compras c WHERE c.id = $1`,
      [d.id]
    );
    const r = rows[0];
    if (r.em_acerto) throw new ErroGrupo(409, `A despesa paga em ${nome} já entrou num acerto confirmado: não dá para juntar`);
    if (r.eh_estorno) throw new ErroGrupo(409, 'Um estorno não entra num conjunto');
    if (r.moeda_original) throw new ErroGrupo(409, 'Despesa em outra moeda não entra num conjunto');
    if (r.parcelas_canceladas_detalhe) throw new ErroGrupo(409, `A despesa paga em ${nome} tem parcelas canceladas: desfaça o cancelamento antes`);
    if (await temEstornoAtivo(db, d.id)) throw new ErroGrupo(409, `A despesa paga em ${nome} tem estorno: exclua o estorno antes`);
  }

  const principal = todasAsDespesas.find((d) => d.id === principalId) ?? despesas.find((d) => d.id === principalId)!;
  const mudancas: MudancaDaJuncao[] = [];
  for (const d of todasAsDespesas) {
    if (d.id === principal.id) continue;
    for (const [campo, rotulo] of ROTULOS) {
      const comparar = CAMPO_DE_COMPARACAO[campo] ?? campo;
      if (String(d[comparar] ?? '') !== String(principal[comparar] ?? '')) {
        mudancas.push({ compra_id: d.id, campo, rotulo, de: texto(d[campo], campo), para: texto(principal[campo], campo) });
      }
    }
  }
  return { principal_id: principal.id, grupo_id: grupoId, despesas: todasAsDespesas.map((d) => ({ id: d.id, conta: d.conta_nome, descricao: d.descricao })), mudancas };
}

/** Junta as despesas num conjunto; as outras passam a ter os dados da principal. */
export async function juntarCompras(client: PoolClient, pessoaId: number, ids: number[], principalId: number) {
  const previa = await previaDeJuntar(client, pessoaId, ids, principalId);
  const grupoId = previa.grupo_id ?? randomUUID();
  const entram = previa.despesas.map((d) => d.id).filter((id) => id !== principalId);

  const { rows: [principal] } = await client.query(
    'SELECT pessoa_id, categoria_id, descricao, data::text AS data, competencia, acerto_eixo FROM compras WHERE id = $1', [principalId]
  );
  for (const id of [principalId, ...entram]) {
    const { rows: [antes] } = await client.query('SELECT data::text AS data, cartao_conta_id, total_parcelas FROM compras WHERE id = $1', [id]);
    await client.query(
      `UPDATE compras SET grupo_id = $2, pessoa_id = $3, categoria_id = $4, descricao = $5, data = $6, competencia = $7, acerto_eixo = $8
        WHERE id = $1`,
      [id, grupoId, principal.pessoa_id, principal.categoria_id, principal.descricao, principal.data, principal.competencia, principal.acerto_eixo]
    );
    if (id === principalId) continue;
    // o rateio da principal vale para a que entra
    await client.query('DELETE FROM compra_pagadores WHERE compra_id = $1', [id]);
    await client.query(
      'INSERT INTO compra_pagadores (compra_id, pessoa_id, percentual) SELECT $1, pessoa_id, percentual FROM compra_pagadores WHERE compra_id = $2',
      [id, principalId]
    );
    // a data mudou: as parcelas (e a fatura de cada uma) são refeitas com os mesmos valores
    if (antes.data !== principal.data) {
      const { rows: parcelas } = await client.query('SELECT valor FROM parcelas WHERE compra_id = $1 ORDER BY numero_parcela', [id]);
      await client.query('DELETE FROM parcelas WHERE compra_id = $1', [id]);
      await criarParcelas(client, id, principal.data, antes.cartao_conta_id, antes.total_parcelas, parcelas.map((p) => Number(p.valor)));
    }
  }
  return { grupo_id: grupoId, mudancas: previa.mudancas };
}
