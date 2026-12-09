// Regras dos comprovantes (P3, C1). Plano: se-controle-workspace,
// docs/planos/comprovantes.md, seções 3, 4 e 6.
//
// Recebe o banco (um client dentro de transação, nas rotas) e o
// armazenamento (S3; falso nos testes). Erros de regra viram ErroComprovante
// com o status HTTP.

import { chaveDeAcessoValida, urlDeConsultaValida } from './nfce';
import { perguntaDeRepetido, type CopiaApagada, type CopiaGuardada } from './repetido';
import { caminhosNoZip, chaveDaEtiqueta, lerEtiquetas } from './etiquetas';
import { localeDoPais, type CandidatosDaNota, type Leitor } from './leitura/azure';
import { chaveDoArquivo, nomeParaDownload, sha256, tipoPelosBytes, TAMANHO_MAXIMO_COMPROVANTE } from './arquivo';
import type { Armazenamento } from './armazenamento';
import archiver from 'archiver';
import type { Writable } from 'stream';
import { csvDoIndice, LIMITE_ARQUIVOS, LIMITE_BYTES, nomeNoZip, type Conferencia, type LinhaExportacao } from './exportacao';
import { candidatas, DIAS_SEM_DATA, JANELA_DIAS, preenchimentoParaCriar, type DespesaParaConciliar, type NotaParaConciliar } from './conciliacao';

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export class ErroComprovante extends Error {
  constructor(public status: number, mensagem: string, public codigo?: string, public titulo?: string) {
    super(mensagem);
  }
}

export const MOEDAS_DO_COMPROVANTE = ['BRL', 'USD', 'EUR', 'GBP', 'JPY'];

// Nunca expõe chave_arquivo: o arquivo só sai por URL pré-assinada
const COLUNAS = `c.id, c.casa_id, c.enviado_por_id, c.compra_id, c.nome_original, c.tipo_conteudo, c.tamanho_bytes, c.sha256,
  c.valor, c.moeda, c.data_documento::text AS data_documento, c.estabelecimento, c.documento_emitente, c.observacao,
  c.chave_acesso, c.url_consulta, c.etiquetas,
  c.lido_em, (c.lido_em IS NOT NULL AND c.leitura_conferida_em IS NULL AND cardinality(c.leitura_preencheu) > 0) AS leitura_a_conferir,
  c.ativo, c.created_at, c.visibilidade`;

export const VISIBILIDADES = ['privado', 'casa'] as const;
export type Visibilidade = (typeof VISIBILIDADES)[number];

/** O original e os dados da nota são de quem enviou, a menos que ele tenha compartilhado com a casa. */
const podeVer = (r: { visibilidade: string; enviado_por_id: number | null }, pessoaId: number) => r.visibilidade === 'casa' || r.enviado_por_id === pessoaId;

/** O que os outros membros veem de um comprovante privado: que existe, ligado a qual despesa. */
function apenasExistencia(r: any) {
  return {
    id: r.id,
    casa_id: r.casa_id,
    compra_id: r.compra_id,
    enviado_por_id: r.enviado_por_id,
    ativo: r.ativo,
    created_at: r.created_at,
    visibilidade: 'privado',
    privado_de_outro: true,
    sou_dono: false,
    pode_editar: false,
    pode_apagar: false,
  };
}

/** Sugestão do que a nota diz (tudo opcional). Omitido = não mexe; null = limpa. */
export type Sugestao = {
  valor?: number | null;
  moeda?: string | null;
  data_documento?: string | null;
  estabelecimento?: string | null;
  documento_emitente?: string | null;
  observacao?: string | null;
  /** NFC-e lida do QR code (44 dígitos) e o link de consulta do portal da Fazenda. */
  chave_acesso?: string | null;
  url_consulta?: string | null;
};

const CAMPOS_SUGESTAO = ['valor', 'moeda', 'data_documento', 'estabelecimento', 'documento_emitente', 'observacao', 'chave_acesso', 'url_consulta'] as const;

/** Valida a sugestão; devolve só os campos informados, já normalizados. */
export function lerSugestao(corpo: Record<string, unknown>): Sugestao {
  const saida: Record<string, unknown> = {};
  for (const campo of CAMPOS_SUGESTAO) {
    const v = corpo[campo];
    if (v === undefined) continue;
    if (v === null || v === '') {
      saida[campo] = null;
      continue;
    }
    switch (campo) {
      case 'valor':
        if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v >= 1e10) throw new ErroComprovante(400, 'valor deve ser um número maior que zero');
        saida[campo] = Math.round(v * 100) / 100;
        break;
      case 'moeda':
        if (typeof v !== 'string' || !MOEDAS_DO_COMPROVANTE.includes(v)) throw new ErroComprovante(400, `moeda deve ser uma de: ${MOEDAS_DO_COMPROVANTE.join(', ')}`);
        saida[campo] = v;
        break;
      case 'data_documento':
        if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw new ErroComprovante(400, 'data_documento deve estar no formato AAAA-MM-DD');
        saida[campo] = v;
        break;
      case 'chave_acesso': {
        const digitos = typeof v === 'string' ? v.replace(/\D/g, '') : '';
        if (!chaveDeAcessoValida(digitos)) throw new ErroComprovante(400, 'chave_acesso deve ser uma chave de acesso válida (44 dígitos)');
        saida[campo] = digitos;
        break;
      }
      case 'url_consulta':
        if (typeof v !== 'string' || !urlDeConsultaValida(v.trim())) throw new ErroComprovante(400, 'url_consulta deve ser um endereço https de um portal .gov.br');
        saida[campo] = v.trim();
        break;
      case 'documento_emitente': {
        const digitos = typeof v === 'string' ? v.replace(/\D/g, '') : '';
        if (digitos.length !== 11 && digitos.length !== 14) throw new ErroComprovante(400, 'documento_emitente deve ser um CPF (11 dígitos) ou CNPJ (14 dígitos)');
        saida[campo] = digitos;
        break;
      }
      default: {
        const limite = campo === 'observacao' ? 500 : 255;
        if (typeof v !== 'string' || v.trim().length > limite) throw new ErroComprovante(400, `${campo} deve ser um texto de até ${limite} caracteres`);
        saida[campo] = v.trim();
      }
    }
  }
  return saida as Sugestao;
}

type Acesso = { casa_id: number; enviado_por_id: number | null; visibilidade: string; descartado_em: string | null; papel: string | null; ativo: boolean; compra_id: number | null; chave_arquivo: string; tipo_conteudo: string; nome_original: string | null };

