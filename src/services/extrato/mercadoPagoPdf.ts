// Leitor da fatura do cartão Mercado Pago em PDF. O PDF é lido como pedaços
// de texto com posição (pdf.ts); as linhas da tabela são remontadas por ela.
//
// Layout (fatura de novembro/2026): "Vencimento: dd/mm/aaaa" em toda página;
// "Total: R$ ..." no resumo; blocos "Movimentações na fatura" (pagamentos,
// juros, IOF) e um por cartão ("Cartão Visa [****3171]"), cada um com o
// cabeçalho "Data | Movimentações | Valor em R$" e fechado por "Total".
// Cada linha: data dd/mm à esquerda, descrição (às vezes em 2–3 linhas, acima
// e abaixo da data), "Parcela N de M" e o valor à direita.
//
// Sem ano na data: deduzido do vencimento (e, na parcela, do número dela:
// "Parcela 9 de 10" é de uns 9 meses antes). Sem sinal no valor: crédito é
// reconhecido pela descrição (pagamento da fatura, estorno, devolução).

import { valorEmCentavos } from './normalizar';
import type { ItemPdf } from './pdf';
import { nomeAcimaDe } from './titular';
import type { LeituraExtrato, LinhaExtrato, LinhaIlegivel } from './tipos';

const DATA_CURTA = /^(\d{2})\/(\d{2})$/;
const PARCELA = /^Parcela (\d{1,3}) de (\d{1,3})$/i;
const VALOR = /^-?\s*R\$\s*[\d.]+,\d{2}$/;
// "Valor parcelado de compra": crédito que estorna a compra à vista quando ela
// vira parcelada (a "Compra parcelada de ..." entra como Parcela 1 de N)
const CREDITO = /^(PAGAMENTO DA FATURA|PAGAMENTO RECEBIDO|ESTORNO|DEVOLU|CREDITO|REEMBOLSO|CANCELAMENTO|VALOR PARCELADO)/;

/** Colunas, pela posição x do cabeçalho de cada bloco. */
type Colunas = { descricao: number; parcela: number; valor: number };

const semAcento = (t: string) => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();

export function ehMercadoPagoPdf(itens: ItemPdf[]): boolean {
  return (
    itens.some((i) => /^Vencimento:\s*\d{2}\/\d{2}\/\d{4}/.test(i.texto)) &&
    itens.some((i) => i.texto === 'Movimentações' || i.texto === 'Movimentações na fatura') &&
    itens.some((i) => i.texto === 'Valor em R$')
  );
}

/** Ano da data dd/mm a partir do vencimento; parcela N puxa para N meses antes. */
export function anoDaData(dia: number, mes: number, vencimento: Date, parcela: number | null): string {
  const esperado = new Date(Date.UTC(vencimento.getUTCFullYear(), vencimento.getUTCMonth() - (parcela ?? 0), vencimento.getUTCDate()));
  let melhor: Date | null = null;
  for (const ano of [vencimento.getUTCFullYear(), vencimento.getUTCFullYear() - 1, vencimento.getUTCFullYear() - 2]) {
    const candidata = new Date(Date.UTC(ano, mes - 1, dia));
    if (candidata.getUTCMonth() !== mes - 1 || candidata > vencimento) continue;
    if (!melhor || Math.abs(candidata.getTime() - esperado.getTime()) < Math.abs(melhor.getTime() - esperado.getTime())) melhor = candidata;
  }
  return (melhor ?? new Date(Date.UTC(vencimento.getUTCFullYear(), mes - 1, dia))).toISOString().slice(0, 10);
}

