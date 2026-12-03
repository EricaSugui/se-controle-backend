import { podeLerNota } from './liberados';

describe('quem pode ler a nota', () => {
  const lista = 'Fulana@exemplo.test, beltrana@exemplo.test';

  it('quem está na lista, sem diferenciar maiúsculas', () => {
    expect(podeLerNota('fulana@exemplo.test', lista)).toBe(true);
    expect(podeLerNota(' BELTRANA@exemplo.test ', lista)).toBe(true);
  });

  it('quem não está na lista não pode', () => {
    expect(podeLerNota('cicrana@exemplo.test', lista)).toBe(false);
    expect(podeLerNota('lana@exemplo.test', lista)).toBe(false);
    expect(podeLerNota(undefined, lista)).toBe(false);
  });

  it('lista vazia ou ausente: ninguém', () => {
    expect(podeLerNota('fulana@exemplo.test', '')).toBe(false);
    delete process.env.AZURE_DI_LIBERADOS;
    expect(podeLerNota('fulana@exemplo.test')).toBe(false);
  });

  it('"*" libera todos', () => {
    expect(podeLerNota('qualquer@exemplo.test', '*')).toBe(true);
  });
});
