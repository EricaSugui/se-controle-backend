// Leitor da fatura do cartão Itaú (internet banking, "Fatura paga" em
// Excel). O topo traz nome, agência e conta (descartados) e a linha do
// cartão com final, total e vencimento; depois vêm os lançamentos.
//
// Sinal: na planilha, compra é positiva e crédito (pagamento, estorno) é
// negativo. Aqui vale a convenção de todos os leitores: negativo = saída.
// Parcela: a data é a da compra original, e "Parcela 5 de 12" entra na chave.

import { valorEmCentavos } from './normalizar';
import { nomeNaPlanilha } from './titular';
import { dataDaCelula, lerAba, rotulo, type Celula } from './planilha';
import type { LeituraExtrato, LinhaExtrato, LinhaIlegivel } from './tipos';

const ROTULOS = ['DATA', 'LANCAMENTO', 'PARCELAMENTO', 'VALOR'];

/**
 * "USD 7,99 (cotação R$ 4,99)" → moeda e valor original em centavos. O iene
 * não tem centavos: "JPY 1.500" também vale.
 */
export function valorEstrangeiro(texto: string | null): { moedaOriginal: string | null; valorOriginalCentavos: number | null } {
  const m = (texto ?? '').replace(/\s+/g, ' ').trim().match(/^([A-Z]{3}) (\d[\d.]*(?:,\d{2})?)(?![\d,])/);
  if (!m || m[1] === 'BRL') return { moedaOriginal: null, valorOriginalCentavos: null };
  return { moedaOriginal: m[1], valorOriginalCentavos: valorEmCentavos(m[2]) };
}

export function ehItauFatura(_texto: string, bytes: Buffer): boolean {
  return lerAba(bytes, ROTULOS) !== null;
}

const PARCELA = /PARCELA\s+(\d{1,3})\s+DE\s+(\d{1,3})/;

function centavos(valor: Celula): number | null {
  if (typeof valor === 'number' && Number.isFinite(valor)) return Math.round(valor * 100);
  if (typeof valor === 'string') return valorEmCentavos(valor.replace(/R\$\s*/, ''));
  return null;
}

export function lerItauFatura(_texto: string, bytes: Buffer): LeituraExtrato {
  const planilha = lerAba(bytes, ROTULOS) ?? [];
  const linhas: LinhaExtrato[] = [];
  const ilegiveis: LinhaIlegivel[] = [];
  let colunas: Record<string, number> | null = null;
  let colunasCartao: Record<string, number> | null = null;
  let finalCartao: string | null = null;
  let vencimento: string | null = null;
  let totalCentavos: number | null = null;

  planilha.forEach((celulas, i) => {
    const posicao = i + 1;
    const rotulos = celulas.map(rotulo);

    // cabeçalho do cartão: "Cartão | Valor | Vencimento"; a linha de baixo traz os valores
    if (rotulos.includes('CARTAO') && rotulos.includes('VENCIMENTO') && !colunas) {
      colunasCartao = Object.fromEntries(rotulos.map((r, indice) => [r, indice]).filter(([r]) => r !== ''));
      return;
    }
    if (colunasCartao && !colunas && vencimento === null) {
      const nomeCartao = String(celulas[colunasCartao['CARTAO']] ?? '');
      finalCartao = nomeCartao.match(/final\s*(\d{4})/i)?.[1] ?? null;
      vencimento = dataDaCelula(celulas[colunasCartao['VENCIMENTO']] ?? null);
      totalCentavos = centavos(celulas[colunasCartao['VALOR']] ?? null);
      return;
    }

    if (ROTULOS.every((r) => rotulos.includes(r))) {
      colunas = Object.fromEntries(rotulos.map((r, indice) => [r, indice]).filter(([r]) => r !== ''));
      return;
    }
    if (!colunas) return;

    const campo = (nome: string): Celula => {
      const indice = colunas![nome];
      return indice === undefined ? null : celulas[indice] ?? null;
    };
    const dataCelula = campo('DATA');
    if (dataCelula === null || dataCelula === '') return; // rodapé, avisos

    const descricao = String(campo('LANCAMENTO') ?? '').replace(/\s+/g, ' ').trim();
    const dataLancamento = dataDaCelula(dataCelula);
    const valor = centavos(campo('VALOR'));
    const original = celulas.filter((c) => c !== null && c !== '').join(' ; ');
    // rodapé ("Encargos...", avisos do banco): texto na coluna da data e sem valor
    if (!dataLancamento && valor === null) return;

    if (!dataLancamento || valor === null || descricao === '') {
      const faltando = [!dataLancamento && 'data', valor === null && 'valor', descricao === '' && 'descrição']
        .filter(Boolean)
        .join(', ');
      ilegiveis.push({ posicao, texto: original, motivo: `Sem ${faltando} legível` });
      return;
    }

    const parcela = rotulo(campo('PARCELAMENTO')).match(PARCELA);
    // coluna sem título entre Valor e Titularidade: valor em moeda estrangeira e cotação
    const indiceValor = colunas['VALOR'];
    const moeda = celulas.slice(indiceValor + 1, colunas['TITULARIDADE'] ?? indiceValor + 2).find((c) => typeof c === 'string' && c.trim());

    linhas.push({
      dataLancamento,
      dataOriginal: null,
      valorCentavos: -valor,
      descricao,
      acao: typeof moeda === 'string' ? moeda.replace(/\s+/g, ' ').trim() : null,
      ...valorEstrangeiro(typeof moeda === 'string' ? moeda : null),
      contraparte: null,
      tipoBanco: String(campo('TIPO DO CARTAO') ?? '').trim() || null,
      fitid: null,
      linhaOriginal: original,
      parcelaNumero: parcela ? Number(parcela[1]) : null,
      parcelaTotal: parcela ? Number(parcela[2]) : null,
    });
  });

  const datas = linhas.map((l) => l.dataLancamento).sort();
  return {
    formato: 'itau_fatura',
    titular: nomeNaPlanilha(planilha, 'NOME'),
    // período = das compras listadas (as parcelas trazem a data original)
    periodo: datas.length ? { inicio: datas[0], fim: datas[datas.length - 1] } : null,
    conta: { banco: '0341', finalConta: finalCartao },
    linhas,
    totalSaldos: 0,
    ilegiveis,
    fatura: { vencimento, totalCentavos },
  };
}
