// Leitor do Excel do BTG (.xls binário, relatório paginado). O cabeçalho
// (nome, CPF, agência, conta) e os títulos das colunas se repetem a cada
// página. A tabela é achada pelos títulos ("Data e hora", "Valor"...), não
// por posição fixa; só as linhas com data e hora viram movimento.

import * as XLSX from 'xlsx';
import { dataIso, ehLinhaDeSaldo, finalDaConta, valorEmCentavos } from './normalizar';
import type { LeituraExtrato, LinhaExtrato, LinhaIlegivel } from './tipos';

const ASSINATURA_OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const DATA_HORA = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})$/;

type Celula = string | number | boolean | null;

function rotulo(valor: Celula): string {
  return typeof valor === 'string'
    ? valor.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/:$/, '').trim()
    : '';
}

function lerPlanilha(bytes: Buffer): Celula[][] | null {
  try {
    const livro = XLSX.read(bytes, { type: 'buffer', cellDates: false, cellHTML: false, cellFormula: false });
    for (const nome of livro.SheetNames) {
      const linhas = XLSX.utils.sheet_to_json<Celula[]>(livro.Sheets[nome], {
        header: 1, raw: true, defval: null, blankrows: false,
      });
      if (linhas.some((l) => l.some((c) => rotulo(c) === 'DATA E HORA'))) return linhas;
    }
  } catch {
    return null;
  }
  return null;
}

export function ehBtgXls(_texto: string, bytes: Buffer): boolean {
  if (!bytes.subarray(0, 8).equals(ASSINATURA_OLE)) return false;
  return lerPlanilha(bytes) !== null;
}

export function lerBtgXls(_texto: string, bytes: Buffer): LeituraExtrato {
  const planilha = lerPlanilha(bytes) ?? [];
  const linhas: LinhaExtrato[] = [];
  const ilegiveis: LinhaIlegivel[] = [];
  let totalSaldos = 0;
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

    if (ehLinhaDeSaldo(contraparte) && transacao === '') {
      totalSaldos++;
      return;
    }

    const [, dia, mes, ano, hora, minuto] = dataHora;
    const dataLancamento = dataIso(`${ano}-${mes}-${dia}`);
    const valorBruto = campo('VALOR');
    const valorCentavos =
      typeof valorBruto === 'number' && Number.isFinite(valorBruto)
        ? Math.round(valorBruto * 100)
        : valorEmCentavos(String(valorBruto ?? ''));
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
    periodo,
    conta: { banco: '208', finalConta },
    linhas,
    totalSaldos,
    ilegiveis,
  };
}
