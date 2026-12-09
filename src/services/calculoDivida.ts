// Cálculo de uma dívida de parcelas iguais (consignado): a pessoa informa o que recebeu (principal), o número
// de parcelas e o valor de cada uma; o juro é a diferença, distribuído pela tabela Price (cada parcela paga o juro
// do saldo devedor e amortiza o resto). Sem pedir a taxa: ela é deduzida. Tudo em centavos.
// Plano: docs/planos/emprestimos-e-parcelamento-de-fatura.md (workspace).

export type ParcelaCalculada = {
  numero: number;
  vencimento: string; // YYYY-MM-DD
  valor: number;
  principal: number;
  juros: number;
};

export class ErroDivida extends Error {}

const emCentavos = (v: number) => Math.round(v * 100);
const emReais = (c: number) => c / 100;

/** Soma meses mantendo o dia (limitado ao último dia do mês de destino). */
export function somarMeses(dataIso: string, meses: number): string {
  const [a, m, d] = dataIso.split('-').map(Number);
  const total = a * 12 + (m - 1) + meses;
  const ano = Math.floor(total / 12);
  const mes = (total % 12) + 1;
  const ultimo = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
  return `${ano}-${String(mes).padStart(2, '0')}-${String(Math.min(d, ultimo)).padStart(2, '0')}`;
}

/** Taxa mensal que faz o valor presente das parcelas igualar o principal (bisseção). 0 se não há juro. */
export function taxaMensal(principal: number, parcela: number, n: number): number {
  if (parcela * n <= principal) return 0;
  const valorPresente = (i: number) => (parcela * (1 - Math.pow(1 + i, -n))) / i;
  let baixo = 1e-9;
  let alto = 1;
  for (let k = 0; k < 200; k++) {
    const meio = (baixo + alto) / 2;
    if (valorPresente(meio) > principal) baixo = meio;
    else alto = meio;
  }
  return (baixo + alto) / 2;
}

export function calcularParcelas(entrada: { principal: number; parcelas: number; valor_parcela: number; primeiro_vencimento: string }): ParcelaCalculada[] {
  const { parcelas: n } = entrada;
  if (!Number.isInteger(n) || n < 1 || n > 600) throw new ErroDivida('parcelas deve ser um inteiro entre 1 e 600');
  const principal = emCentavos(entrada.principal);
  const parcela = emCentavos(entrada.valor_parcela);
  if (!(principal > 0)) throw new ErroDivida('principal deve ser maior que zero');
  if (!(parcela > 0)) throw new ErroDivida('valor_parcela deve ser maior que zero');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(entrada.primeiro_vencimento)) throw new ErroDivida('primeiro_vencimento deve ser YYYY-MM-DD');
  if (parcela * n < principal) throw new ErroDivida('A soma das parcelas é menor que o valor recebido: confira os valores');

  const taxa = taxaMensal(principal, parcela, n);
  const jurosTotal = parcela * n - principal;
  const saida: ParcelaCalculada[] = [];
  let saldo = principal;
  let jurosAcumulado = 0;
  for (let k = 1; k <= n; k++) {
    const ultima = k === n;
    // a última fecha as contas: amortiza o que sobrou e leva o resto dos centavos
    let juros = ultima ? jurosTotal - jurosAcumulado : Math.round(saldo * taxa);
    let amortiza = ultima ? saldo : parcela - juros;
    if (!ultima) {
      // arredondamento nunca deixa a amortização negativa nem maior que o saldo
      amortiza = Math.min(Math.max(amortiza, 0), saldo);
      juros = parcela - amortiza;
    }
    saida.push({
      numero: k,
      vencimento: somarMeses(entrada.primeiro_vencimento, k - 1),
      valor: emReais(ultima ? amortiza + juros : parcela),
      principal: emReais(amortiza),
      juros: emReais(juros),
    });
    saldo -= amortiza;
    jurosAcumulado += juros;
  }
  return saida;
}

/** Valor presente (em centavos) de `n` parcelas de `parcela` centavos à taxa mensal `i`. */
function valorPresente(parcela: number, n: number, i: number): number {
  if (i === 0) return parcela * n;
  return Math.round((parcela * (1 - Math.pow(1 + i, -n))) / i);
}

export type EntradaAntecipacao = {
  /** Parcelas em aberto (não pagas) da dívida, em ordem. */
  abertas: { vencimento: string; valor: number; principal: number }[];
  /** O contrato original, para deduzir a taxa. */
  contrato: { principal: number; parcelas: number; valor_parcela: number };
  valor_pago: number;
  /** Quitação parcial: o cronograma que o banco recalculou. Sem isso, a quitação é total. */
  novo?: { parcelas: number; valor_parcela: number };
};

export type ResultadoAntecipacao = {
  total: boolean;
  principal_antes: number;
  principal_depois: number;
  juros: number;
  economia: number;
  novas: ParcelaCalculada[];
};

/**
 * Quitação antecipada. Total: encerra todas as parcelas em aberto. Parcial: encerra as em aberto e entra o novo
 * cronograma do banco. O juro da quitação é o valor pago menos o principal amortizado (nunca negativo); a economia é o
 * que se pagaria sem antecipar menos o que se paga com ela. Tudo em centavos por dentro.
 */
export function calcularAntecipacao(e: EntradaAntecipacao): ResultadoAntecipacao {
  if (e.abertas.length === 0) throw new ErroDivida('A dívida já está quitada');
  const pago = emCentavos(e.valor_pago);
  if (!(pago > 0)) throw new ErroDivida('valor_pago deve ser maior que zero');
  const antes = e.abertas.reduce((a, p) => a + emCentavos(p.principal), 0);
  const aPagar = e.abertas.reduce((a, p) => a + emCentavos(p.valor), 0);

  if (!e.novo) {
    return {
      total: true,
      principal_antes: emReais(antes),
      principal_depois: 0,
      juros: emReais(Math.max(0, pago - antes)),
      economia: emReais(aPagar - pago),
      novas: [],
    };
  }

  const { parcelas: n, valor_parcela: v } = e.novo;
  if (!Number.isInteger(n) || n < 1 || n > 600) throw new ErroDivida('parcelas deve ser um inteiro entre 1 e 600');
  const parcela = emCentavos(v);
  if (!(parcela > 0)) throw new ErroDivida('valor_parcela deve ser maior que zero');
  const taxa = taxaMensal(emCentavos(e.contrato.principal), emCentavos(e.contrato.valor_parcela), e.contrato.parcelas);
  const depois = valorPresente(parcela, n, taxa);
  if (depois >= antes) throw new ErroDivida('O novo cronograma não reduz a dívida: confira o valor e o número de parcelas');
  const novas = calcularParcelas({
    principal: emReais(depois),
    parcelas: n,
    valor_parcela: v,
    primeiro_vencimento: e.abertas[0].vencimento,
  });
  const novasTotal = novas.reduce((a, p) => a + emCentavos(p.valor), 0);
  return {
    total: false,
    principal_antes: emReais(antes),
    principal_depois: emReais(depois),
    juros: emReais(Math.max(0, pago - (antes - depois))),
    economia: emReais(aPagar - pago - novasTotal),
    novas,
  };
}
