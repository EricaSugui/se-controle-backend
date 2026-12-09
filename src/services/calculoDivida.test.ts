import { calcularParcelas, ErroDivida, somarMeses } from './calculoDivida';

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
