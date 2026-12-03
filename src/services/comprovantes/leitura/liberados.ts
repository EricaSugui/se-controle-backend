// Quem pode pedir a leitura da nota (OCR). A imagem vai a um terceiro, a
// Microsoft: enquanto não houver política de privacidade publicada, só as
// pessoas indicadas em AZURE_DI_LIBERADOS usam.
//
// A variável é uma lista de e-mails de login, separados por vírgula; "*" libera
// todos. Vazia ou ausente: ninguém (esquecer de preencher não libera).

export function podeLerNota(emailDoLogin: string | undefined | null, lista: string | undefined = process.env.AZURE_DI_LIBERADOS): boolean {
  const itens = (lista ?? '').split(/[,;\s]+/).map((i) => i.trim().toLowerCase()).filter(Boolean);
  if (itens.includes('*')) return true;
  const email = emailDoLogin?.trim().toLowerCase();
  return Boolean(email) && itens.includes(email as string);
}
