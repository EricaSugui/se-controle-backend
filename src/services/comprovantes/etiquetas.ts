// Etiquetas do comprovante: palavras livres que a pessoa escolhe para separar as
// notas (por exemplo, "Dedutível", "Médico", "Doações"). O app não dá significado
// nenhum a elas (nada de fiscal): servem para filtrar e para organizar o pacote
// em pastas. Plano: se-controle-workspace, docs/planos/etiquetas.md.

export const MAX_ETIQUETAS = 5;
export const MAX_TAMANHO_ETIQUETA = 30;
export const PASTA_SEM_ETIQUETA = 'Sem etiqueta';

/** Para comparar: sem acento, sem maiúscula, sem espaço sobrando. "Médico" = "medico" = " MÉDICO ". */
export function chaveDaEtiqueta(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Valida a lista que chegou: tira espaços sobrando, descarta vazias e repetidas
 * (mesma chave), confere tamanho e quantidade. Devolve a lista limpa ou o erro.
 */
export function lerEtiquetas(valor: unknown): { etiquetas: string[] } | { erro: string } {
  if (!Array.isArray(valor)) return { erro: 'etiquetas deve ser uma lista de textos' };
  const vistas = new Set<string>();
  const saida: string[] = [];
  for (const item of valor) {
    if (typeof item !== 'string') return { erro: 'etiquetas deve ser uma lista de textos' };
    const limpa = item.replace(/\s+/g, ' ').trim();
    if (limpa === '') continue;
    if (limpa.length > MAX_TAMANHO_ETIQUETA) return { erro: `cada etiqueta pode ter até ${MAX_TAMANHO_ETIQUETA} caracteres` };
    if (/[,;|/\\\u0000-\u001f]/.test(limpa)) return { erro: 'a etiqueta não pode ter vírgula, ponto e vírgula, barra ou |' };
    const chave = chaveDaEtiqueta(limpa);
    if (vistas.has(chave)) continue;
    vistas.add(chave);
    saida.push(limpa);
  }
  if (saida.length > MAX_ETIQUETAS) return { erro: `no máximo ${MAX_ETIQUETAS} etiquetas por comprovante` };
  return { etiquetas: saida };
}

/** Nome de pasta seguro para o ZIP (Windows e macOS): sem caracteres proibidos nem ponto no fim. */
export function pastaDaEtiqueta(etiqueta: string): string {
  const limpa = etiqueta
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '');
  return limpa === '' ? PASTA_SEM_ETIQUETA : limpa.slice(0, MAX_TAMANHO_ETIQUETA);
}

/**
 * Onde o arquivo vai no ZIP. Sem pastas: só o nome. Com pastas: uma cópia em cada
 * pasta das etiquetas da nota (duas etiquetas, duas pastas) ou em "Sem etiqueta".
 * `pedidas`: quando a pessoa escolheu só algumas etiquetas, só entram as pastas
 * delas (a nota não cria pasta de uma etiqueta que ela não pediu).
 */
export function caminhosNoZip(nomeDoArquivo: string, etiquetas: string[] | undefined, pastas: boolean, pedidas: string[] = []): string[] {
  if (!pastas) return [nomeDoArquivo];
  const chavesPedidas = new Set(pedidas.map(chaveDaEtiqueta));
  const dasPedidas = (etiquetas ?? []).filter((t) => chavesPedidas.size === 0 || chavesPedidas.has(chaveDaEtiqueta(t)));
  const nomes = dasPedidas.length > 0 ? dasPedidas.map(pastaDaEtiqueta) : [PASTA_SEM_ETIQUETA];
  return Array.from(new Set(nomes)).map((pasta) => `${pasta}/${nomeDoArquivo}`);
}
