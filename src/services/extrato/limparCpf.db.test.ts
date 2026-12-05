// Máscara de CPF no que já estava no banco. Roda só com TESTE_DB_URL, em ROLLBACK.

import { Client } from 'pg';
import { limparCpfImportado } from './limparCpf';
import { atribuirChaves } from './normalizar';

const URL = process.env.TESTE_DB_URL;
const descrever = URL ? describe : describe.skip;

descrever('limpar CPF importado (banco real)', () => {
  const db = new Client({ connectionString: URL });
  beforeAll(() => db.connect());
  afterAll(() => db.end());
  beforeEach(() => db.query('BEGIN'));
  afterEach(() => db.query('ROLLBACK'));

  it('mascara e refaz a chave como a importação faria; rodar de novo não muda nada', async () => {
    const um = async (sql: string, params: unknown[]) => (await db.query(sql, params as any[])).rows[0];
    const pessoa = (await um('INSERT INTO pessoas (nome) VALUES ($1) RETURNING id', [`Cpf ${Date.now()}`])).id;
    const conta = (await um(`INSERT INTO cartoes_contas (nome, tipo, titular_id) VALUES ('Conta', 'debito', $1) RETURNING id`, [pessoa])).id;
    const lote = (await um(`INSERT INTO importacoes_extrato (cartao_conta_id, importado_por_id, formato) VALUES ($1, $2, 'itau_txt') RETURNING id`, [conta, pessoa])).id;
    const descricao = 'PIX TRANSF 1234567890927/11';
    const gravar = (chave: string, d: string) => um(
      `INSERT INTO movimentos_bancarios (cartao_conta_id, chave_natural, data_lancamento, valor, descricao, chave_memoria, primeira_importacao_id)
       VALUES ($1, $2, '2026-11-27', -1, $3, 'PIX TRANSF 12345678909', $4) RETURNING id`, [conta, chave, d, lote]);
    const id = (await gravar('2026-11-27|-100|PIX TRANSF 1234567890927|1', descricao)).id;

    expect((await limparCpfImportado(db)).movimentos).toBeGreaterThanOrEqual(1);
    const m = await um('SELECT chave_natural, descricao, chave_memoria FROM movimentos_bancarios WHERE id = $1', [id]);
    const [lida] = atribuirChaves([{ dataLancamento: '2026-11-27', dataOriginal: null, valorCentavos: -100, descricao, acao: null, contraparte: null, tipoBanco: null, fitid: null, linhaOriginal: '' }]);
    expect(m).toEqual({ chave_natural: lida.chaveNatural, descricao: lida.descricao, chave_memoria: 'PIX TRANSF XXXXXXXXXXX' });
    expect((await limparCpfImportado(db)).movimentos).toBe(0);
  });
});
