// Comprovantes (P3, C1) contra um Postgres de verdade (o DEV local), com um
// armazenamento falso. Roda só com TESTE_DB_URL, sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest comprovantes/servico.db

import { Client } from 'pg';
import { chaveSintetica } from '../../testes/chaveSintetica';
import { PassThrough } from 'stream';
import { lerZip } from '../../testes/lerZip';
import type { Armazenamento } from './armazenamento';
import { listarMeus, prepararExportacaoDosMeus, LIMITE_DE_LEITURAS_POR_HORA, descartarLeitura, lerNota, aplicarRetencao, atualizarSugestao, definirEtiquetas, etiquetasUsadas, definirPreferenciaDeVisibilidade, desarquivar, descartar, vencidosPelaRetencao, definirVisibilidade, desativar, enviar, ErroComprovante, escreverPacote, lerSugestao, listar, obter, preferenciaDeVisibilidade, prepararExportacao, sugerirDespesas, urlDoArquivo, vincular } from './servico';


const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('foto da nota')]);
const PDF = Buffer.from('%PDF-1.7 nota de teste');

describe('lerSugestao', () => {
  it('normaliza o que veio e deixa de fora o que não veio', () => {
    expect(lerSugestao({ valor: 12.345, moeda: 'USD', documento_emitente: '12.345.678/0001-90', estabelecimento: '  Loja  ' })).toEqual({
      valor: 12.35,
      moeda: 'USD',
      documento_emitente: '12345678000190',
      estabelecimento: 'Loja',
    });
    expect(lerSugestao({})).toEqual({});
    expect(lerSugestao({ observacao: null, valor: '' })).toEqual({ observacao: null, valor: null });
  });

  it('recusa valor, moeda, data e documento inválidos', () => {
    expect(() => lerSugestao({ valor: 0 })).toThrow(/maior que zero/);
    expect(() => lerSugestao({ moeda: 'CAD' })).toThrow(/moeda deve ser/);
    expect(() => lerSugestao({ data_documento: '30/11/2026' })).toThrow(/AAAA-MM-DD/);
    expect(() => lerSugestao({ documento_emitente: '123' })).toThrow(/CPF/);
  });
});