export function lerMercadoPagoPdf(itens: ItemPdf[]): LeituraExtrato {
  const linhas: LinhaExtrato[] = [];
  const ilegiveis: LinhaIlegivel[] = [];

  const venc = itens.map((i) => i.texto.match(/^Vencimento:\s*(\d{2})\/(\d{2})\/(\d{4})/)).find(Boolean);
  const vencimento = venc ? new Date(Date.UTC(Number(venc[3]), Number(venc[2]) - 1, Number(venc[1]))) : null;
  // total: o "Total" do "Resumo da fatura" (outras páginas trazem "Total: R$"
  // de ofertas de parcelamento, que não é o da fatura)
  const resumo = itens.find((i) => i.texto === 'Resumo da fatura');
  const totalRotulo = resumo
    ? itens.filter((i) => i.pagina === resumo.pagina && i.y < resumo.y && i.texto === 'Total').sort((a, b) => b.y - a.y)[0]
    : undefined;
  const totalItem = totalRotulo
    ? itens.find((i) => i.pagina === totalRotulo.pagina && Math.abs(i.y - totalRotulo.y) <= 3 && i.x > totalRotulo.x && VALOR.test(i.texto))
    : undefined;
  const totalCentavos = totalItem ? valorEmCentavos(totalItem.texto.replace(/R\$\s*/, '').replace(/\s/g, '')) : null;

  const finais = new Map<string, number>();
  const paginas = [...new Set(itens.map((i) => i.pagina))].sort((a, b) => a - b);
  let posicao = 0;

  for (const pagina of paginas) {
    // de cima para baixo, da esquerda para a direita
    const daPagina = itens.filter((i) => i.pagina === pagina).sort((a, b) => b.y - a.y || a.x - b.x);
    let colunas: Colunas | null = null;
    let cartao: string | null = null;
    let bloco: ItemPdf[] = [];

    const fecharBloco = () => {
      if (colunas && bloco.length) montarLinhas(bloco, colunas, cartao);
      bloco = [];
    };

    for (const item of daPagina) {
      const cartaoMatch = item.texto.match(/^Cart[aã]o .*\[\**(\d{4})\]$/);
      if (cartaoMatch) {
        fecharBloco();
        colunas = null;
        cartao = cartaoMatch[1];
        continue;
      }
      if (item.texto === 'Movimentações na fatura') {
        fecharBloco();
        colunas = null;
        cartao = null;
        continue;
      }
      // cabeçalho: "Data", "Movimentações" e "Valor em R$" na mesma altura
      if (item.texto === 'Data') {
        const mesmaLinha = daPagina.filter((o) => Math.abs(o.y - item.y) <= 2);
        const mov = mesmaLinha.find((o) => o.texto === 'Movimentações');
        const val = mesmaLinha.find((o) => o.texto === 'Valor em R$');
        if (mov && val) {
          fecharBloco();
          colunas = { descricao: mov.x - 10, parcela: mov.x + (val.x - mov.x) * 0.6, valor: val.x - 20 };
          continue;
        }
      }
      if (!colunas) continue;
      if (item.texto === 'Total' && item.x < colunas.descricao) {
        fecharBloco();
        colunas = null;
        continue;
      }
      if (mesmaAlturaDeCabecalho(item, daPagina)) continue;
      bloco.push(item);
    }
    fecharBloco();
  }

  function montarLinhas(bloco: ItemPdf[], col: Colunas, cartao: string | null) {
    const ancoras = bloco.filter((i) => i.x < col.descricao && DATA_CURTA.test(i.texto));
    const grupos = new Map<ItemPdf, ItemPdf[]>(ancoras.map((a) => [a, []]));
    for (const item of bloco) {
      if (ancoras.includes(item)) continue;
      // cada pedaço vai para a data mais próxima na vertical (a descrição
      // quebrada fica acima e abaixo da linha da data)
      let melhor: ItemPdf | null = null;
      for (const a of ancoras) if (!melhor || Math.abs(a.y - item.y) < Math.abs(melhor.y - item.y)) melhor = a;
      if (melhor && Math.abs(melhor.y - item.y) <= 16) grupos.get(melhor)!.push(item);
    }

    for (const [ancora, pedacos] of grupos) {
      posicao++;
      const [, dia, mes] = ancora.texto.match(DATA_CURTA)!;
      const descricao = pedacos
        .filter((p) => p.x >= col.descricao && p.x < col.parcela && !PARCELA.test(p.texto))
        .sort((a, b) => b.y - a.y || a.x - b.x)
        .map((p) => p.texto)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      const parcela = pedacos.map((p) => p.texto.match(PARCELA)).find(Boolean) ?? null;
      const valorItem = pedacos.find((p) => p.x >= col.valor && VALOR.test(p.texto));
      const original = [ancora, ...pedacos].sort((a, b) => b.y - a.y || a.x - b.x).map((p) => p.texto).join(' ; ');
      const centavos = valorItem ? valorEmCentavos(valorItem.texto.replace(/R\$\s*/, '').replace(/\s/g, '')) : null;

      if (!vencimento || centavos === null || descricao === '') {
        const faltando = [!vencimento && 'vencimento', centavos === null && 'valor', descricao === '' && 'descrição'].filter(Boolean).join(', ');
        ilegiveis.push({ posicao, texto: original, motivo: `Sem ${faltando} legível` });
        continue;
      }

      const numero = parcela ? Number(parcela[1]) : null;
      const credito = CREDITO.test(semAcento(descricao)) || centavos < 0;
      if (cartao) finais.set(cartao, (finais.get(cartao) ?? 0) + 1);
      linhas.push({
        dataLancamento: anoDaData(Number(dia), Number(mes), vencimento, numero),
        dataOriginal: null,
        // o PDF não traz sinal: compra sai, crédito entra
        valorCentavos: credito ? Math.abs(centavos) : -Math.abs(centavos),
        descricao,
        acao: null,
        contraparte: null,
        tipoBanco: cartao ? `Cartão final ${cartao}` : 'Movimentação na fatura',
        fitid: null,
        linhaOriginal: original,
        parcelaNumero: numero,
        parcelaTotal: parcela ? Number(parcela[2]) : null,
      });
    }
  }

  const datas = linhas.map((l) => l.dataLancamento).sort();
  const finalMaisComum = [...finais.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return {
    formato: 'mercadopago_pdf',
    titular: nomeAcimaDe(itens, /^Emitida em:/),
    periodo: datas.length ? { inicio: datas[0], fim: datas[datas.length - 1] } : null,
    conta: { banco: '323', finalConta: finalMaisComum },
    linhas,
    totalSaldos: 0,
    ilegiveis,
    fatura: { vencimento: vencimento ? vencimento.toISOString().slice(0, 10) : null, totalCentavos },
  };
}

/** Repetição do cabeçalho da tabela ou do topo da página dentro do bloco. */
function mesmaAlturaDeCabecalho(item: ItemPdf, pagina: ItemPdf[]): boolean {
  return /^Vencimento:/.test(item.texto) || pagina.some((o) => o.texto === 'Valor em R$' && Math.abs(o.y - item.y) <= 2);
}
