// Leitor da fatura do cartão Itaú em PDF (o app do celular só exporta PDF).
//
// Layout (vencimento 06/12/2026): a página de lançamentos tem duas colunas.
// Blocos "Pagamentos efetuados", "Lançamentos: compras e saques" e
// "Lançamentos: produtos e serviços", linhas "dd/mm | estabelecimento 01/03 |
// valor" (compra positiva), fechando em "Total dos lançamentos atuais".
// "Compras parceladas - próximas faturas" fica de fora. Os encargos só
// aparecem no quadro "Encargos cobrados nesta fatura", sem data: usam a de
// emissão. Boleto, endereço e CPF não saem daqui.

import { anoDaData } from './mercadoPagoPdf';
import { valorEmCentavos } from './normalizar';
import type { ItemPdf } from './pdf';
import { nomeAoLado } from './titular';
import type { LeituraExtrato, LinhaExtrato, LinhaIlegivel } from './tipos';

const DATA_CURTA = /^(\d{2})\/(\d{2})$/;
const VALOR = /^-?\s*[\d.]+,\d{2}$/;
const PARCELA_NO_FIM = /\s+(\d{2})\/(\d{2})$/;
const INICIO = /^(Pagamentos efetuados|Lan[cç]amentos: .+|Lan[cç]amentos internacionais)$/;
const FIM = /^(Total dos lan[cç]amentos atuais|Compras parceladas - pr[oó]ximas faturas|Limites de cr[eé]dito)$/;
/** Onde começa a coluna da direita. */
const MEIO_DA_PAGINA = 345;

export function ehItauFaturaPdf(itens: ItemPdf[]): boolean {
  return (
    itens.some((i) => i.texto === 'Total desta fatura') &&
    itens.some((i) => i.texto === 'Pagamentos efetuados' || i.texto === 'Lançamentos: compras e saques') &&
    itens.some((i) => /^Emiss[aã]o:\s*\d{2}\/\d{2}\/\d{4}/.test(i.texto))
  );
}

const centavosDe = (texto: string) => valorEmCentavos(texto.replace(/\s/g, ''));

/** O último valor na mesma altura de um rótulo, dentro da coluna dele. */
function valorDoRotulo(itens: ItemPdf[], rotulo: string): number | null {
  const r = itens.find((i) => i.texto === rotulo);
  if (!r) return null;
  const v = itens
    .filter((i) => i.pagina === r.pagina && Math.abs(i.y - r.y) <= 2 && i.x > r.x && i.x - r.x < 200 && VALOR.test(i.texto))
    .sort((a, b) => a.x - b.x)[0];
  return v ? centavosDe(v.texto) : null;
}

function dataDe(itens: ItemPdf[], rotulo: RegExp): Date | null {
  const m = itens.map((i) => i.texto.match(rotulo)).find(Boolean);
  return m ? new Date(Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]))) : null;
}

