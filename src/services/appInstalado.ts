// O app instalado na tela de início (web no iPhone ou iPad) avisa em /auth/me, pelo cabeçalho
// `X-App-Instalado`, e o back anota o dia por pessoa e tipo de aparelho. Na web aberta pelo navegador,
// /auth/me devolve essas datas, e o app só sugere a instalação a quem não tem o app naquele tipo de
// aparelho. Plano: se-controle-workspace, docs/planos/instalar-no-iphone.md.
import type { PoolClient } from 'pg';
import { hojeNoFuso } from '../utils/fuso';

type Db = Pick<PoolClient, 'query'>;

export const APARELHOS = ['iphone', 'ipad'] as const;
export type Aparelho = (typeof APARELHOS)[number];

export type AppInstalado = Record<Aparelho, string | null>;

/** O tipo de aparelho do cabeçalho, ou null se não veio ou não é um dos conhecidos. */
export function aparelhoDoCabecalho(valor: unknown): Aparelho | null {
  const texto = typeof valor === 'string' ? valor.trim().toLowerCase() : '';
  return (APARELHOS as readonly string[]).includes(texto) ? (texto as Aparelho) : null;
}

/** Anota que a pessoa abriu pelo app instalado hoje (no fuso dela). Só grava se o dia mudou. */
export async function registrarAbertura(db: Db, pessoaId: number, aparelho: Aparelho, fuso: string | null | undefined): Promise<void> {
  await db.query(
    `INSERT INTO aberturas_app_instalado (pessoa_id, aparelho, ultimo_dia) VALUES ($1, $2, $3)
     ON CONFLICT (pessoa_id, aparelho) DO UPDATE SET ultimo_dia = EXCLUDED.ultimo_dia
     WHERE aberturas_app_instalado.ultimo_dia < EXCLUDED.ultimo_dia`,
    [pessoaId, aparelho, hojeNoFuso(fuso)]
  );
}

/** O último dia em que a pessoa abriu pelo app instalado, por tipo de aparelho (null se nunca). */
export async function aberturasDoAppInstalado(db: Db, pessoaId: number): Promise<AppInstalado> {
  const { rows } = await db.query(
    `SELECT aparelho, ultimo_dia::text AS ultimo_dia FROM aberturas_app_instalado WHERE pessoa_id = $1`,
    [pessoaId]
  );
  const resultado: AppInstalado = { iphone: null, ipad: null };
  for (const r of rows) resultado[r.aparelho as Aparelho] = r.ultimo_dia;
  return resultado;
}
