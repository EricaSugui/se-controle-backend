// CPF que o banco escreve no texto do lançamento não é guardado (LGPD,
// minimização). Cada dígito vira X, no mesmo lugar: o tamanho não muda, e a
// chave que reconhece a linha repetida continua cortando no mesmo ponto.

// 11 dígitos, com ou sem pontuação (na chave ela já virou espaço); pode vir
// colado na data do Pix ("...0927/11")
const CANDIDATO = /(?<!\d)\d{3}[. ]?\d{3}[. ]?\d{3}[- ]?\d{2}(?!\d(?!\d[/ ]\d{2}\s*$))/g;

export function cpfValido(digitos: string): boolean {
  if (!/^\d{11}$/.test(digitos) || /^(\d)\1{10}$/.test(digitos)) return false;
  const verificador = (n: number) => {
    let soma = 0;
    for (let i = 0; i < n; i++) soma += Number(digitos[i]) * (n + 1 - i);
    return ((soma * 10) % 11) % 10;
  };
  return verificador(9) === Number(digitos[9]) && verificador(10) === Number(digitos[10]);
}

export function mascararCpf(texto: string): string {
  return texto.replace(CANDIDATO, (trecho) => (cpfValido(trecho.replace(/\D/g, '')) ? trecho.replace(/\d/g, 'X') : trecho));
}
