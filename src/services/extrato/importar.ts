// Grava um extrato lido: o lote, as linhas novas e a passagem das já vistas.
// Não abre transação: quem chama faz BEGIN/COMMIT (a rota) ou BEGIN/ROLLBACK
// (o teste contra o banco).
//
// Identidade da linha (plano, seção 4), por ordem:
// 1. mesmo fitid na mesma conta → mesma linha;
// 2. mesma chave natural → mesma linha, salvo se as duas têm fitid e eles
//    diferem: aí são movimentos distintos que só coincidiram na chave, e a
//    nova ganha o fitid na chave para não colidir.
// Linha já vista mantém a decisão; os campos que estavam vazios são
// completados (ex.: TXT do Itaú depois do OFX traz ação e favorecido).

import { chaveParaParear, formatosParceiros, parearEntreFormatos } from './entreFormatos';
import { chaveMemoria } from './normalizar';
import { descricaoParaGravar } from './nubank';
import { chaveDaConta, contasConhecidas } from './paresDeTransferencia';
import { ehParaATitular } from './titular';
import { podeConta } from './transferencia';
import { temDespesaSql } from './vinculos';
import type { ExtratoLido, LinhaComChave } from './tipos';

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export type ResumoImportacao = {
  importacao: {
    id: number;
    cartao_conta_id: number;
    formato: string;
    nome_arquivo: string | null;
    periodo_inicio: string | null;
    periodo_fim: string | null;
    total_lidas: number;
    total_novas: number;
    total_ja_vistas: number;
    total_ja_resolvidas: number;
    total_saldos: number;
    total_ilegiveis: number;
    linhas_ilegiveis: unknown[];
    created_at: string;
  };
  avisos: string[];
};

/** Bloqueio por conta: duas importações da mesma conta ao mesmo tempo esperam uma pela outra. */
const CHAVE_BLOQUEIO = 72011;

function emReais(centavos: number): string {
  const sinal = centavos < 0 ? '-' : '';
  const abs = Math.abs(centavos);
  return `${sinal}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function periodoDoArquivo(lido: ExtratoLido): { inicio: string | null; fim: string | null } {
  if (lido.periodo) return lido.periodo;
  const datas = lido.linhas.map((l) => l.dataLancamento).sort();
  return { inicio: datas[0] ?? null, fim: datas[datas.length - 1] ?? null };
}

async function avisosDaConta(db: Consulta, cartaoContaId: number, lido: ExtratoLido): Promise<string[]> {
  const { rows } = await db.query(
    `SELECT banco, final_conta FROM importacoes_extrato
      WHERE cartao_conta_id = $1 AND (banco IS NOT NULL OR final_conta IS NOT NULL)
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    [cartaoContaId]
  );
  if (rows.length === 0) return [];
  const anterior = rows[0];
  const bancoDiferente = anterior.banco && lido.conta.banco && anterior.banco !== lido.conta.banco;
  const contaDiferente = anterior.final_conta && lido.conta.finalConta && anterior.final_conta !== lido.conta.finalConta;
  return bancoDiferente || contaDiferente
    ? ['Este arquivo parece ser de outra conta: o banco ou o final da conta é diferente da importação anterior. Confira se escolheu a conta certa.']
    : [];
}

type Existente = { id: number; fitid: string | null; resolvido: boolean };

async function buscarExistente(db: Consulta, cartaoContaId: number, linha: LinhaComChave): Promise<{ existente: Existente | null; chave: string }> {
  const colunas = `id, fitid, (${temDespesaSql('movimentos_bancarios')} OR receita_id IS NOT NULL OR motivo_sem_lancamento IS NOT NULL OR acerto_pagamento_id IS NOT NULL OR transferencia_id IS NOT NULL) AS resolvido`;

  if (linha.fitid) {
    const { rows } = await db.query(
      `SELECT ${colunas} FROM movimentos_bancarios WHERE cartao_conta_id = $1 AND fitid = $2`,
      [cartaoContaId, linha.fitid]
    );
    if (rows.length > 0) return { existente: rows[0], chave: linha.chaveNatural };
  }

  const { rows } = await db.query(
    `SELECT ${colunas} FROM movimentos_bancarios WHERE cartao_conta_id = $1 AND chave_natural = $2`,
    [cartaoContaId, linha.chaveNatural]
  );
  if (rows.length === 0) return { existente: null, chave: linha.chaveNatural };

  const encontrada: Existente = rows[0];
  if (encontrada.fitid && linha.fitid && encontrada.fitid !== linha.fitid) {
    return { existente: null, chave: `${linha.chaveNatural}|${linha.fitid}` };
  }
  return { existente: encontrada, chave: linha.chaveNatural };
}

