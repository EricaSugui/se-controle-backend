// Espaço por moeda, release B: uma pessoa pode ter um espaço pessoal por moeda
// (o base "Pessoal" e os extras "Espaço dólar" etc.). O índice único passa de
// "um por pessoa" para "um por pessoa e moeda". Plano: se-controle-workspace,
// docs/planos/espaco-por-moeda.md.
//
// ATENÇÃO NA RELEASE: o backend anterior à release A faz
// `ON CONFLICT (dono_pessoa_id) WHERE pessoal` a cada /auth/me, e isso precisa
// do índice antigo. Esta migration só roda DEPOIS do deploy do código novo
// (que usa ON CONFLICT sem alvo). Ver docs/planos/release-espaco-por-moeda.md.

exports.up = (pgm) => {
  pgm.sql(`
    DROP INDEX casas_dono_pessoa_id_unique;
    CREATE UNIQUE INDEX casas_dono_pessoa_moeda_unique ON casas (dono_pessoa_id, moeda) WHERE pessoal;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    -- falha se alguma pessoa já tem mais de um espaço pessoal: apague os extras (sem lançamentos) antes
    DROP INDEX casas_dono_pessoa_moeda_unique;
    CREATE UNIQUE INDEX casas_dono_pessoa_id_unique ON casas (dono_pessoa_id) WHERE pessoal;
  `);
};
