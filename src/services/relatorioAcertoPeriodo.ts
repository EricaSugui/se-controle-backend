// O que é de cada acerto confirmado. A fotografia guarda a conta corrente
// inteira; o período é a diferença para os acertos anteriores da casa,
// calculada na leitura (vale também para os já confirmados, que não mudam).
// Entra o que não estava em nenhum acerto anterior, mesmo com data antiga; o
// que ficou por acertar vem em "saldo anterior".

export type Participante = {
  pessoa_id: number; nome: string; devido: number; desembolsado: number;
  pagamentos_enviados: number; pagamentos_recebidos: number; saldo: number;
};
export type ParteDaDespesa = { pessoa_id: number; nome: string; percentual: number; valor: number };
export type Despesa = {
  origem_id: number | null; descricao: string; data: string; valor: number; nome_pessoa: string;
  /** Quem pagou e a parte de cada um; ausentes nos acertos anteriores a 09/12/2026. */
  pagou_nome?: string | null; partes?: ParteDaDespesa[];
  /** A despesa que esta substituiu (Substituir): o par entra no relatório como uma mudança. */
  substitui_origem_id?: number | null;
};
export type Transferencia = {
  origem_pagamento_id: number | null; de_nome: string; para_nome: string;
  valor: number; data: string; observacao: string | null; tipo: 'pagamento' | 'estorno';
};
export type Mes = { mes: string; pessoa_id: number; nome: string; devido: number; desembolsado: number; acerto: number };

export type Fotografia<D extends Despesa = Despesa, T extends Transferencia = Transferencia> = {
  participantes: Participante[];
  despesas: D[];
  transferencias: T[];
  meses: Mes[];
};

export type Periodo<D extends Despesa = Despesa, T extends Transferencia = Transferencia> = {
  /** Nulo no primeiro acerto da casa, que traz tudo desde o começo. */
  anterior: { id: number; confirmado_em: Date | string } | null;
  /** Quanto entrou em despesas neste período. */
  total: number;
  /** saldo = saldo_anterior + desembolsado − devido + pagamentos (enviados − recebidos). */
  participantes: Array<{
    pessoa_id: number; nome: string; saldo_anterior: number;
    desembolsado: number; devido: number; pagamentos: number; saldo: number;
  }>;
  despesas: D[];
  /** Despesas já acertadas que mudaram de valor ou saíram (valor nulo). */
  mudancas: Array<{ descricao: string; data: string; nome_pessoa: string; valor_anterior: number; valor: number | null }>;
  pagamentos: T[];
  pagamentos_excluidos: T[];
  meses: Mes[];
};

const centavos = (v: number) => Math.round(v * 100);
const reais = (c: number) => c / 100;

