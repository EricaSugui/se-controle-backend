import { chaveSintetica } from '../../testes/chaveSintetica';
import { chaveDeAcessoValida, urlDeConsultaValida } from './nfce';

describe('chaveDeAcessoValida', () => {
  const base = '3526121234567800019065001000012345100012345'; // 43 dígitos sintéticos
  const valida = chaveSintetica(base);

  it('aceita a chave com o dígito verificador certo', () => {
    expect(valida).toHaveLength(44);
    expect(chaveDeAcessoValida(valida)).toBe(true);
  });

  it('recusa o dígito errado, o tamanho errado e o que não é só dígito', () => {
    const errado = valida.slice(0, 43) + String((Number(valida[43]) + 1) % 10);
    expect(chaveDeAcessoValida(errado)).toBe(false);
    expect(chaveDeAcessoValida(valida.slice(0, 43))).toBe(false);
    expect(chaveDeAcessoValida(valida + '0')).toBe(false);
    expect(chaveDeAcessoValida(valida.replace(/^./, 'x'))).toBe(false);
    expect(chaveDeAcessoValida('')).toBe(false);
  });
});

describe('urlDeConsultaValida', () => {
  it('só https de domínio .gov.br', () => {
    expect(urlDeConsultaValida('https://www.nfce.fazenda.sp.gov.br/qrcode?p=123')).toBe(true);
    expect(urlDeConsultaValida('https://nfce.sefaz.pe.gov.br/nfce-web/consultarNFCe?p=1')).toBe(true);
    expect(urlDeConsultaValida('http://www.nfce.fazenda.sp.gov.br/qrcode?p=123')).toBe(false); // sem https
    expect(urlDeConsultaValida('https://gov.br.malicioso.com/x')).toBe(false);
    expect(urlDeConsultaValida('https://exemplo.com/gov.br')).toBe(false);
    expect(urlDeConsultaValida('javascript:alert(1)')).toBe(false);
    expect(urlDeConsultaValida('não é url')).toBe(false);
    expect(urlDeConsultaValida('https://a.gov.br/' + 'x'.repeat(500))).toBe(false);
  });
});
