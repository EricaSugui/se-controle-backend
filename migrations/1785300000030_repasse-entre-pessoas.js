// Repasse para pessoa cujas contas quem registra não acessa (plano
// estorno-e-transferencias.md): um lado fica sem conta até a confirmação, que
// diz qual foi. Pode ser contestado, e pode quitar o acerto de uma casa quando
// confirmado. Só acrescenta; o que existe continua valendo.

const view = (extra, junta, filtro) => `
  CREATE VIEW transferencias_por_conta WITH (security_invoker = true) AS
    SELECT t.id AS transferencia_id, lado.conta_id AS cartao_conta_id, lado.outra_id AS outra_conta_id,
           m.id AS movimento_id,
           COALESCE(m.data_lancamento, t.data) AS data,
           COALESCE(m.valor, lado.sinal * t.valor) AS valor${extra}
      FROM transferencias t
     CROSS JOIN LATERAL (VALUES (t.conta_origem_id, t.conta_destino_id, -1),
                                (t.conta_destino_id, t.conta_origem_id, 1)) AS lado(conta_id, outra_id, sinal)
      LEFT JOIN movimentos_bancarios m ON m.transferencia_id = t.id AND m.cartao_conta_id = lado.conta_id${junta}
     WHERE t.desfeita_em IS NULL${filtro}
`;

const eventos = (tipos) => `
  ALTER TABLE transferencia_eventos
    DROP CONSTRAINT transferencia_eventos_tipo_check,
    ADD CONSTRAINT transferencia_eventos_tipo_check CHECK (tipo IN (${tipos.map((t) => `'${t}'`).join(', ')}))
`;
const ANTES = ['criada', 'linha_ligada', 'linha_solta', 'desfeita'];

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE transferencias
      ALTER COLUMN conta_origem_id DROP NOT NULL,
      ALTER COLUMN conta_destino_id DROP NOT NULL,
      -- quem ainda precisa dizer em que conta foi
      ADD COLUMN pessoa_pendente_id integer REFERENCES pessoas(id),
      ADD COLUMN contestada_em timestamptz,
      ADD COLUMN contestada_por_id integer REFERENCES pessoas(id) ON DELETE SET NULL,
      ADD COLUMN contestacao text,
      -- "quita o acerto": a casa escolhida e o pagamento criado na confirmação
      ADD COLUMN quita_casa_id integer REFERENCES casas(id) ON DELETE SET NULL,
      ADD COLUMN acerto_pagamento_id integer REFERENCES acerto_pagamentos(id) ON DELETE SET NULL,
      ADD CONSTRAINT transferencias_lados CHECK (
        num_nonnulls(conta_origem_id, conta_destino_id) + num_nonnulls(pessoa_pendente_id) = 2
      )
  `);
  pgm.sql('DROP VIEW transferencias_por_conta');
  pgm.sql(view(
    `,
           COALESCE(outra.titular_id, t.pessoa_pendente_id) AS outra_titular_id,
           t.pessoa_pendente_id IS NOT NULL AS pendente`,
    `
      LEFT JOIN cartoes_contas outra ON outra.id = lado.outra_id`,
    ' AND lado.conta_id IS NOT NULL'
  ));
  pgm.sql(eventos([...ANTES, 'confirmada', 'contestada']));
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP VIEW transferencias_por_conta;
    UPDATE movimentos_bancarios SET transferencia_id = NULL, decidido_por_id = NULL, decidido_em = NULL
     WHERE transferencia_id IN (SELECT id FROM transferencias WHERE pessoa_pendente_id IS NOT NULL);
    DELETE FROM transferencias WHERE pessoa_pendente_id IS NOT NULL;
    DELETE FROM transferencia_eventos WHERE tipo IN ('confirmada', 'contestada')
  `);
  pgm.sql(view('', '', ''));
  pgm.sql(eventos(ANTES));
  pgm.sql(`
    ALTER TABLE transferencias
      DROP CONSTRAINT transferencias_lados,
      DROP COLUMN pessoa_pendente_id, DROP COLUMN contestada_em, DROP COLUMN contestada_por_id,
      DROP COLUMN contestacao, DROP COLUMN quita_casa_id, DROP COLUMN acerto_pagamento_id,
      ALTER COLUMN conta_origem_id SET NOT NULL,
      ALTER COLUMN conta_destino_id SET NOT NULL
  `);
};
