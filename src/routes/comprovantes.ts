// Comprovantes (P3, C1). Plano: se-controle-workspace,
// docs/planos/comprovantes.md.
//
// O arquivo chega em base64 (como a importação de extrato) e vai para o S3
// pelo back; para ver, o back devolve uma URL pré-assinada de poucos minutos.
// Sem bucket configurado (TCC), responde 503.

import { Router, type Request, type Response, type NextFunction } from 'express';
import pool from '../db';
import { autenticar } from '../middleware/auth';
import { armazenamentoS3, configurado } from '../services/comprovantes/armazenamento';
import { ErroLeitura, leitorDoAmbiente } from '../services/comprovantes/leitura/azure';
import { leituraLiberada } from '../services/comprovantes/leitura/liberados';
import { envioLiberado } from '../services/comprovantes/envioLiberado';
import { registrarUso } from '../services/painel/grupos';
import { TAMANHO_MAXIMO_COMPROVANTE } from '../services/comprovantes/arquivo';
import { nomeDoPacote } from '../services/comprovantes/exportacao';
import {
  atualizarSugestao,
  definirPreferenciaDeVisibilidade,
  descartar,
  definirVisibilidade,
  definirEtiquetas,
  descartarLeitura,
  desarquivar,
  desativar,
  enviar,
  escreverPacote,
  etiquetasUsadas,
  ErroComprovante,
  lerSugestao,
  lerNota,
  listar,
  listarMeus,
  obter,
  prepararExportacaoDosMeus,
  preferenciaDeVisibilidade,
  prepararExportacao,
  sugerirDespesas,
  urlDoArquivo,
  vincular,
} from '../services/comprovantes/servico';

const router = Router();

// corpo em base64 passa de 13 MB para 10 MB de arquivo; o parser global aceita 100 KB
export const LIMITE_CORPO = '15mb';

function decodificarBase64(valor: string): Buffer | null {
  const limpo = valor.replace(/^data:[^;]*;base64,/, '').replace(/\s/g, '');
  if (limpo === '' || !/^[A-Za-z0-9+/]*={0,2}$/.test(limpo)) return null;
  return Buffer.from(limpo, 'base64');
}

// ?etiquetas=Médico,Doações (a etiqueta não pode ter vírgula, então a lista é segura)
const lerEtiquetasDaConsulta = (v: unknown) => (typeof v === 'string' && v !== '' ? v.split(',').map((t) => t.trim()).filter(Boolean) : undefined);

const lerId = (v: unknown) => (/^\d+$/.test(String(v)) ? Number(v) : null);

function exigirArmazenamento(_req: Request, res: Response, next: NextFunction) {
  if (!configurado()) return res.status(503).json({ erro: 'Comprovantes não estão disponíveis neste ambiente', codigo: 'comprovantes_indisponivel' });
  next();
}

function tratar(err: unknown, res: Response, next: NextFunction) {
  if (err instanceof ErroComprovante) return res.status(err.status).json({ erro: err.message, codigo: err.codigo, titulo: err.titulo });
  if (err instanceof ErroLeitura) return res.status(err.status).json({ erro: err.message });
  next(err);
}

router.use(autenticar, exigirArmazenamento);

router.post('/', async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    // só o envio é restrito: quem já enviou continua vendo, baixando e apagando
    if (!(await envioLiberado(pool, (req as any).emailDoLogin))) {
      return res.status(403).json({ erro: 'O envio de comprovantes ainda não está liberado para a sua conta', codigo: 'envio_nao_liberado' });
    }
    const corpo = req.body ?? {};
    if (!Number.isInteger(corpo.casa_id) || typeof corpo.conteudo_base64 !== 'string') {
      return res.status(400).json({ erro: 'casa_id e conteudo_base64 são obrigatórios' });
    }
    if (corpo.compra_id !== undefined && corpo.compra_id !== null && !Number.isInteger(corpo.compra_id)) {
      return res.status(400).json({ erro: 'compra_id inválido' });
    }
    if (corpo.nome_arquivo !== undefined && corpo.nome_arquivo !== null && typeof corpo.nome_arquivo !== 'string') {
      return res.status(400).json({ erro: 'nome_arquivo deve ser texto' });
    }
    const bytes = decodificarBase64(corpo.conteudo_base64);
    if (!bytes) return res.status(400).json({ erro: 'conteudo_base64 inválido' });
    if (bytes.length > TAMANHO_MAXIMO_COMPROVANTE) {
      return res.status(413).json({ erro: 'O arquivo passa de 10 MB. Envie uma foto menor ou um PDF mais leve.' });
    }
    const sugestao = lerSugestao(corpo);
    if (corpo.visibilidade !== undefined && !['privado', 'casa'].includes(corpo.visibilidade)) {
      return res.status(400).json({ erro: 'visibilidade deve ser privado ou casa' });
    }

    // transação: se o envio ao S3 falhar, a linha não fica no banco
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const resultado = await enviar(client, armazenamentoS3, pessoaId, {
        casaId: corpo.casa_id,
        compraId: corpo.compra_id ?? null,
        nomeArquivo: corpo.nome_arquivo ?? null,
        bytes,
        sugestao,
        visibilidade: corpo.visibilidade,
        perguntarRepetido: corpo.perguntar_repetido === true,
      });
      await client.query('COMMIT');
      res.status(201).json(resultado);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    tratar(err, res, next);
  }
});

