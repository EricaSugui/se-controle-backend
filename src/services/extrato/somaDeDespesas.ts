// Sugestão por soma (P6, entrega 3): dentre despesas sem vínculo, pares e trios
// cuja soma fecha o valor de uma linha de saída. Plano: se-controle-workspace,
// docs/planos/conciliacao-1n.md.

export type ItemDaSoma = { chave: string; centavos: number; dias: number };

const MAXIMO_DE_ITENS = 40;
const MAXIMO_DE_COMBINACOES = 3;

/**
 * Combinações de 2 e 3 itens que somam exatamente `alvo` (em centavos). Primeiro
 * os pares, depois os trios; dentro de cada tamanho, as de datas mais próximas.
 * Um item que sozinho já fecha o valor não entra: é candidato comum.
 */
export function combinacoesQueSomam(itens: ItemDaSoma[], alvo: number): string[][] {
  if (alvo <= 0) return [];
  const pool = itens
    .filter((i) => i.centavos > 0 && i.centavos < alvo)
    .sort((a, b) => a.dias - b.dias)
    .slice(0, MAXIMO_DE_ITENS);

  const achadas: { chaves: string[]; peso: number }[] = [];
  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      const dois = pool[i].centavos + pool[j].centavos;
      if (dois === alvo) achadas.push({ chaves: [pool[i].chave, pool[j].chave], peso: pool[i].dias + pool[j].dias });
      if (dois >= alvo) continue;
      for (let k = j + 1; k < pool.length; k++) {
        if (dois + pool[k].centavos === alvo) {
          achadas.push({ chaves: [pool[i].chave, pool[j].chave, pool[k].chave], peso: pool[i].dias + pool[j].dias + pool[k].dias });
        }
      }
    }
  }
  return achadas
    .sort((a, b) => a.chaves.length - b.chaves.length || a.peso - b.peso)
    .slice(0, MAXIMO_DE_COMBINACOES)
    .map((c) => c.chaves);
}
