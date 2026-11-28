// Importação de extrato de conta (P4a) e quem gerencia a conta.
// Especificação: se-controle-workspace, docs/planos/importacao-extrato-p4a.md.
//
// - importacoes_extrato: cada arquivo importado (lote), com o resumo.
// - movimentos_bancarios: cada linha do extrato, uma vez por conta, com a
//   evidência original e a decisão da pessoa (no máximo uma; o status é
//   derivado: sem decisão = pendente).
// - importacao_movimentos: em quais lotes a linha apareceu (reimportação de
//   período sobreposto não duplica a linha).
// - cartao_conta_gestores: quem gerencia a conta além do titular (importa
//   extratos e edita a conta, mas não troca o titular).
//
// As três tabelas do extrato são só do backend (RLS nega tudo a anon e
// authenticated, como em convites): extrato é dado sensível e nada no app lê
// essas tabelas pela API REST.
//
// Aditiva: nada existente muda de forma, exceto as policies de cartoes_contas
// (passam a aceitar quem gerencia) e um trigger que impede a troca de titular
// por quem não é o titular, quando a escrita vem pela API REST.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE cartao_conta_gestores (
      cartao_conta_id integer NOT NULL REFERENCES cartoes_contas(id) ON DELETE CASCADE,
      pessoa_id integer NOT NULL REFERENCES pessoas(id) ON DELETE CASCADE,
      concedido_por_id integer NOT NULL REFERENCES pessoas(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (cartao_conta_id, pessoa_id)
    );
    CREATE INDEX cartao_conta_gestores_pessoa_idx ON cartao_conta_gestores (pessoa_id);

    CREATE TABLE importacoes_extrato (
      id serial PRIMARY KEY,
      cartao_conta_id integer NOT NULL REFERENCES cartoes_contas(id) ON DELETE CASCADE,
      importado_por_id integer NOT NULL REFERENCES pessoas(id) ON DELETE RESTRICT,
      formato varchar(20) NOT NULL CHECK (formato IN ('ofx', 'itau_txt', 'btg_xls', 'nubank_csv')),
      nome_arquivo varchar(200),
      banco varchar(10),
      final_conta varchar(4),
      periodo_inicio date,
      periodo_fim date,
      total_lidas integer NOT NULL DEFAULT 0,
      total_novas integer NOT NULL DEFAULT 0,
      total_ja_vistas integer NOT NULL DEFAULT 0,
      total_ja_resolvidas integer NOT NULL DEFAULT 0,
      total_saldos integer NOT NULL DEFAULT 0,
      total_ilegiveis integer NOT NULL DEFAULT 0,
      linhas_ilegiveis jsonb NOT NULL DEFAULT '[]'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX importacoes_extrato_conta_idx ON importacoes_extrato (cartao_conta_id, created_at DESC);

    CREATE TABLE movimentos_bancarios (
      id serial PRIMARY KEY,
      cartao_conta_id integer NOT NULL REFERENCES cartoes_contas(id) ON DELETE CASCADE,
      chave_natural varchar(400) NOT NULL,
      fitid varchar(120),
      data_lancamento date NOT NULL,
      hora_lancamento varchar(5),
      data_original date,
      valor numeric(12,2) NOT NULL,
      descricao text NOT NULL,
      acao varchar(120),
      contraparte varchar(200),
      tipo_banco varchar(80),
      -- descrição comparável para a memória ("o que decidi da última vez")
      chave_memoria varchar(200) NOT NULL,
      linha_original text NOT NULL,
      primeira_importacao_id integer NOT NULL REFERENCES importacoes_extrato(id) ON DELETE CASCADE,
      compra_id integer REFERENCES compras(id) ON DELETE SET NULL,
      receita_id integer REFERENCES receitas(id) ON DELETE SET NULL,
      motivo_sem_lancamento varchar(20)
        CHECK (motivo_sem_lancamento IN ('fatura', 'transferencia', 'estorno', 'outro')),
      nota text,
      decidido_por_id integer REFERENCES pessoas(id) ON DELETE SET NULL,
      decidido_em timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT movimentos_bancarios_uma_decisao CHECK (
        (compra_id IS NOT NULL)::int + (receita_id IS NOT NULL)::int + (motivo_sem_lancamento IS NOT NULL)::int <= 1
      ),
      CONSTRAINT movimentos_bancarios_chave_unique UNIQUE (cartao_conta_id, chave_natural)
    );
    CREATE UNIQUE INDEX movimentos_bancarios_fitid_unique
      ON movimentos_bancarios (cartao_conta_id, fitid) WHERE fitid IS NOT NULL;
    -- um vínculo por compra e por receita (1:N e N:1 ficam para depois)
    CREATE UNIQUE INDEX movimentos_bancarios_compra_unique
      ON movimentos_bancarios (compra_id) WHERE compra_id IS NOT NULL;
    CREATE UNIQUE INDEX movimentos_bancarios_receita_unique
      ON movimentos_bancarios (receita_id) WHERE receita_id IS NOT NULL;
    CREATE INDEX movimentos_bancarios_memoria_idx
      ON movimentos_bancarios (decidido_por_id, chave_memoria) WHERE decidido_por_id IS NOT NULL;
    CREATE INDEX movimentos_bancarios_conta_data_idx
      ON movimentos_bancarios (cartao_conta_id, data_lancamento);

    CREATE TABLE importacao_movimentos (
      importacao_id integer NOT NULL REFERENCES importacoes_extrato(id) ON DELETE CASCADE,
      movimento_id integer NOT NULL REFERENCES movimentos_bancarios(id) ON DELETE CASCADE,
      PRIMARY KEY (importacao_id, movimento_id)
    );
    CREATE INDEX importacao_movimentos_movimento_idx ON importacao_movimentos (movimento_id);

    ALTER TABLE cartao_conta_gestores ENABLE ROW LEVEL SECURITY;
    ALTER TABLE importacoes_extrato ENABLE ROW LEVEL SECURITY;
    ALTER TABLE movimentos_bancarios ENABLE ROW LEVEL SECURITY;
    ALTER TABLE importacao_movimentos ENABLE ROW LEVEL SECURITY;

    CREATE POLICY importacoes_extrato_backend_only ON importacoes_extrato
      FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
    CREATE POLICY movimentos_bancarios_backend_only ON movimentos_bancarios
      FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
    CREATE POLICY importacao_movimentos_backend_only ON importacao_movimentos
      FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

    -- quem gerencia: SECURITY DEFINER para não recursar nas policies
    CREATE OR REPLACE FUNCTION private.gerencia_conta(p_cartao_conta_id integer)
    RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
    AS $$
      SELECT EXISTS (
        SELECT 1 FROM public.cartao_conta_gestores
        WHERE cartao_conta_id = p_cartao_conta_id AND pessoa_id = private.pessoa_id()
      );
    $$;
    CREATE OR REPLACE FUNCTION private.titular_conta(p_cartao_conta_id integer)
    RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
    AS $$
      SELECT EXISTS (
        SELECT 1 FROM public.cartoes_contas
        WHERE id = p_cartao_conta_id AND titular_id = private.pessoa_id()
      );
    $$;
    GRANT EXECUTE ON FUNCTION private.gerencia_conta(integer) TO authenticated;
    GRANT EXECUTE ON FUNCTION private.titular_conta(integer) TO authenticated;

    CREATE POLICY cartao_conta_gestores_select ON cartao_conta_gestores
      FOR SELECT TO authenticated
      USING (pessoa_id = private.pessoa_id() OR private.titular_conta(cartao_conta_id));
    CREATE POLICY cartao_conta_gestores_insert_titular ON cartao_conta_gestores
      FOR INSERT TO authenticated WITH CHECK (private.titular_conta(cartao_conta_id));
    CREATE POLICY cartao_conta_gestores_delete_titular ON cartao_conta_gestores
      FOR DELETE TO authenticated USING (private.titular_conta(cartao_conta_id));

    DROP POLICY cartoes_contas_select ON cartoes_contas;
    CREATE POLICY cartoes_contas_select ON cartoes_contas
      FOR SELECT TO authenticated
      USING (
        titular_id = private.pessoa_id()
        OR private.gerencia_conta(id)
        OR EXISTS (
          SELECT 1 FROM cartao_casa_visibilidade v
          WHERE v.cartao_id = cartoes_contas.id AND v.compartilhado = true AND private.participa_casa(v.casa_id)
        )
      );

    DROP POLICY cartoes_contas_update_titular ON cartoes_contas;
    CREATE POLICY cartoes_contas_update_titular ON cartoes_contas
      FOR UPDATE TO authenticated
      USING (titular_id = private.pessoa_id() OR private.gerencia_conta(id))
      WITH CHECK (titular_id = private.pessoa_id() OR private.gerencia_conta(id));

    -- Quem gerencia edita a conta, mas não troca o titular. A policy não vê a
    -- linha antiga; o trigger vê. Sem pessoa (conexão do backend) não se
    -- aplica: lá a regra está no código.
    CREATE OR REPLACE FUNCTION private.impedir_troca_titular()
    RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
    AS $$
    BEGIN
      IF NEW.titular_id IS DISTINCT FROM OLD.titular_id
         AND private.pessoa_id() IS NOT NULL
         AND private.pessoa_id() IS DISTINCT FROM OLD.titular_id THEN
        RAISE EXCEPTION 'Só o titular pode trocar o titular da conta' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER cartoes_contas_impedir_troca_titular
      BEFORE UPDATE OF titular_id ON cartoes_contas
      FOR EACH ROW EXECUTE FUNCTION private.impedir_troca_titular();
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TRIGGER IF EXISTS cartoes_contas_impedir_troca_titular ON cartoes_contas;
    DROP FUNCTION IF EXISTS private.impedir_troca_titular();

    DROP POLICY cartoes_contas_update_titular ON cartoes_contas;
    CREATE POLICY cartoes_contas_update_titular ON cartoes_contas
      FOR UPDATE TO authenticated
      USING (titular_id = private.pessoa_id()) WITH CHECK (titular_id = private.pessoa_id());

    DROP POLICY cartoes_contas_select ON cartoes_contas;
    CREATE POLICY cartoes_contas_select ON cartoes_contas
      FOR SELECT TO authenticated
      USING (
        titular_id = private.pessoa_id()
        OR EXISTS (
          SELECT 1 FROM cartao_casa_visibilidade v
          WHERE v.cartao_id = cartoes_contas.id AND v.compartilhado = true AND private.participa_casa(v.casa_id)
        )
      );

    DROP TABLE importacao_movimentos;
    DROP TABLE movimentos_bancarios;
    DROP TABLE importacoes_extrato;
    DROP TABLE cartao_conta_gestores;
    DROP FUNCTION IF EXISTS private.titular_conta(integer);
    DROP FUNCTION IF EXISTS private.gerencia_conta(integer);
  `);
};
