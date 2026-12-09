import { calcularAntecipacao, calcularParcelas, ErroDivida, somarMeses } from './calculoDivida';

const soma = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;

describe('cálculo de dívida em parcelas iguais', () => {
  const entrada = { principal: 10000, parcelas: 12, valor_parcela: 1000, primeiro_vencimento: '2026-12-05' };

  it('o principal das parcelas soma o recebido e os juros somam a diferença', () => {
    const ps = calcularParcelas(entrada);
    expect(ps).toHaveLength(12);
    expect(soma(ps.map((p) => p.principal))).toBe(10000);
    expect(soma(ps.map((p) => p.juros))).toBe(2000);
    for (const p of ps) expect(Math.round((p.principal + p.juros) * 100)).toBe(Math.round(p.valor * 100));
  });

  it('o juro é maior no começo e cai: o saldo devedor é maior', () => {
    const ps = calcularParcelas(entrada);
    expect(ps[0].juros).toBeGreaterThan(ps[5].juros);
    expect(ps[5].juros).toBeGreaterThan(ps[10].juros);
  });

  it('vencimentos mensais, mantendo o dia e respeitando o fim do mês', () => {
    const ps = calcularParcelas(entrada);
    expect(ps[0].vencimento).toBe('2026-12-05');
    expect(ps[1].vencimento).toBe('2027-01-05');
    expect(somarMeses('2026-01-31', 1)).toBe('2026-02-28');
    expect(somarMeses('2026-11-30', 3)).toBe('2027-02-28');
  });

  it('sem juro quando a soma das parcelas é o principal', () => {
    const ps = calcularParcelas({ principal: 1200, parcelas: 12, valor_parcela: 100, primeiro_vencimento: '2026-12-05' });
    expect(soma(ps.map((p) => p.juros))).toBe(0);
  });

  it('centavos que não dividem certo ficam na última parcela e as contas fecham', () => {
    const ps = calcularParcelas({ principal: 1000, parcelas: 7, valor_parcela: 160.01, primeiro_vencimento: '2026-12-05' });
    expect(soma(ps.map((p) => p.principal))).toBe(1000);
    expect(soma(ps.map((p) => p.juros))).toBe(120.07); // 7 × 160,01 − 1000
    expect(ps.every((p) => p.juros >= 0 && p.principal >= 0)).toBe(true);
  });

  it('recusa valores sem sentido', () => {
    expect(() => calcularParcelas({ ...entrada, valor_parcela: 100 })).toThrow(ErroDivida); // soma menor que o recebido
    expect(() => calcularParcelas({ ...entrada, parcelas: 0 })).toThrow(ErroDivida);
    expect(() => calcularParcelas({ ...entrada, principal: 0 })).toThrow(ErroDivida);
    expect(() => calcularParcelas({ ...entrada, primeiro_vencimento: '05/12/2026' })).toThrow(ErroDivida);
  });
});

describe('quitação antecipada', () => {
  const contrato = { principal: 10000, parcelas: 12, valor_parcela: 1000 };
  const original = calcularParcelas({ ...contrato, primeiro_vencimento: '2026-12-05' });
  // 4 parcelas pagas, 8 em aberto
  const abertas = original.slice(4).map((p) => ({ vencimento: p.vencimento, valor: p.valor, principal: p.principal }));
  const principalAberto = soma(abertas.map((p) => p.principal));

  it('total: o juro é o que passa do principal quitado, e a economia é o que se deixa de pagar', () => {
    const r = calcularAntecipacao({ abertas, contrato, valor_pago: principalAberto + 50 });
    expect(r.total).toBe(true);
    expect(r.principal_antes).toBe(principalAberto);
    expect(r.principal_depois).toBe(0);
    expect(r.juros).toBe(50);
    expect(r.economia).toBeCloseTo(soma(abertas.map((p) => p.valor)) - (principalAberto + 50), 2);
    expect(r.novas).toEqual([]);
  });

  it('total: pagar menos que o principal não dá juro negativo', () => {
    expect(calcularAntecipacao({ abertas, contrato, valor_pago: principalAberto - 100 }).juros).toBe(0);
  });

  it('parcial: o novo cronograma do banco vira parcelas novas e o juro é o excedente do que amortizou', () => {
    // paga 2.000 e o banco recalcula as 8 restantes em 6 parcelas de 900
    const r = calcularAntecipacao({ abertas, contrato, valor_pago: 2000, novo: { parcelas: 6, valor_parcela: 900 } });
    expect(r.total).toBe(false);
    expect(r.novas).toHaveLength(6);
    expect(r.novas[0].vencimento).toBe(abertas[0].vencimento);
    expect(soma(r.novas.map((p) => p.principal))).toBeCloseTo(r.principal_depois, 2);
    expect(r.principal_depois).toBeLessThan(r.principal_antes);
    const amortizado = Math.round((r.principal_antes - r.principal_depois) * 100) / 100;
    expect(r.juros).toBe(Math.max(0, Math.round((2000 - amortizado) * 100) / 100));
    expect(r.economia).toBeGreaterThan(0);
  });

  it('recusa dívida quitada, valor zero e cronograma que não reduz a dívida', () => {
    expect(() => calcularAntecipacao({ abertas: [], contrato, valor_pago: 10 })).toThrow(ErroDivida);
    expect(() => calcularAntecipacao({ abertas, contrato, valor_pago: 0 })).toThrow(ErroDivida);
    expect(() => calcularAntecipacao({ abertas, contrato, valor_pago: 500, novo: { parcelas: 12, valor_parcela: 1000 } })).toThrow(ErroDivida);
    expect(() => calcularAntecipacao({ abertas, contrato, valor_pago: 500, novo: { parcelas: 0, valor_parcela: 100 } })).toThrow(ErroDivida);
  });
});