/**
 * Comprovante que a pessoa pode ver: membro da casa ou quem enviou. 404 sem
 * acesso: não revela que existe. O comprovante é de quem enviou, mas quem saiu
 * da casa só vê, baixa, torna privado e apaga: o resto mexe nas coisas da casa
 * e pede `mesmoDeFora` ausente.
 */
async function acessar(db: Consulta, pessoaId: number, id: number, opcoes: { mesmoDeFora?: boolean } = {}): Promise<Acesso & { podeEditar: boolean }> {
  const { rows } = await db.query(
    `SELECT c.casa_id, c.enviado_por_id, c.visibilidade, c.descartado_em, c.ativo, c.compra_id, c.chave_arquivo, c.tipo_conteudo, c.nome_original, cp.papel
       FROM comprovantes c
       LEFT JOIN casa_pessoas cp ON cp.casa_id = c.casa_id AND cp.pessoa_id = $2
      WHERE c.id = $1`,
    [id, pessoaId]
  );
  if (rows.length === 0) throw new ErroComprovante(404, 'Comprovante não encontrado');
  const r = rows[0] as Acesso;
  const enviou = r.enviado_por_id === pessoaId;
  if (r.papel === null) {
    if (!enviou) throw new ErroComprovante(404, 'Comprovante não encontrado');
    if (!opcoes.mesmoDeFora) throw new ErroComprovante(403, 'Você saiu desta casa: o comprovante continua seu para ver, baixar e apagar', 'fora_da_casa');
  }
  // privado de outra pessoa: 404, nem o admin abre (não revela que existe)
  if (!podeVer(r, pessoaId)) throw new ErroComprovante(404, 'Comprovante não encontrado');
  return { ...r, podeEditar: r.papel !== null && (enviou || r.papel === 'admin') };
}

async function exigirMembro(db: Consulta, pessoaId: number, casaId: number) {
  const { rows } = await db.query('SELECT papel FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = $2', [casaId, pessoaId]);
  if (rows.length === 0) throw new ErroComprovante(403, 'Você não é membro desta casa');
  return rows[0].papel as string;
}

/** A compra precisa existir e ser da mesma casa do comprovante. */
async function exigirCompraDaCasa(db: Consulta, compraId: unknown, casaId: number) {
  if (!Number.isInteger(compraId)) throw new ErroComprovante(400, 'compra_id inválido');
  const { rows } = await db.query('SELECT casa_id FROM compras WHERE id = $1', [compraId]);
  if (rows.length === 0 || rows[0].casa_id !== casaId) throw new ErroComprovante(400, 'A despesa precisa existir e ser da mesma casa do comprovante');
}

export type EntradaEnvio = {
  casaId: number;
  compraId?: number | null;
  nomeArquivo?: string | null;
  bytes: Buffer;
  sugestao: Sugestao;
  /** Sem valor: a preferência da pessoa na casa (padrão: privado). */
  visibilidade?: Visibilidade;
  /** Se parecer repetido, não guarda: responde 409 com a pergunta. O app reenvia sem isto se a pessoa quiser. */
  perguntarRepetido?: boolean;
};

/**
 * Antes de guardar: há cópia que a pessoa pode ver (ativa ou arquivada), ou
 * ela mesma já tinha enviado este arquivo e ele foi apagado? A apagada só é
 * reconhecida pelo hash (a chave de acesso sai no descarte) e só para quem a
 * enviou: aos outros da casa nada é revelado.
 */
async function perguntarSeRepetido(db: Consulta, pessoaId: number, casaId: number, hash: string, chaveAcesso: string | null) {
  const dia = (coluna: string) => `to_char(${coluna} AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY')`;
  const { rows: guardadas } = await db.query(
    `SELECT cm.sha256 = $2 AS "mesmoArquivo", NOT cm.ativo AS arquivado, ${dia('cm.created_at')} AS "enviadoEm",
            CASE WHEN c.id IS NULL THEN NULL ELSE COALESCE(NULLIF(c.descricao, ''), cat.nome) END AS despesa,
            to_char(c.data, 'DD/MM/YYYY') AS "despesaEm"
       FROM comprovantes cm
       LEFT JOIN compras c ON c.id = cm.compra_id
       LEFT JOIN categorias cat ON cat.id = c.categoria_id
      WHERE cm.casa_id = $1 AND (cm.sha256 = $2 OR cm.chave_acesso = $3) AND cm.descartado_em IS NULL
        AND (cm.visibilidade = 'casa' OR cm.enviado_por_id = $4)
      ORDER BY cm.id`,
    [casaId, hash, chaveAcesso, pessoaId]
  );
  const { rows: apagadas } = await db.query(
    `SELECT ${dia('descartado_em')} AS "apagadoEm", descartado_motivo = 'retencao' AS "peloPrazo",
            COALESCE(descartado_motivo = 'usuario' AND desativado_por_id = $3, false) AS "pelaPropriaPessoa"
       FROM comprovantes
      WHERE casa_id = $1 AND sha256 = $2 AND descartado_em IS NOT NULL AND enviado_por_id = $3
      ORDER BY descartado_em DESC, id DESC LIMIT 1`,
    [casaId, hash, pessoaId]
  );
  const p = perguntaDeRepetido(guardadas as CopiaGuardada[], (apagadas[0] as CopiaApagada | undefined) ?? null);
  if (p) throw new ErroComprovante(409, p.mensagem, p.codigo, p.titulo);
}

/**
 * Grava o arquivo e a linha. Chamar dentro de uma transação: se o envio ao
 * S3 falhar, o chamador desfaz e nada fica no banco.
 */
