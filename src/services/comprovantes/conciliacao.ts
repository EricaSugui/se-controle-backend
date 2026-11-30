// Conciliação do comprovante com as despesas da casa (P3, C2): evita lançar o
// mesmo gasto duas vezes. Plano: se-controle-workspace,
// docs/planos/comprovantes.md, seção 11.
//
// Regras puras (sem banco): o serviço busca as despesas da janela e passa
// para cá. O valor é sempre exato; a data tem janela; o nome só ordena.

export const JANELA_DIAS = 5;
/** Nota sem data: só despesas dos últimos dias. */
export const DIAS_SEM_DATA = 120;
export const MAXIMO_CANDIDATAS = 5;

export type NotaParaConciliar = {
  valor: number | null;
  moeda: string | null; // null = BRL
  data_documento: string | null;
  estabelecimento: string | null;
};

export type DespesaParaConciliar = {
  id: number;
  data: string; // AAAA-MM-DD
  descricao: string | null;
  categoria_nome: string | null;
  valor: number; // total em reais (soma das parcelas)
  moeda_original: string | null;
  valor_original: number | null;
  total_parcelas: number;
  ja_tem_comprovante: boolean;
};

export type Candidata = DespesaParaConciliar & { dias_de_diferenca: number | null; mesmo_estabelecimento: boolean };

const DIA_MS = 24 * 60 * 60 * 1000;
const centavos = (v: number) => Math.round(v * 100);

export function diasEntre(a: string, b: string): number {
  return Math.abs(Math.round((Date.parse(`${a.slice(0, 10)}T00:00:00Z`) - Date.parse(`${b.slice(0, 10)}T00:00:00Z`)) / DIA_MS));
}

/**
 * Nota em reais: bate com o total da despesa. Nota em outra moeda: a despesa
 * precisa estar nessa moeda e ter o mesmo valor original (o valor em reais
 * muda com o câmbio e o IOF, então não entra).
 */
export function mesmoValor(nota: NotaParaConciliar, despesa: DespesaParaConciliar): boolean {
  if (nota.valor == null) return false;
  const moeda = nota.moeda ?? 'BRL';
  if (moeda === 'BRL') return centavos(despesa.valor) === centavos(nota.valor);
  return despesa.moeda_original === moeda && despesa.valor_original != null && centavos(despesa.valor_original) === centavos(nota.valor);
}

const normalizar = (t: string) =>
  t
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const palavras = (t: string) => normalizar(t).split(' ').filter((p) => p.length >= 3);

/** Alguma palavra (3+ letras) do estabelecimento aparece na descrição, ou o contrário. */
export function nomeParecido(estabelecimento: string | null, descricao: string | null): boolean {
  if (!estabelecimento || !descricao) return false;
  const a = normalizar(estabelecimento);
  const b = normalizar(descricao);
  return palavras(estabelecimento).some((p) => b.includes(p)) || palavras(descricao).some((p) => a.includes(p));
}

/** Despesas que combinam com a nota, a mais provável primeiro; vazio se a nota não tem valor. */
export function candidatas(nota: NotaParaConciliar, despesas: DespesaParaConciliar[]): Candidata[] {
  if (nota.valor == null) return [];
  return despesas
    .filter((d) => mesmoValor(nota, d))
    .map<Candidata>((d) => ({
      ...d,
      dias_de_diferenca: nota.data_documento ? diasEntre(d.data, nota.data_documento) : null,
      mesmo_estabelecimento: nomeParecido(nota.estabelecimento, d.descricao),
    }))
    .filter((d) => d.dias_de_diferenca === null || d.dias_de_diferenca <= JANELA_DIAS)
    .sort(
      (a, b) =>
        Number(b.mesmo_estabelecimento) - Number(a.mesmo_estabelecimento) ||
        (a.dias_de_diferenca ?? 0) - (b.dias_de_diferenca ?? 0) ||
        b.id - a.id
    )
    .slice(0, MAXIMO_CANDIDATAS);
}

export type PreenchimentoDespesa = {
  data: string | null;
  descricao: string | null;
  /** Nota em reais: o valor da despesa. */
  valor_parcela?: number;
  /** Nota em outra moeda: o valor em reais fica para a cotação sugerida (estimado). */
  moeda_original?: string;
  valor_original?: number;
};

/** O que a nota já diz para abrir uma despesa nova; null se não tem valor. */
export function preenchimentoParaCriar(nota: NotaParaConciliar): PreenchimentoDespesa | null {
  if (nota.valor == null) return null;
  const base = { data: nota.data_documento, descricao: nota.estabelecimento };
  const moeda = nota.moeda ?? 'BRL';
  return moeda === 'BRL' ? { ...base, valor_parcela: nota.valor } : { ...base, moeda_original: moeda, valor_original: nota.valor };
}