// ?casa_id=1[&compra_id=9][&caixa=true][&ligados=true][&inativos=true]
router.get('/', async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const casaId = lerId(req.query.casa_id);
    if (casaId === null) return res.status(400).json({ erro: 'casa_id é obrigatório' });
    const compraId = req.query.compra_id === undefined ? undefined : lerId(req.query.compra_id);
    if (compraId === null) return res.status(400).json({ erro: 'compra_id inválido' });
    res.json(
      await listar(pool, pessoaId, {
        casaId,
        compraId,
        caixa: req.query.caixa === 'true',
        ligados: req.query.ligados === 'true',
        incluirInativos: req.query.inativos === 'true',
        etiqueta: typeof req.query.etiqueta === 'string' && req.query.etiqueta !== '' ? req.query.etiqueta : undefined,
      })
    );
  } catch (err) {
    tratar(err, res, next);
  }
});

// Pacote para o contador: ZIP com os arquivos originais e um índice.csv que
// liga cada um à despesa. ?casa_id=1&de=2026-01-01&ate=2026-12-31[&categoria_id=][&pessoa_id=]
// Precisa vir antes de GET /:id.
router.get('/exportacao', async (req, res, next) => {
  try {
    const pessoaId = (req as any).usuario.id;
    const casaId = lerId(req.query.casa_id);
    if (casaId === null) return res.status(400).json({ erro: 'casa_id é obrigatório' });
    const opcional = (v: unknown) => (v === undefined ? undefined : lerId(v));
    const categoriaId = opcional(req.query.categoria_id);
    const pessoaFiltro = opcional(req.query.pessoa_id);
    if (categoriaId === null || pessoaFiltro === null) return res.status(400).json({ erro: 'categoria_id e pessoa_id devem ser números' });
    const de = String(req.query.de ?? '');
    const ate = String(req.query.ate ?? '');

    // tudo que pode falhar (membro, datas, vazio, limite) falha antes do primeiro byte
    const linhas = await prepararExportacao(pool, pessoaId, { casaId, de, ate, categoriaId, pessoaId: pessoaFiltro, incluirArquivados: req.query.arquivados === 'true', etiquetas: lerEtiquetasDaConsulta(req.query.etiquetas) });

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${nomeDoPacote(casaId, de, ate)}"`);
    res.setHeader('Cache-Control', 'no-store'); // tem CPF e dados pessoais
    await escreverPacote(linhas, armazenamentoS3, res, { pastas: req.query.pastas === 'true', etiquetasPedidas: lerEtiquetasDaConsulta(req.query.etiquetas) });
  } catch (err) {
    // já começou a enviar o ZIP: não dá para trocar o status, só cortar a conexão
    if (res.headersSent) return void res.destroy(err as Error);
    tratar(err, res, next);
  }
});

// Tudo o que a pessoa enviou, inclusive em casas de onde saiu. Antes de GET /:id.
router.get('/meus', async (req, res, next) => {
  try {
    res.json(await listarMeus(pool, (req as any).usuario.id));
  } catch (err) {
    tratar(err, res, next);
  }
});

