// O envio de comprovantes passa a ser liberado por grupo, como a leitura da
// nota. O grupo VIP já nasce com o recurso, para quem usa hoje não ficar sem.
exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE grupo_recursos
      DROP CONSTRAINT grupo_recursos_recurso_check,
      ADD CONSTRAINT grupo_recursos_recurso_check CHECK (recurso IN ('leitura_nota', 'envio_comprovante'));
    INSERT INTO grupo_recursos (grupo_id, recurso)
      SELECT id, 'envio_comprovante' FROM grupos WHERE nome = 'VIP' AND excluido_em IS NULL;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DELETE FROM grupo_recursos WHERE recurso = 'envio_comprovante';
    ALTER TABLE grupo_recursos
      DROP CONSTRAINT grupo_recursos_recurso_check,
      ADD CONSTRAINT grupo_recursos_recurso_check CHECK (recurso IN ('leitura_nota'));
  `);
};
