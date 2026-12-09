import { createHash } from 'crypto';
import type { Request } from 'express';
import type { PoolClient } from 'pg';

// Idempotência na criação de lançamentos (docs/planos/idempotencia-lancamentos.md).
// O app manda um UUID em `Idempotency-Key`. A chave é gravada NA MESMA
// transação do lançamento: se ele falha, a chave não é consumida; um segundo
// envio simultâneo espera na chave primária até o primeiro terminar.
// Sem o cabeçalho, a rota funciona como antes (APKs antigas).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ErroIdempotencia extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}

/** JSON com as chaves em ordem, para o mesmo corpo dar sempre o mesmo resumo. */
function estavel(valor: unknown): string {
  if (Array.isArray(valor)) return `[${valor.map(estavel).join(',')}]`;
  if (valor !== null && typeof valor === 'object') {
    const o = valor as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${estavel(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(valor) ?? 'null';
}

export function resumoDaRequisicao(req: Pick<Request, 'method' | 'baseUrl' | 'path' | 'body'>): string {
  return createHash('sha256').update(`${req.method} ${req.baseUrl}${req.path}\n${estavel(req.body)}`).digest('hex');
}

/** Lê o cabeçalho: undefined = não veio; erro 400 se vier e não for um UUID. */
export function lerChave(req: Pick<Request, 'header'>): string | undefined {
  const bruto = req.header('Idempotency-Key');
  if (bruto === undefined) return undefined;
  const chave = bruto.trim();
  if (!UUID.test(chave)) throw new ErroIdempotencia(400, 'Idempotency-Key deve ser um UUID');
  return chave.toLowerCase();
}

// Retenção: 7 dias (cobre também a janela offline em estudo). A limpeza roda de
// carona numa reserva nova, no máximo uma vez por hora por processo, sem agendador.
const RETENCAO_DIAS = 7;
const INTERVALO_DA_LIMPEZA_MS = 60 * 60 * 1000;
let ultimaLimpeza = 0;

/** Só para os testes. */
export function reiniciarControleDeLimpeza(): void {
  ultimaLimpeza = 0;
}

/** Apaga os registros com mais de 7 dias; devolve quantos. */
export async function limparAntigas(client: Pick<PoolClient, 'query'>): Promise<number> {
  const { rowCount } = await client.query(
    `DELETE FROM requisicoes_idempotentes WHERE criada_em < now() - ($1 || ' days')::interval`,
    [String(RETENCAO_DIAS)]
  );
  return rowCount ?? 0;
}

async function limparSeChegouAHora(client: PoolClient): Promise<void> {
  const agora = Date.now();
  if (agora - ultimaLimpeza < INTERVALO_DA_LIMPEZA_MS) return;
  ultimaLimpeza = agora;
  try {
    await limparAntigas(client);
  } catch (err) {
    console.error('Idempotência: não foi possível limpar os registros antigos', err);
  }
}

export type Reserva =
  | { tipo: 'sem_chave' }
  | { tipo: 'nova'; chave: string }
  | { tipo: 'repetida'; status: number; resposta: unknown };

/**
 * Reserva a chave dentro da transação aberta em `client`. `repetida` traz a
 * resposta da primeira vez; 422 se a chave já foi usada com outro conteúdo.
 */
export async function reservar(client: PoolClient, pessoaId: number, chave: string | undefined, resumo: string): Promise<Reserva> {
  if (chave === undefined) return { tipo: 'sem_chave' };
  const { rowCount } = await client.query(
    `INSERT INTO requisicoes_idempotentes (pessoa_id, chave, resumo) VALUES ($1, $2, $3)
     ON CONFLICT (pessoa_id, chave) DO NOTHING`,
    [pessoaId, chave, resumo]
  );
  if (rowCount === 1) {
    await limparSeChegouAHora(client);
    return { tipo: 'nova', chave };
  }

  const { rows } = await client.query(
    'SELECT resumo, status, resposta FROM requisicoes_idempotentes WHERE pessoa_id = $1 AND chave = $2',
    [pessoaId, chave]
  );
  const guardada = rows[0];
  if (guardada.resumo.trim() !== resumo) {
    throw new ErroIdempotencia(422, 'Idempotency-Key já usada com outro conteúdo');
  }
  if (guardada.status === null) {
    // reservada e sem resposta: só acontece se a primeira ainda não terminou
    throw new ErroIdempotencia(409, 'Essa requisição ainda está sendo processada; tente de novo');
  }
  return { tipo: 'repetida', status: guardada.status, resposta: guardada.resposta };
}

/** Guarda a resposta da primeira vez (mesma transação do lançamento). */
export async function guardarResposta(client: PoolClient, pessoaId: number, reserva: Reserva, status: number, resposta: unknown): Promise<void> {
  if (reserva.tipo !== 'nova') return;
  await client.query(
    'UPDATE requisicoes_idempotentes SET status = $3, resposta = $4 WHERE pessoa_id = $1 AND chave = $2',
    [pessoaId, reserva.chave, status, JSON.stringify(resposta)]
  );
}

export type Resultado = { status: number; corpo: unknown };

/**
 * Roda `fazer` numa transação e, se a requisição trouxe `Idempotency-Key`, grava
 * a chave e a resposta na mesma transação; o reenvio devolve a resposta guardada
 * sem executar de novo. Quem chama trata os erros do lançamento; aqui só
 * `ErroIdempotencia` (400 chave inválida, 422 conteúdo diferente) nasce do auxiliar.
 */
export async function executarIdempotente(
  pool: { connect: () => Promise<PoolClient> },
  req: Pick<Request, 'header' | 'method' | 'baseUrl' | 'path' | 'body'>,
  pessoaId: number,
  fazer: (client: PoolClient) => Promise<Resultado>
): Promise<Resultado> {
  const chave = lerChave(req);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const reserva = await reservar(client, pessoaId, chave, resumoDaRequisicao(req));
    if (reserva.tipo === 'repetida') {
      await client.query('ROLLBACK');
      return { status: reserva.status, corpo: reserva.resposta };
    }
    const resultado = await fazer(client);
    await guardarResposta(client, pessoaId, reserva, resultado.status, resultado.corpo);
    await client.query('COMMIT');
    return resultado;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