export function lerItauFaturaPdf(itens: ItemPdf[]): LeituraExtrato {
  const linhas: LinhaExtrato[] = [];
  const ilegiveis: LinhaIlegivel[] = [];
  const vencimento = dataDe(itens, /^Vencimento:\s*(\d{2})\/(\d{2})\/(\d{4})/);
  const emissao = dataDe(itens, /^Emiss[aã]o:\s*(\d{2})\/(\d{2})\/(\d{4})/);
  const finalCartao = itens.map((i) => i.texto.match(/^\d{4}\.X{4}\.X{4}\.(\d{4})$/)?.[1]).find(Boolean) ?? null;

  const nova = (parcial: Pick<LinhaExtrato, 'dataLancamento' | 'valorCentavos' | 'descricao' | 'linhaOriginal'> & Partial<LinhaExtrato>) =>
    linhas.push({ dataOriginal: null, acao: null, contraparte: null, tipoBanco: null, fitid: null, parcelaNumero: null, parcelaTotal: null, ...parcial });

  let posicao = 0;
  let naTabela = false; // continua da coluna da esquerda para a da direita e entre páginas
  let compras = 0; // lançamentos fora os pagamentos, para conferir
  let emPagamentos = false;

  for (const pagina of [...new Set(itens.map((i) => i.pagina))].sort((a, b) => a - b)) {
    const daPagina = itens.filter((i) => i.pagina === pagina && i.texto.trim());
    for (const coluna of [daPagina.filter((i) => i.x < MEIO_DA_PAGINA), daPagina.filter((i) => i.x >= MEIO_DA_PAGINA)]) {
      for (const item of [...coluna].sort((a, b) => b.y - a.y || a.x - b.x)) {
        if (INICIO.test(item.texto)) { naTabela = true; emPagamentos = item.texto === 'Pagamentos efetuados'; continue; }
        if (FIM.test(item.texto)) { naTabela = false; continue; }
        if (!naTabela || !DATA_CURTA.test(item.texto)) continue;
        const mesmaAltura = coluna.filter((o) => Math.abs(o.y - item.y) <= 2 && o.x > item.x);
        const nome = mesmaAltura.filter((o) => o.x - item.x < 60).map((o) => o.texto).join(' ').replace(/\s+/g, ' ').trim();
        const valorItem = mesmaAltura.filter((o) => o.x - item.x >= 120 && o.x - item.x < 220 && VALOR.test(o.texto))[0];
        // a data só abre uma linha se houver estabelecimento ao lado
        if (!nome) continue;
        posicao++;
        const valor = valorItem ? centavosDe(valorItem.texto) : null;
        const original = [item.texto, nome, valorItem?.texto ?? ''].join(' ; ');
        if (!vencimento || valor === null) {
          ilegiveis.push({ posicao, texto: original, motivo: `Sem ${!vencimento ? 'vencimento' : 'valor'} legível` });
          continue;
        }
        const parcela = nome.match(PARCELA_NO_FIM);
        const numero = parcela ? Number(parcela[1]) : null;
        const [, dia, mes] = item.texto.match(DATA_CURTA)!;
        if (!emPagamentos) compras += valor;
        nova({
          dataLancamento: anoDaData(Number(dia), Number(mes), vencimento, numero),
          valorCentavos: -valor, // na fatura, compra é positiva
          descricao: parcela ? nome.replace(PARCELA_NO_FIM, '') : nome,
          parcelaNumero: numero,
          parcelaTotal: parcela ? Number(parcela[2]) : null,
          linhaOriginal: original,
        });
      }
    }
  }

  // encargos: quadro à parte, sem data
  let encargos = 0;
  const titulo = itens.find((i) => i.texto === 'Encargos cobrados nesta fatura');
  const total = itens.find((i) => i.texto === 'Total de encargos em R$');
  if (titulo && total && titulo.pagina === total.pagina && emissao) {
    const quadro = itens.filter((i) => i.pagina === titulo.pagina && i.x >= titulo.x - 5 && i.y < titulo.y - 2 && i.y > total.y + 2);
    for (const rotulo of quadro.filter((i) => Math.abs(i.x - titulo.x) <= 5).sort((a, b) => b.y - a.y)) {
      const valorItem = quadro.filter((i) => Math.abs(i.y - rotulo.y) <= 2 && i !== rotulo && VALOR.test(i.texto)).sort((a, b) => b.x - a.x)[0];
      const valor = valorItem ? centavosDe(valorItem.texto) : null;
      if (!valor) continue;
      encargos += valor;
      nova({
        dataLancamento: emissao.toISOString().slice(0, 10),
        valorCentavos: -valor,
        descricao: rotulo.texto,
        acao: 'Encargos',
        linhaOriginal: `${rotulo.texto} ; ${valorItem.texto}`,
      });
    }
  }

  // conferência contra os totais da própria fatura
  const esperadoCompras = valorDoRotulo(itens, 'Total dos lançamentos atuais');
  const esperadoEncargos = valorDoRotulo(itens, 'Total de encargos em R$');
  if ((esperadoCompras !== null && compras !== esperadoCompras) || (esperadoEncargos !== null && encargos !== esperadoEncargos)) {
    ilegiveis.push({ posicao: 0, texto: '', motivo: 'A soma dos lançamentos lidos não fecha com os totais da fatura' });
  }

  const datas = linhas.map((l) => l.dataLancamento).sort();
  return {
    formato: 'itau_fatura_pdf',
    titular: nomeAoLado(itens, /^Titular$/),
    periodo: datas.length ? { inicio: datas[0], fim: datas[datas.length - 1] } : null,
    conta: { banco: '0341', finalConta: finalCartao },
    linhas,
    totalSaldos: 0,
    ilegiveis,
    fatura: { vencimento: vencimento?.toISOString().slice(0, 10) ?? null, totalCentavos: valorDoRotulo(itens, 'Total desta fatura') },
  };
}
