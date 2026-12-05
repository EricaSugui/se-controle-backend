import { cpfValido, mascararCpf } from './cpf';
import { atribuirChaves, chaveMemoria } from './normalizar';

// CPF de exemplo, com os dígitos verificadores certos
const CPF = '12345678909';

describe('CPF no texto do banco', () => {
  it('mascara só o que é CPF válido, sem mudar o tamanho', () => {
    expect(cpfValido(CPF)).toBe(true);
    expect(mascararCpf(`PIX TRANSF ${CPF}`)).toBe('PIX TRANSF XXXXXXXXXXX');
    expect(mascararCpf('Pix 123.456.789-09 enviado')).toBe('Pix XXX.XXX.XXX-XX enviado');
    expect(mascararCpf(`PIX ${CPF}27/11`)).toBe('PIX XXXXXXXXXXX27/11');
    expect(mascararCpf(`PIX ${CPF}27 11`)).toBe('PIX XXXXXXXXXXX27 11');
  });

  it('não mexe em número que não é CPF', () => {
    for (const t of ['BOLETO 12345678901', 'NSU 123456789091', 'ID 9912345678909', 'PIX 11111111111', 'CNPJ 12.345.678/0001-90']) {
      expect(mascararCpf(t)).toBe(t);
    }
  });

  it('a linha lida já sai sem o CPF, inclusive nas chaves', () => {
    const [l] = atribuirChaves([{
      dataLancamento: '2026-11-27', dataOriginal: null, valorCentavos: -100, descricao: `PIX ${CPF}`, acao: 'Pix enviado',
      contraparte: `Fulana ${CPF}`, tipoBanco: null, fitid: null, linhaOriginal: '',
    }]);
    expect([l.descricao, l.contraparte, l.chaveNatural, chaveMemoria(l, '0341')].join(' ')).not.toContain(CPF);
    expect(l.chaveNatural).toBe('2026-11-27|-100|PIX XXXXXXXXXXX|1');
  });
});
