// Leitor da fatura do cartão BTG (planilha .xlsx do app, salva sem senha;
// também .ods). O topo traz o mês da fatura no título ("Setembro/2026"), o
// vencimento sem ano ("05/09") e o resumo com o total. Depois vêm blocos
// (pagamentos, créditos recebidos, compras e despesas), cada um com o seu
// cabeçalho; as colunas são achadas pelo título do bloco, não por posição.
//
// Identidade: o código de autorização se repete em todas as faturas da
// mesma compra parcelada; com o número da parcela e o sinal, vira o fitid.
// Sinal: na planilha, compra é positiva e crédito é negativo; aqui,
// negativo = saída.

import { dataDaCelula as dataDeSerialOuTexto, lerAba, rotulo, type Celula } from './planilha';
import type { LeituraExtrato, LinhaExtrato, LinhaIlegivel } from './tipos';

const ROTULOS = ['DATA', 'DESCRICAO', 'VALOR', 'FINAL CARTAO'];
const MESES = ['JANEIRO', 'FEVEREIRO', 'MARCO', 'ABRIL', 'MAIO', 'JUNHO', 'JULHO', 'AGOSTO', 'SETEMBRO', 'OUTUBRO', 'NOVEMBRO', 'DEZEMBRO'];
const PARCELA_NO_FIM = /\s*\((\d{1,3})\/(\d{1,3})\)\s*$/;

export function ehBtgFatura(_texto: string, bytes: Buffer): boolean {
  return lerAba(bytes, ROTULOS) !== null;
}

function dataDaCelula(valor: Celula | Date): string | null {
  if (valor instanceof Date && !Number.isNaN(valor.getTime())) {
    // data local: a planilha guarda o dia, sem hora relevante
    return `${valor.getFullYear()}-${String(valor.getMonth() + 1).padStart(2, '0')}-${String(valor.getDate()).padStart(2, '0')}`;
  }
  // .xlsx: número serial do Excel; ou texto DD/MM/AAAA
  return valor instanceof Date ? null : dataDeSerialOuTexto(valor);
}

const centavos = (valor: Celula): number | null =>
  typeof valor === 'number' && Number.isFinite(valor) ? Math.round(valor * 100) : null;

export function lerBtgFatura(_texto: string, bytes: Buffer): LeituraExtrato {
  const planilha = (lerAba(bytes, ROTULOS) ?? []) as (Celula | Date)[][];
  const linhas: LinhaExtrato[] = [];
  const ilegiveis: LinhaIlegivel[] = [];
  let colunas: Record<string, number> | null = null;
  let mesTitulo: { mes: number; ano: number } | null = null;
  let vencimentoDiaMes: { dia: number; mes: number } | null = null;
  let totalCentavos: number | null = null;
  const finais = new Map<string, number>();

  planilha.forEach((celulas, i) => {
    const posicao = i + 1;
    const rotulos = celulas.map((c) => rotulo(c as Celula));

    // título "Fatura Cartão de Crédito ... Setembro/2026"
    if (!mesTitulo) {
      for (const c of celulas) {
        const m = rotulo(c as Celula).match(/^([A-Z]+)\/(\d{4})$/);
        if (m && MESES.includes(m[1])) mesTitulo = { mes: MESES.indexOf(m[1]) + 1, ano: Number(m[2]) };
      }
    }
    const indiceVenc = rotulos.indexOf('VENCIMENTO');
    if (indiceVenc >= 0 && !vencimentoDiaMes) {
      const texto = celulas.slice(indiceVenc + 1).find((c) => typeof c === 'string' && /^\d{2}\/\d{2}$/.test(c.trim()));
      if (typeof texto === 'string') {
        const [dia, mes] = texto.trim().split('/').map(Number);
        vencimentoDiaMes = { dia, mes };
      }
    }
    const indiceTotal = rotulos.indexOf('TOTAL DA FATURA');
    if (indiceTotal >= 0) {
      const valor = celulas.slice(indiceTotal + 1).find((c) => typeof c === 'number');
      totalCentavos = centavos((valor ?? null) as Celula);
    }

    // cabeçalho de um bloco (pagamentos, créditos, compras)
    if (ROTULOS.every((r) => rotulos.includes(r)) || (rotulos.includes('DATA') && rotulos.includes('DESCRICAO') && rotulos.includes('VALOR'))) {
      colunas = Object.fromEntries(rotulos.map((r, indice) => [r, indice]).filter(([r]) => r !== ''));
      return;
    }
    if (!colunas) return;

    const campo = (nome: string): Celula | Date => {
      const indice = colunas![nome];
      return indice === undefined ? null : celulas[indice] ?? null;
    };
    const dataLancamento = dataDaCelula(campo('DATA'));
    if (!dataLancamento) return; // totais de bloco, títulos

    const original = celulas
      .filter((c) => c !== null && c !== '')
      .map((c) => (c instanceof Date ? dataDaCelula(c) : c))
      .join(' ; ');
    const valor = centavos(campo('VALOR') as Celula);
    const bruta = String(campo('DESCRICAO') ?? '').replace(/\s+/g, ' ').trim();
    if (valor === null || bruta === '') {
      ilegiveis.push({ posicao, texto: original, motivo: valor === null ? 'Sem valor legível' : 'Sem descrição legível' });
      return;
    }

    const parcela = bruta.match(PARCELA_NO_FIM);
    const descricao = parcela ? bruta.replace(PARCELA_NO_FIM, '').trim() : bruta;
    const codigo = String(campo('CODIGO DE AUTORIZACAO') ?? '').trim();
    const final = String(campo('FINAL CARTAO') ?? '').trim();
    if (/^\d{4}$/.test(final)) finais.set(final, (finais.get(final) ?? 0) + 1);

    linhas.push({
      dataLancamento,
      dataOriginal: null,
      valorCentavos: -valor,
      descricao,
      acao: null,
      contraparte: null,
      tipoBanco: String(campo('TIPO DE COMPRA') ?? '').trim() || null,
      // mesmo código em todas as faturas da compra parcelada: parcela e
      // sinal separam a parcela 5 da 6 e o estorno da compra
      fitid: codigo ? `${codigo}:${parcela ? parcela[1] : 0}:${valor > 0 ? 'd' : 'c'}` : null,
      linhaOriginal: original,
      parcelaNumero: parcela ? Number(parcela[1]) : null,
      parcelaTotal: parcela ? Number(parcela[2]) : null,
    });
  });

  let vencimento: string | null = null;
  const titulo = mesTitulo as { mes: number; ano: number } | null;
  const venc = vencimentoDiaMes as { dia: number; mes: number } | null;
  if (titulo && venc) {
    // vencimento em janeiro numa fatura de dezembro é do ano seguinte
    const ano = venc.mes < titulo.mes - 6 ? titulo.ano + 1 : titulo.ano;
    vencimento = `${ano}-${String(venc.mes).padStart(2, '0')}-${String(venc.dia).padStart(2, '0')}`;
  }
  const finalMaisComum = [...finais.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const datas = linhas.map((l) => l.dataLancamento).sort();

  return {
    formato: 'btg_fatura',
    periodo: datas.length ? { inicio: datas[0], fim: datas[datas.length - 1] } : null,
    conta: { banco: '208', finalConta: finalMaisComum },
    linhas,
    totalSaldos: 0,
    ilegiveis,
    fatura: { vencimento, totalCentavos },
  };
}
