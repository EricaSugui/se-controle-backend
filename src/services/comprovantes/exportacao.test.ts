import { campoCsv, csvDoIndice, nomeDoPacote, nomeNoZip, slug, type LinhaExportacao } from './exportacao';

const linha = (p: Partial<LinhaExportacao> = {}): LinhaExportacao => ({
  id: 67, chave_arquivo: 'casas/1/x.jpg', nome_original: 'nota 123.456.789-00.jpg', tipo_conteudo: 'image/jpeg', tamanho_bytes: 1000,
  sha256: 'a'.repeat(64), valor: 45.9, moeda: 'BRL', data_documento: '2026-11-25', estabelecimento: 'Padaria Sol',
  documento_emitente: '12345678000190', observacao: null, enviado_em: '2026-11-26', enviado_por: 'Erica',
  despesa_id: 9, despesa_data: '2026-11-24', despesa_descricao: 'Pão', categoria: 'Alimentação', responsavel: 'Erica',
  despesa_valor: 45.9, moeda_original: null, valor_original: null, conversao: null, data_referencia: '2026-11-24', ...p,
});

describe('slug', () => {
  it('sem acento, minúsculo, hifens; vazio vira sem-nome', () => {
    expect(slug('Padaria São João LTDA')).toBe('padaria-sao-joao-ltda');
    expect(slug('  ***  ')).toBe('sem-nome');
    expect(slug(null)).toBe('sem-nome');
    expect(slug('a'.repeat(80))).toHaveLength(40);
  });
});

describe('nomeNoZip', () => {
  it('data, estabelecimento e id; extensão pelo tipo; nunca o nome original (pode ter CPF)', () => {
    expect(nomeNoZip(linha())).toBe('2026-11-24_padaria-sol_67.jpg');
    expect(nomeNoZip(linha({ nome_original: 'cpf-12345678900.jpg' }))).not.toContain('123');
    expect(nomeNoZip(linha({ tipo_conteudo: 'application/pdf', estabelecimento: null }))).toBe('2026-11-24_pao_67.pdf');
    expect(nomeNoZip(linha({ estabelecimento: null, despesa_descricao: null, tipo_conteudo: 'x/y' }))).toBe('2026-11-24_sem-nome_67.bin');
  });

  it('dois comprovantes do mesmo lugar e dia não colidem (o id desempata)', () => {
    expect(nomeNoZip(linha({ id: 1 }))).not.toBe(nomeNoZip(linha({ id: 2 })));
  });
});

describe('campoCsv', () => {
  it('aspas quando tem ; " ou quebra de linha, dobrando as aspas', () => {
    expect(campoCsv('simples')).toBe('simples');
    expect(campoCsv('a;b')).toBe('"a;b"');
    expect(campoCsv('diz "oi"')).toBe('"diz ""oi"""');
    expect(campoCsv('l1\nl2')).toBe('"l1\nl2"');
    expect(campoCsv(null)).toBe('');
    expect(campoCsv(7)).toBe('7');
  });

  it('texto que começa como fórmula ganha apóstrofo (o Excel não executa)', () => {
    expect(campoCsv('=HYPERLINK("http://x")')).toBe('"\'=HYPERLINK(""http://x"")"');
    expect(campoCsv('+55 11 9999')).toBe("'+55 11 9999");
    expect(campoCsv('@cmd')).toBe("'@cmd");
  });
});

describe('csvDoIndice', () => {
  it('cabeçalho + uma linha por arquivo, ; vírgula decimal e datas dd/mm/aaaa, com BOM', () => {
    const csv = csvDoIndice([{ linha: linha(), arquivo: '2026-11-24_padaria-sol_67.jpg', conferencia: 'ok' }]);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    const [cab, reg] = csv.slice(1).split('\r\n');
    expect(cab.split(';')).toHaveLength(23);
    expect(cab).not.toMatch(/CPF|CNPJ/);
    expect(reg).toBe(
      '2026-11-24_padaria-sol_67.jpg;24/11/2026;Padaria Sol;45,90;BRL;9;24/11/2026;Pão;Alimentação;Erica;45,90;;;;;Erica;26/11/2026;' + 'a'.repeat(64) + ';ok;ativo;;;'
    );
    expect(csv.endsWith('\r\n')).toBe(true);
  });

  it('despesa em outra moeda mostra moeda, valor original e se a conversão é estimada', () => {
    const csv = csvDoIndice([{ linha: linha({ moeda_original: 'USD', valor_original: 20, conversao: 'estimada', despesa_valor: 112.4 }), arquivo: 'a.jpg', conferencia: 'ok' }]);
    expect(csv).toContain(';112,40;USD;20,00;estimada;');
  });

  it('nota sem despesa: colunas da despesa vazias; arquivo alterado ou ausente fica dito', () => {
    const solto = linha({ despesa_id: null, despesa_data: null, despesa_descricao: null, categoria: null, responsavel: null, despesa_valor: null });
    const csv = csvDoIndice([
      { linha: solto, arquivo: 'a.jpg', conferencia: 'ARQUIVO ALTERADO' },
      { linha: solto, arquivo: 'b.jpg', conferencia: 'ARQUIVO AUSENTE' },
    ]);
    expect(csv).toContain(';BRL;;;;;;;;;');
    expect(csv).toContain('ARQUIVO ALTERADO');
    expect(csv).toContain('ARQUIVO AUSENTE');
  });
});

describe('nomeDoPacote', () => {
  it('casa e período no nome', () => {
    expect(nomeDoPacote(7, '2026-11-01', '2026-11-30')).toBe('comprovantes-casa-7-2026-11-01-a-2026-11-30.zip');
  });
});
