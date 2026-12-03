import { nomeConfere, nomeProvavel } from './titular';

describe('nomeConfere', () => {
  it('perfil com sobrenome: primeiro nome e algum sobrenome', () => {
    expect(nomeConfere('ERICA AKIRA SOUZA DIAS', 'Erica Dias')).toBe(true);
    expect(nomeConfere('ERICA A S DIAS', 'Érica Akira de Dias')).toBe(true);
    expect(nomeConfere('Erica Lima', 'Erica Dias')).toBe(false);
    expect(nomeConfere('Marcos Dias', 'Erica Dias')).toBe(false);
  });

  it('só o primeiro nome, de um lado ou do outro, basta', () => {
    expect(nomeConfere('ERICA AKIRA DIAS', 'Erica')).toBe(true);
    expect(nomeConfere('Marcos', 'Marcos Paulo Dias')).toBe(true);
    expect(nomeConfere('Marcos', 'Erica')).toBe(false);
  });

  it('partículas não contam como sobrenome; sem nome para comparar, não pergunta', () => {
    expect(nomeConfere('Erica de Lima', 'Erica de Dias')).toBe(false);
    expect(nomeConfere('Erica Lima', '  ')).toBe(true);
  });
});

describe('nomeProvavel', () => {
  it('só aceita o que parece nome de pessoa', () => {
    expect(nomeProvavel('  FULANA DE TAL ')).toBe('FULANA DE TAL');
    expect(nomeProvavel('CPF: 000.000.000-00')).toBeNull();
    expect(nomeProvavel('')).toBeNull();
    expect(nomeProvavel(null)).toBeNull();
  });
});