/**
 * Linhas que já vieram por um formato parceiro (PDF × TXT/OFX do Itaú) e que
 * o identificador e a chave não reconhecem. Só concorrem movimentos que
 * nenhuma outra linha deste arquivo reconhece.
 */
async function parearComOutroFormato(db: Consulta, cartaoContaId: number, lido: ExtratoLido): Promise<Map<number, Existente>> {
  const parceiros = formatosParceiros(lido.formato, lido.conta.banco);
  if (parceiros.length === 0 || lido.linhas.length === 0) return new Map();

  const reconhecidos = new Set<number>();
  const semPar: number[] = [];
  for (const [indice, linha] of lido.linhas.entries()) {
    const { existente } = await buscarExistente(db, cartaoContaId, linha);
    if (existente) reconhecidos.add(existente.id);
    else semPar.push(indice);
  }

  const { rows } = await db.query(
    `SELECT m.id, m.fitid, (${temDespesaSql('m')} OR m.receita_id IS NOT NULL OR m.motivo_sem_lancamento IS NOT NULL OR m.acerto_pagamento_id IS NOT NULL OR m.transferencia_id IS NOT NULL) AS resolvido,
            m.data_lancamento::text AS data, m.parcela_numero, round(m.valor * 100)::int AS centavos,
            concat_ws(' ', m.contraparte, m.descricao) AS texto
       FROM movimentos_bancarios m
      WHERE m.cartao_conta_id = $1 AND m.data_lancamento = ANY($2::date[])
        AND EXISTS (SELECT 1 FROM importacao_movimentos im JOIN importacoes_extrato i ON i.id = im.importacao_id
                     WHERE im.movimento_id = m.id AND i.formato = ANY($3::text[]))`,
    [cartaoContaId, [...new Set(semPar.map((i) => lido.linhas[i].dataLancamento))], parceiros]
  );
  const candidatos = rows
    .filter((r) => !reconhecidos.has(r.id))
    .map((r) => ({ ...r, data: chaveParaParear(r.data, r.parcela_numero) }));
  const porId = new Map<number, Existente>(candidatos.map((r) => [r.id as number, r as Existente]));
  const pares = parearEntreFormatos(
    semPar.map((indice) => {
      const l = lido.linhas[indice];
      return { indice, data: chaveParaParear(l.dataLancamento, l.parcelaNumero), centavos: l.valorCentavos, texto: l.contraparte ?? l.descricao };
    }),
    candidatos
  );
  const resultado = new Map<number, Existente>();
  for (const [indice, id] of pares) {
    const existente = porId.get(id)!;
    // dois identificadores diferentes: são movimentos distintos
    const fitid = lido.linhas[indice].fitid;
    if (!(fitid && existente.fitid && fitid !== existente.fitid)) resultado.set(indice, existente);
  }
  return resultado;
}

/**
 * O banco e o final da conta do outro lado só ficam quando ela é de quem
 * importa: o nome é o da pessoa, ou é uma conta que ela já importa. Dados de
 * terceiros são descartados (minimização, LGPD).
 */
async function filtroDaOutraConta(db: Consulta, pessoaId: number, cartaoContaId: number, lido: ExtratoLido) {
  if (!lido.linhas.some((l) => l.outraConta)) return () => null;
  const { rows: pessoa } = await db.query('SELECT nome FROM pessoas WHERE id = $1', [pessoaId]);
  const { rows: contas } = await db.query(`SELECT cc.id FROM cartoes_contas cc WHERE ${podeConta('cc', '$1')}`, [pessoaId]);
  const conhecidas = await contasConhecidas(db, contas.map((c) => c.id));
  const minhas = new Set([...conhecidas].filter(([conta]) => conta !== cartaoContaId).flatMap(([, chaves]) => [...chaves]));
  return (linha: LinhaComChave) =>
    linha.outraConta && (ehParaATitular(linha, pessoa[0]?.nome ?? null) || minhas.has(chaveDaConta(linha.outraConta.banco, linha.outraConta.final)))
      ? linha.outraConta
      : null;
}

