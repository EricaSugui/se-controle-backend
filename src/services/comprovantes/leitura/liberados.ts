// Quem pode pedir a leitura da nota (OCR). A imagem vai a um terceiro, a
// Microsoft: enquanto não houver política de privacidade publicada, só as
// pessoas indicadas usam. Vale o e-mail confirmado do login, indicado de um
// dos dois jeitos:
//   - na variável AZURE_DI_LIBERADOS: lista separada por vírgula; "*" libera
//     todos. Vazia ou ausente: ninguém (esquecer de preencher não libera);
//   - pelo painel de administradora: num grupo com a leitura da nota ligada.

import { temRecurso } from '../../painel/grupos';

export function lidosDaConfiguracao(lista: string | undefined = process.env.AZURE_DI_LIBERADOS) {
  const itens = (lista ?? '').split(/[,;\s]+/).map((i) => i.trim().toLowerCase()).filter(Boolean);
  return { todos: itens.includes('*'), emails: itens.filter((i) => i !== '*') };
}

export function podeLerNota(emailDoLogin: string | undefined | null, lista: string | undefined = process.env.AZURE_DI_LIBERADOS): boolean {
  const { todos, emails } = lidosDaConfiguracao(lista);
  if (todos) return true;
  const email = emailDoLogin?.trim().toLowerCase();
  return Boolean(email) && emails.includes(email as string);
}

export async function leituraLiberada(db: Parameters<typeof temRecurso>[0], emailDoLogin: string | undefined | null): Promise<boolean> {
  if (podeLerNota(emailDoLogin)) return true;
  return Boolean(emailDoLogin) && temRecurso(db, 'leitura_nota', emailDoLogin as string);
}
