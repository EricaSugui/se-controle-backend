// Pacote fiscal (P3, C4c): busca das despesas dedutíveis do período e o ZIP em
// fluxo. As regras de pasta, CSV e pendência estão em pacote.ts. Plano:
// se-controle-workspace, docs/planos/comprovantes.md, seção 13.

import archiver from 'archiver';
import type { Writable } from 'stream';
import type { Armazenamento } from '../comprovantes/armazenamento';
import { sha256 } from '../comprovantes/arquivo';
import { LIMITE_ARQUIVOS, LIMITE_BYTES } from '../comprovantes/exportacao';
import {
  caminhoNoPacote,
  csvIndiceFiscal,
  csvPrestadores,
  csvResumo,
  leiaMe,
  pendencias,
  type Conferencia,
  type LinhaFiscal,
} from './pacote';
import { ErroFiscal, exigirMembro } from './servico';

type Consulta = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export type FiltroPacote = { casaId: number; de: string; ate: string; beneficiarioId?: number };
export type PacotePronto = { pais: string; de: string; ate: string; linhas: LinhaFiscal[] };

/**
 * Despesas marcadas como dedutíveis no período (pela data da despesa), com os
 * comprovantes ativos de cada uma (uma linha por comprovante; uma só, sem
 * comprovante, se não tem). Qualquer membro da casa. Lança antes de qualquer
 * byte: 404 sem nada, 413 acima do limite.
 */
export async function prepararPacoteFiscal(db: Consulta, pessoaId: number, f: FiltroPacote): Promise<PacotePronto> {
  const { pais } = await exigirMembro(db, pessoaId, f.casaId);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.de) || !/^\d{4}-\d{2}-\d{2}$/.test(f.ate)) throw new ErroFiscal(400, 'de e ate devem estar no formato AAAA-MM-DD');
  if (f.de > f.ate) throw new ErroFiscal(400, 'de deve ser anterior ou igual a ate');

  const params: unknown[] = [f.casaId, f.de, f.ate, pessoaId];
  const filtro = f.beneficiarioId !== undefined ? ` AND c.beneficiario_id = $${params.push(f.beneficiarioId)}` : '';
  const { rows } = await db.query(
    `SELECT c.id AS despesa_id, c.data::text AS despesa_data, c.descricao AS despesa_descricao, cat.nome AS categoria, pe.nome AS pago_por,
            (SELECT sum(p.valor) FROM parcelas p WHERE p.compra_id = c.id) AS valor,
            c.moeda_original, c.valor_original, c.conversao,
            n.codigo AS natureza_codigo, n.nome AS natureza_nome, c.beneficiario_id, be.nome AS beneficiario_nome,
            cm.id AS cm_id, cm.chave_arquivo, cm.tipo_conteudo, cm.sha256, cm.tamanho_bytes,
            cm.estabelecimento, cm.documento_emitente, cm.valor AS cm_valor, cm.moeda AS cm_moeda, cm.data_documento::text AS cm_data
       FROM compras c
       JOIN naturezas_fiscais n ON n.id = c.natureza_fiscal_id
       LEFT JOIN categorias cat ON cat.id = c.categoria_id
       LEFT JOIN pessoas pe ON pe.id = c.pessoa_id
       LEFT JOIN pessoas be ON be.id = c.beneficiario_id
       LEFT JOIN comprovantes cm ON cm.compra_id = c.id AND cm.ativo AND (cm.visibilidade = 'casa' OR cm.enviado_por_id = $4)
      WHERE c.casa_id = $1 AND c.status = 'ativa' AND c.fiscal_status = 'dedutivel' AND c.data BETWEEN $2 AND $3${filtro}
      ORDER BY be.nome NULLS FIRST, n.nome, c.data, c.id, cm.id`,
    params
  );
  if (rows.length === 0) throw new ErroFiscal(404, 'Nenhuma despesa dedutível neste período.');

  const bytes = rows.reduce((t, r) => t + (r.tamanho_bytes ?? 0), 0);
  const arquivos = rows.filter((r) => r.cm_id != null).length;
  if (arquivos > LIMITE_ARQUIVOS || bytes > LIMITE_BYTES) {
    throw new ErroFiscal(413, `São ${arquivos} comprovantes (${Math.round(bytes / 1024 / 1024)} MB): o pacote aceita até ${LIMITE_ARQUIVOS} arquivos e ${LIMITE_BYTES / 1024 / 1024} MB. Escolha um período menor ou um beneficiário.`);
  }

  const linhas: LinhaFiscal[] = rows.map((r) => ({
    despesa_id: r.despesa_id,
    despesa_data: r.despesa_data,
    despesa_descricao: r.despesa_descricao,
    categoria: r.categoria,
    pago_por: r.pago_por,
    valor: Number(r.valor),
    moeda_original: r.moeda_original,
    valor_original: r.valor_original == null ? null : Number(r.valor_original),
    conversao: r.conversao,
    natureza_codigo: r.natureza_codigo,
    natureza_nome: r.natureza_nome,
    beneficiario_id: r.beneficiario_id,
    beneficiario_nome: r.beneficiario_nome,
    comprovante:
      r.cm_id == null
        ? null
        : {
            id: r.cm_id,
            chave_arquivo: r.chave_arquivo,
            tipo_conteudo: r.tipo_conteudo,
            sha256: r.sha256,
            estabelecimento: r.estabelecimento,
            documento_emitente: r.documento_emitente,
            valor: r.cm_valor == null ? null : Number(r.cm_valor),
            moeda: r.cm_moeda,
            data_documento: r.cm_data,
          },
  }));
  return { pais, de: f.de, ate: f.ate, linhas };
}

