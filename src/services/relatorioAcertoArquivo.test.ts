import { gerarCsvRelatorio, gerarPdfRelatorio, textoDasPartes } from './relatorioAcertoArquivo';
import type { ExportacaoRelatorio } from './relatorioAcertoArquivo';

const partes = [
  { pessoa_id: 1, nome: 'Ana', percentual: 33.3333, valor: 33.34 },
  { pessoa_id: 2, nome: 'Bia', percentual: 66.6667, valor: 66.67 },
];
const base: ExportacaoRelatorio = {
  nome_casa: 'Casa', moeda: 'BRL', confirmado_em: '2026-12-09T15:00:00Z',
  participantes: [{ nome: 'Ana', devido: 33.34, desembolsado: 100.01, saldo: 66.67 }],
  despesas: [{ descricao: 'Mercado', valor: 100.01, nome_pessoa: 'Caio', data: '2026-12-01', pagou_nome: 'Ana', partes }],
  transferencias: [],
};
const colunas = (linha: string) => linha.match(/"([^"]|"")*"/g)!.map((c) => c.slice(1, -1).replace(/""/g, '"'));

describe('relatório do acerto: quem pagou e as partes', () => {
  it('texto das partes: nome, percentual e valor; vazio sem partes', () => {
    expect(textoDasPartes(partes, 'BRL')).toBe('Ana 33,3333% R$ 33,34; Bia 66,6667% R$ 66,67');
    expect(textoDasPartes(undefined, 'BRL')).toBe('');
  });

  it('CSV: mantém as colunas de antes e acrescenta lancada_por, pagou e partes', () => {
    const [cabecalho, , participante, despesa] = gerarCsvRelatorio(base).trim().split('\r\n');
    expect(colunas(cabecalho).slice(0, 11)).toEqual(['tipo', 'casa', 'data', 'mes', 'pessoa', 'descricao', 'origem', 'destino', 'moeda', 'valor', 'status']);
    expect(colunas(cabecalho).slice(11)).toEqual(['lancada_por', 'pagou', 'partes']);
    expect(colunas(despesa).slice(11)).toEqual(['Caio', 'Ana', 'Ana 33.3333% 33.34; Bia 66.6667% 66.67']);
    // linha que não é despesa: colunas novas vazias
    expect(colunas(participante).slice(11)).toEqual(['', '', '']);
  });

  it('CSV de acerto antigo (sem pagou nem partes): colunas novas vazias, sem erro', () => {
    const antigo = { ...base, despesas: [{ descricao: 'Mercado', valor: 10, nome_pessoa: 'Caio', data: '2026-12-01' }] };
    const despesa = gerarCsvRelatorio(antigo).trim().split('\r\n')[3];
    expect(colunas(despesa).slice(11)).toEqual(['Caio', '', '']);
  });

  it('PDF sai com partes e sem elas', async () => {
    expect((await gerarPdfRelatorio(base)).subarray(0, 4).toString()).toBe('%PDF');
    expect((await gerarPdfRelatorio({ ...base, despesas: [{ descricao: 'A', valor: 1, nome_pessoa: 'B' }] })).length).toBeGreaterThan(500);
  });
});
