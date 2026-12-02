import { caminhosNoZip, chaveDaEtiqueta, lerEtiquetas, pastaDaEtiqueta, PASTA_SEM_ETIQUETA } from './etiquetas';

describe('chaveDaEtiqueta', () => {
  it('ignora acento, maiúscula e espaço sobrando', () => {
    expect(chaveDaEtiqueta('Médico')).toBe('medico');
    expect(chaveDaEtiqueta('  MÉDICO ')).toBe('medico');
    expect(chaveDaEtiqueta('Doações  Igreja')).toBe('doacoes igreja');
  });
});

describe('lerEtiquetas', () => {
  it('limpa espaços, descarta vazias e repetidas (mesma chave) e mantém a primeira grafia', () => {
    expect(lerEtiquetas(['  Médico ', 'medico', '', 'Doações'])).toEqual({ etiquetas: ['Médico', 'Doações'] });
    expect(lerEtiquetas([])).toEqual({ etiquetas: [] });
  });

  it('recusa mais de 5, texto longo demais, separadores e o que não é texto', () => {
    expect(lerEtiquetas(['a', 'b', 'c', 'd', 'e', 'f'])).toEqual({ erro: expect.stringMatching(/no máximo 5/) });
    expect(lerEtiquetas(['x'.repeat(31)])).toEqual({ erro: expect.stringMatching(/até 30/) });
    expect(lerEtiquetas(['a,b'])).toEqual({ erro: expect.stringMatching(/vírgula/) });
    expect(lerEtiquetas(['a/b'])).toEqual({ erro: expect.stringMatching(/barra/) });
    expect(lerEtiquetas(['a|b'])).toEqual({ erro: expect.stringMatching(/\|/) });
    expect(lerEtiquetas('médico')).toEqual({ erro: expect.stringMatching(/lista/) });
    expect(lerEtiquetas([1])).toEqual({ erro: expect.stringMatching(/lista/) });
  });

  it('as repetidas não contam para o limite', () => {
    expect(lerEtiquetas(['a', 'A', 'b', 'c', 'd', 'e'])).toEqual({ etiquetas: ['a', 'b', 'c', 'd', 'e'] });
  });
});

describe('pastaDaEtiqueta', () => {
  it('troca o que o Windows e o macOS recusam e não termina em ponto', () => {
    expect(pastaDaEtiqueta('Médico')).toBe('Médico');
    expect(pastaDaEtiqueta('a:b*c?')).toBe('a-b-c-');
    expect(pastaDaEtiqueta('Doações.')).toBe('Doações');
    expect(pastaDaEtiqueta('   ')).toBe(PASTA_SEM_ETIQUETA);
  });
});

describe('caminhosNoZip', () => {
  it('sem pastas: só o nome', () => {
    expect(caminhosNoZip('a.jpg', ['Médico'], false)).toEqual(['a.jpg']);
  });

  it('com pastas: uma cópia em cada pasta; sem etiqueta vai para "Sem etiqueta"', () => {
    expect(caminhosNoZip('a.jpg', ['Médico', 'Dedutível'], true)).toEqual(['Médico/a.jpg', 'Dedutível/a.jpg']);
    expect(caminhosNoZip('a.jpg', [], true)).toEqual([`${PASTA_SEM_ETIQUETA}/a.jpg`]);
    expect(caminhosNoZip('a.jpg', undefined, true)).toEqual([`${PASTA_SEM_ETIQUETA}/a.jpg`]);
  });

  it('com etiquetas pedidas, só as pastas delas (a nota não cria pasta de etiqueta que não foi pedida)', () => {
    expect(caminhosNoZip('a.jpg', ['Médico', 'Dedutível'], true, ['medico'])).toEqual(['Médico/a.jpg']);
    expect(caminhosNoZip('a.jpg', ['Médico', 'Dedutível'], true, ['Médico', 'DEDUTIVEL'])).toEqual(['Médico/a.jpg', 'Dedutível/a.jpg']);
  });

  it('etiquetas que viram a mesma pasta não duplicam a cópia', () => {
    expect(caminhosNoZip('a.jpg', ['a:b', 'a*b'], true)).toEqual(['a-b/a.jpg']);
  });
});
