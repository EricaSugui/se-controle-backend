// Leitor do extrato de conta do Itaú em PDF (o app do celular só exporta PDF).
//
// Layout (12/2026): "Período de visualização: dd/mm/aaaa até dd/mm/aaaa";
// seções "Lançamentos futuros" (ignorada) e "Lançamentos", com a tabela
// "Data | Lançamentos | Descrição | Valor (R$) | Saldo (R$)", do mais novo
// para o mais antigo, e texto longo quebrado abaixo da linha da data; no fim,
// "Posição consolidada". "Lançamentos" é o tipo (a AÇÃO do TXT) e
// "Descrição" é o favorecido (o IMPACTO do TXT). A descrição curta que o TXT
// e o OFX trazem não está no PDF: ver entreFormatos.ts.

import { finalDaConta, saldosPorDia, valorEmCentavos } from './normalizar';
import { nomeAcimaDe } from './titular';
import type { ItemPdf } from './pdf';
import type { LeituraExtrato, LinhaExtrato, LinhaIlegivel } from './tipos';

const DATA = /^(\d{2})\/(\d{2})\/(\d{4})$/;
const VALOR = /^-?[\d.]+,\d{2}$/;
const PERIODO = /^Per[ií]odo de visualiza[cç][aã]o:\s*(\d{2})\/(\d{2})\/(\d{4}) at[eé] (\d{2})\/(\d{2})\/(\d{4})/;
/** Altura máxima de um lançamento: a linha da data e até três de texto abaixo. */
const ALTURA_DO_LANCAMENTO = 50;

export function ehItauPdf(itens: ItemPdf[]): boolean {
  return (
    itens.some((i) => i.texto === 'Extrato conta corrente') &&
    itens.some((i) => PERIODO.test(i.texto)) &&
    itens.some((i) => i.texto === 'Saldo (R$)')
  );
}

const frase = (t: string) => t.charAt(0).toUpperCase() + t.slice(1).toLocaleLowerCase('pt-BR');

export function lerItauPdf(itens: ItemPdf[]): LeituraExtrato {
  const linhas: LinhaExtrato[] = [];
  const ilegiveis: LinhaIlegivel[] = [];
  let totalSaldos = 0;
  const saldos: Parameters<typeof saldosPorDia>[0] = [];
  let posicao = 0;

  const cabecalho = (texto: string, padrao: number) => itens.find((i) => i.texto === texto)?.x ?? padrao;
  const xDescricao = cabecalho('Descrição', 256) - 6;
  const xValor = cabecalho('Valor (R$)', 416) - 16;
  const xSaldo = cabecalho('Saldo (R$)', 500) - 15;
  const xAcao = 90;

  const paginas = [...new Set(itens.map((i) => i.pagina))].sort((a, b) => a - b);
  let naSecao = false; // só a seção "Lançamentos"; continua de uma página para outra

  for (const pagina of paginas) {
    const daPagina = itens.filter((i) => i.pagina === pagina && i.texto.trim()).sort((a, b) => b.y - a.y || a.x - b.x);
    let ancora: ItemPdf | null = null;
    let pedacos: ItemPdf[] = [];
    const fechar = () => {
      if (ancora) montar(ancora, pedacos);
      ancora = null;
      pedacos = [];
    };

    for (const item of daPagina) {
      // títulos de seção ficam na margem, onde só há datas dentro da tabela
      if (item.x < xAcao && !DATA.test(item.texto)) {
        if (item.texto === 'Lançamentos') { fechar(); naSecao = true; }
        else if (item.texto === 'Lançamentos futuros' || item.texto === 'Posição consolidada') { fechar(); naSecao = false; }
        else if (item.texto === 'Data') fechar();
        continue;
      }
      if (!naSecao) continue;
      if (item.x < xAcao) {
        fechar();
        ancora = item;
        // o valor costuma estar na mesma altura da data, às vezes 1 ponto acima
        pedacos = daPagina.filter((o) => o !== item && o.y > item.y && o.y - item.y <= 2);
        continue;
      }
      const atual = ancora as ItemPdf | null;
      if (atual && item.y <= atual.y && atual.y - item.y <= ALTURA_DO_LANCAMENTO) pedacos.push(item);
    }
    fechar();
  }

  function montar(ancora: ItemPdf, pedacos: ItemPdf[]) {
    const coluna = (de: number, ate: number) =>
      pedacos.filter((p) => p.x >= de && p.x < ate).map((p) => p.texto).join(' ').replace(/\s+/g, ' ').trim();
    const acao = coluna(xAcao, xDescricao);
    const favorecido = coluna(xDescricao, xValor);
    const valorTexto = pedacos.find((p) => p.x >= xValor && p.x < xSaldo && VALOR.test(p.texto))?.texto ?? null;
    // data com saldo e mais nada: linha de saldo do dia
    if (!acao && !favorecido && !valorTexto) {
      totalSaldos++;
      const [, d, m, a] = ancora.texto.match(DATA)!;
      const saldo = pedacos.find((p) => p.x >= xSaldo && VALOR.test(p.texto))?.texto;
      saldos.push({ data: `${a}-${m}-${d}`, centavos: saldo ? valorEmCentavos(saldo) : null });
      return;
    }
    posicao++;
    const [, dia, mes, ano] = ancora.texto.match(DATA)!;
    const valorCentavos = valorTexto ? valorEmCentavos(valorTexto) : null;
    const descricao = favorecido || acao;
    const original = [ancora, ...pedacos].map((p) => p.texto).join(' ; ');
    if (valorCentavos === null || descricao === '') {
      const faltando = [valorCentavos === null && 'valor', descricao === '' && 'descrição'].filter(Boolean).join(', ');
      ilegiveis.push({ posicao, texto: original, motivo: `Sem ${faltando} legível` });
      return;
    }
    linhas.push({
      dataLancamento: `${ano}-${mes}-${dia}`,
      dataOriginal: null,
      valorCentavos,
      descricao,
      acao: acao ? frase(acao) : null,
      contraparte: favorecido || null,
      tipoBanco: null,
      fitid: null,
      linhaOriginal: original,
    });
  }

  const m = itens.map((i) => i.texto.match(PERIODO)).find(Boolean);
  const conta = itens.map((i) => i.texto.match(/^conta:\s*([\d.-]+)/i)).find(Boolean);
  return {
    formato: 'itau_pdf',
    titular: nomeAcimaDe(itens, /^CPF:/),
    periodo: m ? { inicio: `${m[3]}-${m[2]}-${m[1]}`, fim: `${m[6]}-${m[5]}-${m[4]}` } : null,
    conta: { banco: '0341', finalConta: finalDaConta(conta?.[1]) },
    linhas,
    totalSaldos,
    saldos: saldosPorDia(saldos),
    ilegiveis,
  };
}