descrever('comprovantes (banco real)', () => {
  const db = new Client({ connectionString: URL });
  let admin: number;
  let membro: number;
  let fora: number;
  let casaId: number;
  let outraCasaId: number;
  let compraId: number;
  let compraOutraCasaId: number;
  let gravados: { chave: string; tipo: string; hash: string; tamanho: number }[];
  let falha = false;
  let falhaAoApagar = false;
  // o cliente cru devolve numeric como texto (na API, o módulo db converte para número)
  const numeros = <T extends { valor?: unknown }>(c: T) => ({ ...c, valor: c.valor == null ? null : Number(c.valor) });

  const guardados = new Map<string, Buffer>();
  const armazenamento: Armazenamento = {
    async gravar(chave, bytes, tipo, hash) {
      if (falha) throw new Error('S3 fora do ar');
      gravados.push({ chave, tipo, hash, tamanho: bytes.length });
      guardados.set(chave, bytes);
    },
    async ler(chave) {
      const bytes = guardados.get(chave);
      if (!bytes) throw new Error('NoSuchKey');
      return bytes;
    },
    async urlParaVer(chave, nome) {
      return `https://s3.exemplo/${chave}?nome=${encodeURIComponent(nome)}&assinatura=x`;
    },
    async apagar(chave) {
      if (falhaAoApagar) throw new Error('S3 fora do ar ao apagar');
      guardados.delete(chave);
    },
  };

  beforeAll(() => db.connect());
  afterAll(() => db.end());

  beforeEach(async () => {
    await db.query('BEGIN');
    gravados = [];
    guardados.clear();
    falha = false;
    falhaAoApagar = false;
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const pessoa = async (nome: string) => (await db.query('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`${nome} ${sufixo}`])).rows[0].id;
    admin = await pessoa('Admin');
    membro = await pessoa('Membro');
    fora = await pessoa('Fora');
    casaId = (await db.query('INSERT INTO casas (nome) VALUES ($1) RETURNING id', [`Casa ${sufixo}`])).rows[0].id;
    outraCasaId = (await db.query('INSERT INTO casas (nome) VALUES ($1) RETURNING id', [`Outra ${sufixo}`])).rows[0].id;
    await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($1, $3, 'membro'), ($4, $5, 'admin')`, [casaId, admin, membro, outraCasaId, fora]);
    const categoriaId = (await db.query('INSERT INTO categorias (nome) VALUES ($1) RETURNING id', [`Cat ${sufixo}`])).rows[0].id;
    const compra = async (casa: number, pessoa: number) =>
      (
        await db.query(
          `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas) VALUES ($1, $2, $2, $3, '2026-11-10', 'NOV-26', 1) RETURNING id`,
          [casa, pessoa, categoriaId]
        )
      ).rows[0].id;
    compraId = await compra(casaId, admin);
    compraOutraCasaId = await compra(outraCasaId, fora);
  });

  afterEach(() => db.query('ROLLBACK'));

  const envio = (extra: Partial<Parameters<typeof enviar>[3]> = {}) => ({ casaId, bytes: JPEG, nomeArquivo: 'nota 123.456.789-00.jpg', sugestao: {}, visibilidade: 'casa' as const, ...extra });

  it('envia: confere o tipo pelos bytes, grava o hash e a chave sem o nome original', async () => {
    const r = await enviar(db, armazenamento, membro, envio({ sugestao: { valor: 45.9, moeda: 'BRL', estabelecimento: 'Padaria' } }));
    expect(numeros(r.comprovante)).toMatchObject({ casa_id: casaId, enviado_por_id: membro, compra_id: null, tipo_conteudo: 'image/jpeg', tamanho_bytes: JPEG.length, valor: 45.9, ativo: true, pode_editar: true });
    expect(r.comprovante.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.comprovante).not.toHaveProperty('chave_arquivo');
    expect(gravados).toHaveLength(1);
    expect(gravados[0].chave).toMatch(new RegExp(`^casas/${casaId}/[0-9a-f-]{36}\\.jpg$`));
    expect(gravados[0].chave).not.toMatch(/123|nota/); // o nome tinha um CPF
    expect(gravados[0].hash).toBe(r.comprovante.sha256);
    expect(r.avisos).toEqual([]);
  });

  it('recusa arquivo que não é foto nem PDF, vazio e grande demais', async () => {
    await expect(enviar(db, armazenamento, membro, envio({ bytes: Buffer.from('<html>oi</html>') }))).rejects.toMatchObject({ status: 400, message: /Formato não aceito/ });
    await expect(enviar(db, armazenamento, membro, envio({ bytes: Buffer.alloc(0) }))).rejects.toMatchObject({ status: 400 });
    await expect(enviar(db, armazenamento, membro, envio({ bytes: Buffer.alloc(10 * 1024 * 1024 + 1, 0xff) }))).rejects.toMatchObject({ status: 413 });
    expect(gravados).toHaveLength(0);
  });

  it('só membro da casa envia; a despesa precisa ser da mesma casa', async () => {
    await expect(enviar(db, armazenamento, fora, envio())).rejects.toMatchObject({ status: 403 });
    await expect(enviar(db, armazenamento, membro, envio({ compraId: compraOutraCasaId }))).rejects.toMatchObject({ status: 400 });
    const r = await enviar(db, armazenamento, membro, envio({ compraId }));
    expect(r.comprovante.compra_id).toBe(compraId);
  });

  it('o mesmo arquivo na mesma casa vira aviso, não bloqueio; em outra casa, não', async () => {
    const primeiro = await enviar(db, armazenamento, membro, envio());
    const segundo = await enviar(db, armazenamento, admin, envio());
    expect(segundo.avisos).toEqual(['Este arquivo já foi enviado antes para esta casa.']);
    expect(segundo.repetido_de).toEqual([primeiro.comprovante.id]);
    const emOutraCasa = await enviar(db, armazenamento, fora, envio({ casaId: outraCasaId }));
    expect(emOutraCasa.avisos).toEqual([]);
  });

  describe('perguntar antes de guardar o que parece repetido', () => {
    const perguntando = (extra: Parameters<typeof envio>[0] = {}) => envio({ perguntarRepetido: true, ...extra });

    it('arquivo novo é guardado direto', async () => {
      await expect(enviar(db, armazenamento, membro, perguntando())).resolves.toMatchObject({ avisos: [] });
    });

    it('com cópia guardada: nada é gravado e a resposta diz onde ela está; sem a pergunta, guarda como antes', async () => {
      await enviar(db, armazenamento, membro, envio({ compraId }));
      await expect(enviar(db, armazenamento, membro, perguntando())).rejects.toMatchObject({
        status: 409, codigo: 'comprovante_repetido', titulo: 'Parece repetido', message: expect.stringMatching(/nesta casa em .* ligado à despesa "Cat .*", de 10\/11\/2026\./),
      });
      expect(gravados).toHaveLength(1);
      await expect(enviar(db, armazenamento, membro, envio())).resolves.toMatchObject({ avisos: ['Este arquivo já foi enviado antes para esta casa.'] });
    });

    it('arquivada também conta', async () => {
      const id = (await enviar(db, armazenamento, membro, envio())).comprovante.id;
      await desativar(db, membro, id);
      await expect(enviar(db, armazenamento, membro, perguntando())).rejects.toMatchObject({ message: expect.stringMatching(/nos Arquivados/) });
    });

    it('apagada: só quem tinha enviado fica sabendo', async () => {
      const id = (await enviar(db, armazenamento, membro, envio())).comprovante.id;
      await descartar(db, armazenamento, membro, id);
      await expect(enviar(db, armazenamento, admin, perguntando())).resolves.toBeDefined();
      // a cópia do admin (compartilhada) agora é a informação mais útil
      await expect(enviar(db, armazenamento, membro, perguntando())).rejects.toMatchObject({ codigo: 'comprovante_repetido' });
      await db.query('DELETE FROM comprovantes WHERE casa_id = $1 AND enviado_por_id = $2', [casaId, admin]);
      await expect(enviar(db, armazenamento, membro, perguntando())).rejects.toMatchObject({
        status: 409, codigo: 'comprovante_apagado', titulo: 'Você já tinha apagado este arquivo',
      });
    });

    it('não revela o privado de outro membro', async () => {
      await enviar(db, armazenamento, membro, envio({ visibilidade: 'privado' }));
      await expect(enviar(db, armazenamento, admin, perguntando())).resolves.toBeDefined();
    });
  });

  it('se o S3 falha o erro sobe (a rota desfaz a transação)', async () => {
    falha = true;
    await expect(enviar(db, armazenamento, membro, envio())).rejects.toThrow('S3 fora do ar');
  });

  it('lista por compra e a caixa de entrada; só quem é da casa vê', async () => {
    const solto = (await enviar(db, armazenamento, membro, envio())).comprovante.id;
    const ligado = (await enviar(db, armazenamento, membro, envio({ bytes: PDF, compraId }))).comprovante.id;
    expect((await listar(db, membro, { casaId, caixa: true })).map((c) => c.id)).toEqual([solto]);
    expect((await listar(db, membro, { casaId, compraId })).map((c) => c.id)).toEqual([ligado]);
    expect((await listar(db, admin, { casaId })).map((c) => c.id).sort()).toEqual([solto, ligado].sort());
    await expect(listar(db, fora, { casaId })).rejects.toMatchObject({ status: 403 });
    await expect(obter(db, fora, solto)).rejects.toMatchObject({ status: 404 });
  });

  it('URL do arquivo: só para membro, com nome limpo para download', async () => {
    const id = (await enviar(db, armazenamento, membro, envio())).comprovante.id;
    const { url } = await urlDoArquivo(db, armazenamento, admin, id);
    expect(url).toMatch(/^https:\/\/s3\.exemplo\/casas\/\d+\/[0-9a-f-]{36}\.jpg\?nome=/);
    await expect(urlDoArquivo(db, armazenamento, fora, id)).rejects.toMatchObject({ status: 404 });
  });

  it('vincular e desvincular: qualquer membro, mesma casa; desvincular volta para a caixa', async () => {
    const id = (await enviar(db, armazenamento, admin, envio())).comprovante.id;
    expect((await vincular(db, membro, id, compraId)).compra_id).toBe(compraId);
    await expect(vincular(db, membro, id, compraOutraCasaId)).rejects.toMatchObject({ status: 400 });
    expect((await vincular(db, membro, id, null)).compra_id).toBeNull();
    await expect(vincular(db, fora, id, null)).rejects.toMatchObject({ status: 404 });
  });

  it('lista dos ligados a despesas: diz qual é a despesa; sem os soltos, os arquivados e o privado de outro', async () => {
    const ligado = (await enviar(db, armazenamento, membro, envio({ compraId }))).comprovante.id;
    await enviar(db, armazenamento, membro, envio());
    const arquivado = (await enviar(db, armazenamento, membro, envio({ compraId }))).comprovante.id;
    await desativar(db, membro, arquivado);
    await enviar(db, armazenamento, membro, envio({ compraId, visibilidade: 'privado' as const }));
    const doAdmin = await listar(db, admin, { casaId, ligados: true });
    expect(doAdmin.map((c) => c.id)).toEqual([ligado]);
    expect(doAdmin[0]).toMatchObject({ despesa_data: '2026-11-10', despesa_descricao: expect.stringMatching(/^Cat /) });
    expect(await listar(db, membro, { casaId, ligados: true })).toHaveLength(2);
    await expect(listar(db, fora, { casaId, ligados: true })).rejects.toMatchObject({ status: 403 });
  });

  it('excluir a despesa devolve o comprovante para a caixa de entrada', async () => {
    const id = (await enviar(db, armazenamento, admin, envio({ compraId }))).comprovante.id;
    await db.query('DELETE FROM compras WHERE id = $1', [compraId]);
    expect((await obter(db, admin, id)).compra_id).toBeNull();
  });

  it('editar a sugestão: quem enviou ou admin; outro membro não', async () => {
    const id = (await enviar(db, armazenamento, membro, envio())).comprovante.id;
    expect(numeros(await atualizarSugestao(db, membro, id, { valor: 10, estabelecimento: 'Mercado' }))).toMatchObject({ valor: 10, estabelecimento: 'Mercado' });
    expect((await atualizarSugestao(db, admin, id, { valor: null })).valor).toBeNull();
    const doAdmin = (await enviar(db, armazenamento, admin, envio({ bytes: PDF }))).comprovante.id;
    await expect(atualizarSugestao(db, membro, doAdmin, { valor: 1 })).rejects.toMatchObject({ status: 403 });
  });

  it('desativar não apaga: some das listas, o arquivo e a linha ficam; não edita nem liga depois', async () => {
    const id = (await enviar(db, armazenamento, membro, envio())).comprovante.id;
    await desativar(db, membro, id);
    expect(await listar(db, membro, { casaId, caixa: true })).toEqual([]);
    expect((await listar(db, membro, { casaId, caixa: true, incluirInativos: true })).map((c) => c.id)).toEqual([id]);
    const linha = (await db.query('SELECT ativo, desativado_em, desativado_por_id FROM comprovantes WHERE id = $1', [id])).rows[0];
    expect(linha).toMatchObject({ ativo: false, desativado_por_id: membro });
    expect(linha.desativado_em).not.toBeNull();
    await expect(atualizarSugestao(db, membro, id, { valor: 1 })).rejects.toMatchObject({ status: 400 });
    await expect(vincular(db, membro, id, compraId)).rejects.toMatchObject({ status: 400 });
    // o hash repetido não acusa mais um arquivo desativado
    expect((await enviar(db, armazenamento, admin, envio())).avisos).toEqual([]);
  });

  describe('sugerir despesas (C2)', () => {
    let categoriaId: number;
    // despesa à vista (como o POST /compras grava); em outra moeda, com os campos de moeda
    const despesa = async (casa: number, pessoa: number, o: { data: string; reais: number; descricao: string; usd?: number }) => {
      const id = (
        await db.query(
          `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, descricao,
                                moeda_original, valor_original, conversao)
           VALUES ($1, $2, $2, $3, $4, 'NOV-26', 1, $5, $6, $7, $8) RETURNING id`,
          [casa, pessoa, categoriaId, o.data, o.descricao, o.usd ? 'USD' : null, o.usd ?? null, o.usd ? 'estimada' : null]
        )
      ).rows[0].id;
      await db.query('INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, $2, $3)', [id, o.reais, o.data]);
      return id;
    };
    const nota = async (sugestao: Parameters<typeof enviar>[3]['sugestao'], bytes = JPEG) =>
      (await enviar(db, armazenamento, membro, envio({ bytes, sugestao }))).comprovante.id;

    beforeEach(async () => {
      categoriaId = (await db.query('SELECT categoria_id FROM compras WHERE id = $1', [compraId])).rows[0].categoria_id;
    });

    it('acha a despesa do mesmo valor perto da data, com nome parecido primeiro', async () => {
      const certa = await despesa(casaId, admin, { data: '2026-11-24', reais: 45.9, descricao: 'Padaria Sol' });
      const outra = await despesa(casaId, admin, { data: '2026-11-25', reais: 45.9, descricao: 'Mercado' });
      await despesa(casaId, admin, { data: '2026-11-25', reais: 46, descricao: 'Padaria Sol' }); // valor diferente
      await despesa(casaId, admin, { data: '2026-12-10', reais: 45.9, descricao: 'Padaria Sol' }); // longe
      await despesa(outraCasaId, fora, { data: '2026-11-25', reais: 45.9, descricao: 'Padaria Sol' }); // outra casa
      const id = await nota({ valor: 45.9, moeda: 'BRL', data_documento: '2026-11-25', estabelecimento: 'Padaria Sol' });
      const r = await sugerirDespesas(db, admin, id);
      expect(r.candidatas.map((c) => c.id)).toEqual([certa, outra]);
      expect(r.candidatas[0]).toMatchObject({ mesmo_estabelecimento: true, dias_de_diferenca: 1, valor: 45.9, ja_tem_comprovante: false });
      expect(r.preenchimento).toEqual({ data: '2026-11-25', descricao: 'Padaria Sol', valor_parcela: 45.9 });
      expect(r.motivo_sem_sugestao).toBeNull();
    });

    it('nota em dólar casa pela moeda e pelo valor original, não pelos reais', async () => {
      const usd = await despesa(casaId, admin, { data: '2026-11-25', reais: 112.4, descricao: 'Claude', usd: 20 });
      await despesa(casaId, admin, { data: '2026-11-25', reais: 20, descricao: 'Em reais' }); // mesmo número, em reais
      const id = await nota({ valor: 20, moeda: 'USD', data_documento: '2026-11-25', estabelecimento: 'Anthropic' });
      const r = await sugerirDespesas(db, admin, id);
      expect(r.candidatas.map((c) => c.id)).toEqual([usd]);
      expect(r.preenchimento).toEqual({ data: '2026-11-25', descricao: 'Anthropic', moeda_original: 'USD', valor_original: 20 });
    });

    it('despesa que já tem comprovante continua sugerida, com aviso; a própria despesa do comprovante não aparece', async () => {
      const d = await despesa(casaId, admin, { data: '2026-11-25', reais: 45.9, descricao: 'Padaria Sol' });
      await enviar(db, armazenamento, admin, envio({ bytes: PDF, compraId: d }));
      const id = await nota({ valor: 45.9, data_documento: '2026-11-25' });
      expect((await sugerirDespesas(db, membro, id)).candidatas[0]).toMatchObject({ id: d, ja_tem_comprovante: true });
      await vincular(db, membro, id, d);
      expect((await sugerirDespesas(db, membro, id)).candidatas).toEqual([]); // ela já está ligada à única que combina
    });

    it('sem valor na nota não sugere nada e diz o motivo; sem data, olha só as recentes', async () => {
      const semValor = await nota({ estabelecimento: 'Padaria' });
      expect(await sugerirDespesas(db, membro, semValor)).toEqual({ candidatas: [], preenchimento: null, motivo_sem_sugestao: 'sem_valor' });
      await despesa(casaId, admin, { data: '2020-01-10', reais: 45.9, descricao: 'Antiga' });
      const semData = await nota({ valor: 45.9 }, PDF);
      expect((await sugerirDespesas(db, membro, semData)).candidatas).toEqual([]);
    });

    it('só membro da casa pede sugestões', async () => {
      const id = await nota({ valor: 45.9 });
      await expect(sugerirDespesas(db, fora, id)).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('exportação (C3)', () => {
    let categoriaId: number;
    const despesa = async (casa: number, pessoa: number, data: string, descricao: string) => {
      const id = (
        await db.query(
          `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, descricao)
           VALUES ($1, $2, $2, $3, $4, 'NOV-26', 1, $5) RETURNING id`,
          [casa, pessoa, categoriaId, data, descricao]
        )
      ).rows[0].id;
      await db.query('INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, 45.9, $2)', [id, data]);
      return id;
    };
    const foto = (texto: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(texto)]);
    const enviarNota = async (texto: string, extra: Partial<Parameters<typeof enviar>[3]> = {}) =>
      (await enviar(db, armazenamento, membro, envio({ bytes: foto(texto), ...extra }))).comprovante.id;
    const exportar = (f: Partial<Parameters<typeof prepararExportacao>[2]> = {}) =>
      prepararExportacao(db, membro, { casaId, de: '2026-11-01', ate: '2026-11-30', ...f });
    const gerarZip = async () => {
      const saida = new PassThrough();
      const pedacos: Buffer[] = [];
      saida.on('data', (p) => pedacos.push(p));
      await escreverPacote(await exportar(), armazenamento, saida);
      return lerZip(Buffer.concat(pedacos));
    };

    beforeEach(async () => {
      categoriaId = (await db.query('SELECT categoria_id FROM compras WHERE id = $1', [compraId])).rows[0].categoria_id;
    });

    it('o período vale pela data da despesa; sem despesa, pela da nota; sem data, pelo dia do envio', async () => {
      const d = await despesa(casaId, admin, '2026-11-10', 'Padaria');
      const ligada = await enviarNota('a', { compraId: d, sugestao: { data_documento: '2026-01-01' } }); // a despesa manda
      const soNota = await enviarNota('b', { sugestao: { data_documento: '2026-11-20' } });
      await enviarNota('c', { sugestao: { data_documento: '2026-10-31' } }); // fora
      const semData = await enviarNota('d'); // sem data: vale o dia do envio (hoje)
      const linhas = await exportar();
      // (se hoje cair em novembro de 2026, a sem data também entra; o resto é fixo)
      expect(linhas.map((l) => l.id).filter((id) => id !== semData)).toEqual([ligada, soNota]);
      await expect(exportar({ de: '2000-01-01', ate: '2000-12-31' })).rejects.toMatchObject({ status: 404 });
      expect(linhas[0]).toMatchObject({ despesa_id: d, despesa_descricao: 'Padaria', data_referencia: '2026-11-10' });
      // o dia do envio é o de São Paulo: depois das 21h, em UTC já é amanhã
      const hoje = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
      expect((await exportar({ de: hoje, ate: hoje })).map((l) => l.id)).toContain(semData);
    });

    it('categoria e pessoa filtram pela despesa; a nota sem despesa fica de fora', async () => {
      const d = await despesa(casaId, admin, '2026-11-10', 'Padaria');
      const ligada = await enviarNota('a', { compraId: d });
      await enviarNota('b', { sugestao: { data_documento: '2026-11-12' } }); // sem despesa
      expect((await exportar({ categoriaId })).map((l) => l.id)).toEqual([ligada]);
      expect((await exportar({ pessoaId: admin })).map((l) => l.id)).toEqual([ligada]);
      await expect(exportar({ pessoaId: membro })).rejects.toMatchObject({ status: 404 });
    });

    it('só membro; datas válidas; período vazio dá 404; desativado e outra casa não entram', async () => {
      const id = await enviarNota('a', { sugestao: { data_documento: '2026-11-12' } });
      await expect(prepararExportacao(db, fora, { casaId, de: '2026-11-01', ate: '2026-11-30' })).rejects.toMatchObject({ status: 403 });
      await expect(exportar({ de: '12/11/2026' })).rejects.toMatchObject({ status: 400 });
      await expect(exportar({ de: '2026-12-01', ate: '2026-11-01' })).rejects.toMatchObject({ status: 400 });
      await enviar(db, armazenamento, fora, envio({ casaId: outraCasaId, bytes: foto('x'), sugestao: { data_documento: '2026-11-12' } }));
      expect((await exportar()).map((l) => l.id)).toEqual([id]);
      await desativar(db, membro, id);
      await expect(exportar()).rejects.toMatchObject({ status: 404, message: /Nenhum comprovante/ });
    });

    it('arquivados só entram no pacote com "incluir arquivados", marcados no índice; o apagado para sempre nunca entra', async () => {
      const d = await despesa(casaId, admin, '2026-11-10', 'Padaria');
      const ativo = await enviarNota('ativo', { compraId: d, sugestao: { estabelecimento: 'Padaria Sol', valor: 10, moeda: 'BRL' } });
      const arquivado = await enviarNota('arquivado', { compraId: d, sugestao: { estabelecimento: 'Padaria Velha', valor: 11, moeda: 'BRL' } });
      const apagado = await enviarNota('apagado', { compraId: d });
      await desativar(db, membro, arquivado);
      await descartar(db, armazenamento, membro, apagado);

      expect((await exportar()).map((l) => l.id)).toEqual([ativo]);
      const todos = await exportar({ incluirArquivados: true });
      expect(todos.map((l) => l.id).sort()).toEqual([ativo, arquivado].sort());

      const saida = new PassThrough();
      const pedacos: Buffer[] = [];
      saida.on('data', (p) => pedacos.push(p));
      await escreverPacote(todos, armazenamento, saida);
      const csv = (await lerZip(Buffer.concat(pedacos)))['indice.csv'].toString('utf8').split('\r\n');
      expect(csv.find((l) => l.includes('Padaria Sol'))!.endsWith(';ok;ativo;;;')).toBe(true);
      expect(csv.find((l) => l.includes('Padaria Velha'))!.endsWith(';ok;arquivado;;;')).toBe(true);
    });

    it('pacote: arquivos originais com nome limpo e o indice.csv ligando cada um à despesa', async () => {
      const d = await despesa(casaId, admin, '2026-11-10', 'Padaria');
      const a = await enviarNota('conteudo-a', { compraId: d, nomeArquivo: 'nota 123.456.789-00.jpg', sugestao: { estabelecimento: 'Padaria Sol', valor: 45.9, moeda: 'BRL' } });
      const b = await enviarNota('conteudo-b', { sugestao: { data_documento: '2026-11-20' } });
      const zip = await gerarZip();

      expect(Object.keys(zip).sort()).toEqual([`2026-11-10_padaria-sol_${a}.jpg`, `2026-11-20_sem-nome_${b}.jpg`, 'indice.csv']);
      expect(zip[`2026-11-10_padaria-sol_${a}.jpg`].equals(foto('conteudo-a'))).toBe(true);
      expect(Object.keys(zip).join()).not.toMatch(/123/); // o CPF do nome original não vaza

      const csv = zip['indice.csv'].toString('utf8');
      expect(csv.charCodeAt(0)).toBe(0xfeff);
      const [, primeira, segunda] = csv.split('\r\n');
      expect(primeira.startsWith(`2026-11-10_padaria-sol_${a}.jpg;10/11/2026;Padaria Sol;45,90;BRL;${d};10/11/2026;Padaria;`)).toBe(true);
      expect(primeira.endsWith(';ok;ativo;;;')).toBe(true);
      expect(segunda).toContain(`_${b}.jpg;20/11/2026;;;;;;;;;;`); // sem despesa: colunas da despesa vazias
    });

    it('o índice acusa arquivo alterado no armazenamento e arquivo que sumiu', async () => {
      const a = await enviarNota('original', { sugestao: { data_documento: '2026-11-12' } });
      const b = await enviarNota('outro', { sugestao: { data_documento: '2026-11-13' } });
      guardados.set(gravados[0].chave, foto('TROCADO'));
      guardados.delete(gravados[1].chave);
      const zip = await gerarZip();
      const linhas = zip['indice.csv'].toString('utf8').split('\r\n');
      expect(linhas.find((l) => l.includes(`_${a}.jpg;`))).toContain('ARQUIVO ALTERADO');
      expect(linhas.find((l) => l.includes(`_${b}.jpg;`))).toContain('ARQUIVO AUSENTE');
      expect(Object.keys(zip).some((n) => n.endsWith(`_${b}.jpg`))).toBe(false); // o ausente não entra como arquivo
    });
  });

  it('outro membro não desativa o que não é dele; admin sim', async () => {
    const doAdmin = (await enviar(db, armazenamento, admin, envio())).comprovante.id;
    await expect(desativar(db, membro, doAdmin)).rejects.toBeInstanceOf(ErroComprovante);
    const doMembro = (await enviar(db, armazenamento, membro, envio({ bytes: PDF }))).comprovante.id;
    await desativar(db, admin, doMembro);
    expect((await obter(db, admin, doMembro)).ativo).toBe(false);
  });
  describe('visibilidade do original (LGPD)', () => {
    // os testes acima usam "casa"; aqui o padrão e o privado
    const privado = (extra: Partial<Parameters<typeof enviar>[3]> = {}) => ({ ...envio({ visibilidade: undefined, ...extra }) });

    it('sem dizer nada o envio é privado, de quem enviou', async () => {
      const r = await enviar(db, armazenamento, membro, privado());
      expect(r.comprovante).toMatchObject({ visibilidade: 'privado', privado_de_outro: false, pode_editar: true });
    });

    it('privado de outro: nem o admin abre, vê o arquivo, edita, liga ou sugere; o erro é 404', async () => {
      const id = (await enviar(db, armazenamento, membro, privado())).comprovante.id;
      await expect(obter(db, admin, id)).rejects.toMatchObject({ status: 404 });
      await expect(urlDoArquivo(db, armazenamento, admin, id)).rejects.toMatchObject({ status: 404 });
      await expect(atualizarSugestao(db, admin, id, { valor: 1 })).rejects.toMatchObject({ status: 404 });
      await expect(vincular(db, admin, id, compraId)).rejects.toMatchObject({ status: 404 });
      await expect(desativar(db, admin, id)).rejects.toMatchObject({ status: 404 });
      await expect(sugerirDespesas(db, admin, id)).rejects.toMatchObject({ status: 404 });
      await expect(definirVisibilidade(db, admin, id, 'casa')).rejects.toMatchObject({ status: 404 });
    });

    it('lista: o privado de outro some da caixa de entrada e, ligado a uma despesa, aparece só como existência', async () => {
      const solto = (await enviar(db, armazenamento, membro, privado({ sugestao: { estabelecimento: 'Clínica', valor: 300 } }))).comprovante.id;
      const ligado = (await enviar(db, armazenamento, membro, privado({ bytes: PDF, compraId, sugestao: { estabelecimento: 'Clínica', documento_emitente: '12345678000190' } }))).comprovante.id;
      expect((await listar(db, admin, { casaId, caixa: true })).map((c) => c.id)).toEqual([]);
      const vistos = await listar(db, admin, { casaId, compraId });
      expect(vistos).toHaveLength(1);
      expect(vistos[0]).toEqual({
        id: ligado, casa_id: casaId, compra_id: compraId, enviado_por_id: membro, ativo: true, created_at: expect.anything(),
        visibilidade: 'privado', privado_de_outro: true, sou_dono: false, pode_editar: false, pode_apagar: false,
      });
      expect((await listar(db, membro, { casaId, caixa: true })).map((c) => c.id)).toEqual([solto]);
      expect((await listar(db, membro, { casaId, compraId }))[0]).toMatchObject({ id: ligado, privado_de_outro: false, estabelecimento: 'Clínica' });
    });

    it('só quem enviou compartilha, e o outro passa a ver tudo; dá para voltar a privado', async () => {
      const id = (await enviar(db, armazenamento, membro, privado({ sugestao: { estabelecimento: 'Clínica' } }))).comprovante.id;
      expect((await definirVisibilidade(db, membro, id, 'casa')).visibilidade).toBe('casa');
      expect(await obter(db, admin, id)).toMatchObject({ estabelecimento: 'Clínica', privado_de_outro: false });
      expect((await urlDoArquivo(db, armazenamento, admin, id)).url).toContain('s3.exemplo');
      // compartilhado por outro: o admin vê, mas não decide por ele
      await expect(definirVisibilidade(db, admin, id, 'privado')).rejects.toMatchObject({ status: 403 });
      await definirVisibilidade(db, membro, id, 'privado');
      await expect(obter(db, admin, id)).rejects.toMatchObject({ status: 404 });
      await expect(definirVisibilidade(db, membro, id, 'todos')).rejects.toMatchObject({ status: 400 });
    });

    it('preferência por casa: vale para os envios novos, a escolha no envio vence e o que já foi enviado não muda', async () => {
      expect(await preferenciaDeVisibilidade(db, membro, casaId)).toEqual({ visibilidade_padrao: 'privado' });
      const antes = (await enviar(db, armazenamento, membro, privado())).comprovante.id;
      expect(await definirPreferenciaDeVisibilidade(db, membro, casaId, 'casa')).toEqual({ visibilidade_padrao: 'casa' });
      const depois = (await enviar(db, armazenamento, membro, privado({ bytes: PDF }))).comprovante.id;
      const escolhido = (await enviar(db, armazenamento, membro, privado({ bytes: Buffer.concat([JPEG, Buffer.from('x')]), visibilidade: 'privado' }))).comprovante.id;
      expect((await obter(db, membro, antes)).visibilidade).toBe('privado');
      expect((await obter(db, membro, depois)).visibilidade).toBe('casa');
      expect((await obter(db, membro, escolhido)).visibilidade).toBe('privado');
      // a preferência é só de quem a definiu, e só da casa
      expect(await preferenciaDeVisibilidade(db, admin, casaId)).toEqual({ visibilidade_padrao: 'privado' });
      await expect(preferenciaDeVisibilidade(db, membro, outraCasaId)).rejects.toMatchObject({ status: 403 });
      await expect(definirPreferenciaDeVisibilidade(db, membro, casaId, 'todos')).rejects.toMatchObject({ status: 400 });
    });

    it('o aviso de arquivo repetido não revela o privado de outro membro', async () => {
      await enviar(db, armazenamento, membro, privado());
      const r = await enviar(db, armazenamento, admin, privado());
      expect(r.avisos).toEqual([]);
      expect(r.repetido_de).toEqual([]);
    });

    it('a exportação leva só o que a pessoa pode ver', async () => {
      const meu = (await enviar(db, armazenamento, admin, privado({ bytes: Buffer.concat([JPEG, Buffer.from('meu')]), compraId }))).comprovante.id;
      await enviar(db, armazenamento, membro, privado({ bytes: Buffer.concat([JPEG, Buffer.from('dele')]), compraId }));
      const compartilhado = (await enviar(db, armazenamento, membro, privado({ bytes: Buffer.concat([JPEG, Buffer.from('aberto')]), compraId, visibilidade: 'casa' }))).comprovante.id;
      const linhas = await prepararExportacao(db, admin, { casaId, de: '2026-11-01', ate: '2026-11-30' });
      expect(linhas.map((l) => l.id).sort()).toEqual([meu, compartilhado].sort());
    });
  });

  describe('leitura da nota (OCR)', () => {
    const candidatos = { estabelecimento: 'Padaria Sol', data_documento: '2026-11-25', valor: 45.9, moeda: 'BRL' };
    let chamadas: { tipo: string; locale?: string }[];
    let resposta = candidatos as { estabelecimento: string | null; data_documento: string | null; valor: number | null; moeda: string | null };
    let falhaNaLeitura = false;
    const leitor = {
      ler: async (_b: Buffer, tipo: string, locale?: string) => {
        chamadas.push({ tipo, locale });
        if (falhaNaLeitura) throw new Error('Azure fora do ar');
        return resposta;
      },
    };
    beforeEach(() => {
      chamadas = [];
      resposta = candidatos;
      falhaNaLeitura = false;
    });
    const novaNota = async (texto: string, quem = membro, extra: Partial<Parameters<typeof enviar>[3]> = {}) =>
      (await enviar(db, armazenamento, quem, envio({ bytes: Buffer.concat([JPEG, Buffer.from(texto)]), ...extra }))).comprovante.id;

    it('salva o que leu, marca a nota como lida e a conferir; o país da casa vai como desempate', async () => {
      const id = await novaNota('a');
      const c = await lerNota(db, armazenamento, leitor, membro, id, 1_000);
      expect(numeros(c)).toMatchObject({ estabelecimento: 'Padaria Sol', data_documento: '2026-11-25', valor: 45.9, moeda: 'BRL', leitura_a_conferir: true });
      expect(c.lido_em).not.toBeNull();
      expect(chamadas).toEqual([{ tipo: 'image/jpeg', locale: 'pt-BR' }]);
    });

    it('uma leitura por nota: a segunda é recusada sem chamar a leitura', async () => {
      const id = await novaNota('b');
      await lerNota(db, armazenamento, leitor, membro, id, 1_000);
      await expect(lerNota(db, armazenamento, leitor, membro, id, 2_000)).rejects.toMatchObject({ status: 409, message: /já foi lida/ });
      expect(chamadas).toHaveLength(1);
    });

    it('só preenche campo vazio: o que a pessoa já tinha escrito fica, e a moeda acompanha o valor', async () => {
      const id = await novaNota('c', membro, { sugestao: { estabelecimento: 'Escrito à mão', valor: 10, moeda: 'USD' } });
      const c = await lerNota(db, armazenamento, leitor, membro, id, 1_000);
      expect(numeros(c)).toMatchObject({ estabelecimento: 'Escrito à mão', valor: 10, moeda: 'USD', data_documento: '2026-11-25', leitura_a_conferir: true });
    });

    it('salvar os dados é conferir: some o "a conferir" e não há o que descartar', async () => {
      const id = await novaNota('d');
      await lerNota(db, armazenamento, leitor, membro, id, 1_000);
      const salvo = await atualizarSugestao(db, membro, id, { valor: 50 });
      expect(numeros(salvo)).toMatchObject({ valor: 50, leitura_a_conferir: false });
      await expect(descartarLeitura(db, membro, id)).rejects.toMatchObject({ status: 409 });
    });

    it('descartar apaga só o que a leitura preencheu; a nota continua lida', async () => {
      const id = await novaNota('e', membro, { sugestao: { estabelecimento: 'Escrito à mão', observacao: 'minha' } });
      await lerNota(db, armazenamento, leitor, membro, id, 1_000);
      const c = await descartarLeitura(db, membro, id);
      expect(c).toMatchObject({ estabelecimento: 'Escrito à mão', observacao: 'minha', valor: null, moeda: null, data_documento: null, leitura_a_conferir: false });
      expect(c.lido_em).not.toBeNull();
      await expect(lerNota(db, armazenamento, leitor, membro, id, 2_000)).rejects.toMatchObject({ status: 409 });
    });

    it('leitura que não acha nada conta como lida (a página foi gasta), sem nada a conferir', async () => {
      resposta = { estabelecimento: null, data_documento: null, valor: null, moeda: null };
      const id = await novaNota('f');
      const c = await lerNota(db, armazenamento, leitor, membro, id, 1_000);
      expect(c).toMatchObject({ valor: null, leitura_a_conferir: false });
      expect(c.lido_em).not.toBeNull();
    });

    it('se a leitura falha, nada fica marcado e dá para tentar de novo', async () => {
      const id = await novaNota('g');
      falhaNaLeitura = true;
      await expect(lerNota(db, armazenamento, leitor, membro, id, 1_000)).rejects.toThrow('Azure fora do ar');
      expect((await obter(db, membro, id)).lido_em).toBeNull();
      falhaNaLeitura = false;
      expect((await lerNota(db, armazenamento, leitor, membro, id, 2_000)).leitura_a_conferir).toBe(true);
    });

    it('só quem enviou pede (a imagem vai a um terceiro); o privado de outro nem aparece; apagado dá 410', async () => {
      const id = await novaNota('h'); // compartilhado
      await expect(lerNota(db, armazenamento, leitor, admin, id)).rejects.toMatchObject({ status: 403 });
      const privado = await novaNota('i', membro, { visibilidade: 'privado' });
      await expect(lerNota(db, armazenamento, leitor, admin, privado)).rejects.toMatchObject({ status: 404 });
      await expect(descartarLeitura(db, admin, privado)).rejects.toMatchObject({ status: 404 });
      await descartar(db, armazenamento, membro, id);
      await expect(lerNota(db, armazenamento, leitor, membro, id)).rejects.toMatchObject({ status: 410 });
      expect(chamadas).toHaveLength(0);
    });

    it('limita as leituras por hora, por pessoa', async () => {
      const t0 = 10_000_000;
      for (let n = 0; n < LIMITE_DE_LEITURAS_POR_HORA; n++) await lerNota(db, armazenamento, leitor, admin, await novaNota(`lim${n}`, admin), t0 + n);
      const outra = await novaNota('lim-extra', admin);
      await expect(lerNota(db, armazenamento, leitor, admin, outra, t0 + 100)).rejects.toMatchObject({ status: 429 });
      expect((await obter(db, admin, outra)).lido_em).toBeNull();
      // passada uma hora, libera
      expect((await lerNota(db, armazenamento, leitor, admin, outra, t0 + 61 * 60 * 1000)).leitura_a_conferir).toBe(true);
    });
  });

  describe('etiquetas', () => {
    it('define, normaliza a grafia pela que a pessoa já usou, e só quem enviou muda', async () => {
      const a = (await enviar(db, armazenamento, membro, envio())).comprovante.id;
      const b = (await enviar(db, armazenamento, membro, envio({ bytes: PDF }))).comprovante.id;
      expect((await definirEtiquetas(db, membro, a, ['Médico', 'Dedutível'])).etiquetas).toEqual(['Médico', 'Dedutível']);
      // "medico" já existe como "Médico": segue a grafia antiga
      expect((await definirEtiquetas(db, membro, b, [' medico '])).etiquetas).toEqual(['Médico']);
      await expect(definirEtiquetas(db, admin, a, ['x'])).rejects.toMatchObject({ status: 403 }); // compartilhado, mas não é dele
      await expect(definirEtiquetas(db, membro, a, ['a,b'])).rejects.toMatchObject({ status: 400 });
      await expect(definirEtiquetas(db, membro, a, 'x')).rejects.toMatchObject({ status: 400 });
    });

    it('as sugestões são só as da própria pessoa, somando grafias, da mais usada para a menos', async () => {
      const a = (await enviar(db, armazenamento, membro, envio())).comprovante.id;
      const b = (await enviar(db, armazenamento, membro, envio({ bytes: PDF }))).comprovante.id;
      const doAdmin = (await enviar(db, armazenamento, admin, envio({ bytes: Buffer.concat([JPEG, Buffer.from('adm')]) }))).comprovante.id;
      await definirEtiquetas(db, membro, a, ['Médico', 'Doações']);
      await definirEtiquetas(db, membro, b, ['Médico']);
      await definirEtiquetas(db, admin, doAdmin, ['Só do admin']);
      expect(await etiquetasUsadas(db, membro)).toEqual([{ etiqueta: 'Médico', total: 2 }, { etiqueta: 'Doações', total: 1 }]);
      expect(await etiquetasUsadas(db, admin)).toEqual([{ etiqueta: 'Só do admin', total: 1 }]);
      // por casa: só o que há nela; arquivado sai quando se pede só os ativos
      expect(await etiquetasUsadas(db, membro, { casaId: outraCasaId })).toEqual([]);
      expect(await etiquetasUsadas(db, membro, { casaId, soAtivos: true })).toHaveLength(2);
      await db.query('UPDATE comprovantes SET ativo = false, desativado_em = now() WHERE enviado_por_id = $1', [membro]);
      expect(await etiquetasUsadas(db, membro, { casaId, soAtivos: true })).toEqual([]);
      expect(await etiquetasUsadas(db, membro, { casaId })).toHaveLength(2);
    });

    it('lista por etiqueta (sem acento nem maiúscula) e o privado de outro membro não aparece', async () => {
      const a = (await enviar(db, armazenamento, membro, envio({ sugestao: { estabelecimento: 'Clínica' } }))).comprovante.id;
      const b = (await enviar(db, armazenamento, membro, envio({ bytes: PDF }))).comprovante.id;
      const privado = (await enviar(db, armazenamento, membro, envio({ bytes: Buffer.concat([JPEG, Buffer.from('p')]), visibilidade: 'privado' }))).comprovante.id;
      await definirEtiquetas(db, membro, a, ['Médico']);
      await definirEtiquetas(db, membro, privado, ['Médico']);
      expect((await listar(db, membro, { casaId, etiqueta: 'MEDICO' })).map((c) => c.id).sort()).toEqual([a, privado].sort());
      expect((await listar(db, admin, { casaId, etiqueta: 'medico' })).map((c) => c.id)).toEqual([a]);
      expect((await listar(db, membro, { casaId, etiqueta: 'inexistente' }))).toEqual([]);
      expect(b).toBeGreaterThan(0);
    });

    it('apagar para sempre apaga as etiquetas', async () => {
      const id = (await enviar(db, armazenamento, membro, envio())).comprovante.id;
      await definirEtiquetas(db, membro, id, ['Médico']);
      await descartar(db, armazenamento, membro, id);
      expect((await db.query('SELECT etiquetas FROM comprovantes WHERE id = $1', [id])).rows[0].etiquetas).toEqual([]);
    });

    describe('exportação com etiquetas e pastas', () => {
      const foto = (t: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(t)]);
      const gerar = async (f: Parameters<typeof prepararExportacao>[2], pastas: boolean) => {
        const saida = new PassThrough();
        const pedacos: Buffer[] = [];
        saida.on('data', (p) => pedacos.push(p));
        await escreverPacote(await prepararExportacao(db, membro, f), armazenamento, saida, { pastas });
        return lerZip(Buffer.concat(pedacos));
      };
      const base = { casaId: 0, de: '2026-11-01', ate: '2026-11-30' };

      it('com pastas: uma cópia em cada pasta, "Sem etiqueta" para o resto, e o índice diz onde ficou', async () => {
        const med = (await enviar(db, armazenamento, membro, envio({ bytes: foto('medico'), sugestao: { data_documento: '2026-11-10', estabelecimento: 'Clinica' } }))).comprovante.id;
        const dois = (await enviar(db, armazenamento, membro, envio({ bytes: foto('dois'), sugestao: { data_documento: '2026-11-11', estabelecimento: 'Doacao' } }))).comprovante.id;
        const sem = (await enviar(db, armazenamento, membro, envio({ bytes: foto('sem'), sugestao: { data_documento: '2026-11-12', estabelecimento: 'Padaria' } }))).comprovante.id;
        await definirEtiquetas(db, membro, med, ['Médico']);
        await definirEtiquetas(db, membro, dois, ['Médico', 'Dedutível']);
        const zip = await gerar({ ...base, casaId }, true);
        const nomes = Object.keys(zip).sort();
        expect(nomes).toEqual([
          'Dedutível/2026-11-11_doacao_' + dois + '.jpg',
          'Médico/2026-11-10_clinica_' + med + '.jpg',
          'Médico/2026-11-11_doacao_' + dois + '.jpg',
          'Sem etiqueta/2026-11-12_padaria_' + sem + '.jpg',
          'indice.csv',
        ]);
        expect(zip['Médico/2026-11-11_doacao_' + dois + '.jpg'].equals(zip['Dedutível/2026-11-11_doacao_' + dois + '.jpg'])).toBe(true);
        const csv = zip['indice.csv'].toString('utf8').split('\r\n');
        expect(csv).toHaveLength(5); // cabeçalho, 3 notas (uma linha cada, sem repetir) e o fim
        const linhaDois = csv.find((l) => l.includes('Doacao'))!;
        expect(linhaDois).toContain('Médico | Dedutível');
        expect(linhaDois.endsWith('Médico | Dedutível;Médico | Dedutível')).toBe(true);
      });

      it('só as etiquetas pedidas entram; sem pastas fica tudo na raiz', async () => {
        const med = (await enviar(db, armazenamento, membro, envio({ bytes: foto('m2'), sugestao: { data_documento: '2026-11-10' } }))).comprovante.id;
        const outro = (await enviar(db, armazenamento, membro, envio({ bytes: foto('o2'), sugestao: { data_documento: '2026-11-11' } }))).comprovante.id;
        await definirEtiquetas(db, membro, med, ['Médico']);
        await definirEtiquetas(db, membro, outro, ['Negócio']);
        const so = await prepararExportacao(db, membro, { ...base, casaId, etiquetas: ['medico'] });
        expect(so.map((l) => l.id)).toEqual([med]);
        const zipSo = await (async () => {
          const saida = new PassThrough();
          const pedacos: Buffer[] = [];
          saida.on('data', (p) => pedacos.push(p));
          await escreverPacote(so, armazenamento, saida, { pastas: true, etiquetasPedidas: ['medico'] });
          return lerZip(Buffer.concat(pedacos));
        })();
        expect(Object.keys(zipSo).filter((n) => n !== 'indice.csv')).toEqual([`Médico/${Object.keys(zipSo).find((n) => n.startsWith('Médico/'))!.split('/')[1]}`]);
        const plano = await gerar({ ...base, casaId, etiquetas: ['médico', 'NEGÓCIO'] }, false);
        expect(Object.keys(plano).every((n) => !n.includes('/'))).toBe(true);
        expect(Object.keys(plano)).toHaveLength(3);
      });
    });
  });

  describe('NFC-e: chave de acesso e link de consulta (fase 3)', () => {
    const CHAVE = chaveSintetica('3526121234567800019065001000012345100012345');
    const URL_PORTAL = 'https://www.nfce.fazenda.sp.gov.br/qrcode?p=' + CHAVE + '|2|1|1|abc';

    it('guarda a chave e o link, valida o que chega e os devolve na lista', async () => {
      const r = await enviar(db, armazenamento, membro, envio({ sugestao: { chave_acesso: CHAVE, url_consulta: URL_PORTAL } }));
      expect(r.comprovante).toMatchObject({ chave_acesso: CHAVE, url_consulta: URL_PORTAL });
      expect(() => lerSugestao({ chave_acesso: '123' })).toThrow(/chave de acesso/);
      expect(() => lerSugestao({ chave_acesso: CHAVE.slice(0, 43) + String((Number(CHAVE[43]) + 1) % 10) })).toThrow(/chave de acesso/);
      expect(() => lerSugestao({ url_consulta: 'https://exemplo.com/x' })).toThrow(/gov.br/);
      expect(lerSugestao({ chave_acesso: CHAVE.replace(/(\d{4})/g, '$1 ') })).toEqual({ chave_acesso: CHAVE }); // aceita com espaços
    });

    it('a mesma NFC-e em outra foto avisa de duplicada (o hash do arquivo não pega)', async () => {
      const primeiro = (await enviar(db, armazenamento, membro, envio({ sugestao: { chave_acesso: CHAVE } }))).comprovante.id;
      const segundo = await enviar(db, armazenamento, admin, envio({ bytes: Buffer.concat([JPEG, Buffer.from('outra foto')]), sugestao: { chave_acesso: CHAVE } }));
      expect(segundo.avisos).toEqual(['Esta nota fiscal (mesma chave de acesso) já foi enviada antes para esta casa.']);
      expect(segundo.repetido_de).toEqual([primeiro]);
    });

    it('o aviso de chave repetida não revela o privado de outro membro', async () => {
      await enviar(db, armazenamento, membro, envio({ visibilidade: 'privado', sugestao: { chave_acesso: CHAVE } }));
      const r = await enviar(db, armazenamento, admin, envio({ bytes: Buffer.concat([JPEG, Buffer.from('x')]), sugestao: { chave_acesso: CHAVE } }));
      expect(r.avisos).toEqual([]);
      expect(r.repetido_de).toEqual([]);
    });

    it('apagar para sempre apaga a chave e o link', async () => {
      const id = (await enviar(db, armazenamento, membro, envio({ sugestao: { chave_acesso: CHAVE, url_consulta: URL_PORTAL } }))).comprovante.id;
      await descartar(db, armazenamento, membro, id);
      expect((await db.query('SELECT chave_acesso, url_consulta FROM comprovantes WHERE id = $1', [id])).rows[0]).toEqual({ chave_acesso: null, url_consulta: null });
    });

    it('a chave sai na planilha da exportação', async () => {
      const id = (await enviar(db, armazenamento, membro, envio({ sugestao: { chave_acesso: CHAVE, data_documento: '2026-11-10' } }))).comprovante.id;
      const linhas = await prepararExportacao(db, membro, { casaId, de: '2026-11-01', ate: '2026-11-30' });
      expect(linhas.find((l) => l.id === id)!.chave_acesso).toBe(CHAVE);
    });
  });

  describe('o comprovante é de quem enviou, mesmo fora da casa', () => {
    const sair = () => db.query('DELETE FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = $2', [casaId, membro]);

    it('quem saiu vê, baixa, torna privado e apaga, sem ver a despesa', async () => {
      const id = (await enviar(db, armazenamento, membro, envio({ compraId, sugestao: { valor: 80, estabelecimento: 'Clínica' } }))).comprovante.id;
      await sair();
      expect(await obter(db, membro, id)).toMatchObject({ compra_id: null, estabelecimento: 'Clínica', pode_editar: false, pode_apagar: true });
      expect((await urlDoArquivo(db, armazenamento, membro, id)).url).toContain('assinatura');
      const [meu] = await listarMeus(db, membro);
      expect(meu).toMatchObject({ id, sou_membro: false, compra_id: null, despesa_descricao: null, despesa_data: null });
      expect(meu.casa_nome).toMatch(/^Casa /);
      const [linha] = await prepararExportacaoDosMeus(db, membro);
      expect(linha).toMatchObject({ id, despesa_id: null, despesa_data: null, categoria: null, responsavel: null, despesa_valor: null });
      await expect(vincular(db, membro, id, null)).rejects.toMatchObject({ status: 403 });
      await expect(sugerirDespesas(db, membro, id)).rejects.toMatchObject({ status: 403 });
      await expect(atualizarSugestao(db, membro, id, { valor: 1 })).rejects.toMatchObject({ status: 403 });
      await expect(desativar(db, membro, id)).rejects.toMatchObject({ status: 403 });
      // continua visível para a casa até quem enviou decidir
      expect((await obter(db, admin, id)).compra_id).toBe(compraId);
      await definirVisibilidade(db, membro, id, 'privado');
      await expect(definirVisibilidade(db, membro, id, 'casa')).rejects.toMatchObject({ status: 403 });
      await expect(obter(db, admin, id)).rejects.toMatchObject({ status: 404 });
      await descartar(db, armazenamento, membro, id);
      expect(await listarMeus(db, membro)).toEqual([]);
    });

    it('quem não enviou continua sem acesso de fora', async () => {
      const id = (await enviar(db, armazenamento, membro, envio())).comprovante.id;
      await expect(obter(db, fora, id)).rejects.toMatchObject({ status: 404 });
      expect(await listarMeus(db, fora)).toEqual([]);
      await expect(prepararExportacaoDosMeus(db, fora)).rejects.toMatchObject({ status: 404 });
    });

    it('na casa onde ainda está, a lista própria diz qual é a despesa', async () => {
      await enviar(db, armazenamento, membro, envio({ compraId }));
      expect((await listarMeus(db, membro))[0]).toMatchObject({ sou_membro: true, compra_id: compraId, despesa_data: '2026-11-10' });
    });
  });

  describe('descarte e retenção (LGPD)', () => {
    it('arquivar tira da lista e guarda tudo; desarquivar devolve; o apagado para sempre não volta nem aparece nos arquivados', async () => {
      const id = (await enviar(db, armazenamento, membro, envio({ sugestao: { valor: 12, estabelecimento: 'Padaria' } }))).comprovante.id;
      await desativar(db, membro, id);
      expect((await listar(db, membro, { casaId, caixa: true })).map((c) => c.id)).not.toContain(id);
      const arquivados = await listar(db, membro, { casaId, incluirInativos: true });
      expect(arquivados.find((c) => c.id === id)).toMatchObject({ ativo: false, estabelecimento: 'Padaria' });
      const volta = await desarquivar(db, membro, id);
      expect(volta).toMatchObject({ ativo: true, estabelecimento: 'Padaria' });
      expect((await listar(db, membro, { casaId, caixa: true })).map((c) => c.id)).toContain(id);
      expect((await db.query('SELECT desativado_em FROM comprovantes WHERE id = $1', [id])).rows[0].desativado_em).toBeNull();
      // desarquivar o que já está na lista não faz nada
      expect((await desarquivar(db, membro, id)).ativo).toBe(true);
      // apagado para sempre: some dos arquivados e não volta
      await descartar(db, armazenamento, membro, id);
      expect((await listar(db, membro, { casaId, incluirInativos: true })).map((c) => c.id)).not.toContain(id);
      await expect(desarquivar(db, membro, id)).rejects.toMatchObject({ status: 410 });
    });

    it('quem não enviou não desarquiva o que não é seu (nem o privado aparece)', async () => {
      const id = (await enviar(db, armazenamento, membro, envio({ visibilidade: 'privado' }))).comprovante.id;
      await desativar(db, membro, id);
      await expect(desarquivar(db, admin, id)).rejects.toMatchObject({ status: 404 });
    });

    it('descartar apaga o arquivo e os dados lidos, tira da lista e a despesa continua', async () => {
      const id = (await enviar(db, armazenamento, membro, envio({ compraId, sugestao: { valor: 80, estabelecimento: 'Clínica', documento_emitente: '12345678000190', observacao: 'exame' } }))).comprovante.id;
      const chave = (await db.query('SELECT chave_arquivo FROM comprovantes WHERE id = $1', [id])).rows[0].chave_arquivo;
      expect(guardados.has(chave)).toBe(true);
      await descartar(db, armazenamento, membro, id);
      expect(guardados.has(chave)).toBe(false);
      const linha = (await db.query('SELECT * FROM comprovantes WHERE id = $1', [id])).rows[0];
      expect(linha).toMatchObject({ ativo: false, descartado_motivo: 'usuario', valor: null, estabelecimento: null, documento_emitente: null, observacao: null, nome_original: null, compra_id: compraId });
      expect(linha.descartado_em).not.toBeNull();
      expect(await listar(db, membro, { casaId, compraId })).toEqual([]);
      expect((await db.query('SELECT 1 FROM compras WHERE id = $1', [compraId])).rows).toHaveLength(1);
      await expect(urlDoArquivo(db, armazenamento, membro, id)).rejects.toMatchObject({ status: 410 });
    });

    it('apagar para sempre é só de quem enviou; o admin arquiva; o privado de outro nem aparece', async () => {
      const doMembro = (await enviar(db, armazenamento, membro, envio())).comprovante.id; // compartilhado
      await expect(descartar(db, armazenamento, fora, doMembro)).rejects.toMatchObject({ status: 404 });
      await expect(descartar(db, armazenamento, admin, doMembro)).rejects.toMatchObject({ status: 403 });
      expect(await obter(db, admin, doMembro)).toMatchObject({ pode_editar: true, pode_apagar: false });
      await desativar(db, admin, doMembro);
      await descartar(db, armazenamento, membro, doMembro);
      const privado = (await enviar(db, armazenamento, membro, envio({ bytes: PDF, visibilidade: 'privado' }))).comprovante.id;
      await expect(descartar(db, armazenamento, admin, privado)).rejects.toMatchObject({ status: 404 });
    });

    it('se apagar do armazenamento falha, o banco volta atrás (na transação do chamador)', async () => {
      const id = (await enviar(db, armazenamento, membro, envio())).comprovante.id;
      falhaAoApagar = true;
      await db.query('SAVEPOINT antes');
      await expect(descartar(db, armazenamento, membro, id)).rejects.toThrow('S3 fora do ar ao apagar');
      await db.query('ROLLBACK TO SAVEPOINT antes');
      expect((await db.query('SELECT descartado_em FROM comprovantes WHERE id = $1', [id])).rows[0].descartado_em).toBeNull();
    });

    it('retenção: ano da despesa + anos da casa já fechou (2026 com 5 anos vale até 31/12/2031)', async () => {
      const id = (await enviar(db, armazenamento, membro, envio({ sugestao: { data_documento: '2026-03-10' } }))).comprovante.id;
      const ids = async (hoje: string) => (await vencidosPelaRetencao(db, new Date(`${hoje}T12:00:00-03:00`))).map((v) => v.id);
      expect(await ids('2031-12-31')).not.toContain(id); // ainda vale
      expect(await ids('2032-01-01')).toContain(id); // venceu
      const v = (await vencidosPelaRetencao(db, new Date('2032-06-01T12:00:00-03:00'))).find((x) => x.id === id)!;
      expect(v).toMatchObject({ casa_id: casaId, ano_da_despesa: 2026, retencao_anos: 5 });
    });

    it('o ano vale pela despesa; sem despesa, pela data da nota; sem data, pelo envio', async () => {
      const comDespesa = (await enviar(db, armazenamento, membro, envio({ compraId, bytes: Buffer.concat([JPEG, Buffer.from('a')]), sugestao: { data_documento: '2010-01-01' } }))).comprovante.id;
      const semDespesa = (await enviar(db, armazenamento, membro, envio({ bytes: Buffer.concat([JPEG, Buffer.from('b')]), sugestao: { data_documento: '2015-05-05' } }))).comprovante.id;
      const soEnvio = (await enviar(db, armazenamento, membro, envio({ bytes: Buffer.concat([JPEG, Buffer.from('c')]) }))).comprovante.id;
      await db.query(`UPDATE comprovantes SET created_at = '2014-06-15' WHERE id = $1`, [soEnvio]);
      const v = await vencidosPelaRetencao(db, new Date('2040-01-01T12:00:00-03:00'));
      const ano = (id: number) => v.find((x) => x.id === id)!.ano_da_despesa;
      expect(ano(comDespesa)).toBe(2026); // a despesa (10/11/2026) vale mais que a data da nota
      expect(ano(semDespesa)).toBe(2015);
      expect(ano(soEnvio)).toBe(2014);
    });

    it('a retenção é por casa: com 7 anos o prazo muda o que vence', async () => {
      const id = (await enviar(db, armazenamento, membro, envio({ sugestao: { data_documento: '2020-01-01' } }))).comprovante.id;
      const hoje = new Date('2026-12-01T12:00:00-03:00'); // 2020 + 5 = 2025 < 2026: venceu
      expect((await vencidosPelaRetencao(db, hoje)).map((x) => x.id)).toContain(id);
      await db.query('UPDATE casas SET retencao_comprovantes_anos = 7 WHERE id = $1', [casaId]);
      expect((await vencidosPelaRetencao(db, hoje)).map((x) => x.id)).not.toContain(id); // 2020 + 7 = 2027
    });

    it('aplicar apaga só os vencidos, inclusive os "excluídos"; sem aplicar só conta; rodar de novo não faz nada', async () => {
      const velho = (await enviar(db, armazenamento, membro, envio({ sugestao: { data_documento: '2019-01-01' } }))).comprovante.id;
      const velhoExcluido = (await enviar(db, armazenamento, membro, envio({ bytes: PDF, sugestao: { data_documento: '2019-02-02' } }))).comprovante.id;
      await desativar(db, membro, velhoExcluido);
      const novo = (await enviar(db, armazenamento, membro, envio({ bytes: Buffer.concat([JPEG, Buffer.from('n')]), sugestao: { data_documento: '2026-02-02' } }))).comprovante.id;
      const hoje = new Date('2026-12-01T12:00:00-03:00');
      const so = await aplicarRetencao(db, armazenamento, { hoje, aplicar: false });
      expect(so.apagados).toBe(0);
      const idsVencidos = so.vencidos.map((x) => x.id);
      expect(idsVencidos).toContain(velho);
      expect(idsVencidos).toContain(velhoExcluido);
      expect(idsVencidos).not.toContain(novo);
      const r = await aplicarRetencao(db, armazenamento, { hoje, aplicar: true });
      expect(r.apagados).toBeGreaterThanOrEqual(2);
      const linhas = (await db.query('SELECT id, descartado_motivo, valor FROM comprovantes WHERE id = ANY($1)', [[velho, velhoExcluido, novo]])).rows;
      expect(linhas.find((l) => l.id === velho)).toMatchObject({ descartado_motivo: 'retencao', valor: null });
      expect(linhas.find((l) => l.id === velhoExcluido)).toMatchObject({ descartado_motivo: 'retencao' });
      expect(linhas.find((l) => l.id === novo)).toMatchObject({ descartado_motivo: null });
      expect((await aplicarRetencao(db, armazenamento, { hoje, aplicar: true })).apagados).toBe(0);
    });
  });

});