// ZIP com tudo o que a pessoa enviou; ?casa_id= para uma casa só
router.get('/meus/exportacao', async (req, res, next) => {
  try {
    const casaId = req.query.casa_id === undefined ? undefined : lerId(req.query.casa_id);
    if (casaId === null) return res.status(400).json({ erro: 'casa_id inválido' });
    const linhas = await prepararExportacaoDosMeus(pool, (req as any).usuario.id, casaId);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="meus-comprovantes.zip"');
    res.setHeader('Cache-Control', 'no-store');
    await escreverPacote(linhas, armazenamentoS3, res);
  } catch (err) {
    if (res.headersSent) return void res.destroy(err as Error);
    tratar(err, res, next);
  }
});

// O que este ambiente oferece, para o app não mostrar o que não funciona. Precisa vir antes de GET /:id.
router.get('/recursos', async (req, res, next) => {
  try {
    const email = (req as any).emailDoLogin;
    res.json({
      envio: await envioLiberado(pool, email),
      leitura: leitorDoAmbiente() !== null && (await leituraLiberada(pool, email)),
    });
  } catch (err) {
    next(err);
  }
});

// Preferência da pessoa nesta casa (?casa_id=1): a visibilidade dos envios novos.
// Precisa vir antes de GET /:id.
router.get('/preferencia', async (req, res, next) => {
  try {
    const casaId = lerId(req.query.casa_id);
    if (casaId === null) return res.status(400).json({ erro: 'casa_id é obrigatório' });
    res.json(await preferenciaDeVisibilidade(pool, (req as any).usuario.id, casaId));
  } catch (err) {
    tratar(err, res, next);
  }
});

router.put('/preferencia', async (req, res, next) => {
  try {
    const casaId = lerId(req.query.casa_id);
    if (casaId === null) return res.status(400).json({ erro: 'casa_id é obrigatório' });
    res.json(await definirPreferenciaDeVisibilidade(pool, (req as any).usuario.id, casaId, req.body?.visibilidade_padrao));
  } catch (err) {
    tratar(err, res, next);
  }
});

// As etiquetas que a pessoa já usou, para sugerir (só as dela). Precisa vir antes de GET /:id.
router.get('/etiquetas', async (req, res, next) => {
  try {
    const casaId = req.query.casa_id === undefined ? undefined : lerId(req.query.casa_id);
    if (casaId === null) return res.status(400).json({ erro: 'casa_id inválido' });
    res.json(await etiquetasUsadas(pool, (req as any).usuario.id, { casaId, soAtivos: req.query.ativos === 'true' }));
  } catch (err) {
    tratar(err, res, next);
  }
});

// Define as etiquetas do comprovante (a lista inteira); só quem enviou.
router.put('/:id/etiquetas', async (req, res, next) => {
  try {
    const id = lerId(req.params.id);
    if (id === null) return res.status(400).json({ erro: 'id inválido' });
    res.json(await definirEtiquetas(pool, (req as any).usuario.id, id, req.body?.etiquetas));
  } catch (err) {
    tratar(err, res, next);
  }
});

// Lê a nota (OCR), salva o que achou nos campos vazios e devolve o comprovante, "a conferir".
// Uma leitura por nota. Só quem enviou.
// Sem AZURE_DI_ENDPOINT e AZURE_DI_KEY, a leitura fica indisponível (503); fora de
// AZURE_DI_LIBERADOS, 403.
router.post('/:id/ler', async (req, res, next) => {
  try {
    const id = lerId(req.params.id);
    if (id === null) return res.status(400).json({ erro: 'id inválido' });
    const leitor = leitorDoAmbiente();
    if (!leitor) return res.status(503).json({ erro: 'A leitura de notas não está disponível neste ambiente', codigo: 'leitura_indisponivel' });
    if (!(await leituraLiberada(pool, (req as any).emailDoLogin))) return res.status(403).json({ erro: 'A leitura de notas ainda não está liberada para a sua conta', codigo: 'leitura_nao_liberada' });
    const comprovante = await lerNota(pool, armazenamentoS3, leitor, (req as any).usuario.id, id);
    // só a contagem do painel: se falhar, a leitura já feita não se perde
    await registrarUso(pool, 'leitura_nota').catch((err) => console.error('uso da leitura não registrado', err.message));
    res.json(comprovante);
  } catch (err) {
    tratar(err, res, next);
  }
});

