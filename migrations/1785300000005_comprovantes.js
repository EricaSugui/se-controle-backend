// P3 (C1) — comprovantes: a nota (foto ou PDF) guardada junto da compra.
// Plano: se-controle-workspace, docs/planos/comprovantes.md, seção 3.
//
// O arquivo fica no S3 (chave_arquivo); aqui só os metadados. O original é
// imutável: "excluir" no app é desativar. Os campos de valor, data e
// estabelecimento são sugestão (digitada agora; QR e OCR depois), separados
// dos dados da compra.
//
// Aditiva: tabela nova.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE comprovantes (
      id serial PRIMARY KEY,
      casa_id integer NOT NULL REFERENCES casas ON DELETE RESTRICT,
      enviado_por_id integer REFERENCES pessoas ON DELETE SET NULL,
      -- compra excluída: o comprovante volta para a caixa de entrada
      compra_id integer REFERENCES compras ON DELETE SET NULL,

      chave_arquivo varchar(255) NOT NULL UNIQUE,
      nome_original varchar(255),
      tipo_conteudo varchar(100) NOT NULL,
      tamanho_bytes integer NOT NULL CHECK (tamanho_bytes > 0),
      sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),

      -- sugestão (o que a nota diz), separada da compra
      valor numeric(12,2) CHECK (valor > 0),
      moeda char(3) CHECK (moeda IN ('BRL', 'USD', 'EUR', 'GBP', 'JPY')),
      data_documento date,
      estabelecimento varchar(255),
      documento_emitente varchar(14) CHECK (documento_emitente ~ '^([0-9]{11}|[0-9]{14})$'),
      observacao varchar(500),

      ativo boolean NOT NULL DEFAULT true,
      desativado_em timestamptz,
      desativado_por_id integer REFERENCES pessoas ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT comprovantes_desativacao CHECK (ativo OR desativado_em IS NOT NULL)
    );

    CREATE INDEX comprovantes_compra_idx ON comprovantes (compra_id) WHERE compra_id IS NOT NULL;
    -- caixa de entrada: ativos sem compra, por casa
    CREATE INDEX comprovantes_caixa_idx ON comprovantes (casa_id, created_at DESC) WHERE ativo AND compra_id IS NULL;
    -- aviso de arquivo repetido na casa
    CREATE INDEX comprovantes_sha256_idx ON comprovantes (casa_id, sha256);

    -- mesmo padrão da importação: RLS ligado, acesso só pelo backend
    -- (a autorização por casa é feita nas rotas)
    ALTER TABLE comprovantes ENABLE ROW LEVEL SECURITY;
    CREATE POLICY comprovantes_backend_only ON comprovantes
      FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
  `);
};

exports.down = (pgm) => {
  pgm.sql('DROP TABLE comprovantes;');
};