export async function enviar(db: Consulta, armazenamento: Armazenamento, pessoaId: number, e: EntradaEnvio) {
  await exigirMembro(db, pessoaId, e.casaId);
  // sem escolha no envio, vale a preferência da pessoa nesta casa (padrão: privado)
  const visibilidade = e.visibilidade ?? (await preferenciaDeVisibilidade(db, pessoaId, e.casaId)).visibilidade_padrao;
  if (e.compraId != null) await exigirCompraDaCasa(db, e.compraId, e.casaId);

  if (e.bytes.length === 0) throw new ErroComprovante(400, 'Arquivo vazio');
  if (e.bytes.length > TAMANHO_MAXIMO_COMPROVANTE) throw new ErroComprovante(413, 'O arquivo passa de 10 MB. Envie uma foto menor ou um PDF mais leve.');
  const tipo = tipoPelosBytes(e.bytes);
  if (!tipo) throw new ErroComprovante(400, 'Formato não aceito. Envie uma foto (JPEG, PNG, WebP ou HEIC) ou um PDF.');

  const hash = sha256(e.bytes);
  if (e.perguntarRepetido) await perguntarSeRepetido(db, pessoaId, e.casaId, hash, e.sugestao.chave_acesso ?? null);
  // só os que a pessoa pode ver: o aviso não pode revelar o arquivo privado de outro membro
  const { rows: repetidos } = await db.query(
    `SELECT id FROM comprovantes WHERE casa_id = $1 AND sha256 = $2 AND ativo AND (visibilidade = 'casa' OR enviado_por_id = $3) ORDER BY id`,
    [e.casaId, hash, pessoaId]
  );

  // a mesma NFC-e fotografada duas vezes tem arquivos diferentes, mas a mesma chave
  const { rows: repetidosPelaChave } = e.sugestao.chave_acesso
    ? await db.query(
        `SELECT id FROM comprovantes WHERE casa_id = $1 AND chave_acesso = $2 AND ativo AND descartado_em IS NULL AND (visibilidade = 'casa' OR enviado_por_id = $3) ORDER BY id`,
        [e.casaId, e.sugestao.chave_acesso, pessoaId]
      )
    : { rows: [] as { id: number }[] };

  const chave = chaveDoArquivo(e.casaId, tipo.extensao);
  const s = e.sugestao;
  const { rows } = await db.query(
    `INSERT INTO comprovantes
       (casa_id, enviado_por_id, compra_id, chave_arquivo, nome_original, tipo_conteudo, tamanho_bytes, sha256,
        valor, moeda, data_documento, estabelecimento, documento_emitente, observacao, visibilidade, chave_acesso, url_consulta)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
     RETURNING id`,
    [e.casaId, pessoaId, e.compraId ?? null, chave, e.nomeArquivo?.slice(0, 255) ?? null, tipo.tipo_conteudo, e.bytes.length, hash,
     s.valor ?? null, s.moeda ?? null, s.data_documento ?? null, s.estabelecimento ?? null, s.documento_emitente ?? null, s.observacao ?? null, visibilidade, s.chave_acesso ?? null, s.url_consulta ?? null]
  );
  await armazenamento.gravar(chave, e.bytes, tipo.tipo_conteudo, hash);

  const avisos: string[] = [];
  if (repetidos.length > 0) avisos.push('Este arquivo já foi enviado antes para esta casa.');
  if (repetidosPelaChave.length > 0) avisos.push('Esta nota fiscal (mesma chave de acesso) já foi enviada antes para esta casa.');
  const repetidoDe = Array.from(new Set([...repetidos, ...repetidosPelaChave].map((r) => r.id as number))).sort((a, b) => a - b);
  return { comprovante: await obter(db, pessoaId, rows[0].id), avisos, repetido_de: repetidoDe };
}

export async function obter(db: Consulta, pessoaId: number, id: number) {
  const acesso = await acessar(db, pessoaId, id, { mesmoDeFora: true });
  const { rows } = await db.query(`SELECT ${COLUNAS} FROM comprovantes c WHERE c.id = $1`, [id]);
  const dono = rows[0].enviado_por_id === pessoaId;
  // quem saiu da casa não vê mais a despesa
  const despesa = acesso.papel === null ? { compra_id: null } : {};
  return { ...rows[0], ...despesa, privado_de_outro: false, sou_dono: dono, pode_editar: acesso.podeEditar, pode_apagar: dono };
}

/**
 * Tudo o que a pessoa enviou e ainda tem arquivo (arquivados inclusive), de
 * todas as casas. Das casas de onde saiu vêm o arquivo, o nome da casa e o que
 * está na própria nota; a despesa não.
 */
export async function listarMeus(db: Consulta, pessoaId: number) {
  const { rows } = await db.query(
    `SELECT ${COLUNAS}, ca.nome AS casa_nome, (cp.pessoa_id IS NOT NULL) AS sou_membro,
            CASE WHEN cp.pessoa_id IS NOT NULL THEN COALESCE(NULLIF(d.descricao, ''), cat.nome) END AS despesa_descricao,
            CASE WHEN cp.pessoa_id IS NOT NULL THEN d.data::text END AS despesa_data
       FROM comprovantes c
       JOIN casas ca ON ca.id = c.casa_id
       LEFT JOIN casa_pessoas cp ON cp.casa_id = c.casa_id AND cp.pessoa_id = $1
       LEFT JOIN compras d ON d.id = c.compra_id
       LEFT JOIN categorias cat ON cat.id = d.categoria_id
      WHERE c.enviado_por_id = $1 AND c.descartado_em IS NULL
      ORDER BY c.created_at DESC, c.id DESC`,
    [pessoaId]
  );
  return rows.map((r) => ({
    ...r,
    compra_id: r.sou_membro ? r.compra_id : null,
    privado_de_outro: false,
    sou_dono: true,
    pode_editar: r.sou_membro,
    pode_apagar: true,
  }));
}

export type FiltroLista = { casaId: number; compraId?: number; caixa?: boolean; ligados?: boolean; incluirInativos?: boolean; etiqueta?: string };

// só na lista dos ligados: qual despesa é, para a pessoa achar
const COLUNAS_DA_DESPESA = `,
  (SELECT COALESCE(NULLIF(d.descricao, ''), cat.nome) FROM compras d LEFT JOIN categorias cat ON cat.id = d.categoria_id WHERE d.id = c.compra_id) AS despesa_descricao,
  (SELECT d.data::text FROM compras d WHERE d.id = c.compra_id) AS despesa_data`;

