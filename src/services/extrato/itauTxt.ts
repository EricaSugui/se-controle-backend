// Leitor do TXT do Itaú (internet banking, "salvar em TXT"). O arquivo tem
// seções entre colchetes; só [LANÇAMENTOS RECENTES] é lida. O cabeçalho (nome,
// CPF, agência, conta) e as seções de futuros, posição e limites são
// descartados e nunca saem daqui.

import { dataIso, ehLinhaDeSaldo, extrairDataOriginal, finalDaConta, saldosPorDia, valorEmCentavos } from './normalizar';
import { nomeProvavel } from './titular';
import type { LeituraExtrato, LinhaExtrato, LinhaIlegivel } from './tipos';

const SECAO_LANCAMENTOS = /^\[LAN[CÇ]AMENTOS RECENTES\]$/i;

function semAcento(texto: string): string {
  return texto.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().trim();
}

export function ehItauTxt(texto: string): boolean {
  return texto.split(/\r?\n/).some((linha) => SECAO_LANCAMENTOS.test(linha.trim()));
}

export function lerItauTxt(texto: string): LeituraExtrato {
  const linhasArquivo = texto.split(/\r?\n/);
  const linhas: LinhaExtrato[] = [];
  const ilegiveis: LinhaIlegivel[] = [];
  let totalSaldos = 0;
  const saldos: Parameters<typeof saldosPorDia>[0] = [];
  let periodo: LeituraExtrato['periodo'] = null;
  let finalConta: string | null = null;
  let titular: string | null = null;

  let naSecao = false;
  let colunas: Record<string, number> | null = null;

  linhasArquivo.forEach((bruta, i) => {
    const posicao = i + 1;
    const linha = bruta.trim();
    if (linha === '') return;

    if (linha.startsWith('[')) {
      naSecao = SECAO_LANCAMENTOS.test(linha);
      colunas = null;
      return;
    }

    if (!naSecao) {
      const campos = linha.split(';');
      const rotulo = semAcento(campos[0]);
      if (rotulo === 'PERIODO') {
        const inicio = dataIso(campos[1] ?? '');
        const fim = dataIso(campos[2] ?? '');
        if (inicio && fim) periodo = { inicio, fim };
      } else if (rotulo === 'CLIENTE') {
        titular = nomeProvavel(campos[1]);
      } else if (rotulo === 'CONTA') {
        finalConta = finalDaConta(campos[1]);
      }
      return;
    }

    const campos = linha.split(';');
    if (!colunas) {
      colunas = Object.fromEntries(campos.map((nome, indice) => [semAcento(nome), indice]));
      return;
    }

    const campo = (nome: string): string => {
      const indice = colunas![nome];
      return indice === undefined ? '' : (campos[indice] ?? '').trim();
    };

    const descricao = campo('DESCRICAO');
    if (ehLinhaDeSaldo(descricao)) {
      totalSaldos++;
      saldos.push({
        data: dataIso(campo('DATA')),
        centavos: valorEmCentavos(campo('SALDO') || campo('VALOR ASSINADO')),
        anterior: /ANTERIOR/i.test(descricao),
      });
      return;
    }

    const dataLancamento = dataIso(campo('DATA'));
    const valorCentavos = valorEmCentavos(campo('VALOR ASSINADO'));
    if (!dataLancamento || valorCentavos === null || descricao === '') {
      const faltando = [!dataLancamento && 'data', valorCentavos === null && 'valor', descricao === '' && 'descrição']
        .filter(Boolean)
        .join(', ');
      ilegiveis.push({ posicao, texto: bruta, motivo: `Sem ${faltando} legível` });
      return;
    }

    linhas.push({
      dataLancamento,
      dataOriginal: extrairDataOriginal(descricao, dataLancamento),
      valorCentavos,
      descricao,
      acao: campo('ACAO') || null,
      contraparte: campo('IMPACTO') || null,
      tipoBanco: campo('TIPO') || null,
      fitid: null,
      linhaOriginal: bruta,
    });
  });

  return {
    formato: 'itau_txt',
    titular,
    periodo,
    conta: { banco: '0341', finalConta },
    linhas,
    totalSaldos,
    saldos: saldosPorDia(saldos),
    ilegiveis,
  };
}
