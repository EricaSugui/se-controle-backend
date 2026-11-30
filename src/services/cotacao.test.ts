// PTAX com fetch falso (sem rede) e a ordem das fontes da sugestão.

import { cotacaoPtax, sugerirCotacao, ultimoFechamento } from './cotacao';

const boletins = [
  { cotacaoCompra: 5.5, cotacaoVenda: 5.51, dataHoraCotacao: '2026-11-26 13:00:00', tipoBoletim: 'Fechamento' },
  { cotacaoCompra: 5.6, cotacaoVenda: 5.61, dataHoraCotacao: '2026-11-27 10:00:00', tipoBoletim: 'Abertura' },
  { cotacaoCompra: 5.54, cotacaoVenda: 5.543, dataHoraCotacao: '2026-11-27 13:10:00', tipoBoletim: 'Fechamento' },
  { cotacaoCompra: 5.7, cotacaoVenda: 5.71, dataHoraCotacao: '2026-11-30 11:00:00', tipoBoletim: 'Intermediário' },
];

describe('ultimoFechamento', () => {
  it('pega o último fechamento, venda para saída e compra para entrada', () => {
    expect(ultimoFechamento(boletins, 'saida')).toEqual({ cotacao: 5.543, fonte: 'ptax', data_referencia: '2026-11-27' });
    expect(ultimoFechamento(boletins, 'entrada')!.cotacao).toBe(5.54);
  });
  it('sem fechamento, sem sugestão', () => {
    expect(ultimoFechamento([boletins[1]], 'saida')).toBeNull();
  });
});

describe('cotacaoPtax', () => {
  const resposta = (corpo: unknown, ok = true) => Promise.resolve({ ok, json: () => Promise.resolve(corpo) } as Response);

  it('pede o período certo à API do BC e usa o cache', async () => {
    const buscar = jest.fn().mockReturnValue(resposta({ value: boletins }));
    const hoje = new Date('2026-11-30T15:00:00Z');
    expect(await cotacaoPtax('USD', 'saida', hoje, buscar as unknown as typeof fetch)).toMatchObject({ cotacao: 5.543 });
    const url = decodeURIComponent(buscar.mock.calls[0][0]);
    expect(url).toContain("@moeda='USD'");
    expect(url).toContain("@dataFinalCotacao='11-30-2026'");
    expect(url).toContain("@dataInicial='11-20-2026'");
    await cotacaoPtax('USD', 'saida', hoje, buscar as unknown as typeof fetch);
    expect(buscar).toHaveBeenCalledTimes(1);
  });

  it('serviço fora do ar ou com erro: null, sem lançar', async () => {
    const hoje = new Date('2026-11-29T15:00:00Z');
    expect(await cotacaoPtax('EUR', 'saida', hoje, (() => Promise.reject(new Error('rede'))) as unknown as typeof fetch)).toBeNull();
    expect(await cotacaoPtax('GBP', 'saida', hoje, (() => resposta({}, false)) as unknown as typeof fetch)).toBeNull();
  });
});

describe('sugerirCotacao', () => {
  const dbCom = (rows: unknown[]) => ({ query: jest.fn().mockResolvedValue({ rows }) });

  it('a última confirmada vem antes da PTAX', async () => {
    const ptax = jest.fn();
    const r = await sugerirCotacao(dbCom([{ data: '2026-11-10', valor_original: 20, valor: 112.4 }]), 1, 'USD', { buscarPtax: ptax });
    expect(r).toEqual({ cotacao: 5.62, fonte: 'ultima_confirmada', data_referencia: '2026-11-10' });
    expect(ptax).not.toHaveBeenCalled();
  });

  it('sem histórico, a PTAX; sem PTAX, nada', async () => {
    const ptax = jest.fn().mockResolvedValueOnce({ cotacao: 5.543, fonte: 'ptax', data_referencia: '2026-11-27' }).mockResolvedValueOnce(null);
    expect((await sugerirCotacao(dbCom([]), 1, 'USD', { buscarPtax: ptax })).fonte).toBe('ptax');
    expect(await sugerirCotacao(dbCom([]), 1, 'USD', { buscarPtax: ptax })).toEqual({ cotacao: null, fonte: null, data_referencia: null });
  });
});
