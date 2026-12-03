// Leitor da fatura do cartão Nubank em PDF (o arquivo que vai por e-mail).
//
// Layout (faturas de 10, 11 e 12/2026): cabeçalho "FATURA dd MMM aaaa" (o
// vencimento) com o nome acima; "Resumo da fatura atual" com "Fatura
// anterior" e "Total a pagar"; páginas "TRANSAÇÕES" com linhas
// "dd MMM | •••• 1234 | estabelecimento - Parcela 3/6 | R$ 10,00" de um ou mais
// cartões. Sem o final do cartão: lançamentos do próprio banco, estornos
// ("Estorno de ...", valor negativo, com uma explicação abaixo, sem data) e o
// bloco "Pagamentos". Compra é positiva; pagamento e estorno, negativos.
//
// Sem ano na data (deduzido do vencimento). A parcela vem datada no mês da
// fatura, como no CSV.

import { anoDaData } from './mercadoPagoPdf';
import { valorEmCentavos } from './normalizar';
import { BANCO_NUBANK } from './nubank';
import type { ItemPdf } from './pdf';
import { nomeProvavel } from './titular';
import type { LeituraExtrato, LinhaExtrato, LinhaIlegivel } from './tipos';

const MESES = ['JAN', 'FEV', 'MAR', 'ABR', 'MAI', 'JUN', 'JUL', 'AGO', 'SET', 'OUT', 'NOV', 'DEZ'];
const DATA_CURTA = /^(\d{2}) (JAN|FEV|MAR|ABR|MAI|JUN|JUL|AGO|SET|OUT|NOV|DEZ)$/;
const CABECALHO = /^FATURA (\d{2}) ([A-Z]{3}) (\d{4})$/;
const VALOR = /^[-−]?\s*R\$\s*[\d.]+,\d{2}$/;
const CARTAO = /^•{4} \d{4}$/;
const PARCELA = /\s*-\s*Parcela (\d{1,3})\/(\d{1,3})$/i;

const centavosDe = (texto: string) => valorEmCentavos(texto.replace('−', '-').replace('R$', '').replace(/\s/g, ''));

export function ehNubankFaturaPdf(itens: ItemPdf[]): boolean {
  return (
    itens.some((i) => CABECALHO.test(i.texto)) &&
    itens.some((i) => i.texto === 'TRANSAÇÕES') &&
    itens.some((i) => /Nubank|Nu Pagamentos/i.test(i.texto))
  );
}

/** O valor na mesma linha de um rótulo do resumo. */
function valorDoRotulo(itens: ItemPdf[], rotulo: string): number | null {
  const resumo = itens.find((i) => i.texto === 'RESUMO DA FATURA ATUAL');
  const r = resumo && itens.find((i) => i.pagina === resumo.pagina && i.texto === rotulo);
  if (!r) return null;
  const v = itens.find((i) => i.pagina === r.pagina && Math.abs(i.y - r.y) <= 2 && i.x > r.x && VALOR.test(i.texto));
  return v ? centavosDe(v.texto) : null;
}

export function lerNubankFaturaPdf(itens: ItemPdf[]): LeituraExtrato {
  const linhas: LinhaExtrato[] = [];
  const ilegiveis: LinhaIlegivel[] = [];

  const cabecalho = itens.find((i) => CABECALHO.test(i.texto));
  const m = cabecalho?.texto.match(CABECALHO);
  const mes = m ? MESES.indexOf(m[2]) : -1;
  const vencimento = m && mes >= 0 ? new Date(Date.UTC(Number(m[3]), mes, Number(m[1]))) : null;
  // o nome fica logo acima de "FATURA ..."
  const nomeNoTopo =
    cabecalho &&
    itens.find((i) => i.pagina === cabecalho.pagina && i.y > cabecalho.y + 2 && i.y - cabecalho.y <= 25 && Math.abs(i.x - cabecalho.x) <= 10);

  const paginas = [...new Set(itens.filter((i) => i.texto === 'TRANSAÇÕES').map((i) => i.pagina))].sort((a, b) => a - b);
  let posicao = 0;
  for (const pagina of paginas) {
    const daPagina = itens.filter((i) => i.pagina === pagina);
    for (const data of daPagina.filter((i) => DATA_CURTA.test(i.texto)).sort((a, b) => b.y - a.y)) {
      const aoLado = daPagina.filter((i) => Math.abs(i.y - data.y) <= 2 && i.x > data.x).sort((a, b) => a.x - b.x);
      const valorItem = aoLado.filter((i) => VALOR.test(i.texto)).slice(-1)[0];
      const titulo = aoLado
        .filter((i) => i !== valorItem && !CARTAO.test(i.texto))
        .map((i) => i.texto)
        .join(' ')
        .trim();
      posicao++;
      const original = [data.texto, ...aoLado.map((i) => i.texto)].join(' ; ');
      const valor = valorItem ? centavosDe(valorItem.texto) : null;
      if (!vencimento || valor === null || !titulo) {
        const faltando = !vencimento ? 'vencimento' : valor === null ? 'valor' : 'descrição';
        ilegiveis.push({ posicao, texto: original, motivo: `Sem ${faltando} legível` });
        continue;
      }
      const parcela = titulo.match(PARCELA);
      const [, dia, nomeDoMes] = data.texto.match(DATA_CURTA)!;
      linhas.push({
        dataLancamento: anoDaData(Number(dia), MESES.indexOf(nomeDoMes) + 1, vencimento, null),
        dataOriginal: null,
        valorCentavos: -valor, // na fatura, compra é positiva
        descricao: titulo.replace(PARCELA, ''),
        acao: null,
        contraparte: null,
        tipoBanco: null,
        fitid: null,
        linhaOriginal: original,
        parcelaNumero: parcela ? Number(parcela[1]) : null,
        parcelaTotal: parcela ? Number(parcela[2]) : null,
      });
    }
  }

  // conferência: saldo anterior mais tudo o que a fatura lista dá o total a pagar
  const anterior = valorDoRotulo(itens, 'Fatura anterior');
  const total = valorDoRotulo(itens, 'Total a pagar');
  if (anterior !== null && total !== null && anterior - linhas.reduce((s, l) => s + l.valorCentavos, 0) !== total) {
    ilegiveis.push({ posicao: 0, texto: '', motivo: 'A soma dos lançamentos lidos não fecha com o total da fatura' });
  }

  const datas = linhas.map((l) => l.dataLancamento).sort();
  return {
    formato: 'nubank_cartao_pdf',
    titular: nomeProvavel(nomeNoTopo?.texto),
    periodo: datas.length ? { inicio: datas[0], fim: datas[datas.length - 1] } : null,
    // a fatura reúne vários cartões: não há um final de conta único
    conta: { banco: BANCO_NUBANK, finalConta: null },
    linhas,
    totalSaldos: 0,
    ilegiveis,
    fatura: { vencimento: vencimento?.toISOString().slice(0, 10) ?? null, totalCentavos: total },
  };
}
