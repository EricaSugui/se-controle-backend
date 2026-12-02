// O que dizer antes de guardar um arquivo que parece repetido. Quem chama já
// filtrou o que a pessoa pode ver: aqui só vira texto.

export type CopiaGuardada = {
  mesmoArquivo: boolean; // false: outra foto da mesma NFC-e (mesma chave)
  arquivado: boolean;
  enviadoEm: string; // DD/MM/AAAA
  /** Descrição (ou categoria) da despesa ligada; null: sem despesa. */
  despesa: string | null;
  despesaEm?: string | null; // DD/MM/AAAA
};

export type CopiaApagada = {
  apagadoEm: string; // DD/MM/AAAA
  peloPrazo: boolean; // apagado pela retenção, não por alguém
  pelaPropriaPessoa: boolean;
};

export type Pergunta = { codigo: 'comprovante_repetido' | 'comprovante_apagado'; titulo: string; mensagem: string };

/** A cópia mais útil de mostrar: a ativa antes da arquivada, a ligada a uma despesa antes da solta. */
function maisUtil(copias: CopiaGuardada[]): CopiaGuardada {
  const nota = (c: CopiaGuardada) => (c.arquivado ? 0 : 2) + (c.despesa != null ? 1 : 0);
  return copias.reduce((melhor, c) => (nota(c) > nota(melhor) ? c : melhor));
}

/** Cópia guardada tem prioridade sobre a apagada; sem nenhuma das duas, null. */
export function perguntaDeRepetido(guardadas: CopiaGuardada[], apagada: CopiaApagada | null): Pergunta | null {
  if (guardadas.length > 0) {
    const c = maisUtil(guardadas);
    const sujeito = c.mesmoArquivo ? 'Este arquivo já foi enviado nesta casa' : 'Esta nota fiscal (mesma chave de acesso) já foi enviada nesta casa';
    const lugar = c.despesa != null
      ? `está ligad${c.mesmoArquivo ? 'o' : 'a'} à despesa "${c.despesa}"${c.despesaEm ? `, de ${c.despesaEm}` : ''}${c.arquivado ? ', nos Arquivados' : ''}`
      : c.arquivado ? 'está nos Arquivados' : 'está na caixa de entrada, sem despesa';
    const outras = guardadas.length - 1;
    const resto = outras === 0 ? '' : outras === 1 ? ' Há mais 1 cópia.' : ` Há mais ${outras} cópias.`;
    return { codigo: 'comprovante_repetido', titulo: 'Parece repetido', mensagem: `${sujeito} em ${c.enviadoEm} e ${lugar}.${resto}` };
  }
  if (!apagada) return null;
  return {
    codigo: 'comprovante_apagado',
    titulo: apagada.pelaPropriaPessoa ? 'Você já tinha apagado este arquivo' : 'Este arquivo já tinha sido apagado',
    mensagem: apagada.peloPrazo
      ? `Ele foi apagado em ${apagada.apagadoEm} porque o prazo de guarda terminou.`
      : `Ele foi apagado para sempre em ${apagada.apagadoEm}.`,
  };
}
