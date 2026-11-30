// Despesas dedutíveis (P3, C4) contra um Postgres de verdade (o DEV local).
// Roda só com TESTE_DB_URL, sempre em ROLLBACK:
//
//   TESTE_DB_URL=<DATABASE_URL do .env.dev> npx jest fiscal/servico.db

import { Client } from 'pg';
import { decidir, definirPais, ehPais, listarNaturezas, revisao } from './servico';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

describe('ehPais', () => {
  it('só os países suportados', () => {
    expect(ehPais('BR')).toBe(true);
    expect(ehPais('JP')).toBe(true);
    expect(ehPais('br')).toBe(false);
    expect(ehPais('XX')).toBe(false);
    expect(ehPais(null)).toBe(false);
  });
});

descrever('dedutíveis (banco real)', () => {
  const db = new Client({ connectionString: URL });
  let admin: number;
  let membro: number;
  let filha: number;
  let fora: number;
  let casaId: number;
  let categoriaSaude: number;
  let categoriaEducacao: number;
  let categoriaLazer: number;
  let naturezaSaude: number;
  let naturezaEducacao: number;

  beforeAll(() => db.connect());
  afterAll(() => db.end());

  beforeEach(async () => {
    await db.query('BEGIN');
    const sufixo = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const pessoa = async (nome: string) => (await db.query('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`${nome} ${sufixo}`])).rows[0].id;
    admin = await pessoa('Admin');
    membro = await pessoa('Membro');
    filha = await pessoa('Filha sem login');
    fora = await pessoa('Fora');
    casaId = (await db.query('INSERT INTO casas (nome) VALUES ($1) RETURNING id', [`Casa ${sufixo}`])).rows[0].id;
    await db.query(
      `INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin'), ($1, $3, 'membro'), ($1, $4, 'membro')`,
      [casaId, admin, membro, filha]
    );
    const categoria = async (nome: string) => (await db.query('INSERT INTO categorias (nome) VALUES ($1) RETURNING id', [`${nome} ${sufixo}`])).rows[0].id;
    categoriaSaude = await categoria('Saúde teste');
    categoriaEducacao = await categoria('Educação teste');
    categoriaLazer = await categoria('Lazer teste');
    naturezaSaude = (await db.query(`SELECT id FROM naturezas_fiscais WHERE pais = 'BR' AND codigo = 'saude'`)).rows[0].id;
    naturezaEducacao = (await db.query(`SELECT id FROM naturezas_fiscais WHERE pais = 'BR' AND codigo = 'educacao'`)).rows[0].id;
    await db.query('INSERT INTO categorias_naturezas_fiscais VALUES ($1, $2), ($3, $4)', [categoriaSaude, naturezaSaude, categoriaEducacao, naturezaEducacao]);
  });

  afterEach(() => db.query('ROLLBACK'));

  const despesa = async (categoriaId: number, data: string, valor: number, extra: { pessoa?: number; descricao?: string } = {}) => {
    const id = (
      await db.query(
        `INSERT INTO compras (casa_id, pessoa_id, lancado_por_id, categoria_id, data, competencia, total_parcelas, descricao)
         VALUES ($1, $2, $2, $3, $4, 'NOV-26', 1, $5) RETURNING id`,
        [casaId, extra.pessoa ?? admin, categoriaId, data, extra.descricao ?? 'Despesa']
      )
    ).rows[0].id;
    await db.query('INSERT INTO parcelas (compra_id, numero_parcela, valor, data_propria) VALUES ($1, 1, $2, $3)', [id, valor, data]);
    return id;
  };

  describe('catálogo por país', () => {
    it('casa do Brasil: saúde e educação, cada uma com as categorias que a sugerem', async () => {
      const r = await listarNaturezas(db, membro, casaId);
      expect(r.pais).toBe('BR');
      expect(r.naturezas.map((n) => n.codigo)).toEqual(['educacao', 'saude']);
      expect(r.naturezas.find((n) => n.codigo === 'saude')!.categoria_ids).toContain(categoriaSaude);
    });

    it('casa de país sem catálogo: lista vazia (o app esconde a marcação)', async () => {
      await definirPais(db, admin, casaId, 'JP');
      expect(await listarNaturezas(db, membro, casaId)).toEqual({ pais: 'JP', naturezas: [] });
    });

    it('a mesma categoria pode sugerir naturezas diferentes em países diferentes', async () => {
      const us = (await db.query(`INSERT INTO naturezas_fiscais (pais, codigo, nome) VALUES ('US', 'medical', 'Medical') RETURNING id`)).rows[0].id;
      await db.query('INSERT INTO categorias_naturezas_fiscais VALUES ($1, $2)', [categoriaSaude, us]);
      await definirPais(db, admin, casaId, 'US');
      const r = await listarNaturezas(db, membro, casaId);
      expect(r.naturezas.map((n) => n.codigo)).toEqual(['medical']); // nada do Brasil vaza
      expect(r.naturezas[0].categoria_ids).toEqual([categoriaSaude]);
    });

    it('só membro da casa', async () => {
      await expect(listarNaturezas(db, fora, casaId)).rejects.toMatchObject({ status: 403 });
    });
  });

  describe('país da casa', () => {
    it('só admin muda; país inválido é recusado', async () => {
      await expect(definirPais(db, membro, casaId, 'US')).rejects.toMatchObject({ status: 403 });
      await expect(definirPais(db, admin, casaId, 'XX')).rejects.toMatchObject({ status: 400 });
      expect(await definirPais(db, admin, casaId, 'US')).toEqual({ id: casaId, pais: 'US' });
    });

    it('trocar de país desfaz as marcações feitas com as naturezas do país antigo', async () => {
      const d = await despesa(categoriaSaude, '2026-05-10', 200);
      await decidir(db, admin, d, { fiscal_status: 'dedutivel' });
      await definirPais(db, admin, casaId, 'US');
      const r = (await db.query('SELECT fiscal_status, natureza_fiscal_id, beneficiario_id FROM compras WHERE id = $1', [d])).rows[0];
      expect(r).toEqual({ fiscal_status: null, natureza_fiscal_id: null, beneficiario_id: null });
    });
  });

  describe('decisão na despesa', () => {
    it('dedutível sem natureza: vale a que a categoria sugere; com beneficiário (pessoa sem login)', async () => {
      const d = await despesa(categoriaSaude, '2026-05-10', 200);
      const r = await decidir(db, admin, d, { fiscal_status: 'dedutivel', beneficiario_id: filha });
      expect(r).toEqual({ id: d, fiscal_status: 'dedutivel', natureza_fiscal_id: naturezaSaude, beneficiario_id: filha });
    });

    it('natureza escolhida vale mesmo fora da sugestão; a de outro país não', async () => {
      const d = await despesa(categoriaLazer, '2026-05-10', 50);
      await expect(decidir(db, admin, d, { fiscal_status: 'dedutivel' })).rejects.toMatchObject({ status: 400, message: /Escolha a natureza/ });
      expect((await decidir(db, admin, d, { fiscal_status: 'dedutivel', natureza_fiscal_id: naturezaEducacao })).natureza_fiscal_id).toBe(naturezaEducacao);
      const us = (await db.query(`INSERT INTO naturezas_fiscais (pais, codigo, nome) VALUES ('US', 'medical', 'Medical') RETURNING id`)).rows[0].id;
      await expect(decidir(db, admin, d, { fiscal_status: 'dedutivel', natureza_fiscal_id: us })).rejects.toMatchObject({ status: 400, message: /país da casa/ });
    });

    it('beneficiário precisa ser da casa', async () => {
      const d = await despesa(categoriaSaude, '2026-05-10', 200);
      await expect(decidir(db, admin, d, { fiscal_status: 'dedutivel', beneficiario_id: fora })).rejects.toMatchObject({ status: 400 });
    });

    it('não dedutível e "sem revisão" limpam natureza e beneficiário', async () => {
      const d = await despesa(categoriaSaude, '2026-05-10', 200);
      await decidir(db, admin, d, { fiscal_status: 'dedutivel', beneficiario_id: filha });
      expect(await decidir(db, admin, d, { fiscal_status: 'nao_dedutivel' })).toEqual({ id: d, fiscal_status: 'nao_dedutivel', natureza_fiscal_id: null, beneficiario_id: null });
      expect((await decidir(db, admin, d, { fiscal_status: null })).fiscal_status).toBeNull();
      await expect(decidir(db, admin, d, { fiscal_status: 'talvez' as any })).rejects.toMatchObject({ status: 400 });
    });

    it('qualquer membro decide; quem não é da casa não vê nem a despesa', async () => {
      const d = await despesa(categoriaSaude, '2026-05-10', 200);
      expect((await decidir(db, membro, d, { fiscal_status: 'dedutivel' })).fiscal_status).toBe('dedutivel');
      await expect(decidir(db, fora, d, { fiscal_status: 'dedutivel' })).rejects.toMatchObject({ status: 404 });
    });

    it('decidir não mexe no valor nem nas parcelas da despesa', async () => {
      const d = await despesa(categoriaSaude, '2026-05-10', 200);
      const antes = (await db.query('SELECT id, valor FROM parcelas WHERE compra_id = $1', [d])).rows;
      await decidir(db, admin, d, { fiscal_status: 'dedutivel' });
      expect((await db.query('SELECT id, valor FROM parcelas WHERE compra_id = $1', [d])).rows).toEqual(antes);
    });

    it('o banco não deixa gravar natureza sem dedutível (CHECK)', async () => {
      const d = await despesa(categoriaSaude, '2026-05-10', 200);
      await expect(db.query(`UPDATE compras SET natureza_fiscal_id = $2 WHERE id = $1`, [d, naturezaSaude])).rejects.toThrow(/compras_fiscal_coerente/);
    });
  });

  describe('revisão do ano', () => {
    it('lista só o que a categoria sugere (ou já foi decidido) no ano; pendentes por padrão', async () => {
      const saude = await despesa(categoriaSaude, '2026-03-10', 300, { descricao: 'Consulta' });
      const educ = await despesa(categoriaEducacao, '2026-08-05', 900, { descricao: 'Mensalidade' });
      await despesa(categoriaLazer, '2026-04-01', 80, { descricao: 'Cinema' }); // categoria sem sugestão: fora
      await despesa(categoriaSaude, '2025-12-30', 100); // outro ano
      const r = await revisao(db, admin, { casaId, ano: 2026 });
      expect(r.pais).toBe('BR');
      expect(r.itens.map((i) => i.id)).toEqual([saude, educ]);
      expect(r.itens[0]).toMatchObject({ descricao: 'Consulta', valor: expect.anything(), natureza_sugerida_id: naturezaSaude, fiscal_status: null, comprovantes: 0 });
      expect(r.resumo).toEqual({ pendentes: 2, dedutiveis: 0, nao_dedutiveis: 0 });
    });

    it('depois de decidir sai das pendentes e entra na situação certa; o resumo acompanha', async () => {
      const a = await despesa(categoriaSaude, '2026-03-10', 300);
      const b = await despesa(categoriaSaude, '2026-03-11', 40);
      const c = await despesa(categoriaEducacao, '2026-08-05', 900);
      await decidir(db, admin, a, { fiscal_status: 'dedutivel', beneficiario_id: filha });
      await decidir(db, admin, b, { fiscal_status: 'nao_dedutivel' });
      expect((await revisao(db, admin, { casaId, ano: 2026 })).itens.map((i) => i.id)).toEqual([c]);
      const todas = await revisao(db, admin, { casaId, ano: 2026, situacao: 'todas' });
      expect(todas.itens.map((i) => i.id)).toEqual([a, b, c]);
      expect(todas.resumo).toEqual({ pendentes: 1, dedutiveis: 1, nao_dedutiveis: 1 });
      const dedutiveis = await revisao(db, admin, { casaId, ano: 2026, situacao: 'dedutiveis' });
      expect(dedutiveis.itens).toHaveLength(1);
      expect(dedutiveis.itens[0]).toMatchObject({ id: a, beneficiario_id: filha, natureza_fiscal_id: naturezaSaude });
    });

    it('despesa decidida como dedutível aparece mesmo se a categoria não sugere; filtro por beneficiário', async () => {
      const d = await despesa(categoriaLazer, '2026-04-01', 80);
      await decidir(db, admin, d, { fiscal_status: 'dedutivel', natureza_fiscal_id: naturezaSaude, beneficiario_id: membro });
      expect((await revisao(db, admin, { casaId, ano: 2026, situacao: 'todas' })).itens.map((i) => i.id)).toEqual([d]);
      expect((await revisao(db, admin, { casaId, ano: 2026, situacao: 'todas', beneficiarioId: filha })).itens).toEqual([]);
      expect((await revisao(db, admin, { casaId, ano: 2026, situacao: 'todas', beneficiarioId: membro })).itens).toHaveLength(1);
    });

    it('conta os comprovantes ativos e os que trazem o CPF/CNPJ do prestador', async () => {
      const d = await despesa(categoriaSaude, '2026-03-10', 300);
      const nota = (doc: string | null, ativo = true) =>
        db.query(
          `INSERT INTO comprovantes (casa_id, enviado_por_id, compra_id, chave_arquivo, tipo_conteudo, tamanho_bytes, sha256, documento_emitente, ativo, desativado_em)
           VALUES ($1, $2, $3, $4, 'image/jpeg', 10, $5, $6, $7, CASE WHEN $7 THEN NULL ELSE now() END)`,
          [casaId, admin, d, `casas/${casaId}/${Math.random()}.jpg`, 'a'.repeat(64), doc, ativo]
        );
      await nota('12345678000190');
      await nota(null);
      await nota('98765432000110', false); // desativado: não conta
      const [item] = (await revisao(db, admin, { casaId, ano: 2026 })).itens;
      expect(item).toMatchObject({ comprovantes: 2, comprovantes_com_emitente: 1 });
    });

    it('casa de país sem catálogo não tem o que revisar; só membro; ano válido', async () => {
      await despesa(categoriaSaude, '2026-03-10', 300);
      await definirPais(db, admin, casaId, 'JP');
      expect((await revisao(db, admin, { casaId, ano: 2026, situacao: 'todas' })).itens).toEqual([]);
      await expect(revisao(db, fora, { casaId, ano: 2026 })).rejects.toMatchObject({ status: 403 });
      await expect(revisao(db, admin, { casaId, ano: 26 })).rejects.toMatchObject({ status: 400 });
    });
  });
});
