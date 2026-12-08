
// Casa Pessoal (o "espaço pessoal" na interface): uma Casa só da pessoa, sem
// rateio, criada para quem tem login. Especificação: se-controle-workspace,
// docs/planos/casa-pessoal-nucleo.md. A migration 1785200000000 cria as de
// quem já tinha login; esta função cria as demais, nos pontos em que a pessoa
// passa a ter login (aceite de convite, /auth/vincular) e em /auth/me, como
// rede de segurança. Idempotente.

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export const NOME_CASA_PESSOAL = 'Pessoal';
export const ERRO_CASA_PESSOAL = 'Esta ação não se aplica ao espaço pessoal';

export async function garantirCasaPessoal(db: Db, pessoaId: number): Promise<number> {
  // O espaço base nasce no país e na moeda de residência (Brasil e reais, sem
  // resposta); o mapa país → moeda é o de moedaDoPais.ts. ON CONFLICT sem alvo
  // funciona com qualquer índice único da pessoa; o NOT EXISTS garante um base só
  // mesmo com o índice por pessoa e moeda (espaço por moeda), em que o conflito
  // sozinho deixaria criar um segundo espaço quando o país muda a moeda.
  const { rows: criada } = await db.query(
    `INSERT INTO casas (nome, pessoal, dono_pessoa_id, usa_custeio, pais, moeda)
     SELECT $1::varchar, true, p.id, false, COALESCE(p.pais_residencia, 'BR'),
            CASE p.pais_residencia WHEN 'US' THEN 'USD' WHEN 'JP' THEN 'JPY' ELSE 'BRL' END
       FROM pessoas p
      WHERE p.id = $2
        AND NOT EXISTS (SELECT 1 FROM casas b WHERE b.pessoal AND b.dono_pessoa_id = p.id AND b.nome = $1)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [NOME_CASA_PESSOAL, pessoaId]
  );
  if (criada.length > 0) {
    await db.query(
      `INSERT INTO casa_pessoas (casa_id, pessoa_id, papel) VALUES ($1, $2, 'admin')
       ON CONFLICT (casa_id, pessoa_id) DO NOTHING`,
      [criada[0].id, pessoaId]
    );
    return criada[0].id;
  }
  // o base é o que se chama "Pessoal"; os espaços extras (um por moeda) têm outro nome
  const { rows } = await db.query('SELECT id FROM casas WHERE pessoal AND dono_pessoa_id = $1 AND nome = $2', [pessoaId, NOME_CASA_PESSOAL]);
  return rows[0].id;
}

export async function ehCasaPessoal(db: Db, casaId: number | string): Promise<boolean> {
  const { rows } = await db.query('SELECT pessoal FROM casas WHERE id = $1', [casaId]);
  return rows.length > 0 && rows[0].pessoal === true;
}
