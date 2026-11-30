// Comprovantes (P3, C1) contra um Postgres de verdade (o DEV local), com um
// armazenamento falso. Roda só com TESTE_DB_URL, sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest comprovantes/servico.db

import { Client } from 'pg';
import type { Armazenamento } from './armazenamento';
import { atualizarSugestao, desativar, enviar, ErroComprovante, lerSugestao, listar, obter, sugerirDespesas, urlDoArquivo, vincular } from './servico';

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
  // o cliente cru devolve numeric como texto (na API, o módulo db converte para número)
  const numeros = <T extends { valor?: unknown }>(c: T) => ({ ...c, valor: c.valor == null ? null : Number(c.valor) });

  const armazenamento: Armazenamento = {
    async gravar(chave, bytes, tipo, hash) {
      if (falha) throw new Error('S3 fora do ar');
      gravados.push({ chave, tipo, hash, tamanho: bytes.length });
    },
    async urlParaVer(chave, nome) {
      return `https://s3.exemplo/${chave}?nome=${encodeURIComponent(nome)}&assinatura=x`;
    },
  };

  beforeAll(() => db.connect());
  afterAll(() => db.end());

  beforeEach(async () => {
    await db.query('BEGIN');
    gravados = [];
    falha = false;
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

  const envio = (extra: Partial<Parameters<typeof enviar>[3]> = {}) => ({ casaId, bytes: JPEG, nomeArquivo: 'nota 123.456.789-00.jpg', sugestao: {}, ...extra });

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

  it('outro membro não desativa o que não é dele; admin sim', async () => {
    const doAdmin = (await enviar(db, armazenamento, admin, envio())).comprovante.id;
    await expect(desativar(db, membro, doAdmin)).rejects.toBeInstanceOf(ErroComprovante);
    const doMembro = (await enviar(db, armazenamento, membro, envio({ bytes: PDF }))).comprovante.id;
    await desativar(db, admin, doMembro);
    expect((await obter(db, admin, doMembro)).ativo).toBe(false);
  });
});
