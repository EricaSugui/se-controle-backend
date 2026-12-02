// Ritmo das chamadas à Azure (plano gratuito: 20 por minuto). Cada chamada, envio ou
// consulta do resultado, espera a sua vez; com leituras demais na fila, recusa na hora
// em vez de deixar a tela girando.
//
// Vale para UMA instância do back (a memória é do processo). Com duas ou mais, cada uma
// contaria sozinha e seria preciso um contador compartilhado. O 429 que ainda escapar é
// tratado pelo leitor (espera e tenta de novo).

export const CHAMADAS_POR_MINUTO = 20;
export const INTERVALO_MINIMO_MS = 1000;
export const MAX_LEITURAS_NA_FILA = 8;

const JANELA_MS = 60 * 1000;

export type Ritmo = {
  /** Resolve quando a próxima chamada pode sair. */
  vez(): Promise<void>;
  /** Ocupa um lugar na fila de leituras; devolve a função que libera, ou null se está cheia. */
  entrar(): (() => void) | null;
};

type Config = {
  chamadasPorMinuto?: number;
  intervaloMs?: number;
  maxNaFila?: number;
  agora?: () => number;
  dormir?: (ms: number) => Promise<void>;
};

export function criarRitmo(c: Config = {}): Ritmo {
  const porMinuto = c.chamadasPorMinuto ?? CHAMADAS_POR_MINUTO;
  const intervalo = c.intervaloMs ?? INTERVALO_MINIMO_MS;
  const maxNaFila = c.maxNaFila ?? MAX_LEITURAS_NA_FILA;
  const agora = c.agora ?? Date.now;
  const dormir = c.dormir ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  // horários já reservados (no máximo os últimos `porMinuto`)
  const reservas: number[] = [];
  let naFila = 0;

  return {
    async vez() {
      const t = agora();
      let quando = t;
      if (reservas.length > 0) quando = Math.max(quando, reservas[reservas.length - 1] + intervalo);
      if (reservas.length >= porMinuto) quando = Math.max(quando, reservas[reservas.length - porMinuto] + JANELA_MS);
      // reserva antes de esperar: duas chamadas ao mesmo tempo não pegam o mesmo horário
      reservas.push(quando);
      if (reservas.length > porMinuto) reservas.shift();
      if (quando > t) await dormir(quando - t);
    },
    entrar() {
      if (naFila >= maxNaFila) return null;
      naFila++;
      let liberado = false;
      return () => {
        if (liberado) return;
        liberado = true;
        naFila--;
      };
    },
  };
}
