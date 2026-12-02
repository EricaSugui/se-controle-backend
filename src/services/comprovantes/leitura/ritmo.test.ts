import { criarRitmo } from './ritmo';

/** Relógio de mentira: dormir só avança o tempo. */
function relogio() {
  let t = 1_000_000;
  return {
    agora: () => t,
    dormir: async (ms: number) => {
      t += ms;
    },
    passar: (ms: number) => {
      t += ms;
    },
  };
}

describe('ritmo das chamadas à Azure', () => {
  it('respeita o intervalo mínimo entre chamadas', async () => {
    const r = relogio();
    const ritmo = criarRitmo({ ...r, intervaloMs: 1000, chamadasPorMinuto: 100 });
    const inicio = r.agora();
    await ritmo.vez();
    expect(r.agora() - inicio).toBe(0);
    await ritmo.vez();
    await ritmo.vez();
    expect(r.agora() - inicio).toBe(2000);
  });

  it('não passa de N chamadas por minuto: a seguinte espera a janela abrir', async () => {
    const r = relogio();
    const ritmo = criarRitmo({ ...r, intervaloMs: 0, chamadasPorMinuto: 3 });
    const inicio = r.agora();
    for (let i = 0; i < 3; i++) await ritmo.vez();
    expect(r.agora() - inicio).toBe(0);
    await ritmo.vez(); // a 4ª espera um minuto desde a 1ª
    expect(r.agora() - inicio).toBe(60_000);
  });

  it('depois de um tempo parado, volta a sair na hora', async () => {
    const r = relogio();
    const ritmo = criarRitmo({ ...r, intervaloMs: 1000, chamadasPorMinuto: 2 });
    await ritmo.vez();
    await ritmo.vez();
    r.passar(120_000);
    const antes = r.agora();
    await ritmo.vez();
    expect(r.agora()).toBe(antes);
  });

  it('chamadas ao mesmo tempo pegam horários diferentes', async () => {
    const esperas: number[] = [];
    const ritmo = criarRitmo({ agora: () => 0, dormir: async (ms) => void esperas.push(ms), intervaloMs: 1000 });
    await Promise.all([ritmo.vez(), ritmo.vez(), ritmo.vez()]);
    expect(esperas).toEqual([1000, 2000]);
  });

  it('a fila de leituras tem teto; liberar abre lugar, e liberar duas vezes não conta em dobro', () => {
    const ritmo = criarRitmo({ maxNaFila: 2 });
    const a = ritmo.entrar()!;
    expect(ritmo.entrar()).not.toBeNull();
    expect(ritmo.entrar()).toBeNull();
    a();
    a();
    expect(ritmo.entrar()).not.toBeNull();
    expect(ritmo.entrar()).toBeNull();
  });
});
