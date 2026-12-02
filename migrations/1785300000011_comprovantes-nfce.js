// Chave de acesso da NFC-e e link de consulta (fase 3, QR code). Lidos do QR no
// aparelho; servem para avisar nota duplicada e para "Conferir no portal".
// Seguem a vida do comprovante: privados com ele e apagados com ele (descarte e
// retenção). Aditiva.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE comprovantes
      ADD COLUMN chave_acesso char(44) CHECK (chave_acesso ~ '^[0-9]{44}$'),
      ADD COLUMN url_consulta varchar(500);

    -- aviso de nota repetida na casa (duas fotos da mesma NFC-e)
    CREATE INDEX comprovantes_chave_acesso_idx ON comprovantes (casa_id, chave_acesso)
      WHERE chave_acesso IS NOT NULL AND descartado_em IS NULL;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP INDEX comprovantes_chave_acesso_idx;
    ALTER TABLE comprovantes DROP COLUMN url_consulta, DROP COLUMN chave_acesso;
  `);
};
