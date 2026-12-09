// Idempotência na criação de lançamentos: o app manda um UUID em
// `Idempotency-Key`, e o reenvio (resposta perdida, toque repetido) devolve o
// resultado guardado em vez de gravar outro lançamento. Plano:
// docs/planos/idempotencia-lancamentos.md (workspace). Só acrescenta.
//
// A linha é gravada na mesma transação do lançamento: se ele falha, a chave
// não é consumida. `resumo` é o SHA-256 de método, rota e corpo, para recusar a
// mesma chave com conteúdo diferente. RLS ligado, acesso só pelo backend.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE requisicoes_idempotentes (
      pessoa_id integer NOT NULL REFERENCES pessoas ON DELETE CASCADE,
      chave uuid NOT NULL,
      resumo char(64) NOT NULL,
      status smallint,
      resposta jsonb,
      criada_em timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (pessoa_id, chave)
    );
    -- limpeza dos registros antigos (retenção de 7 dias)
    CREATE INDEX requisicoes_idempotentes_criada_idx ON requisicoes_idempotentes (criada_em);

    ALTER TABLE requisicoes_idempotentes ENABLE ROW LEVEL SECURITY;
    CREATE POLICY requisicoes_idempotentes_backend_only ON requisicoes_idempotentes
      FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
  `);
};

exports.down = (pgm) => {
  pgm.sql('DROP TABLE requisicoes_idempotentes;');
};