/** Comprovantes de uma casa: os de uma compra, a caixa de entrada (sem compra), os ligados a despesas ou todos. */
export async function listar(db: Consulta, pessoaId: number, f: FiltroLista) {
  const papel = await exigirMembro(db, pessoaId, f.casaId);
  const params: unknown[] = [f.casaId];
  let onde = 'c.casa_id = $1';
  // o que foi apagado para sempre não é arquivo: não tem mais o que mostrar
  onde += ' AND c.descartado_em IS NULL';
  if (!f.incluirInativos) onde += ' AND c.ativo';
  let posicaoDaCompra = 0;
  if (f.compraId !== undefined) {
    params.push(f.compraId);
    posicaoDaCompra = params.length;
    // compra paga por mais de um meio: o comprovante vale para o conjunto e aparece em todas as partes ativas
    onde += ` AND (c.compra_id = $${params.length} OR c.compra_id IN (
      SELECT g.id FROM compras g WHERE g.status = 'ativa' AND g.grupo_id IS NOT NULL
         AND g.grupo_id = (SELECT grupo_id FROM compras WHERE id = $${params.length})))`;
  }
  if (f.caixa) onde += ' AND c.compra_id IS NULL';
  if (f.ligados) onde += ' AND c.compra_id IS NOT NULL';
  const colunas = (f.ligados ? COLUNAS + COLUNAS_DA_DESPESA : COLUNAS)
    + (f.compraId !== undefined ? `, (c.compra_id IS DISTINCT FROM $${posicaoDaCompra}) AS de_outra_parte` : '');
  const ordem = f.ligados ? 'despesa_data DESC, c.id DESC' : 'c.created_at DESC, c.id DESC';
  const { rows } = await db.query(`SELECT ${colunas} FROM comprovantes c WHERE ${onde} ORDER BY ${ordem}`, params);
  return rows
    // privado de outro: some da caixa de entrada; ligado a uma despesa, aparece só como "existe"
    // nos ligados, é a lista para cuidar dos arquivos: o privado de outro fica só dentro da despesa
    .filter((r) => podeVer(r, pessoaId) || (r.compra_id !== null && !f.ligados))
    // por etiqueta: só o que a pessoa pode ver (o privado de outro não tem etiqueta para mostrar)
    .filter((r) => !f.etiqueta || (podeVer(r, pessoaId) && (r.etiquetas as string[]).some((t) => chaveDaEtiqueta(t) === chaveDaEtiqueta(f.etiqueta!))))
    .map((r) => (podeVer(r, pessoaId) ? { ...r, privado_de_outro: false, sou_dono: r.enviado_por_id === pessoaId, pode_editar: r.enviado_por_id === pessoaId || papel === 'admin', pode_apagar: r.enviado_por_id === pessoaId } : apenasExistencia(r)));
}

/**
 * As etiquetas que a pessoa já usou (as dela, nunca as de outros), da mais usada para a menos. Sem filtro,
 * de todas as casas (sugestões ao marcar); com casa, só o que há nela (a tela e a exportação).
 */
export async function etiquetasUsadas(db: Consulta, pessoaId: number, f: { casaId?: number; soAtivos?: boolean } = {}): Promise<{ etiqueta: string; total: number }[]> {
  const { rows } = await db.query(
    `SELECT t AS etiqueta, count(*)::int AS total, min(c.created_at) AS desde
       FROM comprovantes c, unnest(c.etiquetas) AS t
      WHERE c.enviado_por_id = $1 AND c.descartado_em IS NULL
        AND ($2::int IS NULL OR c.casa_id = $2) AND (NOT $3::boolean OR c.ativo)
      GROUP BY t`,
    [pessoaId, f.casaId ?? null, f.soAtivos ?? false]
  );
  // "médico" e "Médico" são a mesma etiqueta: soma e fica a grafia mais antiga
  const porChave = new Map<string, { etiqueta: string; total: number; desde: number }>();
  for (const r of rows) {
    const k = chaveDaEtiqueta(r.etiqueta);
    const desde = new Date(r.desde).getTime();
    const atual = porChave.get(k);
    if (!atual) porChave.set(k, { etiqueta: r.etiqueta, total: r.total, desde });
    else {
      atual.total += r.total;
      if (desde < atual.desde) { atual.etiqueta = r.etiqueta; atual.desde = desde; }
    }
  }
  return [...porChave.values()]
    .sort((a, b) => b.total - a.total || a.etiqueta.localeCompare(b.etiqueta, 'pt-BR'))
    .map(({ etiqueta, total }) => ({ etiqueta, total }));
}

/**
 * Define as etiquetas do comprovante (a lista inteira). Só quem enviou. A grafia
 * segue a que a pessoa já usou ("medico" vira "Médico" se "Médico" já existe).
 */
export async function definirEtiquetas(db: Consulta, pessoaId: number, id: number, valor: unknown) {
  const lida = lerEtiquetas(valor);
  if ('erro' in lida) throw new ErroComprovante(400, lida.erro);
  const a = await acessar(db, pessoaId, id);
  if (a.descartado_em) throw new ErroComprovante(410, 'O arquivo deste comprovante foi apagado');
  if (a.enviado_por_id !== pessoaId) throw new ErroComprovante(403, 'Só quem enviou o comprovante muda as etiquetas');
  const conhecidas = new Map((await etiquetasUsadas(db, pessoaId)).map((e) => [chaveDaEtiqueta(e.etiqueta), e.etiqueta]));
  const etiquetas = lida.etiquetas.map((t) => conhecidas.get(chaveDaEtiqueta(t)) ?? t);
  await db.query('UPDATE comprovantes SET etiquetas = $2 WHERE id = $1', [id, etiquetas]);
  return obter(db, pessoaId, id);
}

// Leitura da nota (OCR): no máximo N por hora por pessoa, para um toque repetido ou um erro
// não gastar o plano gratuito (500 páginas por mês).
export const LIMITE_DE_LEITURAS_POR_HORA = 30;
const leituras = new Map<number, number[]>();

/**
 * Lê a nota e SALVA o que achou (estabelecimento, data, valor, moeda), só nos campos vazios: a
 * leitura gasta uma página da cota, então não se perde se a janela for fechada, e a nota não é lida
 * de novo. Fica "a conferir" até a pessoa salvar ou descartar. Só quem enviou pede (a imagem vai a
 * um terceiro, a Microsoft). Se a leitura falhar, nada fica marcado e dá para tentar de novo.
 */
