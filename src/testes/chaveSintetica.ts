/** Monta uma chave de acesso de NFC-e válida (44 dígitos) a partir dos 43 primeiros: calcula o dígito verificador. Só para testes. */
export function chaveSintetica(base43: string): string {
  let soma = 0;
  let peso = 2;
  for (let i = 42; i >= 0; i--) {
    soma += Number(base43[i]) * peso;
    peso = peso === 9 ? 2 : peso + 1;
  }
  const resto = soma % 11;
  return base43 + String(resto < 2 ? 0 : 11 - resto);
}
