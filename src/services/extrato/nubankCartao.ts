// Fatura do cartão Nubank em CSV: "date,title,amount". Compra é positiva e o
// pagamento é negativo ("- 2.891,04"), o contrário da convenção dos leitores.
// A parcela vem no fim do título ("Loja - Parcela 1/6"). O arquivo não traz
// vencimento, total nem identificador.

import { dataIso, valorEmCentavos } from './normalizar';
import { BANCO_NUBANK, camposCsv } from './nubank';
import type { LeituraExtrato, LinhaExtrato, LinhaIlegivel } from './tipos';

const PARCELA = /\s*-\s*Parcela (\d{1,3})\/(\d{1,3})$/i;

export function ehNubankCartaoCsv(texto: string): boolean {
  return (texto.split(/\r?\n/, 1)[0] ?? '').replace(/^﻿/, '').trim().toLowerCase() === 'date,title,amount';
}

export function lerNubankCartaoCsv(texto: string): LeituraExtrato {
  const linhas: LinhaExtrato[] = [];
  const ilegiveis: LinhaIlegivel[] = [];

  texto.split(/\r?\n/).forEach((bruta, i) => {
    if (i === 0 || bruta.trim() === '') return;
    const posicao = i + 1;
    const [dataTexto = '', titulo = '', valorTexto = ''] = camposCsv(bruta);
    const parcela = titulo.trim().match(PARCELA);
    const descricao = titulo.trim().replace(PARCELA, '');
    const dataLancamento = dataIso(dataTexto);
    const valor = valorEmCentavos(valorTexto.replace('−', '-'));

    if (!dataLancamento || valor === null || descricao === '') {
      const faltando = [!dataLancamento && 'data', valor === null && 'valor', descricao === '' && 'descrição'].filter(Boolean).join(', ');
      ilegiveis.push({ posicao, texto: bruta, motivo: `Sem ${faltando} legível` });
      return;
    }

    linhas.push({
      dataLancamento,
      dataOriginal: null,
      valorCentavos: -valor,
      descricao,
      acao: null,
      contraparte: null,
      tipoBanco: null,
      fitid: null,
      linhaOriginal: bruta,
      parcelaNumero: parcela ? Number(parcela[1]) : null,
      parcelaTotal: parcela ? Number(parcela[2]) : null,
    });
  });

  const datas = linhas.map((l) => l.dataLancamento).sort();
  return {
    formato: 'nubank_cartao_csv',
    periodo: datas.length ? { inicio: datas[0], fim: datas[datas.length - 1] } : null,
    conta: { banco: BANCO_NUBANK, finalConta: null },
    linhas,
    totalSaldos: 0,
    ilegiveis,
    fatura: { vencimento: null, totalCentavos: null },
  };
}