export async function lerNota(db: Consulta, armazenamento: Armazenamento, leitor: Leitor, pessoaId: number, id: number, agora = Date.now()) {
  const a = await acessar(db, pessoaId, id);
  if (a.descartado_em) throw new ErroComprovante(410, 'O arquivo deste comprovante foi apagado');
  if (a.enviado_por_id !== pessoaId) throw new ErroComprovante(403, 'Só quem enviou o comprovante pede a leitura da nota');

  const recentes = (leituras.get(pessoaId) ?? []).filter((t) => agora - t < 60 * 60 * 1000);
  if (recentes.length >= LIMITE_DE_LEITURAS_POR_HORA) throw new ErroComprovante(429, 'Muitas leituras seguidas. Tente de novo daqui a pouco.');

  // reserva a leitura antes de chamar a Azure: dois toques não gastam duas páginas
  const { rows: reservada } = await db.query('UPDATE comprovantes SET lido_em = now() WHERE id = $1 AND lido_em IS NULL RETURNING id', [id]);
  if (reservada.length === 0) throw new ErroComprovante(409, 'Esta nota já foi lida. Veja os dados da nota.');
  leituras.set(pessoaId, [...recentes, agora]);

  let lidos: CandidatosDaNota;
  try {
    const { rows } = await db.query('SELECT pais FROM casas WHERE id = $1', [a.casa_id]);
    const bytes = await armazenamento.ler(a.chave_arquivo);
    lidos = await leitor.ler(bytes, a.tipo_conteudo, localeDoPais(rows[0]?.pais ?? ''));
  } catch (err) {
    await db.query('UPDATE comprovantes SET lido_em = NULL WHERE id = $1', [id]);
    throw err;
  }

  // só preenche o que está vazio; a moeda acompanha o valor
  const { rows: atual } = await db.query('SELECT valor, data_documento, estabelecimento FROM comprovantes WHERE id = $1', [id]);
  const preencher: [string, unknown][] = [];
  if (atual[0].estabelecimento == null && lidos.estabelecimento != null) preencher.push(['estabelecimento', lidos.estabelecimento]);
  if (atual[0].data_documento == null && lidos.data_documento != null) preencher.push(['data_documento', lidos.data_documento]);
  if (atual[0].valor == null && lidos.valor != null) preencher.push(['valor', lidos.valor], ['moeda', lidos.moeda]);
  const sets = preencher.map(([campo], i) => `${campo} = $${i + 3}`);
  await db.query(
    `UPDATE comprovantes SET leitura_preencheu = $2, leitura_conferida_em = NULL${sets.length ? ', ' + sets.join(', ') : ''} WHERE id = $1`,
    [id, preencher.map(([campo]) => campo), ...preencher.map(([, v]) => v)]
  );
  return obter(db, pessoaId, id);
}

/** "Descartar leitura": apaga o que a leitura preencheu (e só isso). A nota continua marcada como lida. */
export async function descartarLeitura(db: Consulta, pessoaId: number, id: number) {
  const a = await acessar(db, pessoaId, id);
  if (!a.podeEditar) throw new ErroComprovante(403, 'Você não tem permissão para editar este comprovante');
  const { rows } = await db.query('SELECT lido_em, leitura_conferida_em, leitura_preencheu FROM comprovantes WHERE id = $1', [id]);
  if (!rows[0].lido_em || rows[0].leitura_conferida_em) throw new ErroComprovante(409, 'Não há leitura a descartar');
  const campos = (rows[0].leitura_preencheu as string[]).filter((c) => ['estabelecimento', 'data_documento', 'valor', 'moeda'].includes(c));
  const sets = campos.map((c) => `${c} = NULL`);
  await db.query(`UPDATE comprovantes SET leitura_preencheu = '{}', leitura_conferida_em = now()${sets.length ? ', ' + sets.join(', ') : ''} WHERE id = $1`, [id]);
  return obter(db, pessoaId, id);
}

/** URL pré-assinada de poucos minutos, depois de checar a casa. */
export async function urlDoArquivo(db: Consulta, armazenamento: Armazenamento, pessoaId: number, id: number) {
  const a = await acessar(db, pessoaId, id, { mesmoDeFora: true });
  if (a.descartado_em) throw new ErroComprovante(410, 'O arquivo deste comprovante foi apagado');
  const extensao = a.chave_arquivo.split('.').pop() ?? 'bin';
  const url = await armazenamento.urlParaVer(a.chave_arquivo, nomeParaDownload(a.nome_original, extensao), a.tipo_conteudo);
  return { url };
}

/** Edita a sugestão (o que a nota diz). Quem enviou ou admin da casa. */
export async function atualizarSugestao(db: Consulta, pessoaId: number, id: number, sugestao: Sugestao) {
  const a = await acessar(db, pessoaId, id);
  if (!a.podeEditar) throw new ErroComprovante(403, 'Você não tem permissão para editar este comprovante');
  if (!a.ativo) throw new ErroComprovante(400, 'Este comprovante está desativado');
  const campos = Object.keys(sugestao) as (keyof Sugestao)[];
  if (campos.length > 0) {
    const sets = campos.map((c, i) => `${c} = $${i + 2}`).join(', ');
    // salvar os dados é conferir a leitura
    await db.query(
      `UPDATE comprovantes SET ${sets}, leitura_conferida_em = CASE WHEN lido_em IS NULL THEN NULL ELSE COALESCE(leitura_conferida_em, now()) END WHERE id = $1`,
      [id, ...campos.map((c) => sugestao[c])]
    );
  }
  return obter(db, pessoaId, id);
}

/** Liga a uma compra da mesma casa, ou desliga (null: volta para a caixa de entrada). Qualquer membro. */
export async function vincular(db: Consulta, pessoaId: number, id: number, compraId: number | null) {
  const a = await acessar(db, pessoaId, id);
  if (!a.ativo) throw new ErroComprovante(400, 'Este comprovante está desativado');
  if (compraId !== null) await exigirCompraDaCasa(db, compraId, a.casa_id);
  await db.query('UPDATE comprovantes SET compra_id = $2 WHERE id = $1', [id, compraId]);
  return obter(db, pessoaId, id);
}

/**
 * Apaga o arquivo e os dados lidos da nota (valor, data, estabelecimento,
 * emitente, observação, nome). A linha fica, ligada à despesa, que continua.
 * Transação do chamador: o banco muda primeiro e o arquivo sai por último; se
 * apagar do armazenamento falhar, o erro sobe e o banco volta atrás.
 */
