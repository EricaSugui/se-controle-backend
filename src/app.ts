import express from 'express';
import cors from 'cors';

import healthRouter from './routes/health';
import adminRouter from './routes/admin';
import pessoasRouter from './routes/pessoas';
import casasRouter from './routes/casas';
import espacosPessoaisRouter from './routes/espacosPessoais';
import casaPessoasRouter from './routes/casaPessoas';
import percentuaisCusteioRouter from './routes/percentuaisCusteio';
import acertoContasRouter from './routes/acertoContas';
import acertosRelatoriosRouter from './routes/acertosRelatorios';
import categoriasRouter from './routes/categorias';
import formasPagamentoRouter from './routes/formasPagamento';
import cartoesContasRouter from './routes/cartoesContas';
import cartaoCasaVisibilidadeRouter from './routes/cartaoCasaVisibilidade';
import comprasRouter from './routes/compras';
import compraPagadoresRouter from './routes/compraPagadores';
import faturasRouter from './routes/faturas';
import receitasRouter from './routes/receitas';
import origensReceitaRouter from './routes/origensReceita';
import metasRouter from './routes/metas';
import dividasRouter from './routes/dividas';
import { autenticar } from './middleware/auth';
import { jurosEmDia } from './services/jurosDeDivida';
import { bloquearGravacaoEmManutencao } from './services/manutencao';
import despesasFixasRouter from './routes/despesasFixas';
import receitasFixasRouter from './routes/receitasFixas';
import saldoProjetadoRouter from './routes/saldoProjetado';
import dashboardRouter from './routes/dashboard';
import relatoriosRouter from './routes/relatorios';
import fechamentoMensalRouter from './routes/fechamentoMensal';
import convitesRouter from './routes/convites';
import authRouter from './routes/auth';
import onboardingRouter from './routes/onboarding';
import importacoesExtratoRouter from './routes/importacoesExtrato';
import movimentosBancariosRouter from './routes/movimentosBancarios';
import cotacoesRouter from './routes/cotacoes';
import transferenciasRouter from './routes/transferencias';
import repassesRouter from './routes/repasses';
import fiscalRouter, { compraFiscalRouter } from './routes/fiscal';
import comprovantesRouter, { LIMITE_CORPO as LIMITE_COMPROVANTES } from './routes/comprovantes';

const app = express();

app.use(cors());
// Extrato vem em base64 (até 1 MB de arquivo); o parser global aceita 100 KB.
// Registrado antes do global, que pula o corpo já lido.
app.use('/importacoes-extrato', express.json({ limit: '2mb' }));
// Comprovante: foto ou PDF de até 10 MB em base64.
app.use('/comprovantes', express.json({ limit: LIMITE_COMPROVANTES }));
app.use(express.json());

app.use('/health', healthRouter);
// manutenção parcial: as gravações esperam (docs/planos/manutencao-parcial.md, no workspace)
app.use(bloquearGravacaoEmManutencao);

app.use('/pessoas', pessoasRouter);
app.use('/casas', casasRouter);
app.use('/espacos-pessoais', espacosPessoaisRouter);
app.use('/casas/:casaId/pessoas', casaPessoasRouter);
app.use('/casas/:casaId/percentual-custeio', percentuaisCusteioRouter);
app.use('/casas/:casaId/acerto', acertoContasRouter);
app.use('/casas/:casaId/acertos', acertosRelatoriosRouter);
app.use('/categorias', categoriasRouter);
app.use('/formas-pagamento', formasPagamentoRouter);
app.use('/cartoes-contas', cartoesContasRouter);
app.use('/cartoes-contas/:cartaoId/visibilidade', cartaoCasaVisibilidadeRouter);
// antes de ler, põe em dia o juro das dívidas vencidas (vira despesa pessoal)
app.use(['/dividas', '/compras', '/dashboard', '/relatorios', '/saldo-projetado', '/fechamento-mensal'], autenticar, jurosEmDia);
app.use('/compras', comprasRouter);
app.use('/compras/:compraId/pagadores', compraPagadoresRouter);
app.use('/compras/:compraId/fiscal', compraFiscalRouter);
app.use('/faturas', faturasRouter);
app.use('/receitas', receitasRouter);
app.use('/origens-receita', origensReceitaRouter);
app.use('/metas', metasRouter);
app.use('/dividas', dividasRouter);
app.use('/despesas-fixas', despesasFixasRouter);
app.use('/receitas-fixas', receitasFixasRouter);
app.use('/saldo-projetado', saldoProjetadoRouter);
app.use('/dashboard', dashboardRouter);
app.use('/relatorios', relatoriosRouter);
app.use('/fechamento-mensal', fechamentoMensalRouter);
app.use('/convites', convitesRouter);
app.use('/auth', authRouter);
app.use('/onboarding', onboardingRouter);
app.use('/importacoes-extrato', importacoesExtratoRouter);
app.use('/comprovantes', comprovantesRouter);
app.use('/fiscal', fiscalRouter);
app.use('/movimentos-bancarios', movimentosBancariosRouter);
app.use('/transferencias', transferenciasRouter);
app.use('/repasses', repassesRouter);
app.use('/cotacoes', cotacoesRouter);
app.use('/admin', adminRouter);

app.use((err: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  res.status(err.status ?? 500).json({ erro: err.status ? err.message : 'Erro interno do servidor' });
});

export default app;
