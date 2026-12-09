// PDF e CSV de um acerto confirmado: por padrão o período dele; "completo"
// traz a conta corrente inteira, como estava na confirmação.

import PDFDocument from 'pdfkit';
import type { ParteDaDespesa, Periodo } from './relatorioAcertoPeriodo';

export type ExportacaoRelatorio = {
  nome_casa: string;
  moeda: string;
  confirmado_em: Date | string;
  participantes: Array<{ nome: string; devido: number; desembolsado: number; saldo: number }>;
  despesas: Array<{ descricao: string; valor: number; nome_pessoa: string; data?: string; pagou_nome?: string | null; partes?: ParteDaDespesa[] }>;
  transferencias: Array<{ de_nome?: string; para_nome?: string; valor: number; data?: string }>;
  /** Presente: o arquivo sai só com o período. */
  periodo?: Periodo;
};

const FUSO = 'America/Sao_Paulo';
const dia = (v: Date | string) => new Date(v).toLocaleDateString('pt-BR', { timeZone: FUSO });
/** "2026-08-25" vira "25/08/2026" sem passar por fuso. */
const diaDe = (iso?: string) => (iso ? iso.slice(0, 10).split('-').reverse().join('/') : '');
// a fonte do PDF não tem o espaço fino que o Intl usa
const dinheiro = (v: number, moeda: string) =>
  new Intl.NumberFormat('pt-BR', { style: 'currency', currency: moeda }).format(v).replace(/[\u00a0\u202f]/g, ' ');
const situacao = (saldo: number, moeda: string) =>
  Math.round(saldo * 100) === 0 ? 'acertado' : `${saldo > 0 ? 'a receber' : 'a pagar'} ${dinheiro(Math.abs(saldo), moeda)}`;

export const tituloDoPeriodo = (p: Periodo) =>
  p.anterior ? `Contas desde o acerto de ${dia(p.anterior.confirmado_em)}` : 'Primeiro acerto: contas desde o começo';

type Secao = { titulo: string; linhas: string[] };

const percentual = (n: number) => `${String(n).replace('.', ',')}%`;

/** "Ana 50% R$ 50,00; Bia 50% R$ 50,00" (vazio nos acertos antigos, sem partes). */
export function textoDasPartes(partes: ParteDaDespesa[] | undefined, moeda: string): string {
  return (partes ?? []).map((x) => `${x.nome} ${percentual(x.percentual)} ${dinheiro(x.valor, moeda)}`).join('; ');
}

function secoes(r: ExportacaoRelatorio): Secao[] {
  const v = (n: number) => dinheiro(n, r.moeda);
  // sem quem pagou nem partes (acerto antigo), a linha é a de sempre; com eles, uma segunda linha
  const despesa = (d: ExportacaoRelatorio['despesas'][number]) => {
    if (!d.pagou_nome && !(d.partes?.length)) return [diaDe(d.data), d.descricao, d.nome_pessoa, v(d.valor)].filter(Boolean).join(' · ');
    const detalhe = [`Lançada por ${d.nome_pessoa}`, d.pagou_nome ? `Pagou ${d.pagou_nome}` : null, d.partes?.length ? `Partes: ${textoDasPartes(d.partes, r.moeda)}` : null]
      .filter(Boolean).join(' · ');
    return `${[diaDe(d.data), d.descricao, v(d.valor)].filter(Boolean).join(' · ')}
    ${detalhe}`;
  };
  const pagamento = (t: ExportacaoRelatorio['transferencias'][number]) =>
    [diaDe(t.data), `${t.de_nome ?? ''} para ${t.para_nome ?? ''}`, v(t.valor)].filter(Boolean).join(' · ');
  const p = r.periodo;
  if (!p) {
    return [
      { titulo: 'Participantes', linhas: r.participantes.map((x) => `${x.nome}: devido ${v(x.devido)} · desembolsado ${v(x.desembolsado)} · ${situacao(x.saldo, r.moeda)}`) },
      { titulo: 'Despesas', linhas: r.despesas.map(despesa) },
      { titulo: 'Pagamentos', linhas: r.transferencias.map(pagamento) },
    ];
  }
  const todas: Secao[] = [
    {
      titulo: 'Resumo por pessoa',
      linhas: p.participantes.map(
        (x) =>
          `${x.nome}: antes ${situacao(x.saldo_anterior, r.moeda)} · pagou ${v(x.desembolsado)} · parte nas despesas ${v(x.devido)}` +
          (x.pagamentos === 0 ? '' : ` · ${x.pagamentos > 0 ? 'pagou' : 'recebeu'} em acerto ${v(Math.abs(x.pagamentos))}`) +
          ` · agora ${situacao(x.saldo, r.moeda)}`
      ),
    },
    { titulo: `Despesas deste acerto (${p.despesas.length})`, linhas: p.despesas.map(despesa) },
    {
      titulo: 'Mudanças em despesas já acertadas',
      linhas: p.mudancas.map(
        (m) => `${diaDe(m.data)} · ${m.descricao} · ${m.nome_pessoa} · era ${v(m.valor_anterior)}, ${m.valor === null ? 'foi excluída' : `agora ${v(m.valor)}`}`
      ),
    },
    { titulo: 'Pagamentos deste acerto', linhas: p.pagamentos.map(pagamento) },
    { titulo: 'Pagamentos excluídos', linhas: p.pagamentos_excluidos.map(pagamento) },
  ];
  return todas.filter((s, i) => i < 2 || s.linhas.length > 0);
}

