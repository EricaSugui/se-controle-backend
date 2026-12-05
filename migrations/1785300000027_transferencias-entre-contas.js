// Transferência entre contas da própria pessoa (se-controle-workspace,
// docs/planos/estorno-e-transferencias.md, seção 2): muda o saldo das duas
// contas e não é gasto nem receita. Cada conta liga a linha do próprio extrato
// à mesma transferência. Desfeita, ela continua registrada. Só acrescenta.

const decisoes = (colunas) => `
  ALTER TABLE movimentos_bancarios
    DROP CONSTRAINT movimentos_bancarios_uma_decisao,
    ADD CONSTRAINT movimentos_bancarios_uma_decisao CHECK (
      ${colunas.map((c) => `(${c} IS NOT NULL)::int`).join(' + ')} <= 1
    )
`;

const ANTES = ['compra_id', 'receita_id', 'motivo_sem_lancamento', 'acerto_pagamento_id'];

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE transferencias (
      id serial PRIMARY KEY,
      conta_origem_id integer NOT NULL REFERENCES cartoes_contas(id),
      conta_destino_id integer NOT NULL REFERENCES cartoes_contas(id),
      valor numeric(12,2) NOT NULL CHECK (valor > 0),
      -- a da primeira linha ligada; vale para a conta que ainda não tem a própria
      data date NOT NULL,
      criada_por_id integer REFERENCES pessoas(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      desfeita_por_id integer REFERENCES pessoas(id) ON DELETE SET NULL,
      desfeita_em timestamptz,
      -- as linhas que estavam ligadas quando foi desfeita
      linhas_ao_desfazer integer[],
      CHECK (conta_origem_id <> conta_destino_id)
    );
    CREATE INDEX transferencias_origem_idx ON transferencias (conta_origem_id);
    CREATE INDEX transferencias_destino_idx ON transferencias (conta_destino_id);

    ALTER TABLE transferencias ENABLE ROW LEVEL SECURITY;
    CREATE POLICY transferencias_backend_only ON transferencias
      FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

    ALTER TABLE movimentos_bancarios ADD COLUMN transferencia_id integer REFERENCES transferencias(id)
  `);
  pgm.sql(decisoes([...ANTES, 'transferencia_id']));
  pgm.sql(`
    -- no máximo uma linha de saída (origem) e uma de entrada (destino)
    CREATE UNIQUE INDEX movimentos_bancarios_transferencia_unico
      ON movimentos_bancarios (transferencia_id, (valor < 0))
      WHERE transferencia_id IS NOT NULL;

    -- o efeito em cada conta: com a linha dela, a data e o valor da linha;
    -- sem ela, os da transferência
    CREATE VIEW transferencias_por_conta WITH (security_invoker = true) AS
      SELECT t.id AS transferencia_id, lado.conta_id AS cartao_conta_id, lado.outra_id AS outra_conta_id,
             m.id AS movimento_id,
             COALESCE(m.data_lancamento, t.data) AS data,
             COALESCE(m.valor, lado.sinal * t.valor) AS valor
        FROM transferencias t
       CROSS JOIN LATERAL (VALUES (t.conta_origem_id, t.conta_destino_id, -1),
                                  (t.conta_destino_id, t.conta_origem_id, 1)) AS lado(conta_id, outra_id, sinal)
        LEFT JOIN movimentos_bancarios m ON m.transferencia_id = t.id AND m.cartao_conta_id = lado.conta_id
       WHERE t.desfeita_em IS NULL
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP VIEW transferencias_por_conta;
    DROP INDEX movimentos_bancarios_transferencia_unico
  `);
  pgm.sql(decisoes(ANTES));
  pgm.sql(`
    ALTER TABLE movimentos_bancarios DROP COLUMN transferencia_id;
    DROP TABLE transferencias
  `);
};
