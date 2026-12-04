// Leitor do extrato da conta Mercado Pago em PDF (o app do celular só exporta
// PDF). Pedaços de texto com posição (pdf.ts), remontados em linhas.
//
// Layout (outubro e novembro/2026): topo com "Periodo: De dd-mm-aaaa al
// dd-mm-aaaa", Entradas, Saídas e saldos; tabela "Data | Descrição | ID da
// operação | Valor | Saldo", com a descrição às vezes quebrada acima e abaixo
// da linha da data. O cabeçalho tem nome, CPF e conta: nada disso sai daqui,
// só os 4 últimos dígitos da conta.

import { dataIso, finalDaConta, saldosPorDia, valorEmCentavos } from './normalizar';
import type { ItemPdf } from './pdf';
import { nomeAcimaDe } from './titular';
import type { LeituraExtrato, LinhaExtrato, LinhaIlegivel } from './tipos';

export const BANCO_MERCADO_PAGO = '323';

const DATA = /^(\d{2})-(\d{2})-(\d{4})$/;
const VALOR = /^R\$\s*-?[\d.]+,\d{2}$/;
const PERIODO = /^De (\d{2})-(\d{2})-(\d{4}) a\S* (\d{2})-(\d{2})-(\d{4})$/;
const TIPO_COM_FAVORECIDO = /^(Pix recebido|Pix enviado|Transfer[eê]ncia (?:Pix )?(?:recebida|enviada)) (.+)$/i;
/** Distância vertical máxima entre um pedaço da descrição e a linha da data. */
const ALTURA_DA_LINHA = 16;

export function ehMercadoPagoContaPdf(itens: ItemPdf[]): boolean {
  return ['EXTRATO DE CONTA', 'DETALHE DOS MOVIMENTOS', 'ID da operação'].every((t) => itens.some((i) => i.texto === t));
}

const centavosDe = (texto: string) => valorEmCentavos(texto.replace(/R\$\s*/, ''));

/** O valor à direita de um rótulo do topo ("Entradas:", "Saidas:"). */
function aoLado(itens: ItemPdf[], rotulo: RegExp): ItemPdf | undefined {
  const r = itens.find((i) => rotulo.test(i.texto));
  if (!r) return undefined;
  return itens
    .filter((i) => i.pagina === r.pagina && Math.abs(i.y - r.y) <= 2 && i.x > r.x)
    .sort((a, b) => a.x - b.x)[0];
}

function separar(descricao: string): { acao: string | null; contraparte: string | null } {
  if (/^Pagamento de fatura/i.test(descricao)) return { acao: 'Pagamento de fatura', contraparte: null };
  const m = descricao.match(TIPO_COM_FAVORECIDO);
  return m ? { acao: m[1], contraparte: m[2] } : { acao: null, contraparte: null };
}