// Descartar a leitura: apaga o que ela preencheu (antes de a pessoa conferir)
router.delete('/:id/leitura', async (req, res, next) => {
  try {
    const id = lerId(req.params.id);
    if (id === null) return res.status(400).json({ erro: 'id inválido' });
    res.json(await descartarLeitura(pool, (req as any).usuario.id, id));
  } catch (err) {
    tratar(err, res, next);
  }
});

// Apagar o arquivo para sempre (e os dados lidos da nota). Só quem enviou.
// Diferente de DELETE /:id, que só tira da lista e guarda o arquivo.
router.delete('/:id/definitivo', async (req, res, next) => {
  try {
    const id = lerId(req.params.id);
    if (id === null) return res.status(400).json({ erro: 'id inválido' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await descartar(client, armazenamentoS3, (req as any).usuario.id, id);
      await client.query('COMMIT');
      res.status(204).end();
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    tratar(err, res, next);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const id = lerId(req.params.id);
    if (id === null) return res.status(400).json({ erro: 'id inválido' });
    res.json(await obter(pool, (req as any).usuario.id, id));
  } catch (err) {
    tratar(err, res, next);
  }
});

// URL pré-assinada do arquivo original (poucos minutos)
router.get('/:id/arquivo', async (req, res, next) => {
  try {
    const id = lerId(req.params.id);
    if (id === null) return res.status(400).json({ erro: 'id inválido' });
    res.json(await urlDoArquivo(pool, armazenamentoS3, (req as any).usuario.id, id));
  } catch (err) {
    tratar(err, res, next);
  }
});

// Despesas da casa que combinam com a nota (valor, data, moeda) e o que a
// nota já diz para abrir uma despesa nova. Nada é ligado aqui: a pessoa decide.
router.get('/:id/sugestoes', async (req, res, next) => {
  try {
    const id = lerId(req.params.id);
    if (id === null) return res.status(400).json({ erro: 'id inválido' });
    res.json(await sugerirDespesas(pool, (req as any).usuario.id, id));
  } catch (err) {
    tratar(err, res, next);
  }
});

// Edita a sugestão (o que a nota diz). O arquivo nunca muda.
router.put('/:id', async (req, res, next) => {
  try {
    const id = lerId(req.params.id);
    if (id === null) return res.status(400).json({ erro: 'id inválido' });
    res.json(await atualizarSugestao(pool, (req as any).usuario.id, id, lerSugestao(req.body ?? {})));
  } catch (err) {
    tratar(err, res, next);
  }
});

// Compartilhar com a casa ou voltar para privado (só quem enviou)
router.put('/:id/visibilidade', async (req, res, next) => {
  try {
    const id = lerId(req.params.id);
    if (id === null) return res.status(400).json({ erro: 'id inválido' });
    res.json(await definirVisibilidade(pool, (req as any).usuario.id, id, req.body?.visibilidade));
  } catch (err) {
    tratar(err, res, next);
  }
});

// Liga a uma despesa da mesma casa; compra_id null volta para a caixa de entrada
router.put('/:id/compra', async (req, res, next) => {
  try {
    const id = lerId(req.params.id);
    if (id === null) return res.status(400).json({ erro: 'id inválido' });
    const compraId = req.body?.compra_id;
    if (compraId !== null && !Number.isInteger(compraId)) return res.status(400).json({ erro: 'compra_id deve ser um número ou null' });
    res.json(await vincular(pool, (req as any).usuario.id, id, compraId));
  } catch (err) {
    tratar(err, res, next);
  }
});

// Arquivar (antes "excluir"): tira da lista e guarda o arquivo; dá para desarquivar
router.post('/:id/desarquivar', async (req, res, next) => {
  try {
    const id = lerId(req.params.id);
    if (id === null) return res.status(400).json({ erro: 'id inválido' });
    res.json(await desarquivar(pool, (req as any).usuario.id, id));
  } catch (err) {
    tratar(err, res, next);
  }
});

// "Excluir" é desativar: o arquivo original fica guardado
router.delete('/:id', async (req, res, next) => {
  try {
    const id = lerId(req.params.id);
    if (id === null) return res.status(400).json({ erro: 'id inválido' });
    await desativar(pool, (req as any).usuario.id, id);
    res.status(204).send();
  } catch (err) {
    tratar(err, res, next);
  }
});

export default router;
