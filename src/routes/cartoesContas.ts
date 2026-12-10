import { clienteSuportaContaComMoeda, contaTemLancamentos, moedaDaConta } from '../services/moedaDaConta';
import { ehMoedaDaCasa, MOEDAS_DA_CASA } from '../services/moedaDaCasa';
import { Router } from 'express';
import pool from '../db';
import { autenticar } from '../middleware/auth';
import { ehNumeroValido } from '../utils/numero';
import { hojeNoFuso } from '../utils/fuso';
import {
  ajustesDaCarteira,
  conferirSaldo,
  corrigirSaldoBase,
  desfazerCorrecao,
  ErroAjuste,
  registrarAjusteDaCarteira,
  saldoPeloLancado,
} from '../services/conferenciaSaldo';
import { acessoConta } from '../services/extrato/acessoConta';
import { valorEmCentavos } from '../services/extrato/normalizar';
import { CAPACIDADE_CARTEIRA, ERRO_CARTEIRA_FIXA, TIPO_CARTEIRA } from '../services/carteira';
import { clienteSuporta } from '../services/moedaDaCasa';

const router = Router();
const orNull = (value: unknown) => (value === undefined ? null : value);

const TIPOS = ['credito', 'debito', 'aplicacao'];

function ehDataValida(valor: unknown): valor is string {
  return typeof valor === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(valor) && !isNaN(Date.parse(valor));
}

const presente = (valor: unknown) => valor !== undefined && valor !== null;

// A conta que paga a fatura opera na mesma moeda do cartão.
async function erroContasDeMoedasDiferentesPorMoeda(contaDebitoId: unknown, moedaDoCartao: string): Promise<string | null> {
  const moedaDaPagadora = await moedaDaConta(pool, Number(contaDebitoId));
  if (moedaDaPagadora == null || moedaDaPagadora === moedaDoCartao) return null;
  return `a conta que paga a fatura opera em ${moedaDaPagadora} e o cartão em ${moedaDoCartao}`;
}

// Moeda pedida: sem a capacidade (app antigo) a conta é sempre em reais.
function lerMoedaDaConta(req: any, atual: string | null): string | { erro: string } {
  const pedida = req.body?.moeda;
  if (pedida === undefined || pedida === null || !clienteSuportaContaComMoeda(req)) return atual ?? 'BRL';
  if (!ehMoedaDaCasa(pedida)) return { erro: `moeda deve ser uma de: ${MOEDAS_DA_CASA.join(', ')}` };
  return pedida;
}

// Regras entre colunas/linhas por tipo — na camada de app (CHECKs de SQL não
// cruzam linhas): crédito tem fatura/limite/conta que paga; conta
// (débito/aplicação) tem saldo_base e não tem nada de fatura.
async function validarCamposCartaoConta(body: any, moeda: string = 'BRL'): Promise<string | null> {
  const { tipo, titular_id, limite, dia_fechamento, dia_vencimento, saldo_base, saldo_base_data, conta_debito_id } = body;

  if (!TIPOS.includes(tipo)) return "tipo deve ser 'credito', 'debito' ou 'aplicacao'";

  if (tipo === 'credito') {
    if (presente(saldo_base) || presente(saldo_base_data)) {
      return 'saldo_base/saldo_base_data só se aplicam a contas (débito/aplicação)';
    }
    if (presente(limite) && !ehNumeroValido(limite)) return 'limite deve ser um número';
    if (presente(conta_debito_id)) {
      const { rows } = await pool.query('SELECT tipo, titular_id FROM cartoes_contas WHERE id = $1', [conta_debito_id]);
      if (rows.length === 0) return 'conta_debito_id inválido';
      if (rows[0].tipo === 'dinheiro') return 'a fatura não é paga pela carteira';
      if (rows[0].tipo === 'credito') return 'conta_debito_id deve apontar para uma conta (débito/aplicação), não para outro cartão de crédito';
      if (rows[0].titular_id !== Number(titular_id)) return 'a conta que paga a fatura deve pertencer ao mesmo titular do cartão';
      const erroMoeda = await erroContasDeMoedasDiferentesPorMoeda(conta_debito_id, moeda);
      if (erroMoeda) return erroMoeda;
    }
  } else {
    for (const [campo, valor] of [['limite', limite], ['dia_fechamento', dia_fechamento], ['dia_vencimento', dia_vencimento], ['conta_debito_id', conta_debito_id]] as const) {
      if (presente(valor)) return `${campo} só se aplica a cartões de crédito`;
    }
    if (presente(saldo_base) !== presente(saldo_base_data)) {
      return 'saldo_base e saldo_base_data devem ser informados juntos';
    }
    if (presente(saldo_base) && !ehNumeroValido(saldo_base)) return 'saldo_base deve ser um número';
    if (presente(saldo_base_data) && !ehDataValida(saldo_base_data)) return 'saldo_base_data deve estar no formato AAAA-MM-DD';
  }
  return null;
}