async function apagarArquivoEDados(
  db: Consulta,
  armazenamento: Armazenamento,
  id: number,
  motivo: 'usuario' | 'retencao',
  pessoaId: number | null,
  // sem transação (rotina de retenção): apaga o arquivo antes; se o banco falhar, a linha ainda diz
  // que existe e a próxima rodada termina o serviço (apagar de novo não dá erro)
  arquivoPrimeiro = false
) {
  if (arquivoPrimeiro) {
    const { rows: antes } = await db.query('SELECT chave_arquivo FROM comprovantes WHERE id = $1 AND descartado_em IS NULL', [id]);
    if (antes.length === 0) return false;
    await armazenamento.apagar(antes[0].chave_arquivo);
  }
  const { rows } = await db.query(
    `UPDATE comprovantes SET
        ativo = false,
        desativado_em = COALESCE(desativado_em, now()),
        desativado_por_id = COALESCE(desativado_por_id, $3),
        descartado_em = now(), descartado_motivo = $2,
        valor = NULL, moeda = NULL, data_documento = NULL, estabelecimento = NULL,
        documento_emitente = NULL, observacao = NULL, nome_original = NULL,
        chave_acesso = NULL, url_consulta = NULL, etiquetas = '{}', leitura_preencheu = '{}'
      WHERE id = $1 AND descartado_em IS NULL
      RETURNING chave_arquivo`,
    [id, motivo, pessoaId]
  );
  if (rows.length === 0) return false;
  if (!arquivoPrimeiro) await armazenamento.apagar(rows[0].chave_arquivo);
  return true;
}

/**
 * Descarte definitivo pedido pela pessoa. Só quem enviou, mesmo fora da casa;
 * quem administra a casa pode arquivar (tirar da lista). Não tem volta: o app
 * oferece a exportação antes.
 */
export async function descartar(db: Consulta, armazenamento: Armazenamento, pessoaId: number, id: number) {
  const a = await acessar(db, pessoaId, id, { mesmoDeFora: true });
  if (a.enviado_por_id !== pessoaId) throw new ErroComprovante(403, 'Só quem enviou apaga o arquivo para sempre. Quem administra a casa pode arquivar, para tirar da lista.');
  await apagarArquivoEDados(db, armazenamento, id, 'usuario', pessoaId);
}

export type VencidoPelaRetencao = { id: number; casa_id: number; ano_da_despesa: number; retencao_anos: number };

/**
 * Comprovantes cujo prazo acabou: o ano da despesa (ou da nota, ou do envio)
 * mais os anos de retenção da casa já fechou. Lançado em 2026 com 5 anos: vale
 * até 31/12/2031 e entra aqui a partir de 01/01/2032. Inclui os que a pessoa
 * já "excluiu" (desativou) mas cujo arquivo ainda existe.
 */
export async function vencidosPelaRetencao(db: Consulta, hoje: Date = new Date()): Promise<VencidoPelaRetencao[]> {
  const { rows } = await db.query(
    `SELECT * FROM (
       SELECT cm.id, cm.casa_id, ca.retencao_comprovantes_anos AS retencao_anos,
              EXTRACT(year FROM COALESCE(c.data, cm.data_documento, (cm.created_at AT TIME ZONE 'America/Sao_Paulo')::date))::int AS ano_da_despesa
         FROM comprovantes cm
         JOIN casas ca ON ca.id = cm.casa_id
         LEFT JOIN compras c ON c.id = cm.compra_id
        WHERE cm.descartado_em IS NULL
     ) x
     WHERE x.ano_da_despesa + x.retencao_anos < $1
     ORDER BY x.id`,
    [hoje.getFullYear()]
  );
  return rows;
}

/** Apaga o que venceu (ou só conta, sem `aplicar`). Devolve o que apagou. */
export async function aplicarRetencao(db: Consulta, armazenamento: Armazenamento, opcoes: { hoje?: Date; aplicar: boolean }) {
  const vencidos = await vencidosPelaRetencao(db, opcoes.hoje);
  if (!opcoes.aplicar) return { vencidos, apagados: 0 };
  let apagados = 0;
  for (const v of vencidos) {
    if (await apagarArquivoEDados(db, armazenamento, v.id, 'retencao', null, true)) apagados++;
  }
  return { vencidos, apagados };
}

/** "Arquivar" (antes "excluir") é desativar: o arquivo original fica guardado e dá para voltar. Quem enviou ou admin da casa. */
export async function desativar(db: Consulta, pessoaId: number, id: number) {
  const a = await acessar(db, pessoaId, id);
  if (!a.podeEditar) throw new ErroComprovante(403, 'Você não tem permissão para excluir este comprovante');
  if (!a.ativo) return;
  await db.query('UPDATE comprovantes SET ativo = false, desativado_em = now(), desativado_por_id = $2 WHERE id = $1', [id, pessoaId]);
}

/** Tira do arquivo e volta para a lista (e para a caixa de entrada, se não tem despesa). O que já foi apagado para sempre não volta. */
export async function desarquivar(db: Consulta, pessoaId: number, id: number) {
  const a = await acessar(db, pessoaId, id);
  if (!a.podeEditar) throw new ErroComprovante(403, 'Você não tem permissão para desarquivar este comprovante');
  if (a.descartado_em) throw new ErroComprovante(410, 'O arquivo deste comprovante foi apagado e não volta');
  if (a.ativo) return obter(db, pessoaId, id);
  await db.query('UPDATE comprovantes SET ativo = true, desativado_em = NULL, desativado_por_id = NULL WHERE id = $1', [id]);
  return obter(db, pessoaId, id);
}

/** Preferência da pessoa nesta casa: a visibilidade dos comprovantes que ela enviar daqui em diante. */
export async function preferenciaDeVisibilidade(db: Consulta, pessoaId: number, casaId: number): Promise<{ visibilidade_padrao: Visibilidade }> {
  const { rows } = await db.query('SELECT comprovante_visibilidade_padrao AS v FROM casa_pessoas WHERE casa_id = $1 AND pessoa_id = $2', [casaId, pessoaId]);
  if (rows.length === 0) throw new ErroComprovante(403, 'Você não é membro desta casa');
  return { visibilidade_padrao: rows[0].v };
}

/** Muda a preferência. Vale só para os envios novos: o que já foi enviado não muda. */
export async function definirPreferenciaDeVisibilidade(db: Consulta, pessoaId: number, casaId: number, visibilidade: unknown): Promise<{ visibilidade_padrao: Visibilidade }> {
  if (typeof visibilidade !== 'string' || !(VISIBILIDADES as readonly string[]).includes(visibilidade)) {
    throw new ErroComprovante(400, `visibilidade deve ser uma de: ${VISIBILIDADES.join(', ')}`);
  }
  await preferenciaDeVisibilidade(db, pessoaId, casaId);
  await db.query('UPDATE casa_pessoas SET comprovante_visibilidade_padrao = $3 WHERE casa_id = $1 AND pessoa_id = $2', [casaId, pessoaId, visibilidade]);
  return { visibilidade_padrao: visibilidade as Visibilidade };
}

