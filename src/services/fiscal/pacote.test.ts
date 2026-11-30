import { caminhoNoPacote, csvIndiceFiscal, csvPrestadores, csvResumo, leiaMe, nomeDoPacoteFiscal, pastaDa, pendencias, type ComprovanteDaLinha, type LinhaFiscal } from './pacote';

const nota = (p: Partial<ComprovanteDaLinha> = {}): ComprovanteDaLinha => ({
  id: 7, chave_arquivo: 'casas/1/x.jpg', tipo_conteudo: 'image/jpeg', sha256: 'a'.repeat(64), estabelecimento: 'Clínica Sol',
  documento_emitente: '12345678000190', valor: 350, moeda: 'BRL', data_documento: '2027-06-10', ...p,
});
const linha = (p: Partial<LinhaFiscal> = {}): LinhaFiscal => ({
  despesa_id: 1, despesa_data: '2027-06-10', despesa_descricao: 'Consulta', categoria: 'Saúde', pago_por: 'Erica', valor: 350,
  moeda_original: null, valor_original: null, conversao: null, natureza_codigo: 'saude', natureza_nome: 'Saúde',
  beneficiario_id: 3, beneficiario_nome: 'Ana Clara', comprovante: nota(), ...p,
});

describe('pendencias', () => {
  it('completa não tem pendência; cada falta aparece', () => {
    expect(pendencias(linha())).toEqual([]);
    expect(pendencias(linha({ beneficiario_id: null }))).toEqual(['sem beneficiário']);
    expect(pendencias(linha({ comprovante: null }))).toEqual(['sem comprovante']);
    expect(pendencias(linha({ comprovante: nota({ documento_emitente: null }) }))).toEqual(['sem CPF/CNPJ do prestador']);
    expect(pendencias(linha({ beneficiario_id: null, comprovante: null }))).toEqual(['sem beneficiário', 'sem comprovante']);
  });
});

describe('pastas e caminhos', () => {
  it('pasta por beneficiário e natureza, sem acento; sem beneficiário tem pasta própria', () => {
    expect(pastaDa(linha())).toBe('ana-clara/saude');
    expect(pastaDa(linha({ beneficiario_nome: null }))).toBe('sem-beneficiario/saude');
    expect(pastaDa(linha({ beneficiario_nome: 'José Ñandú', natureza_codigo: 'educacao' }))).toBe('jose-nandu/educacao');
  });

  it('caminho: pasta, data da despesa, estabelecimento e id; nunca o nome original; nulo sem comprovante', () => {
    expect(caminhoNoPacote(linha())).toBe('ana-clara/saude/2027-06-10_clinica-sol_7.jpg');
    expect(caminhoNoPacote(linha({ comprovante: nota({ tipo_conteudo: 'application/pdf', estabelecimento: null }) }))).toBe('ana-clara/saude/2027-06-10_consulta_7.pdf');
    expect(caminhoNoPacote(linha({ comprovante: null }))).toBeNull();
  });
});

describe('csvResumo', () => {
  it('uma linha por beneficiário e natureza, cada despesa uma vez, e o total', () => {
    const csv = csvResumo([
      linha({ despesa_id: 1, valor: 350 }),
      linha({ despesa_id: 1, valor: 350, comprovante: nota({ id: 8 }) }), // a mesma despesa com 2 notas: conta uma vez
      linha({ despesa_id: 2, valor: 150.5, comprovante: null }),
      linha({ despesa_id: 3, valor: 900, natureza_codigo: 'educacao', natureza_nome: 'Educação', beneficiario_nome: 'Bia', beneficiario_id: 4, comprovante: nota({ id: 9, documento_emitente: null }) }),
    ]);
    const l = csv.slice(1).split('\r\n');
    expect(l[0]).toBe('Beneficiário;Natureza;Despesas;Total (R$);Sem comprovante;Sem CPF/CNPJ do prestador');
    expect(l[1]).toBe('Ana Clara;Saúde;2;500,50;1;0');
    expect(l[2]).toBe('Bia;Educação;1;900,00;0;1');
    expect(l[3]).toBe('TOTAL;;3;1400,50;1;1');
    expect(csv.charCodeAt(0)).toBe(0xfeff);
  });
});

describe('csvPrestadores', () => {
  it('agrupa por prestador; despesa sem comprovante vira "(sem comprovante)"', () => {
    const csv = csvPrestadores([
      linha({ despesa_id: 1, valor: 350 }),
      linha({ despesa_id: 2, valor: 100, comprovante: nota({ id: 8 }) }),
      linha({ despesa_id: 3, valor: 40, comprovante: null }),
    ]);
    const l = csv.slice(1).split('\r\n');
    expect(l[1]).toBe('Ana Clara;Saúde;;(sem comprovante);1;40,00');
    expect(l[2]).toBe('Ana Clara;Saúde;12345678000190;Clínica Sol;2;450,00');
  });
});

describe('csvIndiceFiscal', () => {
  it('uma linha por despesa e comprovante, com arquivo, conferência e pendências', () => {
    const csv = csvIndiceFiscal([
      { linha: linha(), arquivo: 'ana-clara/saude/2027-06-10_clinica-sol_7.jpg', conferencia: 'ok' },
      { linha: linha({ despesa_id: 2, beneficiario_id: null, beneficiario_nome: null, comprovante: null }), arquivo: null, conferencia: '' },
    ]);
    const [, primeira, segunda] = csv.slice(1).split('\r\n');
    expect(primeira.startsWith('ana-clara/saude/2027-06-10_clinica-sol_7.jpg;Ana Clara;Saúde;10/06/2027;Consulta;Saúde;Erica;350,00;')).toBe(true);
    expect(primeira.endsWith(';ok;')).toBe(true); // sem pendência
    expect(segunda.startsWith(';Sem beneficiário;Saúde;10/06/2027;')).toBe(true);
    expect(segunda.endsWith(';sem beneficiário, sem comprovante')).toBe(true);
  });

  it('despesa em outra moeda mostra moeda e valor original', () => {
    const csv = csvIndiceFiscal([{ linha: linha({ moeda_original: 'USD', valor_original: 60, conversao: 'estimada', valor: 337.2 }), arquivo: 'a.jpg', conferencia: 'ok' }]);
    expect(csv).toContain(';337,20;USD;60,00;estimada;');
  });
});

describe('leiaMe e nome', () => {
  it('diz o período, o que não faz e que tem dados pessoais', () => {
    const t = leiaMe({ pais: 'BR', de: '2027-01-01', ate: '2027-12-31', geradoEm: '2028-03-10', despesas: 12, comPendencia: 3 });
    expect(t).toContain('Período: 01/01/2027 a 31/12/2027 (pela data da despesa)');
    expect(t).toContain('dedutíveis: 12 (3 com pendência)');
    expect(t).toContain('não calcula limites de dedução');
    expect(t).toContain('CPF e dados pessoais');
  });

  it('nome do pacote', () => {
    expect(nomeDoPacoteFiscal(7, '2027-01-01', '2027-12-31')).toBe('imposto-de-renda-casa-7-2027-01-01-a-2027-12-31.zip');
  });
});
