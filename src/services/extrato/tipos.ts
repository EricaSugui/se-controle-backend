// Saída comum de todos os leitores de extrato (OFX, TXT do Itaú e, depois,
// CSV do Nubank e Excel do BTG). A linha é evidência bancária, não um
// lançamento: quem decide o que ela vira é a pessoa, na revisão.

export type FormatoExtrato = 'ofx' | 'itau_txt' | 'btg_xls' | 'nubank_csv' | 'itau_fatura' | 'btg_fatura' | 'mercadopago_pdf' | 'mp_conta_pdf' | 'itau_pdf' | 'itau_fatura_pdf' | 'nubank_cartao_csv' | 'nubank_cartao_pdf';

/** Formatos de fatura de cartão de crédito (os outros são extrato de conta). */
export const FORMATOS_FATURA: FormatoExtrato[] = ['itau_fatura', 'btg_fatura', 'mercadopago_pdf', 'itau_fatura_pdf', 'nubank_cartao_csv', 'nubank_cartao_pdf'];

export type LinhaExtrato = {
  /** Data em que o banco lançou o movimento (AAAA-MM-DD). */
  dataLancamento: string;
  /** Hora do lançamento (HH:MM), quando o banco informa (BTG). Entra na chave. */
  horaLancamento?: string | null;
  /** Data real do movimento quando o banco a coloca na descrição (Pix). */
  dataOriginal: string | null;
  /** Valor em centavos, com sinal: negativo = saída. */
  valorCentavos: number;
  /** Descrição como veio no arquivo. */
  descricao: string;
  /** Tipo do lançamento segundo o banco (ex.: "Pagamento de fatura"). */
  acao: string | null;
  /** Favorecido ou pagador por extenso, quando o arquivo traz. */
  contraparte: string | null;
  /** Categoria técnica do banco (ex.: PIX, BOLETO, CREDIT). */
  tipoBanco: string | null;
  /** Identificador do banco para a transação, quando existe (FITID do OFX). */
  fitid: string | null;
  /** Trecho do arquivo de onde a linha saiu, sem alteração. */
  linhaOriginal: string;
  /** Banco e final da conta do outro lado (Nubank). Só é gravado se a conta for de quem importa. */
  outraConta?: { banco: string; final: string } | null;
  /** Fatura de cartão: "Parcela 5 de 12" → 5 e 12. Entra na chave. */
  parcelaNumero?: number | null;
  parcelaTotal?: number | null;
  /** Valor em outra moeda que o banco informa (fatura: "USD 7,99 (cotação ...)"). */
  moedaOriginal?: string | null;
  valorOriginalCentavos?: number | null;
};

export type LinhaIlegivel = {
  /** Número da linha no arquivo (TXT) ou posição da transação (OFX). */
  posicao: number;
  texto: string;
  motivo: string;
};

/** Saldo que o banco informa no FIM do dia. */
export type SaldoInformado = { data: string; centavos: number };

export type LeituraExtrato = {
  formato: FormatoExtrato;
  periodo: { inicio: string; fim: string } | null;
  /** Código do banco e final da conta, para conferir a conta escolhida. */
  conta: { banco: string | null; finalConta: string | null };
  linhas: LinhaExtrato[];
  /** Nome no cabeçalho do arquivo, quando há. Só para a conferência (titular.ts): nunca é gravado. */
  titular?: string | null;
  /** Linhas de saldo (não são movimentos). */
  totalSaldos: number;
  /** Saldo por dia, quando o formato informa e foi conferido em amostra. */
  saldos?: SaldoInformado[];
  ilegiveis: LinhaIlegivel[];
  /** Fatura de cartão: vencimento e total segundo o banco. */
  fatura?: { vencimento: string | null; totalCentavos: number | null } | null;
};

export type LinhaComChave = LinhaExtrato & {
  descricaoNormalizada: string;
  ordinal: number;
  chaveNatural: string;
};

export type ExtratoLido = Omit<LeituraExtrato, 'linhas'> & { linhas: LinhaComChave[] };

export class FormatoNaoReconhecido extends Error {
  constructor(mensagem?: string) {
    super(
      mensagem ??
      'Não conseguimos interpretar este arquivo. Por enquanto, o Tenência lê extratos em OFX, o TXT do Itaú, o Excel do BTG, o extrato do Itaú em PDF, o CSV do Nubank (conta e cartão), a fatura do cartão Nubank em PDF, as faturas dos cartões Itaú e BTG em planilha e, em PDF, o extrato e a fatura do Mercado Pago e a fatura do Itaú.'
    );
    this.name = 'FormatoNaoReconhecido';
  }
}