/**
 * Escreve o ZIP em fluxo (um arquivo por vez na memória): os comprovantes em
 * pastas por beneficiário e natureza (com o SHA-256 conferido) e, no fim,
 * resumo.csv, prestadores.csv, indice.csv e LEIA-ME.txt.
 */
export async function escreverPacoteFiscal(pacote: PacotePronto, armazenamento: Armazenamento, destino: Writable, geradoEm: string): Promise<void> {
  const zip = archiver('zip', { zlib: { level: 1 } }); // foto e PDF já vêm comprimidos
  const terminou = new Promise<void>((resolve, reject) => {
    zip.on('error', reject);
    destino.on('error', reject);
    destino.on('close', resolve);
    destino.on('finish', resolve);
  });
  zip.pipe(destino);

  const indice: { linha: LinhaFiscal; arquivo: string | null; conferencia: Conferencia }[] = [];
  for (const linha of pacote.linhas) {
    const arquivo = caminhoNoPacote(linha);
    let conferencia: Conferencia = '';
    if (linha.comprovante && arquivo) {
      conferencia = 'ok';
      try {
        const bytes = await armazenamento.ler(linha.comprovante.chave_arquivo);
        if (sha256(bytes) !== linha.comprovante.sha256) conferencia = 'ARQUIVO ALTERADO';
        zip.append(bytes, { name: arquivo });
      } catch {
        conferencia = 'ARQUIVO AUSENTE';
      }
    }
    indice.push({ linha, arquivo: conferencia === 'ARQUIVO AUSENTE' ? null : arquivo, conferencia });
  }

  const comPendencia = new Set(pacote.linhas.filter((l) => pendencias(l).length > 0).map((l) => l.despesa_id)).size;
  const despesas = new Set(pacote.linhas.map((l) => l.despesa_id)).size;
  zip.append(Buffer.from(csvResumo(pacote.linhas), 'utf8'), { name: 'resumo.csv' });
  zip.append(Buffer.from(csvPrestadores(pacote.linhas), 'utf8'), { name: 'prestadores.csv' });
  zip.append(Buffer.from(csvIndiceFiscal(indice), 'utf8'), { name: 'indice.csv' });
  zip.append(Buffer.from(leiaMe({ pais: pacote.pais, de: pacote.de, ate: pacote.ate, geradoEm, despesas, comPendencia }), 'utf8'), { name: 'LEIA-ME.txt' });
  await zip.finalize();
  await terminou;
}
