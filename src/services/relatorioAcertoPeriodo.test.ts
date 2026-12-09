import { montarPeriodo, type Fotografia } from './relatorioAcertoPeriodo';
import { gerarCsvRelatorio, gerarPdfRelatorio } from './relatorioAcertoArquivo';

const pessoa = (id: number, nome: string, desembolsado: number, devido: number, enviados = 0, recebidos = 0) => ({
  pessoa_id: id, nome, desembolsado, devido, pagamentos_enviados: enviados, pagamentos_recebidos: recebidos,
  saldo: Math.round((desembolsado - devido + enviados - recebidos) * 100) / 100,
});
const despesa = (origem_id: number, descricao: string, valor: number) => ({ origem_id, descricao, data: '2026-08-10', valor, nome_pessoa: 'Ana' });
const pagamento = (origem_pagamento_id: number, valor: number) => ({
  origem_pagamento_id, de_nome: 'Bia', para_nome: 'Ana', valor, data: '2026-09-01', observacao: null, tipo: 'pagamento' as const,
});
const nenhum = { despesas: new Set<number>(), pagamentos: new Set<number>() };

const primeiro: Fotografia = {
  participantes: [pessoa(1, 'Ana', 100, 50), pessoa(2, 'Bia', 0, 50)],
  despesas: [despesa(10, 'Mercado', 60), despesa(11, 'Feira', 40)],
  transferencias: [],
  meses: [{ mes: 'AGO-26', pessoa_id: 1, nome: 'Ana', devido: 50, desembolsado: 100, acerto: 50 }],
};
// depois: Bia pagou 50, entrou um vestido, a feira baixou para 30 e o mercado foi excluído
const segundo: Fotografia = {
  participantes: [pessoa(1, 'Ana', 230, 115, 0, 50), pessoa(2, 'Bia', 0, 115, 50, 0)],
  despesas: [despesa(11, 'Feira', 30), despesa(12, 'Vestido', 200)],
  transferencias: [pagamento(7, 50), { ...pagamento(0, 30), origem_pagamento_id: null, tipo: 'estorno' as const }],
  meses: [{ mes: 'AGO-26', pessoa_id: 1, nome: 'Ana', devido: 115, desembolsado: 230, acerto: 115 }],
};
const anterior = { ...primeiro, id: 1, confirmado_em: '2026-11-03T12:00:00Z' };
const ja = { despesas: new Set([10, 11]), pagamentos: new Set<number>() };

describe('período do acerto', () => {
  it('o primeiro traz tudo desde o começo', () => {
    const p = montarPeriodo(primeiro, null, nenhum);
    expect(p).toMatchObject({ anterior: null, total: 100, mudancas: [] });
    expect(p.despesas).toHaveLength(2);
    expect(p.participantes[0]).toMatchObject({ saldo_anterior: 0, desembolsado: 100, devido: 50, saldo: 50 });
  });

  it('o seguinte traz só o que é novo, o que mudou e o saldo que veio', () => {
    const p = montarPeriodo(segundo, anterior, ja);
    expect(p.total).toBe(130);
    expect(p.despesas.map((d) => d.descricao)).toEqual(['Vestido']);
    expect(p.mudancas).toMatchObject([
      { descricao: 'Mercado', valor_anterior: 60, valor: null },
      { descricao: 'Feira', valor_anterior: 40, valor: 30 },
    ]);
    expect(p.pagamentos.map((t) => t.valor)).toEqual([50]);
    for (const x of p.participantes) expect(x.saldo).toBeCloseTo(x.saldo_anterior + x.desembolsado - x.devido + x.pagamentos, 2);
    expect(p.participantes[0]).toMatchObject({ saldo_anterior: 50, desembolsado: 130, devido: 65, pagamentos: -50, saldo: 65 });
    expect(p.meses).toMatchObject([{ mes: 'AGO-26', desembolsado: 130, devido: 65, acerto: 65 }]);
  });

  it('despesa que já entrou em acerto mais antigo não volta como nova', () => {
    const p = montarPeriodo(segundo, anterior, { despesas: new Set([10, 11, 12]), pagamentos: new Set([7]) });
    expect(p.despesas).toEqual([]);
    expect(p.pagamentos).toEqual([]);
  });

  it('pagamento apagado depois de um acerto aparece como excluído', () => {
    const p = montarPeriodo(primeiro, { ...segundo, id: 2, confirmado_em: '2026-12-01T12:00:00Z' }, nenhum);
    expect(p.pagamentos_excluidos.map((t) => t.valor)).toEqual([50]);
  });

  it('o CSV e o PDF do período só têm as contas dele', async () => {
    const relatorio = { nome_casa: 'Casa', moeda: 'BRL', confirmado_em: '2026-12-05T15:00:00Z', ...segundo, periodo: montarPeriodo(segundo, anterior, ja) };
    const csv = gerarCsvRelatorio(relatorio);
    expect(csv).toContain('Contas desde o acerto de 03/11/2026');
    expect(csv).toContain('"despesa","Casa","2026-08-10","","Ana","Vestido"');
    expect(csv).not.toContain('"despesa","Casa","2026-08-10","","Ana","Feira"');
    expect(csv).toContain('"despesa_excluida"');
    expect((await gerarPdfRelatorio(relatorio)).subarray(0, 4).toString()).toBe('%PDF');
  });

  it('despesa substituída vira uma mudança "era X, agora Y", não uma saída e uma nova', () => {
    const depois: Fotografia = { ...segundo, despesas: [despesa(11, 'Feira', 40), { ...despesa(13, 'Mercado', 55), substitui_origem_id: 10 }] };
    const p = montarPeriodo(depois, anterior, ja);
    expect(p.mudancas).toEqual([{ descricao: 'Mercado', data: '2026-08-10', nome_pessoa: 'Ana', valor_anterior: 60, valor: 55 }]);
    expect(p.despesas).toHaveLength(0);
  });

  it('a substituída com o mesmo valor não aparece em lugar nenhum', () => {
    const depois: Fotografia = { ...segundo, despesas: [despesa(11, 'Feira', 40), { ...despesa(13, 'Mercado', 60), substitui_origem_id: 10 }] };
    const p = montarPeriodo(depois, anterior, ja);
    expect(p.mudancas).toEqual([]);
    expect(p.despesas).toHaveLength(0);
  });

  it('a nova que substitui uma despesa que não saiu do acerto anterior segue como nova', () => {
    const depois: Fotografia = { ...segundo, despesas: [despesa(11, 'Feira', 40), despesa(10, 'Mercado', 60), { ...despesa(13, 'Outra', 5), substitui_origem_id: 99 }] };
    const p = montarPeriodo(depois, anterior, ja);
    expect(p.despesas.map((d) => d.origem_id)).toEqual([13]);
  });
});
