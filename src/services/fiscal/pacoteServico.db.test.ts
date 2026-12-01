// Pacote fiscal (P3, C4c) contra um Postgres de verdade (o DEV local), com um
// armazenamento falso. Roda só com TESTE_DB_URL, sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest fiscal/pacoteServico.db

import { Client } from 'pg';
import { PassThrough } from 'stream';
import { sha256 } from '../comprovantes/arquivo';
import type { Armazenamento } from '../comprovantes/armazenamento';
import { lerZip } from '../../testes/lerZip';
import { decidir } from './servico';
import { escreverPacoteFiscal, prepararPacoteFiscal } from './pacoteServico';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

descrever('pacote fiscal (banco real)', () => {
  const db = new Client({ connectionString: URL });
  let admin: number;
  let membro: number;
  let filha: number;
  let fora: number;
  let casaId: number;
  let categoriaSaude: number;
  let categoriaEducacao: number;
  const guardados = new Map<string, Buffer>();

  const armazenamento: Armazenamento = {
    async gravar() {},
    async apagar() {},
    async urlParaVer() {
      return '';
    },
    async ler(chave) {
      const bytes = guardados.get(chave);
      if (!bytes) throw new Error('NoSuchKey');
      return bytes;
    },
  };

  beforeAll(() => db.connect());
  afterAll(() => db.end());

  beforeEach(async () => {
    await db.query('BEGIN');
    guardados.clear();
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const pessoa = async (nome: string) => (await db.query('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`${nome} ${sufixo}`])).rows[0].id;
    admin = await pessoa('Admin');
    membro = await pessoa('Membro');
    filha = await pessoa('Filha');
    fora = await pessoa('Fora');
    casaId = (await db.query('INSERT INTO casas (nome) VALUES ($1) RETURNING id', [`Casa ${sufixo}`])).rows[0].id;
    await db.query(`INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($1, $3, 'membro'), ($1, $4, 'membro')`, [casaId, admin, membro, filha]);
    const categoria = async (nome: string, codigo: string) => {
      const id = (await db.query('INSERT INTO categorias (nome) VALUES ($1) RETURNING id', [`${nome} ${sufixo}`])).rows[0].id;
      await db.query(`INSERT INTO categorias_naturezas_fiscais SELECT $1, id FROM naturezas_fiscais WHERE pais = 'BR' AND codigo = $2`, [id, codigo]);
      return id;
    };
    categoriaSaude = await categoria('Saúde teste', 'saude');
    categoriaEducacao = await categoria('Educação teste', 'educacao');
  });

  afterEach(() => db.query('ROLLBACK'));

  const despesa = async (categoriaId: number, data: string, valor: number, descricao: string) => {
    const id = (
      await db.query(
        `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, descricao)
         VALUES ($1, $2, $2, $3, $4, 'JUN-27', 1, $5) RETURNING id`,
        [casaId, admin, categoriaId, data, descricao]
      )
    ).rows[0].id;
    await db.query('INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, $2, $3)', [id, valor, data]);
    return id;
  };

  /** Comprovante guardado de verdade no armazenamento falso (para o SHA-256 bater). */
  const comprovante = async (compraId: number, conteudo: string, o: { emitente?: string | null; estabelecimento?: string } = {}) => {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(conteudo)]);
    const chave = `casas/${casaId}/${conteudo}-${Math.random()}.jpg`;
    guardados.set(chave, bytes);
    const id = (
      await db.query(
        `INSERT INTO comprovantes (casa_id, enviado_por_id, compra_id, chave_arquivo, nome_original, tipo_conteudo, tamanho_bytes, sha256, estabelecimento, documento_emitente, valor, moeda, visibilidade)
         VALUES ($1, $2, $3, $4, 'nota cpf 123.456.789-00.jpg', 'image/jpeg', $5, $6, $7, $8, 350, 'BRL', 'casa') RETURNING id`,
        [casaId, admin, compraId, chave, bytes.length, sha256(bytes), o.estabelecimento ?? 'Clínica Sol', o.emitente === undefined ? '12345678000190' : o.emitente]
      )
    ).rows[0].id;
    return { id, chave, bytes };
  };

  const periodo = { casaId: 0, de: '2027-01-01', ate: '2027-12-31' };
  const preparar = (f: Partial<Parameters<typeof prepararPacoteFiscal>[2]> = {}) => prepararPacoteFiscal(db, membro, { ...periodo, casaId, ...f });
  const gerar = async (f: Partial<Parameters<typeof prepararPacoteFiscal>[2]> = {}) => {
    const saida = new PassThrough();
    const pedacos: Buffer[] = [];
    saida.on('data', (p) => pedacos.push(p));
    await escreverPacoteFiscal(await preparar(f), armazenamento, saida, '2028-03-10');
    return lerZip(Buffer.concat(pedacos));
  };

  describe('quais despesas entram', () => {
    it('só as marcadas como dedutíveis, no período (pela data da despesa)', async () => {
      const a = await despesa(categoriaSaude, '2027-03-10', 350, 'Consulta');
      const b = await despesa(categoriaSaude, '2027-04-10', 40, 'Farmácia');
      const c = await despesa(categoriaEducacao, '2027-05-10', 900, 'Mensalidade');
      const d = await despesa(categoriaSaude, '2026-12-31', 100, 'Outro ano');
      await decidir(db, admin, a, { fiscal_status: 'dedutivel', beneficiario_id: filha });
      await decidir(db, admin, b, { fiscal_status: 'nao_dedutivel' }); // não entra
      await decidir(db, admin, c, { fiscal_status: 'dedutivel', beneficiario_id: filha });
      await decidir(db, admin, d, { fiscal_status: 'dedutivel' }); // fora do período
      await despesa(categoriaSaude, '2027-06-01', 10, 'Sem decisão'); // não entra
      const pacote = await preparar();
      expect(pacote.pais).toBe('BR');
      // ordem: beneficiário, depois natureza (Educação antes de Saúde)
      expect(pacote.linhas.map((l) => l.despesa_id)).toEqual([c, a]);
      expect(pacote.linhas[1]).toMatchObject({ natureza_codigo: 'saude', beneficiario_id: filha, comprovante: null });
    });

    it('filtra por beneficiário; sem nada dedutível dá 404; só membro; datas válidas', async () => {
      const a = await despesa(categoriaSaude, '2027-03-10', 350, 'Consulta');
      const b = await despesa(categoriaSaude, '2027-03-11', 80, 'Exame');
      await decidir(db, admin, a, { fiscal_status: 'dedutivel', beneficiario_id: filha });
      await decidir(db, admin, b, { fiscal_status: 'dedutivel', beneficiario_id: admin });
      expect((await preparar({ beneficiarioId: filha })).linhas.map((l) => l.despesa_id)).toEqual([a]);
      await expect(preparar({ beneficiarioId: membro })).rejects.toMatchObject({ status: 404 });
      await expect(preparar({ de: '2020-01-01', ate: '2020-12-31' })).rejects.toMatchObject({ status: 404, message: /Nenhuma despesa dedutível/ });
      await expect(prepararPacoteFiscal(db, fora, { ...periodo, casaId })).rejects.toMatchObject({ status: 403 });
      await expect(preparar({ de: '1/1/2027' })).rejects.toMatchObject({ status: 400 });
      await expect(preparar({ de: '2027-12-31', ate: '2027-01-01' })).rejects.toMatchObject({ status: 400 });
    });

    it('comprovante desativado não entra; despesa sem comprovante continua no pacote', async () => {
      const a = await despesa(categoriaSaude, '2027-03-10', 350, 'Consulta');
      await decidir(db, admin, a, { fiscal_status: 'dedutivel', beneficiario_id: filha });
      const { id } = await comprovante(a, 'nota-a');
      await db.query('UPDATE comprovantes SET ativo = false, desativado_em = now() WHERE id = $1', [id]);
      expect((await preparar()).linhas).toEqual([expect.objectContaining({ despesa_id: a, comprovante: null })]);
    });
  });

  describe('o ZIP', () => {
    it('comprovantes em pastas por beneficiário e natureza, e os quatro arquivos de apoio', async () => {
      const a = await despesa(categoriaSaude, '2027-03-10', 350, 'Consulta');
      const c = await despesa(categoriaEducacao, '2027-05-10', 900, 'Mensalidade');
      const semNota = await despesa(categoriaSaude, '2027-06-10', 120, 'Exame');
      await decidir(db, admin, a, { fiscal_status: 'dedutivel', beneficiario_id: filha });
      await decidir(db, admin, c, { fiscal_status: 'dedutivel', beneficiario_id: filha });
      await decidir(db, admin, semNota, { fiscal_status: 'dedutivel' }); // sem beneficiário e sem comprovante
      const nota = await comprovante(a, 'nota-a');
      const notaEscola = await comprovante(c, 'nota-c', { estabelecimento: 'Escola Lua', emitente: null });

      const zip = await gerar();
      const filhaPasta = (await db.query('SELECT nome FROM pessoas WHERE id = $1', [filha])).rows[0].nome
        .normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
      const caminhoA = `${filhaPasta}/saude/2027-03-10_clinica-sol_${nota.id}.jpg`;
      const caminhoC = `${filhaPasta}/educacao/2027-05-10_escola-lua_${notaEscola.id}.jpg`;

      expect(Object.keys(zip).sort()).toEqual([caminhoC, caminhoA, 'LEIA-ME.txt', 'indice.csv', 'prestadores.csv', 'resumo.csv'].sort());
      expect(zip[caminhoA].equals(nota.bytes)).toBe(true);
      expect(Object.keys(zip).join()).not.toMatch(/123\.456/); // o CPF do nome original não vaza
    });

    it('resumo, prestadores e índice dizem o que falta; o índice liga o arquivo à despesa', async () => {
      const a = await despesa(categoriaSaude, '2027-03-10', 350, 'Consulta');
      const semNota = await despesa(categoriaSaude, '2027-06-10', 120, 'Exame');
      await decidir(db, admin, a, { fiscal_status: 'dedutivel', beneficiario_id: filha });
      await decidir(db, admin, semNota, { fiscal_status: 'dedutivel' });
      await comprovante(a, 'nota-a');
      const zip = await gerar();

      const resumo = zip['resumo.csv'].toString('utf8').slice(1).split('\r\n');
      expect(resumo[0]).toBe('Beneficiário;Natureza;Despesas;Total (R$);Sem comprovante;Sem CPF/CNPJ do prestador');
      expect(resumo[1]).toMatch(/^Filha .*;Saúde;1;350,00;0;0$/);
      expect(resumo[2]).toBe('Sem beneficiário;Saúde;1;120,00;1;0');
      expect(resumo[3]).toBe('TOTAL;;2;470,00;1;0');

      expect(zip['prestadores.csv'].toString('utf8')).toContain(';12345678000190;Clínica Sol;1;350,00');
      expect(zip['prestadores.csv'].toString('utf8')).toContain('(sem comprovante)');

      const indice = zip['indice.csv'].toString('utf8').slice(1).split('\r\n');
      const completa = indice.find((l) => l.includes('Consulta'))!;
      const incompleta = indice.find((l) => l.includes('Exame'))!;
      expect(completa).toContain(';ok;');
      expect(completa.endsWith(';')).toBe(true); // sem pendências
      expect(incompleta.endsWith(';sem beneficiário, sem comprovante')).toBe(true);

      const leia = zip['LEIA-ME.txt'].toString('utf8');
      expect(leia).toContain('Período: 01/01/2027 a 31/12/2027 (pela data da despesa)');
      expect(leia).toContain('dedutíveis: 2 (1 com pendência)');
      expect(leia).toContain('não calcula limites de dedução');
    });

    it('o índice acusa arquivo alterado e arquivo ausente, e o ausente não entra no ZIP', async () => {
      const a = await despesa(categoriaSaude, '2027-03-10', 350, 'Consulta');
      const b = await despesa(categoriaEducacao, '2027-05-10', 900, 'Mensalidade');
      await decidir(db, admin, a, { fiscal_status: 'dedutivel', beneficiario_id: filha });
      await decidir(db, admin, b, { fiscal_status: 'dedutivel', beneficiario_id: filha });
      const notaA = await comprovante(a, 'nota-a');
      const notaB = await comprovante(b, 'nota-b');
      guardados.set(notaA.chave, Buffer.from('TROCADO'));
      guardados.delete(notaB.chave);
      const zip = await gerar();
      const indice = zip['indice.csv'].toString('utf8').split('\r\n');
      expect(indice.find((l) => l.includes('Consulta'))).toContain('ARQUIVO ALTERADO');
      expect(indice.find((l) => l.includes('Mensalidade'))).toContain('ARQUIVO AUSENTE');
      expect(Object.keys(zip).some((n) => n.endsWith(`_${notaB.id}.jpg`))).toBe(false);
    });
  });
});
