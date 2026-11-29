// Fatura sintética no layout do Itaú (dados inventados), para os testes.
// Colunas nas posições do arquivo real: B Data, C Lançamento, D Parcelamento,
// E Valor, F moeda estrangeira, G Titularidade, H Nome, I Tipo, J Número.

import * as XLSX from 'xlsx';

export type LinhaFaturaSintetica = {
  data: string; // AAAA-MM-DD
  descricao: string;
  valor: number; // como no banco: compra positiva, crédito negativo
  parcela?: string; // "Parcela 5 de 12"
  moeda?: string;
  tipo?: string;
};

const serial = (iso: string) => {
  const [a, m, d] = iso.split('-').map(Number);
  return Math.round((Date.UTC(a, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000);
};

export function faturaItauSintetica(opcoes: {
  linhas: LinhaFaturaSintetica[];
  vencimento?: string;
  total?: number;
  finalCartao?: string;
}): Buffer {
  const { linhas, vencimento = '2026-09-25', total = 100, finalCartao = '1234' } = opcoes;
  const l = (cel: Record<number, string | number | undefined>) => {
    const r: (string | number | null)[] = new Array(10).fill(null);
    for (const [c, v] of Object.entries(cel)) if (v !== undefined) r[Number(c)] = v;
    return r;
  };
  const aoa = [
    l({ 0: ' ' }),
    l({ 1: 'Nome', 2: 'FULANA DE TAL' }),
    l({ 1: 'Agência', 2: '9999' }),
    l({ 1: 'Conta', 2: '12345-6' }),
    l({ 1: 'Fatura Paga - Setembro/2026' }),
    l({ 1: 'Cartão', 6: 'Valor', 8: 'Vencimento' }),
    l({ 1: `Itau Uniclass Signature Visa - final ${finalCartao}`, 3: `Total pago R$ ${total} em`, 6: total, 8: serial(vencimento) }),
    l({ 1: 'Lançamentos' }),
    l({ 1: 'Data', 2: 'Lançamento', 3: 'Parcelamento', 4: 'Valor', 6: 'Titularidade', 7: 'Nome', 8: 'Tipo do cartão', 9: 'Número do cartão' }),
    ...linhas.map((x) =>
      l({
        1: serial(x.data), 2: x.descricao, ...(x.parcela ? { 3: x.parcela } : {}), 4: x.valor,
        ...(x.moeda ? { 5: x.moeda } : {}), 6: 'Titular', 7: 'FULANA D TAL', 8: x.tipo ?? 'Físico', 9: '****1234',
      })
    ),
    l({ 3: 'Encargos' }),
    l({ 1: 'Informações gerais' }),
    l({ 1: 'Os valores das parcelas podem variar por arredondamento.' }),
  ];
  const livro = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(livro, XLSX.utils.aoa_to_sheet(aoa), 'Fatura 09-26');
  return XLSX.write(livro, { type: 'buffer', bookType: 'xlsx' });
}
