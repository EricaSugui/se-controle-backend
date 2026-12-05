// Nubank (conta): CSV "Data,Valor,Identificador,Descrição" e OFX. Os dois
// trazem o mesmo identificador e a mesma descrição. A descrição segue o
// padrão "Tipo - Favorecido - CPF mascarado - Banco - Agência/Conta"; o tipo
// e o favorecido são separados para as sugestões não juntarem todos os Pix.

import { dataIso, finalDaConta, valorEmCentavos } from './normalizar';
import type { LeituraExtrato, LinhaExtrato, LinhaIlegivel } from './tipos';

export const BANCO_NUBANK = '0260';

/** "Transferência enviada pelo Pix - FULANA - •••..." → tipo e favorecido. */
export function separarDescricaoNubank(descricao: string): { acao: string | null; contraparte: string | null } {
  const partes = descricao.split(' - ').map((p) => p.trim()).filter(Boolean);
  if (partes.length < 2) return { acao: null, contraparte: null };
  return { acao: partes[0], contraparte: partes[1] };
}

/** "... - BANCO (0341) Agência: 1 Conta: 12345-6": banco e final da conta do outro lado. */
export function outraContaNubank(descricao: string): { banco: string; final: string } | null {
  const m = descricao.match(/\((\d{3,4})\)\s*Ag[eê]ncia:\s*\S+\s+Conta:\s*([\d.-]+)/i);
  const final = finalDaConta(m?.[2]);
  return m && final ? { banco: m[1], final } : null;
}

/**
 * Descrição que vai para o banco. A do Nubank traz "Tipo - Favorecido - CPF
 * mascarado - Banco - Agência/Conta": só o tipo e o favorecido servem ao app
 * (a chave natural da linha é calculada antes, com a descrição inteira, e a
 * identificação da linha é o identificador do banco).
 */
export function descricaoParaGravar(descricao: string, acao: string | null, contraparte: string | null, banco: string | null): string {
  return banco === BANCO_NUBANK && acao && contraparte ? `${acao} - ${contraparte}` : descricao;
}

function cabecalhoNormalizado(linha: string): string {
  return linha.replace(/^﻿/, '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

export function ehNubankCsv(texto: string): boolean {
  const primeira = texto.split(/\r?\n/, 1)[0] ?? '';
  return cabecalhoNormalizado(primeira) === 'data,valor,identificador,descricao';
}

/** Separa uma linha de CSV com vírgula, respeitando aspas ("a, b" e ""). */
export function camposCsv(linha: string): string[] {
  const campos: string[] = [];
  let atual = '';
  let entreAspas = false;
  for (let i = 0; i < linha.length; i++) {
    const c = linha[i];
    if (entreAspas) {
      if (c === '"' && linha[i + 1] === '"') {
        atual += '"';
        i++;
      } else if (c === '"') {
        entreAspas = false;
      } else {
        atual += c;
      }
    } else if (c === '"') {
      entreAspas = true;
    } else if (c === ',') {
      campos.push(atual);
      atual = '';
    } else {
      atual += c;
    }
  }
  campos.push(atual);
  return campos;
}

export function lerNubankCsv(texto: string): LeituraExtrato {
  const linhas: LinhaExtrato[] = [];
  const ilegiveis: LinhaIlegivel[] = [];

  texto.split(/\r?\n/).forEach((bruta, i) => {
    if (i === 0 || bruta.trim() === '') return;
    const posicao = i + 1;
    const [dataTexto = '', valorTexto = '', identificador = '', ...resto] = camposCsv(bruta);
    const descricao = resto.join(',').trim();

    const m = dataTexto.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    const dataLancamento = m ? dataIso(`${m[3]}-${m[2]}-${m[1]}`) : null;
    const valorCentavos = valorEmCentavos(valorTexto);
    if (!dataLancamento || valorCentavos === null || descricao === '') {
      const faltando = [!dataLancamento && 'data', valorCentavos === null && 'valor', descricao === '' && 'descrição']
        .filter(Boolean)
        .join(', ');
      ilegiveis.push({ posicao, texto: bruta, motivo: `Sem ${faltando} legível` });
      return;
    }

    linhas.push({
      dataLancamento,
      dataOriginal: null,
      valorCentavos,
      descricao,
      ...separarDescricaoNubank(descricao),
      outraConta: outraContaNubank(descricao),
      tipoBanco: null,
      fitid: identificador.trim() || null,
      linhaOriginal: bruta,
    });
  });

  return {
    formato: 'nubank_csv',
    // O CSV não traz período; o resumo do lote usa a primeira e a última data.
    periodo: null,
    conta: { banco: BANCO_NUBANK, finalConta: null },
    linhas,
    totalSaldos: 0,
    ilegiveis,
  };
}
