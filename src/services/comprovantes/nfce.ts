// NFC-e: chave de acesso e link de consulta lidos do QR code (fase 3). A leitura
// do QR é no aparelho; aqui só se valida o que chega. Plano:
// se-controle-workspace, docs/planos/qr-nfce.md.

/**
 * Chave de acesso: 44 dígitos; o último é o dígito verificador (módulo 11, pesos
 * de 2 a 9 da direita para a esquerda sobre os 43 primeiros).
 */
export function chaveDeAcessoValida(chave: string): boolean {
  if (!/^\d{44}$/.test(chave)) return false;
  let soma = 0;
  let peso = 2;
  for (let i = 42; i >= 0; i--) {
    soma += Number(chave[i]) * peso;
    peso = peso === 9 ? 2 : peso + 1;
  }
  const resto = soma % 11;
  const dv = resto < 2 ? 0 : 11 - resto;
  return dv === Number(chave[43]);
}

/**
 * O link do QR abre a consulta da nota no portal da Fazenda do estado. Só se
 * guarda https de um domínio `.gov.br`, para o app nunca abrir um endereço
 * qualquer que chegou num campo de texto.
 */
export function urlDeConsultaValida(url: string): boolean {
  if (url.length > 500) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === 'gov.br' || u.hostname.endsWith('.gov.br'));
  } catch {
    return false;
  }
}
