import { candidatas, diasEntre, mesmoValor, nomeParecido, preenchimentoParaCriar, type DespesaParaConciliar, type NotaParaConciliar } from './conciliacao';

const despesa = (p: Partial<DespesaParaConciliar> = {}): DespesaParaConciliar => ({
  id: 1, data: '2026-11-25', descricao: 'Padaria Sol', categoria_nome: 'Alimentação', valor: 45.9,
  moeda_original: null, valor_original: null, total_parcelas: 1, ja_tem_comprovante: false, ...p,
});
const nota = (p: Partial<NotaParaConciliar> = {}): NotaParaConciliar => ({ valor: 45.9, moeda: 'BRL', data_documento: '2026-11-25', estabelecimento: 'Padaria Sol', ...p });

describe('mesmoValor', () => {
  it('em reais: o total da despesa, ao centavo', () => {
    expect(mesmoValor(nota(), despesa())).toBe(true);
    expect(mesmoValor(nota({ valor: 45.91 }), despesa())).toBe(false);
    expect(mesmoValor(nota({ moeda: null }), despesa())).toBe(true); // sem moeda = reais
    expect(mesmoValor(nota({ valor: null }), despesa())).toBe(false);
  });

  it('em outra moeda: mesma moeda e mesmo valor original; o valor em reais não conta', () => {
    const usd = despesa({ valor: 112.4, moeda_original: 'USD', valor_original: 20 });
    expect(mesmoValor(nota({ valor: 20, moeda: 'USD' }), usd)).toBe(true);
    expect(mesmoValor(nota({ valor: 20, moeda: 'EUR' }), usd)).toBe(false);
    expect(mesmoValor(nota({ valor: 112.4, moeda: 'USD' }), usd)).toBe(false);
    expect(mesmoValor(nota({ valor: 20, moeda: 'USD' }), despesa({ valor: 20 }))).toBe(false); // despesa em reais
  });
});

describe('nomeParecido', () => {
  it('compara palavras de 3+ letras, sem acento nem maiúsculas', () => {
    expect(nomeParecido('PADARIA SOL LTDA', 'padaria do sol')).toBe(true);
    expect(nomeParecido('Café São João', 'Cafe Sao Joao - almoço')).toBe(true);
    expect(nomeParecido('Mercado Lua', 'Padaria Sol')).toBe(false);
    expect(nomeParecido(null, 'Padaria')).toBe(false);
    expect(nomeParecido('de', 'de')).toBe(false); // palavras curtas não valem
  });
});

describe('diasEntre', () => {
  it('conta dias de calendário, sem sinal', () => {
    expect(diasEntre('2026-11-25', '2026-11-20')).toBe(5);
    expect(diasEntre('2026-11-20', '2026-11-25T10:00:00Z')).toBe(5);
    expect(diasEntre('2026-12-01', '2026-11-30')).toBe(1);
  });
});

describe('candidatas', () => {
  it('só valor igual e até 5 dias; o resto fica de fora', () => {
    const lista = candidatas(nota(), [
      despesa({ id: 1 }),
      despesa({ id: 2, data: '2026-11-30' }), // 5 dias: entra
      despesa({ id: 3, data: '2026-12-01' }), // 6 dias: fora
      despesa({ id: 4, valor: 50 }), // valor diferente
    ]);
    expect(lista.map((c) => c.id).sort()).toEqual([1, 2]);
  });

  it('nome parecido primeiro, depois a data mais próxima', () => {
    const lista = candidatas(nota(), [
      despesa({ id: 1, descricao: 'Mercado Lua', data: '2026-11-25' }),
      despesa({ id: 2, descricao: 'Padaria Sol', data: '2026-11-22' }),
      despesa({ id: 3, descricao: 'Compra', data: '2026-11-24' }),
    ]);
    expect(lista.map((c) => c.id)).toEqual([2, 1, 3]);
    expect(lista[0]).toMatchObject({ mesmo_estabelecimento: true, dias_de_diferenca: 3 });
  });

  it('despesa que já tem comprovante continua sugerida (0..n por despesa)', () => {
    expect(candidatas(nota(), [despesa({ ja_tem_comprovante: true })])[0].ja_tem_comprovante).toBe(true);
  });

  it('nota sem data não filtra por data; sem valor não sugere nada; no máximo 5', () => {
    expect(candidatas(nota({ data_documento: null }), [despesa({ data: '2026-01-01' })])).toHaveLength(1);
    expect(candidatas(nota({ valor: null }), [despesa()])).toEqual([]);
    expect(candidatas(nota(), Array.from({ length: 8 }, (_, i) => despesa({ id: i + 1 })))).toHaveLength(5);
  });
});

describe('preenchimentoParaCriar', () => {
  it('em reais: valor da parcela; em outra moeda: moeda e valor original', () => {
    expect(preenchimentoParaCriar(nota())).toEqual({ data: '2026-11-25', descricao: 'Padaria Sol', valor_parcela: 45.9 });
    expect(preenchimentoParaCriar(nota({ valor: 20, moeda: 'USD' }))).toEqual({ data: '2026-11-25', descricao: 'Padaria Sol', moeda_original: 'USD', valor_original: 20 });
    expect(preenchimentoParaCriar(nota({ valor: null }))).toBeNull();
  });
});
