// Leitor de OFX 1.x (SGML, tags de valor sem fechamento) e 2.x (XML).
// Testado com o Itaú; deve servir ao Nubank, que também exporta OFX, mas só
// conta como suportado depois de testado com um arquivo real.

import { dataIso, ehLinhaDeSaldo, extrairDataOriginal, finalDaConta, saldosPorDia, valorEmCentavos } from './normalizar';
import { BANCO_NUBANK, outraContaNubank, separarDescricaoNubank } from './nubank';
import type { LeituraExtrato, LinhaExtrato, LinhaIlegivel } from './tipos';

export function ehOfx(texto: string): boolean {
  return /OFXHEADER:|<OFX>/i.test(texto.slice(0, 2000));
}

function decodificarEntidades(valor: string): string {
  return valor
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Valor de uma tag folha: "<MEMO>texto" até o próximo "<" ou fim da linha. */
function tag(bloco: string, nome: string): string | null {
  const m = bloco.match(new RegExp(`<${nome}>([^<\\r\\n]*)`, 'i'));
  if (!m) return null;
  const valor = decodificarEntidades(m[1]).trim();
  return valor === '' ? null : valor;
}

export function lerOfx(texto: string): LeituraExtrato {
  const linhas: LinhaExtrato[] = [];
  const ilegiveis: LinhaIlegivel[] = [];
  let totalSaldos = 0;
  const saldos: Parameters<typeof saldosPorDia>[0] = [];

  const banco = tag(texto, 'BANKID');
  const blocos = texto.match(/<STMTTRN>[\s\S]*?(?=<\/STMTTRN>|<STMTTRN>|<\/BANKTRANLIST>)/gi) ?? [];

  blocos.forEach((bloco, i) => {
    const posicao = i + 1;
    const original = bloco.trim();
    const descricao = tag(bloco, 'MEMO') ?? tag(bloco, 'NAME') ?? '';
    const dataTexto = tag(bloco, 'DTPOSTED');
    const valorTexto = tag(bloco, 'TRNAMT');

    if (ehLinhaDeSaldo(descricao)) {
      totalSaldos++;
      saldos.push({
        data: dataTexto ? dataIso(dataTexto) : null,
        centavos: valorTexto ? valorEmCentavos(valorTexto) : null,
        anterior: /ANTERIOR/i.test(descricao),
      });
      return;
    }

    const dataLancamento = dataTexto ? dataIso(dataTexto) : null;
    const valorCentavos = valorTexto ? valorEmCentavos(valorTexto) : null;
    if (!dataLancamento || valorCentavos === null || descricao === '') {
      const faltando = [!dataLancamento && 'data', valorCentavos === null && 'valor', descricao === '' && 'descrição']
        .filter(Boolean)
        .join(', ');
      ilegiveis.push({ posicao, texto: original, motivo: `Sem ${faltando} legível` });
      return;
    }

    const nome = tag(bloco, 'NAME');
    const separada =
      banco === BANCO_NUBANK
        ? separarDescricaoNubank(descricao)
        : { acao: null, contraparte: nome !== descricao ? nome : null };

    linhas.push({
      dataLancamento,
      dataOriginal: extrairDataOriginal(descricao, dataLancamento),
      valorCentavos,
      descricao,
      ...separada,
      outraConta: banco === BANCO_NUBANK ? outraContaNubank(descricao) : null,
      tipoBanco: tag(bloco, 'TRNTYPE'),
      fitid: tag(bloco, 'FITID'),
      linhaOriginal: original,
    });
  });

  // No Itaú o LEDGERBAL é o saldo do momento da exportação, não o do fim do
  // período: só as linhas de saldo valem. No Nubank, o LEDGERBAL fecha.
  if (banco === BANCO_NUBANK) {
    const final = texto.match(/<LEDGERBAL>[\s\S]*?(?=<\/LEDGERBAL>|<AVAILBAL>|<\/STMTRS>|$)/i)?.[0] ?? '';
    const data = tag(final, 'DTASOF');
    const valor = tag(final, 'BALAMT');
    saldos.push({ data: data ? dataIso(data) : null, centavos: valor ? valorEmCentavos(valor) : null });
  }

  const inicio = tag(texto, 'DTSTART');
  const fim = tag(texto, 'DTEND');
  const periodoInicio = inicio ? dataIso(inicio) : null;
  const periodoFim = fim ? dataIso(fim) : null;

  return {
    formato: 'ofx',
    periodo: periodoInicio && periodoFim ? { inicio: periodoInicio, fim: periodoFim } : null,
    conta: { banco, finalConta: finalDaConta(tag(texto, 'ACCTID')) },
    linhas,
    totalSaldos,
    saldos: saldosPorDia(saldos),
    ilegiveis,
  };
}
