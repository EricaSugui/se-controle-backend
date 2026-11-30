// Lançamento em outra moeda (P2b). O valor oficial continua na moeda da casa;
// aqui só se valida o que vem ao lado: moeda, valor original e o estado da
// conversão. Plano: se-controle-workspace, docs/planos/p2b-outra-moeda.md.

import { ehNumeroValido } from './numero';

export const MOEDAS_ACEITAS = ['USD', 'EUR', 'GBP', 'JPY'] as const;
export const FONTES_CONVERSAO = ['ultima_confirmada', 'ptax', 'fatura', 'extrato', 'manual'] as const;

export type MoedaOriginal = {
  moeda_original: string;
  valor_original: number;
  conversao: 'estimada' | 'confirmada';
  conversao_fonte: string | null;
};

/**
 * Lê moeda_original, valor_original, conversao e conversao_fonte do corpo.
 * - `moeda_original` omitido → 'manter' (o PUT de uma versão antiga do app
 *   não apaga o valor original);
 * - `null` → 'limpar' (volta a ser lançamento na moeda da casa);
 * - preenchido → os campos validados, ou o erro.
 */
export function lerMoedaOriginal(
  corpo: Record<string, unknown>,
  totalParcelas: number
): 'manter' | 'limpar' | MoedaOriginal | { erro: string } {
  const { moeda_original, valor_original, conversao, conversao_fonte } = corpo;
  if (moeda_original === undefined) return 'manter';
  if (moeda_original === null) return 'limpar';

  if (typeof moeda_original !== 'string' || !(MOEDAS_ACEITAS as readonly string[]).includes(moeda_original)) {
    return { erro: `moeda_original deve ser uma de: ${MOEDAS_ACEITAS.join(', ')}` };
  }
  if (!ehNumeroValido(valor_original) || valor_original <= 0) {
    return { erro: 'valor_original deve ser um número maior que zero' };
  }
  if (conversao !== 'estimada' && conversao !== 'confirmada') {
    return { erro: "conversao deve ser 'estimada' ou 'confirmada'" };
  }
  if (conversao_fonte !== undefined && conversao_fonte !== null && !(FONTES_CONVERSAO as readonly string[]).includes(String(conversao_fonte))) {
    return { erro: `conversao_fonte deve ser uma de: ${FONTES_CONVERSAO.join(', ')}` };
  }
  if (totalParcelas !== 1) {
    return { erro: 'Compra em outra moeda é só à vista, por enquanto' };
  }
  return {
    moeda_original,
    valor_original,
    conversao,
    conversao_fonte: (conversao_fonte as string | null | undefined) ?? (conversao === 'confirmada' ? 'manual' : null),
  };
}

/** Moeda e valor de referência de uma despesa fixa em outra moeda. */
export function lerMoedaOriginalContrato(
  corpo: Record<string, unknown>
): 'manter' | 'limpar' | { moeda_original: string; valor_original_referencia: number } | { erro: string } {
  const { moeda_original, valor_original_referencia } = corpo;
  if (moeda_original === undefined) return 'manter';
  if (moeda_original === null) return 'limpar';
  if (typeof moeda_original !== 'string' || !(MOEDAS_ACEITAS as readonly string[]).includes(moeda_original)) {
    return { erro: `moeda_original deve ser uma de: ${MOEDAS_ACEITAS.join(', ')}` };
  }
  if (!ehNumeroValido(valor_original_referencia) || valor_original_referencia <= 0) {
    return { erro: 'valor_original_referencia deve ser um número maior que zero' };
  }
  return { moeda_original, valor_original_referencia };
}
