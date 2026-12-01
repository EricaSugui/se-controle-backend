// Visibilidade do original do comprovante (LGPD, decisão de 01/12/2026).
// Padrão "privado": só quem enviou vê o arquivo e os dados lidos da nota; o
// dono pode compartilhar com a casa. Os outros membros veem apenas que existe
// um comprovante privado ligado à despesa.
//
// Aditiva: coluna nova com padrão. As linhas que já existem (só DEV; o
// armazenamento ainda não foi ligado em PROD) ficam privadas, de quem enviou.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE comprovantes
      ADD COLUMN visibilidade varchar(10) NOT NULL DEFAULT 'privado'
      CHECK (visibilidade IN ('privado', 'casa'));
  `);
};

exports.down = (pgm) => {
  pgm.sql('ALTER TABLE comprovantes DROP COLUMN visibilidade;');
};