export function lerMercadoPagoContaPdf(itens: ItemPdf[]): LeituraExtrato {
  const linhas: LinhaExtrato[] = [];
  const ilegiveis: LinhaIlegivel[] = [];

  const coluna = (texto: string) => itens.find((i) => i.texto === texto)?.x;
  const xDescricao = (coluna('Descrição') ?? 89) - 10;
  const xId = (coluna('ID da operação') ?? 197) - 5;
  const xValor = (coluna('Valor') ?? 312) - 30;

  const paginas = [...new Set(itens.map((i) => i.pagina))].sort((a, b) => a - b);
  let posicao = 0;
  const saldos: Parameters<typeof saldosPorDia>[0] = [];

  for (const pagina of paginas) {
    const daPagina = itens.filter((i) => i.pagina === pagina);
    // a tabela fica entre o cabeçalho (quando a página o repete) e o rodapé
    const teto = daPagina.find((i) => i.texto === 'ID da operação')?.y ?? Infinity;
    const piso = daPagina.find((i) => i.texto.startsWith('Data de geração'))?.y ?? -Infinity;
    const tabela = daPagina.filter((i) => i.y < teto - 2 && i.y > piso + 2).sort((a, b) => b.y - a.y || a.x - b.x);

    const ancoras = tabela.filter((i) => i.x < xDescricao && DATA.test(i.texto));
    const grupos = new Map<ItemPdf, ItemPdf[]>(ancoras.map((a) => [a, []]));
    for (const item of tabela) {
      if (ancoras.includes(item)) continue;
      let melhor: ItemPdf | null = null;
      for (const a of ancoras) if (!melhor || Math.abs(a.y - item.y) < Math.abs(melhor.y - item.y)) melhor = a;
      if (melhor && Math.abs(melhor.y - item.y) <= ALTURA_DA_LINHA) grupos.get(melhor)!.push(item);
    }

    for (const [ancora, pedacos] of grupos) {
      posicao++;
      const [, dia, mes, ano] = ancora.texto.match(DATA)!;
      const dataLancamento = dataIso(`${ano}-${mes}-${dia}`);
      const descricao = pedacos
        .filter((p) => p.x >= xDescricao && p.x < xId)
        .sort((a, b) => b.y - a.y || a.x - b.x)
        .map((p) => p.texto)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      const id = pedacos.find((p) => p.x >= xId && p.x < xValor && /^\d+$/.test(p.texto))?.texto ?? null;
      // na linha há dois valores: o do movimento e, à direita, o saldo
      const valores = pedacos.filter((p) => p.x >= xValor && VALOR.test(p.texto)).sort((a, b) => a.x - b.x);
      const valorCentavos = valores.length === 2 ? centavosDe(valores[0].texto) : null;
      const original = [ancora, ...pedacos].sort((a, b) => b.y - a.y || a.x - b.x).map((p) => p.texto).join(' ; ');

      if (!dataLancamento || valorCentavos === null || descricao === '') {
        const faltando = [!dataLancamento && 'data', valorCentavos === null && 'valor', descricao === '' && 'descrição'].filter(Boolean).join(', ');
        ilegiveis.push({ posicao, texto: original, motivo: `Sem ${faltando} legível` });
        continue;
      }

      // o saldo à direita; em ordem de data, o último do dia é o do fim do dia
      saldos.push({ data: dataLancamento, centavos: centavosDe(valores[1].texto) });

      linhas.push({
        dataLancamento,
        dataOriginal: null,
        valorCentavos,
        descricao,
        ...separar(descricao),
        tipoBanco: null,
        // com o valor, para o caso de uma operação aparecer em mais de uma linha (taxa, estorno)
        fitid: id ? `${id}:${valorCentavos}` : null,
        linhaOriginal: original,
      });
    }
  }

  // conferência: o que foi lido precisa fechar com o resumo do próprio extrato
  const entradas = aoLado(itens, /^Entradas:$/);
  const saidas = aoLado(itens, /^Sa[ií]das:$/);
  if (entradas && saidas) {
    const esperado = (centavosDe(entradas.texto) ?? 0) - Math.abs(centavosDe(saidas.texto) ?? 0);
    const lido = linhas.reduce((soma, l) => soma + l.valorCentavos, 0);
    if (lido !== esperado) {
      ilegiveis.push({ posicao: 0, texto: '', motivo: 'A soma dos movimentos lidos não fecha com as entradas e saídas do extrato' });
    }
  }

  const periodoTexto = itens.map((i) => i.texto.match(PERIODO)).find(Boolean);
  const periodo = periodoTexto
    ? { inicio: `${periodoTexto[3]}-${periodoTexto[2]}-${periodoTexto[1]}`, fim: `${periodoTexto[6]}-${periodoTexto[5]}-${periodoTexto[4]}` }
    : null;

  return {
    formato: 'mp_conta_pdf',
    titular: nomeAcimaDe(itens, /^CPF/),
    periodo,
    conta: { banco: BANCO_MERCADO_PAGO, finalConta: finalDaConta(aoLado(itens, /^Conta:$/)?.texto) },
    linhas,
    totalSaldos: 0,
    saldos: saldosPorDia(saldos),
    ilegiveis,
  };
}