/** Compartilhar com a casa ou voltar para privado. Só quem enviou decide (nem o admin). */
export async function definirVisibilidade(db: Consulta, pessoaId: number, id: number, visibilidade: unknown) {
  if (typeof visibilidade !== 'string' || !(VISIBILIDADES as readonly string[]).includes(visibilidade)) {
    throw new ErroComprovante(400, `visibilidade deve ser uma de: ${VISIBILIDADES.join(', ')}`);
  }
  const a = await acessar(db, pessoaId, id, { mesmoDeFora: true });
  if (a.enviado_por_id !== pessoaId) throw new ErroComprovante(403, 'Só quem enviou o comprovante decide quem pode vê-lo');
  if (a.papel === null && visibilidade !== 'privado') throw new ErroComprovante(403, 'Você saiu desta casa: só dá para tornar o comprovante privado', 'fora_da_casa');
  await db.query('UPDATE comprovantes SET visibilidade = $2 WHERE id = $1', [id, visibilidade]);
  return obter(db, pessoaId, id);
}

/**
 * Despesas da casa que combinam com a nota (C2) e o que a nota já diz para
 * abrir uma despesa nova. Qualquer membro da casa. A nota precisa ter valor;
 * sem ele, devolve vazio e o app pede para preencher os dados.
 */
export async function sugerirDespesas(db: Consulta, pessoaId: number, id: number) {
  const a = await acessar(db, pessoaId, id);
  const { rows: notas } = await db.query(
    `SELECT valor, moeda, data_documento::text AS data_documento, estabelecimento FROM comprovantes WHERE id = $1`,
    [id]
  );
  const nota: NotaParaConciliar = {
    valor: notas[0].valor == null ? null : Number(notas[0].valor),
    moeda: notas[0].moeda,
    data_documento: notas[0].data_documento,
    estabelecimento: notas[0].estabelecimento,
  };
  const preenchimento = preenchimentoParaCriar(nota);
  if (nota.valor == null) return { candidatas: [], preenchimento, motivo_sem_sugestao: 'sem_valor' as const };

  // janela de datas no banco; o valor e o nome são conferidos nas regras puras
  const params: unknown[] = [a.casa_id, a.compra_id];
  const janela = nota.data_documento
    ? (params.push(nota.data_documento, JANELA_DIAS), 'c.data BETWEEN $3::date - $4::int AND $3::date + $4::int')
    : (params.push(DIAS_SEM_DATA), 'c.data >= CURRENT_DATE - $3::int');
  const { rows } = await db.query(
    `SELECT c.id, c.data::text AS data, c.descricao, cat.nome AS categoria_nome, c.moeda_original, c.valor_original, c.total_parcelas,
            (SELECT sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id) AS valor,
            EXISTS (SELECT 1 FROM comprovantes x WHERE x.compra_id = c.id AND x.ativo) AS ja_tem_comprovante
       FROM compras c
       LEFT JOIN categorias cat ON cat.id = c.categoria_id
      WHERE c.casa_id = $1 AND c.status = 'ativa' AND c.id IS DISTINCT FROM $2 AND ${janela}`,
    params
  );
  const despesas: DespesaParaConciliar[] = rows.map((r) => ({
    id: r.id,
    data: r.data,
    descricao: r.descricao,
    categoria_nome: r.categoria_nome,
    valor: Number(r.valor),
    moeda_original: r.moeda_original,
    valor_original: r.valor_original == null ? null : Number(r.valor_original),
    total_parcelas: r.total_parcelas,
    ja_tem_comprovante: r.ja_tem_comprovante,
  }));
  return { candidatas: candidatas(nota, despesas), preenchimento, motivo_sem_sugestao: null };
}

export type FiltroExportacao = { casaId: number; de: string; ate: string; categoriaId?: number; pessoaId?: number; incluirArquivados?: boolean; etiquetas?: string[] };

/**
 * Comprovantes ativos da casa no período, com os dados da despesa ligada.
 * O período vale pela data da despesa; sem despesa, pela data da nota; sem
 * data, pelo dia do envio. Categoria e pessoa filtram pela despesa (a nota
 * sem despesa fica de fora quando um deles é pedido). Qualquer membro.
 * Lança antes de gravar qualquer byte (404 sem nada; 413 se passar do limite).
 */
export async function prepararExportacao(db: Consulta, pessoaId: number, f: FiltroExportacao): Promise<LinhaExportacao[]> {
  await exigirMembro(db, pessoaId, f.casaId);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.de) || !/^\d{4}-\d{2}-\d{2}$/.test(f.ate)) throw new ErroComprovante(400, 'de e ate devem estar no formato AAAA-MM-DD');
  if (f.de > f.ate) throw new ErroComprovante(400, 'de deve ser anterior ou igual a ate');

  const params: unknown[] = [f.casaId, f.de, f.ate, pessoaId];
  let filtros = '';
  if (f.categoriaId !== undefined) filtros += ` AND c.categoria_id = $${params.push(f.categoriaId)}`;
  if (f.pessoaId !== undefined) filtros += ` AND c.pessoa_id = $${params.push(f.pessoaId)}`;

  const { rows } = await db.query(
    `SELECT * FROM (
       SELECT cm.id, cm.chave_arquivo, cm.nome_original, cm.tipo_conteudo, cm.tamanho_bytes, cm.sha256,
              cm.valor, cm.moeda, cm.data_documento::text AS data_documento, cm.estabelecimento, cm.documento_emitente, cm.observacao, cm.chave_acesso, cm.etiquetas,
              (cm.created_at AT TIME ZONE 'America/Sao_Paulo')::date::text AS enviado_em, up.nome AS enviado_por, cm.ativo,
              c.id AS despesa_id, c.data::text AS despesa_data, c.descricao AS despesa_descricao, cat.nome AS categoria, pe.nome AS responsavel,
              (SELECT sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id) AS despesa_valor,
              c.moeda_original, c.valor_original, c.conversao,
              COALESCE(c.data, cm.data_documento, (cm.created_at AT TIME ZONE 'America/Sao_Paulo')::date)::text AS data_referencia
         FROM comprovantes cm
         LEFT JOIN compras c ON c.id = cm.compra_id
         LEFT JOIN categorias cat ON cat.id = c.categoria_id
         LEFT JOIN pessoas pe ON pe.id = c.pessoa_id
         LEFT JOIN pessoas up ON up.id = cm.enviado_por_id
        WHERE cm.casa_id = $1 AND cm.descartado_em IS NULL${f.incluirArquivados ? '' : ' AND cm.ativo'} AND (cm.visibilidade = 'casa' OR cm.enviado_por_id = $4)${filtros}
     ) x
     WHERE x.data_referencia BETWEEN $2 AND $3
     ORDER BY x.data_referencia, x.id`,
    params
  );
  const chavesPedidas = new Set((f.etiquetas ?? []).map(chaveDaEtiqueta));
  const linhas = comoLinhas(rows
    // filtro por etiqueta: a nota entra se tem pelo menos uma das pedidas
    .filter((r) => chavesPedidas.size === 0 || (r.etiquetas as string[]).some((t) => chavesPedidas.has(chaveDaEtiqueta(t)))));
  if (linhas.length === 0) throw new ErroComprovante(404, 'Nenhum comprovante neste período.');
  return dentroDoLimite(linhas, 'Escolha um período menor.');
}

