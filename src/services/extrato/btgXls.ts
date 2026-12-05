// Leitor do Excel do BTG (.xls binário, relatório paginado). O cabeçalho
// (nome, CPF, agência, conta) e os títulos das colunas se repetem a cada
// página. A tabela é achada pelos títulos ("Data e hora", "Valor"...), não
// por posição fixa; só as linhas com data e hora viram movimento.

import { dataIso, ehLinhaDeSaldo, finalDaConta, saldosPorDia, valorEmCentavos } from './normalizar';
import { nomeNaPlanilha } from './titular';
import { lerAba, rotulo, type Celula } from './planilha';
import type { LeituraExtrato, LinhaExtrato, LinhaIlegivel } from './tipos';

const DATA_HORA = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})$/;

const lerPlanilha = (bytes: Buffer) => lerAba(bytes, ['DATA E HORA']);

export function ehBtgXls(_texto: string, bytes: Buffer): boolean {
  return lerPlanilha(bytes) !== null;
}

export function lerBtgXls(_texto: string, bytes: Buffer): LeituraExtrato {
  const planilha = lerPlanilha(bytes) ?? [];
  const linhas: LinhaExtrato[] = [];
  const ilegiveis: LinhaIlegivel[] = [];
  let totalSaldos = 0;
  const saldos: Parameters<typeof saldosPorDia>[0] = [];
  let periodo: LeituraExtrato['periodo'] = null;
  let finalConta: string | null = null;
  let colunas: Record<string, number> | null = null;

  planilha.forEach((celulas, i) => {
    const posicao = i + 1;
    const rotulos = celulas.map(rotulo);

    if (rotulos.includes('DATA E HORA') && rotulos.includes('VALOR')) {
      colunas = Object.fromEntries(rotulos.map((r, indice) => [r, indice]).filter(([r]) => r !== ''));
      return;
    }

    const indiceRotulo = rotulos.findIndex((r) => r !== '');
    const primeiro = rotulos[indiceRotulo];
    const valorAoLado = celulas.slice(indiceRotulo + 1).find((c) => c !== null && c !== '');
    if (primeiro === 'PERIODO DO' && typeof valorAoLado === 'string') {
      const m = valorAoLado.match(/(\d{2})\/(\d{2})\/(\d{4}) a (\d{2})\/(\d{2})\/(\d{4})/);
      if (m) periodo = { inicio: `${m[3]}-${m[2]}-${m[1]}`, fim: `${m[6]}-${m[5]}-${m[4]}` };
      return;
    }
    if (primeiro === 'CONTA' && valorAoLado !== undefined) {
      finalConta = finalDaConta(String(valorAoLado));
      return;
    }

    if (!colunas) return;
    const campo = (nome: string): Celula => {
      const indice = colunas![nome];
      return indice === undefined ? null : celulas[indice] ?? null;
    };
    const texto = (nome: string) => {
      const v = campo(nome);
      return v === null ? '' : String(v).trim();
    };

    const dataHora = texto('DATA E HORA').match(DATA_HORA);
    if (!dataHora) return; // rodapé, título de página, cabeçalho repetido

    const contraparte = texto('DESCRICAO');
    const transacao = texto('TRANSACAO');
    const original = celulas.filter((c) => c !== null && c !== '').join(' ; ');

    const [, dia, mes, ano, hora, minuto] = dataHora;
    const dataLancamento = dataIso(`${ano}-${mes}-${dia}`);
    const valorBruto = campo('VALOR');
    const valorCentavos =
      typeof valorBruto === 'number' && Number.isFinite(valorBruto)
        ? Math.round(valorBruto * 100)
        : valorEmCentavos(String(valorBruto ?? ''));

    // "Saldo Diário": o valor da linha é o saldo no fim do dia
    if (ehLinhaDeSaldo(contraparte) && transacao === '') {
      totalSaldos++;
      saldos.push({ data: dataLancamento, centavos: valorCentavos, anterior: /ANTERIOR|INICIAL/i.test(contraparte) });
      return;
    }
    const descricao = [transacao, contraparte].filter(Boolean).join(' ');

    if (!dataLancamento || valorCentavos === null || descricao === '') {
      const faltando = [!dataLancamento && 'data', valorCentavos === null && 'valor', descricao === '' && 'descrição']
        .filter(Boolean)
        .join(', ');
      ilegiveis.push({ posicao, texto: original, motivo: `Sem ${faltando} legível` });
      return;
    }

    linhas.push({
      dataLancamento,
      horaLancamento: `${hora}:${minuto}`,
      dataOriginal: null,
      valorCentavos,
      descricao,
      acao: transacao || null,
      contraparte: contraparte || null,
      tipoBanco: texto('CATEGORIA') || null,
      fitid: null,
      linhaOriginal: original,
    });
  });

  return {
    formato: 'btg_xls',
    titular: nomeNaPlanilha(planilha, 'CLIENTE'),
    periodo,
    conta: { banco: '208', finalConta },
    linhas,
    totalSaldos,
    saldos: saldosPorDia(saldos),
    ilegiveis,
  };
}