export async function importarExtrato(
  db: Consulta,
  params: { pessoaId: number; cartaoContaId: number; lido: ExtratoLido }
): Promise<ResumoImportacao> {
  const { pessoaId, cartaoContaId, lido } = params;

  await db.query('SELECT pg_advisory_xact_lock($1, $2)', [CHAVE_BLOQUEIO, cartaoContaId]);

  const avisos = await avisosDaConta(db, cartaoContaId, lido);
  const periodo = periodoDoArquivo(lido);
  const outraContaDe = await filtroDaOutraConta(db, pessoaId, cartaoContaId, lido);
  const doOutroFormato = await parearComOutroFormato(db, cartaoContaId, lido);

  const { rows: loteRows } = await db.query(
    `INSERT INTO importacoes_extrato
       (cartao_conta_id, importado_por_id, formato, nome_arquivo, banco, final_conta,
        periodo_inicio, periodo_fim, total_saldos, total_ilegiveis, linhas_ilegiveis,
        fatura_vencimento, fatura_total, saldos)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     RETURNING id`,
    [
      // o nome do arquivo (pode trazer o nome do titular) e o texto das linhas ilegíveis
      // não são gravados: só a posição e o motivo (minimização, LGPD, 01/12/2026)
      cartaoContaId, pessoaId, lido.formato, null,
      lido.conta.banco, lido.conta.finalConta, periodo.inicio, periodo.fim,
      lido.totalSaldos, lido.ilegiveis.length, JSON.stringify(lido.ilegiveis.map(({ posicao, motivo }) => ({ posicao, motivo }))),
      lido.fatura?.vencimento ?? null,
      lido.fatura?.totalCentavos != null ? emReais(lido.fatura.totalCentavos) : null,
      JSON.stringify(lido.saldos ?? []),
    ]
  );
  const importacaoId: number = loteRows[0].id;

  let novas = 0;
  let jaVistas = 0;
  let jaResolvidas = 0;

  for (const [indice, linha] of lido.linhas.entries()) {
    const busca = await buscarExistente(db, cartaoContaId, linha);
    const existente = busca.existente ?? doOutroFormato.get(indice) ?? null;
    const chave = busca.chave;
    const outra = outraContaDe(linha);
    let movimentoId: number;

    if (existente) {
      jaVistas++;
      if (existente.resolvido) jaResolvidas++;
      movimentoId = existente.id;
      await db.query(
        `UPDATE movimentos_bancarios SET
           fitid = COALESCE(fitid, $2),
           data_original = COALESCE(data_original, $3),
           hora_lancamento = COALESCE(hora_lancamento, $4),
           acao = COALESCE(acao, $5),
           contraparte = COALESCE(contraparte, $6),
           tipo_banco = COALESCE(tipo_banco, $7),
           parcela_numero = COALESCE(parcela_numero, $8),
           parcela_total = COALESCE(parcela_total, $9),
           moeda_original = COALESCE(moeda_original, $10),
           valor_original = COALESCE(valor_original, $11),
           outro_banco = COALESCE(outro_banco, $12),
           outra_conta_final = COALESCE(outra_conta_final, $13)
         WHERE id = $1`,
        [movimentoId, linha.fitid, linha.dataOriginal, linha.horaLancamento ?? null, linha.acao, linha.contraparte, linha.tipoBanco, linha.parcelaNumero ?? null, linha.parcelaTotal ?? null,
         linha.moedaOriginal ?? null, linha.valorOriginalCentavos != null ? emReais(linha.valorOriginalCentavos) : null,
         outra?.banco ?? null, outra?.final ?? null]
      );
    } else {
      novas++;
      const { rows } = await db.query(
        `INSERT INTO movimentos_bancarios
           (cartao_conta_id, chave_natural, fitid, data_lancamento, hora_lancamento, data_original, valor,
            descricao, acao, contraparte, tipo_banco, linha_original, primeira_importacao_id, chave_memoria,
            parcela_numero, parcela_total, moeda_original, valor_original, outro_banco, outra_conta_final)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
         RETURNING id`,
        [
          cartaoContaId, chave, linha.fitid, linha.dataLancamento, linha.horaLancamento ?? null, linha.dataOriginal,
          emReais(linha.valorCentavos), descricaoParaGravar(linha.descricao, linha.acao, linha.contraparte, lido.conta.banco), linha.acao, linha.contraparte, linha.tipoBanco,
          null, importacaoId, chaveMemoria(linha, lido.conta.banco),
          linha.parcelaNumero ?? null, linha.parcelaTotal ?? null,
          linha.moedaOriginal ?? null, linha.valorOriginalCentavos != null ? emReais(linha.valorOriginalCentavos) : null,
          outra?.banco ?? null, outra?.final ?? null,
        ]
      );
      movimentoId = rows[0].id;
    }

    await db.query(
      `INSERT INTO importacao_movimentos (importacao_id, movimento_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [importacaoId, movimentoId]
    );
  }

  const { rows } = await db.query(
    `UPDATE importacoes_extrato
        SET total_lidas = $2, total_novas = $3, total_ja_vistas = $4, total_ja_resolvidas = $5
      WHERE id = $1
      RETURNING id, cartao_conta_id, formato, nome_arquivo,
                periodo_inicio::text AS periodo_inicio, periodo_fim::text AS periodo_fim,
                total_lidas, total_novas, total_ja_vistas, total_ja_resolvidas, total_saldos,
                total_ilegiveis, linhas_ilegiveis, created_at,
                fatura_vencimento::text AS fatura_vencimento, fatura_total`,
    [importacaoId, lido.linhas.length, novas, jaVistas, jaResolvidas]
  );

  return { importacao: rows[0], avisos };
}
