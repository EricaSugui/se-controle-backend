// País de residência da pessoa e a moeda dele (espaço por moeda). Separado de
// paisDeResidencia.ts, que grava e precisa de casaPessoal.ts (evita importação circular).

/** Países de residência aceitos e a moeda de cada um (a mesma sugestão do país da casa). */
export const MOEDA_DO_PAIS_DE_RESIDENCIA = { BR: 'BRL', US: 'USD', JP: 'JPY' } as const;
export type PaisDeResidencia = keyof typeof MOEDA_DO_PAIS_DE_RESIDENCIA;
export const PAISES_DE_RESIDENCIA = Object.keys(MOEDA_DO_PAIS_DE_RESIDENCIA) as PaisDeResidencia[];

export const ehPaisDeResidencia = (v: unknown): v is PaisDeResidencia =>
  typeof v === 'string' && (PAISES_DE_RESIDENCIA as string[]).includes(v);

export class ErroPaisDeResidencia extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}
