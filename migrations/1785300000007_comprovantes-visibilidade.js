// Visibilidade do original do comprovante (LGPD, decisão de 01/12/2026).
// Padrão "privado": só quem enviou vê o arquivo e os dados lidos da nota; o
// dono pode compartilhar com a casa. Os outros membros veem apenas que existe
// um comprovante privado ligado à despesa.
//
// Também a preferência de cada pessoa por casa: o que vale para os envios
// novos quando ela não escolhe no comprovante (padrão: privado).
//
// Aditiva: colunas novas com padrão. As linhas que já existem (só DEV; o
// armazenamento ainda não foi ligado em PROD) ficam privadas, de quem enviou.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE comprovantes
      ADD COLUMN visibilidade varchar(10) NOT NULL DEFAULT 'privado'
      CHECK (visibilidade IN ('privado', 'casa'));

    ALTER TABLE casa_pessoas
      ADD COLUMN comprovante_visibilidade_padrao varchar(10) NOT NULL DEFAULT 'privado'
      CHECK (comprovante_visibilidade_padrao IN ('privado', 'casa'));
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE casa_pessoas DROP COLUMN comprovante_visibilidade_padrao;
    ALTER TABLE comprovantes DROP COLUMN visibilidade;
  `);
};