router.get('/', autenticar, async (req, res, next) => {
  try {
    const { ativo } = req.query;
    const pessoaId = (req as any).usuario.id;
    const params: unknown[] = [pessoaId];
    let query = `
      SELECT cc.*,
             CASE WHEN cc.tipo = 'dinheiro' THEN (SELECT dono.nome FROM pessoas dono WHERE dono.id = cc.titular_id) END AS carteira_de,
             CASE WHEN cc.tipo = 'dinheiro' THEN cc.saldo_base_data::text END AS carteira_desde,
             (cc.titular_id = $1 OR g.pessoa_id IS NOT NULL) AS pode_editar,
             CASE WHEN cc.titular_id = $1 THEN 'titular' WHEN g.pessoa_id IS NOT NULL THEN 'gestor' END AS papel,
             COALESCE((
               SELECT json_agg(json_build_object('pessoa_id', p.id, 'nome', p.nome) ORDER BY p.nome)
               FROM cartao_conta_gestores cg JOIN pessoas p ON p.id = cg.pessoa_id
               WHERE cg.cartao_conta_id = cc.id
             ), '[]'::json) AS gestores
      FROM cartoes_contas cc
      LEFT JOIN cartao_conta_gestores g ON g.cartao_conta_id = cc.id AND g.pessoa_id = $1
      WHERE (cc.titular_id = $1
         OR g.pessoa_id IS NOT NULL
         OR EXISTS (
           SELECT 1 FROM cartao_casa_visibilidade v
           WHERE v.cartao_id = cc.id AND v.compartilhado = true
             AND v.casa_id IN (SELECT casa_id FROM casa_pessoas WHERE pessoa_id = $1)
         ))
    `;

    // app antigo não sabe mostrar valor em outra moeda: só vê as contas em reais
    if (!clienteSuportaContaComMoeda(req)) query += " AND cc.moeda = 'BRL'";
    // a carteira só vem para app que sabe mostrá-la
    if (!clienteSuporta(req, CAPACIDADE_CARTEIRA)) query += " AND cc.tipo <> 'dinheiro'";

    if (ativo !== undefined) {
      params.push(ativo === 'true');
      query += ` AND cc.ativo = $${params.length}`;
    }

    query += ' ORDER BY cc.nome';
    const { rows } = await pool.query(query, params);
    const hoje = hojeNoFuso((req as any).usuario.fuso_horario);
    for (const conta of rows) {
      const { carteira_de: dono, carteira_desde: desde } = conta;
      delete conta.carteira_de;
      delete conta.carteira_desde;
      if (conta.tipo !== TIPO_CARTEIRA) continue;
      if (conta.titular_id !== pessoaId) conta.nome = `Carteira de ${dono}`;
      // sem o saldo de partida não há saldo para mostrar nem aviso
      conta.saldo_atual =
        conta.papel && desde ? await saldoPeloLancado(pool, conta.id, { saldo: Number(conta.saldo_base), data: desde }, hoje) : null;
    }
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

router.post('/', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const { nome, tipo, titular_id, limite, dia_fechamento, dia_vencimento, saldo_base, saldo_base_data, conta_debito_id } = req.body;

    if (!nome || !tipo) return res.status(400).json({ erro: 'nome e tipo são obrigatórios' });
    if (titular_id === undefined || titular_id === null) {
      return res.status(400).json({ erro: 'titular_id é obrigatório' });
    }

    const moedaNova = lerMoedaDaConta(req, null);
    if (typeof moedaNova === 'object') return res.status(400).json({ erro: moedaNova.erro });

    const erroCampos = await validarCamposCartaoConta(req.body, moedaNova);
    if (erroCampos) return res.status(400).json({ erro: erroCampos });

    if (Number(titular_id) !== pessoaId) {
      const { rows: permRows } = await pool.query(
        `SELECT EXISTS (
           SELECT 1
           FROM casa_pessoas cp_titular
           JOIN casa_pessoas cp_user ON cp_user.casa_id = cp_titular.casa_id
           WHERE cp_titular.pessoa_id = $1
             AND cp_user.pessoa_id = $2
             AND cp_user.papel = 'admin'
         ) AS pode`,
        [titular_id, pessoaId]
      );
      if (!permRows[0].pode) return res.status(403).json({ erro: 'Você não pode atribuir este cartão/conta a essa pessoa' });
    }

    const titularId = Number(titular_id);
    const gestores = lerGestoresIds(req.body.gestores_ids);
    if (gestores === 'invalido') return res.status(400).json({ erro: 'gestores_ids deve ser uma lista de ids' });
    // só o titular escolhe quem gerencia; quem cadastra para outra pessoa
    // passa a gerenciar sozinha (o titular vê e pode retirar)
    if (gestores !== null && titularId !== pessoaId) {
      return res.status(403).json({ erro: 'Só o titular escolhe quem mais gerencia a conta' });
    }
    const idsGestores = titularId === pessoaId ? gestores ?? [] : [pessoaId];
    if (titularId === pessoaId) {
      const erroGestores = await validarGestores(titularId, idsGestores);
      if (erroGestores) return res.status(400).json({ erro: erroGestores });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `INSERT INTO cartoes_contas (nome, tipo, titular_id, limite, dia_fechamento, dia_vencimento, saldo_base, saldo_base_data, conta_debito_id, moeda)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
        [nome, tipo, titular_id, orNull(limite), orNull(dia_fechamento), orNull(dia_vencimento), orNull(saldo_base), orNull(saldo_base_data), orNull(conta_debito_id), moedaNova]
      );
      await gravarGestores(client, rows[0].id, idsGestores, pessoaId);
      await client.query('COMMIT');
      res.status(201).json(rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

// null = campo ausente (não mexe na lista); [] = ninguém além do titular.
function lerGestoresIds(valor: unknown): number[] | null | 'invalido' {
  if (valor === undefined || valor === null) return null;
  if (!Array.isArray(valor) || !valor.every((v) => Number.isInteger(v))) return 'invalido';
  return [...new Set(valor as number[])];
}

// Quem gerencia precisa ter login e participar de alguma casa com o titular
// (a mesma regra de atribuir o titular).
async function validarGestores(titularId: number, ids: number[]): Promise<string | null> {
  const outros = ids.filter((id) => id !== titularId);
  if (outros.length !== ids.length) return 'o titular não precisa estar entre quem gerencia';
  if (outros.length === 0) return null;
  const { rows } = await pool.query(
    `SELECT p.id
       FROM pessoas p
      WHERE p.id = ANY($1::int[])
        AND p.supabase_user_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM casa_pessoas cp1
          JOIN casa_pessoas cp2 ON cp2.casa_id = cp1.casa_id
          WHERE cp1.pessoa_id = p.id AND cp2.pessoa_id = $2
        )`,
    [outros, titularId]
  );
  return rows.length === outros.length
    ? null
    : 'quem gerencia a conta precisa ter login e participar de alguma casa com o titular';
}

async function gravarGestores(
  client: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  cartaoContaId: number,
  ids: number[],
  concedidoPorId: number
): Promise<void> {
  await client.query(
    'DELETE FROM cartao_conta_gestores WHERE cartao_conta_id = $1 AND NOT (pessoa_id = ANY($2::int[]))',
    [cartaoContaId, ids]
  );
  if (ids.length === 0) return;
  await client.query(
    `INSERT INTO cartao_conta_gestores (cartao_conta_id, pessoa_id, concedido_por_id)
     SELECT $1, unnest($2::int[]), $3
     ON CONFLICT DO NOTHING`,
    [cartaoContaId, ids, concedidoPorId]
  );
}

// Titular ou quem gerencia (cartao_conta_gestores) — espelha a RLS
// (cartoes_contas_update_titular), sem fallback de admin de casa compartilhada.
async function papelNaConta(
  pessoaId: number,
  cartaoContaId: string
): Promise<{ papel: 'titular' | 'gestor' | null; titularId: number | null; carteira: boolean } | 'nao_encontrado'> {
  const { rows } = await pool.query(
    `SELECT cc.titular_id, cc.tipo,
            EXISTS (SELECT 1 FROM cartao_conta_gestores g WHERE g.cartao_conta_id = cc.id AND g.pessoa_id = $2) AS gerencia
       FROM cartoes_contas cc WHERE cc.id = $1`,
    [cartaoContaId, pessoaId]
  );
  if (rows.length === 0) return 'nao_encontrado';
  const { titular_id, tipo, gerencia } = rows[0];
  const papel = titular_id === pessoaId ? 'titular' : gerencia ? 'gestor' : null;
  return { papel, titularId: titular_id, carteira: tipo === TIPO_CARTEIRA };
}

async function atualizarCarteira(req: any, res: any, acesso: { papel: 'titular' | 'gestor' | null; titularId: number | null }) {
  const pessoaId: number = req.usuario.id;
  const { saldo_base: saldo, saldo_base_data: desde } = req.body;
  const mudaSaldo = presente(saldo) || presente(desde);
  const gestores = lerGestoresIds(req.body.gestores_ids);
  if (gestores === 'invalido') return res.status(400).json({ erro: 'gestores_ids deve ser uma lista de ids' });
  if (!mudaSaldo && gestores === null) {
    return res.status(400).json({ erro: 'na carteira, informe o saldo de partida ou quem pode lançar por você' });
  }
  if (mudaSaldo && (!ehNumeroValido(saldo) || !ehDataValida(desde))) {
    return res.status(400).json({ erro: 'informe saldo_base e saldo_base_data juntos' });
  }
  if (gestores !== null) {
    if (acesso.papel !== 'titular') return res.status(403).json({ erro: 'Só quem é dono da carteira escolhe quem lança nela' });
    const erroGestores = await validarGestores(acesso.titularId!, gestores);
    if (erroGestores) return res.status(400).json({ erro: erroGestores });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (gestores !== null) await gravarGestores(client, Number(req.params.id), gestores, pessoaId);
    if (mudaSaldo) {
      const hoje = hojeNoFuso(req.usuario.fuso_horario);
      await registrarAjusteDaCarteira(client, pessoaId, Number(req.params.id), { saldo: Number(saldo), data: desde }, hoje);
    }
    const { rows } = await client.query(
      `UPDATE cartoes_contas
          SET saldo_base = COALESCE($1, saldo_base), saldo_base_data = COALESCE($2, saldo_base_data),
              saldo_base_em = CASE WHEN $1::numeric IS NULL THEN saldo_base_em ELSE now() END
        WHERE id = $3 RETURNING *`,
      [mudaSaldo ? saldo : null, mudaSaldo ? desde : null, req.params.id]
    );
    await client.query('COMMIT');
    return res.json(rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

router.put('/:id', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const acesso = await papelNaConta(pessoaId, req.params.id);
    if (acesso === 'nao_encontrado') return res.status(404).json({ erro: 'Registro não encontrado' });
    if (acesso.papel === null) return res.status(403).json({ erro: 'Você não tem permissão para editar este cartão/conta' });

    // na carteira só mudam o saldo de partida e quem pode lançar pelo titular
    if (acesso.carteira) return await atualizarCarteira(req, res, acesso);

    const { nome, tipo, titular_id, limite, dia_fechamento, dia_vencimento, saldo_base, saldo_base_data, conta_debito_id } = req.body;

    if (!nome || !tipo) return res.status(400).json({ erro: 'nome e tipo são obrigatórios' });
    if (titular_id === undefined || titular_id === null) {
      return res.status(400).json({ erro: 'titular_id é obrigatório' });
    }

    const gestores = lerGestoresIds(req.body.gestores_ids);
    if (gestores === 'invalido') return res.status(400).json({ erro: 'gestores_ids deve ser uma lista de ids' });
    if (acesso.papel === 'gestor') {
      if (Number(titular_id) !== acesso.titularId) {
        return res.status(403).json({ erro: 'Só o titular pode trocar o titular da conta' });
      }
      if (gestores !== null) {
        return res.status(403).json({ erro: 'Só o titular escolhe quem mais gerencia a conta' });
      }
    }
    const novoTitular = Number(titular_id);
    if (acesso.papel === 'titular' && novoTitular !== pessoaId) {
      // mesma regra do POST para atribuir a conta a outra pessoa
      const { rows: permRows } = await pool.query(
        `SELECT EXISTS (
           SELECT 1 FROM casa_pessoas cp_titular
           JOIN casa_pessoas cp_user ON cp_user.casa_id = cp_titular.casa_id
           WHERE cp_titular.pessoa_id = $1 AND cp_user.pessoa_id = $2 AND cp_user.papel = 'admin'
         ) AS pode`,
        [novoTitular, pessoaId]
      );
      if (!permRows[0].pode) return res.status(403).json({ erro: 'Você não pode atribuir este cartão/conta a essa pessoa' });
    }
    if (gestores !== null) {
      const erroGestores = await validarGestores(novoTitular, gestores);
      if (erroGestores) return res.status(400).json({ erro: erroGestores });
    }

    const moedaAtual = await moedaDaConta(pool, req.params.id);
    const moedaNova = lerMoedaDaConta(req, moedaAtual);
    if (typeof moedaNova === 'object') return res.status(400).json({ erro: moedaNova.erro });
    if (moedaNova !== moedaAtual) {
      if (await contaTemLancamentos(pool, Number(req.params.id))) {
        return res.status(400).json({ erro: 'a moeda da conta não muda depois que ela tem lançamentos' });
      }
      const { rows: pagas } = await pool.query('SELECT 1 FROM cartoes_contas WHERE conta_debito_id = $1 LIMIT 1', [req.params.id]);
      if (pagas.length > 0) return res.status(400).json({ erro: 'a conta paga a fatura de cartões; a moeda dela não muda' });
    }

    const erroCampos = await validarCamposCartaoConta(req.body, moedaNova);
    if (erroCampos) return res.status(400).json({ erro: erroCampos });

    // não deixa uma conta virar crédito enquanto houver cartões cuja fatura
    // desagua nela ou receitas (fixas) que a usam como destino
    if (tipo === 'credito') {
      const { rows: dependentes } = await pool.query(
        `SELECT 1 FROM cartoes_contas WHERE conta_debito_id = $1
         UNION ALL SELECT 1 FROM receitas_fixas WHERE conta_destino_id = $1
         UNION ALL SELECT 1 FROM receitas WHERE conta_destino_id = $1
         LIMIT 1`,
        [req.params.id]
      );
      if (dependentes.length > 0) {
        return res.status(400).json({ erro: 'esta conta é usada como destino de receitas ou paga faturas de cartões — desvincule antes de mudar o tipo' });
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `UPDATE cartoes_contas
         SET nome = $1, tipo = $2, titular_id = $3, limite = $4, dia_fechamento = $5, dia_vencimento = $6,
             saldo_base = $7, saldo_base_data = $8, conta_debito_id = $9, moeda = $10
         WHERE id = $11 RETURNING *`,
        [nome, tipo, titular_id, orNull(limite), orNull(dia_fechamento), orNull(dia_vencimento), orNull(saldo_base), orNull(saldo_base_data), orNull(conta_debito_id), moedaNova, req.params.id]
      );
      if (gestores !== null) await gravarGestores(client, rows[0].id, gestores, pessoaId);
      // quem virou titular não precisa constar entre quem gerencia
      await client.query('DELETE FROM cartao_conta_gestores WHERE cartao_conta_id = $1 AND pessoa_id = $2', [rows[0].id, novoTitular]);
      await client.query('COMMIT');
      res.json(rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
});

async function setAtivo(req: any, res: any, next: any, ativo: boolean) {
  try {
    const pessoaId = req.usuario.id;
    // ativar e desativar continuam só com o titular
    const acesso = await papelNaConta(pessoaId, req.params.id);
    if (acesso === 'nao_encontrado') return res.status(404).json({ erro: 'Registro não encontrado' });
    if (acesso.papel !== 'titular') return res.status(403).json({ erro: 'Você não tem permissão para alterar este cartão/conta' });
    if (acesso.carteira) return res.status(400).json({ erro: ERRO_CARTEIRA_FIXA });

    const { rows } = await pool.query(
      'UPDATE cartoes_contas SET ativo = $1 WHERE id = $2 RETURNING *',
      [ativo, req.params.id]
    );
    res.json(rows[0]);
  } catch (err) {
    next(err);
  }
}

router.patch('/:id/ativar', autenticar, (req, res, next) => setAtivo(req, res, next, true));
router.patch('/:id/desativar', autenticar, (req, res, next) => setAtivo(req, res, next, false));

// Histórico das correções do valor na mão da carteira. Só o dono e quem lança por ele.
router.get('/:id/ajustes-da-carteira', autenticar, async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    if (!Number.isInteger(Number(req.params.id))) return res.status(400).json({ erro: 'id inválido' });
    const acesso = await papelNaConta(pessoaId, req.params.id);
    if (acesso === 'nao_encontrado' || acesso.papel === null) return res.status(404).json({ erro: 'Carteira não encontrada' });
    if (!acesso.carteira) return res.status(400).json({ erro: 'Só a carteira tem esse histórico.' });
    res.json(await ajustesDaCarteira(pool, Number(req.params.id)));
  } catch (err) {
    next(err);
  }
});

// Conferência com o saldo do banco, digitado pela pessoa. Só o titular e quem
// gerencia a conta, mesmo que o saldo seja compartilhado com a casa.
router.get('/:id/conferencia-saldo', autenticar, async (req, res, next) => {
  try {
    const usuario = (req as any).usuario;
    const contaId = Number(req.params.id);
    if (!Number.isInteger(contaId)) return res.status(400).json({ erro: 'id inválido' });
    const acesso = await acessoConta(pool, usuario.id, contaId);
    if (!acesso) return res.status(404).json({ erro: 'Conta não encontrada' });
    if (acesso.conta.tipo === 'credito') return res.status(400).json({ erro: 'Cartão de crédito não tem saldo para conferir.' });
    if (acesso.conta.tipo === TIPO_CARTEIRA) return res.status(400).json({ erro: 'A carteira não tem extrato para conferir.' });
    if (acesso.conta.moeda !== 'BRL') return res.status(400).json({ erro: 'A conferência de saldo ainda não vale para conta em outra moeda.' });

    const { data, saldo } = req.query;
    const hoje = hojeNoFuso(usuario.fuso_horario);
    if (!ehDataValida(data) || data > hoje) return res.status(400).json({ erro: 'data deve estar no formato AAAA-MM-DD e não pode ser futura' });
    const centavos = typeof saldo === 'string' ? valorEmCentavos(saldo) : null;
    if (centavos === null) return res.status(400).json({ erro: 'saldo deve ser um número' });

    res.json(await conferirSaldo(pool, contaId, { data, centavos }, hoje));
  } catch (err) {
    next(err);
  }
});

// Só o titular e quem gerencia a conta corrigem o saldo de partida.
async function corrigirNaConta(req: any, res: any, next: any, fazer: (db: any, pessoaId: number, contaId: number) => Promise<void>) {
  try {
    const pessoaId = req.usuario.id;
    const contaId = Number(req.params.id);
    if (!Number.isInteger(contaId)) return res.status(400).json({ erro: 'id inválido' });
    const acesso = await acessoConta(pool, pessoaId, contaId);
    if (!acesso) return res.status(404).json({ erro: 'Conta não encontrada' });
    if (acesso.conta.tipo === 'credito') return res.status(400).json({ erro: 'Cartão de crédito não tem saldo de partida.' });
    if (acesso.conta.tipo === TIPO_CARTEIRA) return res.status(400).json({ erro: 'Na carteira, informe o valor na mão.' });
    if (acesso.conta.moeda !== 'BRL') return res.status(400).json({ erro: 'A correção de saldo ainda não vale para conta em outra moeda.' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await fazer(client, pessoaId, contaId);
      await client.query('COMMIT');
      res.status(204).end();
    } catch (err) {
      await client.query('ROLLBACK');
      if (err instanceof ErroAjuste) return res.status(err.status).json({ erro: err.message });
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    next(err);
  }
}

router.post('/:id/correcoes-de-saldo', autenticar, (req, res, next) => {
  const { opcao, data, saldo } = req.body ?? {};
  if (opcao !== 'inicio_extrato' && opcao !== 'dia_conferido') {
    return res.status(400).json({ erro: "opcao deve ser 'inicio_extrato' ou 'dia_conferido'" });
  }
  if (!ehDataValida(data) || data > hojeNoFuso((req as any).usuario.fuso_horario)) {
    return res.status(400).json({ erro: 'data deve estar no formato AAAA-MM-DD e não pode ser futura' });
  }
  if (!ehNumeroValido(saldo)) return res.status(400).json({ erro: 'saldo deve ser um número' });
  return corrigirNaConta(req, res, next, (db, pessoaId, contaId) =>
    corrigirSaldoBase(db, pessoaId, contaId, { opcao, data, centavos: Math.round(Number(saldo) * 100) })
  );
});

router.delete('/:id/correcoes-de-saldo/:correcaoId', autenticar, (req, res, next) => {
  const correcaoId = Number(req.params.correcaoId);
  if (!Number.isInteger(correcaoId)) return res.status(400).json({ erro: 'id inválido' });
  return corrigirNaConta(req, res, next, (db, pessoaId, contaId) => desfazerCorrecao(db, pessoaId, contaId, correcaoId));
});

export default router;
