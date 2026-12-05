// Quem pode enviar comprovante: quem está num grupo com o recurso ligado, no
// painel de administradora (como a leitura da nota). Vale o e-mail confirmado
// do login.

import { temRecurso } from '../painel/grupos';

export async function envioLiberado(db: Parameters<typeof temRecurso>[0], emailDoLogin: string | undefined | null): Promise<boolean> {
  return Boolean(emailDoLogin) && temRecurso(db, 'envio_comprovante', emailDoLogin as string);
}