export function montarPeriodo<D extends Despesa, T extends Transferencia>(
  atual: Fotografia<D, T>,
  anterior: (Fotografia<D, T> & { id: number; confirmado_em: Date | string }) | null,
  /** Despesas e pagamentos que já estavam em algum acerto anterior. */
  jaAcertados: { despesas: Set<number>; pagamentos: Set<number> }
): Periodo<D, T> {
  const antes = new Map((anterior?.participantes ?? []).map((p) => [p.pessoa_id, p]));
  const pessoas = new Map<number, string>();
  for (const p of [...(anterior?.participantes ?? []), ...atual.participantes]) pessoas.set(p.pessoa_id, p.nome);
  const agora = new Map(atual.participantes.map((p) => [p.pessoa_id, p]));
  const delta = (a: Participante | undefined, d: Participante | undefined, campo: 'desembolsado' | 'devido') =>
    reais(centavos(d?.[campo] ?? 0) - centavos(a?.[campo] ?? 0));
  const pago = (p?: Participante) => (p ? centavos(p.pagamentos_enviados) - centavos(p.pagamentos_recebidos) : 0);

  const participantes = [...pessoas.entries()]
    .map(([id, nome]) => {
      const a = antes.get(id);
      const d = agora.get(id);
      return {
        pessoa_id: id,
        nome,
        saldo_anterior: a?.saldo ?? 0,
        desembolsado: delta(a, d, 'desembolsado'),
        devido: delta(a, d, 'devido'),
        pagamentos: reais(pago(d) - pago(a)),
        saldo: d?.saldo ?? 0,
      };
    })
    .sort((x, y) => x.nome.localeCompare(y.nome, 'pt-BR'));

  const desembolsado = (lista: Participante[]) => lista.reduce((s, p) => s + centavos(p.desembolsado), 0);

  const naAtual = new Map(atual.despesas.filter((d) => d.origem_id !== null).map((d) => [d.origem_id as number, d]));
  const mudancas: Periodo['mudancas'] = [];
  const origemDaMudanca: Array<number | null> = [];
  for (const d of anterior?.despesas ?? []) {
    if (d.origem_id === null) continue;
    const hoje = naAtual.get(d.origem_id);
    if (hoje && centavos(hoje.valor) === centavos(d.valor)) continue;
    mudancas.push({
      descricao: (hoje ?? d).descricao, data: (hoje ?? d).data, nome_pessoa: (hoje ?? d).nome_pessoa,
      valor_anterior: d.valor, valor: hoje ? hoje.valor : null,
    });
    origemDaMudanca.push(d.origem_id);
  }

  // Substituir: a antiga saiu e a nova entrou; no relatório é uma despesa que mudou de valor
  const despesasNovas = atual.despesas.filter((d) => d.origem_id === null || !jaAcertados.despesas.has(d.origem_id));
  const parDaNova = new Set<D>();
  const mudancasFinais: Periodo['mudancas'] = [];
  mudancas.forEach((m, i) => {
    const nova = m.valor === null
      ? despesasNovas.find((d) => d.substitui_origem_id != null && d.substitui_origem_id === origemDaMudanca[i] && !parDaNova.has(d))
      : undefined;
    if (!nova) return void mudancasFinais.push(m);
    parDaNova.add(nova);
    if (centavos(nova.valor) !== centavos(m.valor_anterior)) {
      mudancasFinais.push({ descricao: nova.descricao, data: nova.data, nome_pessoa: nova.nome_pessoa, valor_anterior: m.valor_anterior, valor: nova.valor });
    }
  });

  const pagamentosDeAgora = new Set(atual.transferencias.map((t) => t.origem_pagamento_id));
  const mesesDeAntes = new Map((anterior?.meses ?? []).map((m) => [`${m.mes}|${m.pessoa_id}`, m]));
  const meses: Mes[] = [];
  const chaves = new Set<string>();
  for (const m of atual.meses) {
    const chave = `${m.mes}|${m.pessoa_id}`;
    chaves.add(chave);
    const a = mesesDeAntes.get(chave);
    const devido = centavos(m.devido) - centavos(a?.devido ?? 0);
    const saiu = centavos(m.desembolsado) - centavos(a?.desembolsado ?? 0);
    if (devido !== 0 || saiu !== 0) meses.push({ ...m, devido: reais(devido), desembolsado: reais(saiu), acerto: reais(saiu - devido) });
  }
  for (const [chave, a] of mesesDeAntes) {
    if (chaves.has(chave) || (centavos(a.devido) === 0 && centavos(a.desembolsado) === 0)) continue;
    meses.push({ ...a, devido: reais(-centavos(a.devido)), desembolsado: reais(-centavos(a.desembolsado)), acerto: reais(-centavos(a.acerto)) });
  }

  return {
    anterior: anterior ? { id: anterior.id, confirmado_em: anterior.confirmado_em } : null,
    total: reais(desembolsado(atual.participantes) - desembolsado(anterior?.participantes ?? [])),
    participantes,
    despesas: despesasNovas.filter((d) => !parDaNova.has(d)),
    mudancas: mudancasFinais,
    // o estorno de uma despesa excluída já aparece nas mudanças
    pagamentos: atual.transferencias.filter(
      (t) => t.tipo !== 'estorno' && (t.origem_pagamento_id === null || !jaAcertados.pagamentos.has(t.origem_pagamento_id))
    ),
    pagamentos_excluidos: (anterior?.transferencias ?? []).filter(
      (t) => t.tipo !== 'estorno' && t.origem_pagamento_id !== null && !pagamentosDeAgora.has(t.origem_pagamento_id)
    ),
    meses,
  };
}