const comoLinhas = (rows: any[]): LinhaExportacao[] =>
  rows.map((r) => ({
    ...r,
    valor: r.valor == null ? null : Number(r.valor),
    despesa_valor: r.despesa_valor == null ? null : Number(r.despesa_valor),
    valor_original: r.valor_original == null ? null : Number(r.valor_original),
  }));

function dentroDoLimite(linhas: LinhaExportacao[], saida: string) {
  const bytes = linhas.reduce((t, l) => t + l.tamanho_bytes, 0);
  if (linhas.length > LIMITE_ARQUIVOS || bytes > LIMITE_BYTES) {
    throw new ErroComprovante(413, `São ${linhas.length} comprovantes (${Math.round(bytes / 1024 / 1024)} MB): o pacote aceita até ${LIMITE_ARQUIVOS} arquivos e ${LIMITE_BYTES / 1024 / 1024} MB. ${saida}`);
  }
  return linhas;
}

/**
 * Tudo o que a pessoa enviou (arquivados inclusive), de uma casa ou de todas.
 * Das casas de onde saiu, sem os dados da despesa.
 */
export async function prepararExportacaoDosMeus(db: Consulta, pessoaId: number, casaId?: number): Promise<LinhaExportacao[]> {
  const { rows } = await db.query(
    `SELECT cm.id, cm.chave_arquivo, cm.nome_original, cm.tipo_conteudo, cm.tamanho_bytes, cm.sha256,
            cm.valor, cm.moeda, cm.data_documento::text AS data_documento, cm.estabelecimento, cm.documento_emitente, cm.observacao, cm.chave_acesso, cm.etiquetas,
            (cm.created_at AT TIME ZONE 'America/Sao_Paulo')::date::text AS enviado_em, up.nome AS enviado_por, cm.ativo, ca.nome AS casa,
            c.id AS despesa_id, c.data::text AS despesa_data, c.descricao AS despesa_descricao, cat.nome AS categoria, pe.nome AS responsavel,
            (SELECT sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id) AS despesa_valor,
            c.moeda_original, c.valor_original, c.conversao,
            COALESCE(c.data, cm.data_documento, (cm.created_at AT TIME ZONE 'America/Sao_Paulo')::date)::text AS data_referencia
       FROM comprovantes cm
       JOIN casas ca ON ca.id = cm.casa_id
       LEFT JOIN casa_pessoas cp ON cp.casa_id = cm.casa_id AND cp.pessoa_id = $1
       -- a despesa só vem de casa onde a pessoa ainda está
       LEFT JOIN compras c ON c.id = cm.compra_id AND cp.pessoa_id IS NOT NULL
       LEFT JOIN categorias cat ON cat.id = c.categoria_id
       LEFT JOIN pessoas pe ON pe.id = c.pessoa_id
       LEFT JOIN pessoas up ON up.id = cm.enviado_por_id
      WHERE cm.enviado_por_id = $1 AND cm.descartado_em IS NULL AND ($2::int IS NULL OR cm.casa_id = $2)
      ORDER BY data_referencia, cm.id`,
    [pessoaId, casaId ?? null]
  );
  if (rows.length === 0) throw new ErroComprovante(404, 'Você não tem comprovantes guardados.');
  return dentroDoLimite(comoLinhas(rows), 'Baixe uma casa de cada vez.');
}

/**
 * Escreve o ZIP em fluxo (um arquivo por vez na memória): os originais, com
 * o SHA-256 conferido contra o guardado, e o índice.csv no fim, que diz se
 * algum arquivo foi alterado ou sumiu do armazenamento. Devolve quando o ZIP
 * termina de ser escrito em `destino`.
 */
export async function escreverPacote(linhas: LinhaExportacao[], armazenamento: Armazenamento, destino: Writable, opcoes: { pastas?: boolean; etiquetasPedidas?: string[] } = {}): Promise<void> {
  const zip = archiver('zip', { zlib: { level: 1 } }); // foto e PDF já vêm comprimidos
  const terminou = new Promise<void>((resolve, reject) => {
    zip.on('error', reject);
    destino.on('error', reject);
    destino.on('close', resolve);
    destino.on('finish', resolve);
  });
  zip.pipe(destino);

  const indice: { linha: LinhaExportacao; arquivo: string; conferencia: Conferencia; pastas: string[] }[] = [];
  for (const linha of linhas) {
    // com pastas, a nota vai em cada pasta das suas etiquetas (o arquivo é lido uma vez só)
    const caminhos = caminhosNoZip(nomeNoZip(linha), linha.etiquetas, !!opcoes.pastas, opcoes.etiquetasPedidas);
    let conferencia: Conferencia = 'ok';
    try {
      const bytes = await armazenamento.ler(linha.chave_arquivo);
      if (sha256(bytes) !== linha.sha256) conferencia = 'ARQUIVO ALTERADO';
      for (const caminho of caminhos) zip.append(bytes, { name: caminho });
    } catch {
      conferencia = 'ARQUIVO AUSENTE';
    }
    indice.push({ linha, arquivo: caminhos[0], conferencia, pastas: opcoes.pastas ? caminhos.map((c) => c.slice(0, c.lastIndexOf('/'))) : [] });
  }
  zip.append(Buffer.from(csvDoIndice(indice), 'utf8'), { name: 'indice.csv' });
  await zip.finalize();
  await terminou;
}
