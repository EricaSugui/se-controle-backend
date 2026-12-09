import { ErroIdempotencia, lerChave, resumoDaRequisicao } from './idempotencia';

const req = (body: unknown, extra: Record<string, unknown> = {}) =>
  ({ method: 'POST', baseUrl: '/compras', path: '/', body, ...extra }) as any;

describe('idempotência (sem banco)', () => {
  it('o resumo não depende da ordem das chaves do corpo', () => {
    expect(resumoDaRequisicao(req({ a: 1, b: { c: 2, d: [1, { x: 1, y: 2 }] } })))
      .toBe(resumoDaRequisicao(req({ b: { d: [1, { y: 2, x: 1 }], c: 2 }, a: 1 })));
  });

  it('o resumo muda com o conteúdo, a rota e o método', () => {
    const base = resumoDaRequisicao(req({ valor: 10 }));
    expect(resumoDaRequisicao(req({ valor: 11 }))).not.toBe(base);
    expect(resumoDaRequisicao(req({ valor: 10 }, { baseUrl: '/receitas' }))).not.toBe(base);
    expect(resumoDaRequisicao(req({ valor: 10 }, { method: 'PUT' }))).not.toBe(base);
  });

  it('campo omitido e campo undefined dão o mesmo resumo; null é diferente', () => {
    expect(resumoDaRequisicao(req({ a: 1, b: undefined }))).toBe(resumoDaRequisicao(req({ a: 1 })));
    expect(resumoDaRequisicao(req({ a: 1, b: null }))).not.toBe(resumoDaRequisicao(req({ a: 1 })));
  });

  it('lê o cabeçalho: ausente = undefined; UUID vale; outra coisa é 400', () => {
    const com = (v?: string) => ({ header: () => v }) as any;
    expect(lerChave(com(undefined))).toBeUndefined();
    expect(lerChave(com(' 3F2504E0-4F89-41D3-9A0C-0305E82C3301 '))).toBe('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
    expect(() => lerChave(com('abc'))).toThrow(ErroIdempotencia);
    expect(() => lerChave(com(''))).toThrow(ErroIdempotencia);
  });
});