function csvCampo(valor: unknown): string {
  const texto = String(valor ?? '');
  return `"${texto.replace(/"/g, '""')}"`;
}

/** "Ana 50% 50.00; Bia 50% 50.00": valor com ponto e duas casas, como a coluna `valor`. */
function textoDasPartesCsv(partes: ParteDaDespesa[] | undefined): string {
  return (partes ?? []).map((x) => `${x.nome} ${x.percentual}% ${x.valor.toFixed(2)}`).join('; ');
}

export function gerarCsvRelatorio(r: ExportacaoRelatorio): string {
  const linha = (tipo: string, c: { data?: string; pessoa?: string; descricao?: string; origem?: string; destino?: string; valor?: number; pagou?: string | null; partes?: ParteDaDespesa[] }) => [
    tipo, r.nome_casa, c.data ?? '', '', c.pessoa ?? '', c.descricao ?? '', c.origem ?? '', c.destino ?? '', r.moeda,
    c.valor === undefined ? '' : c.valor.toFixed(2), 'confirmado',
    // despesa: quem lançou, quem pagou e a parte de cada um (valor e percentual)
    c.pessoa !== undefined && tipo.startsWith('despesa') ? c.pessoa : '', c.pagou ?? '', textoDasPartesCsv(c.partes),
  ];
  const despesa = (tipo: string) => (d: ExportacaoRelatorio['despesas'][number]) =>
    linha(tipo, { data: d.data, pessoa: d.nome_pessoa, descricao: d.descricao, valor: d.valor, pagou: d.pagou_nome, partes: d.partes });
  const transferencia = (tipo: string) => (t: ExportacaoRelatorio['transferencias'][number]) =>
    linha(tipo, { data: t.data, origem: t.de_nome, destino: t.para_nome, valor: t.valor });
  const p = r.periodo;
  const corpo = p
    ? [
        ...p.participantes.flatMap((x) => [
          linha('saldo_anterior', { pessoa: x.nome, valor: x.saldo_anterior }),
          linha('participante', { pessoa: x.nome, valor: x.saldo }),
        ]),
        ...p.despesas.map(despesa('despesa')),
        ...p.mudancas.map((m) =>
          linha(m.valor === null ? 'despesa_excluida' : 'despesa_alterada', { data: m.data, pessoa: m.nome_pessoa, descricao: m.descricao, valor: m.valor ?? m.valor_anterior })
        ),
        ...p.pagamentos.map(transferencia('transferencia')),
        ...p.pagamentos_excluidos.map(transferencia('transferencia_excluida')),
      ]
    : [
        ...r.participantes.map((x) => linha('participante', { pessoa: x.nome, valor: x.saldo })),
        ...r.despesas.map(despesa('despesa')),
        ...r.transferencias.map(transferencia('transferencia')),
      ];
  const linhas = [
    ['tipo', 'casa', 'data', 'mes', 'pessoa', 'descricao', 'origem', 'destino', 'moeda', 'valor', 'status', 'lancada_por', 'pagou', 'partes'],
    linha('resumo', { data: new Date(r.confirmado_em).toISOString(), descricao: p ? tituloDoPeriodo(p) : 'Conta completa' }),
    ...corpo,
  ];
  return `${linhas.map((l) => l.map(csvCampo).join(',')).join('\r\n')}\r\n`;
}

export function gerarPdfRelatorio(r: ExportacaoRelatorio): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const documento = new PDFDocument({ margin: 48 });
    const partes: Buffer[] = [];
    documento.on('data', (parte: Buffer) => partes.push(parte));
    documento.on('end', () => resolve(Buffer.concat(partes)));
    documento.on('error', reject);

    documento.fontSize(20).text('Relatório de acerto de contas');
    documento.moveDown(0.5).fontSize(13).text(r.nome_casa);
    documento.fontSize(10).text(`Confirmado em ${dia(r.confirmado_em)}`);
    documento.text(r.periodo ? tituloDoPeriodo(r.periodo) : 'Conta completa, desde o começo');

    for (const secao of secoes(r)) {
      documento.moveDown().fontSize(14).text(secao.titulo);
      documento.fontSize(10);
      if (secao.linhas.length === 0) documento.text('Nada neste acerto.');
      for (const l of secao.linhas) documento.text(l);
    }
    documento.end();
  });
}
