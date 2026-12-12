app/
├── (auth)/
│   ├── _layout
│   ├── login
│   └── cadastro
│
├── (app)/
│   ├── _layout               ← tab navigator (4 abas)
│   ├── dashboard/
│   │   └── index
│   ├── gastos/
│   │   ├── index             ← lista de gastos
│   │   └── [id]              ← detalhe / edição
│   ├── orcamento/
│   │   └── index
│   └── mais/
│       ├── index             ← menu de opções
│       ├── receitas/
│       │   ├── index
│       │   └── [id]
│       └── relatorios/
│           └── index
│
└── index                     ← redireciona auth → (app) ou (auth)


src/
├── components/
│   ├── ui/                   ← componentes genéricos (Button, Input, Card)
│   └── domain/               ← componentes de negócio (GastoCard, OrcamentoBar)
│
├── hooks/                    ← useGastos, useReceitas, useOrcamento
│
├── services/
│   ├── api/                  ← chamadas ao Express (gastos, receitas, etc)
│   └── supabase/             ← client do supabase, auth
│
├── context/                  ← AuthContext, GrupoContext
│
├── utils/                    ← formatadores de moeda, data, etc
│
└── types/                    ← tipos TypeScript do domínio

(auth) e (app) são route groups do Expo Router — não viram segmento de URL
Todo acesso a dados passa por services/ — componentes nunca chamam API diretamente
context/ guarda estado global (usuário logado, grupo familiar)
components/ui/ é agnóstico de negócio — components/domain/ conhece o domínio

## Acerto e relatórios persistentes

O acerto corrente é calculado a partir das compras e dos pagamentos registrados.
Quando o usuário confirma um acerto, o backend grava um snapshot imutável em
`acertos`, incluindo participantes, meses, saldos e avisos. A confirmação
exige um header `Idempotency-Key`, evitando duplicação em reenvios.

Os endpoints de relatório são montados em
`/casas/:casaId/acertos`: confirmação, listagem, detalhe e geração de PDF/CSV.
A geração de arquivo é registrada em `acerto_arquivos` e cada tentativa gera
um evento em `acerto_eventos`; falhas podem ser repetidas sem desfazer o
relatório confirmado.

Se uma compra já incluída em um relatório for cancelada, o backend registra um
estorno para o próximo acerto em vez de alterar o snapshot histórico.

A compra cancelada assim continua no banco (status cancelada), mas não existe
para listas, totais, projeções, conferência e extrato: a view
`parcelas_com_caixa` só traz compras ativas, e toda consulta direta a
`compras` que lista ou soma precisa filtrar `status = 'ativa'`. Ao cancelar, a
linha do extrato e o comprovante ligados a ela são soltos, como na exclusão.

## Convites

`POST /convites` decide o tipo do convite consultando o Supabase Auth. Se o
e-mail já tem conta, cria um convite `interno`, sem e-mail, exige `casa_id`
e é aceito em `/convites/recebidos/:id/aceitar`. Se não tem conta, cria um
convite `email`: o Supabase envia o e-mail e o aceite usa
`/convites/token/:token/aceitar`. O convite guarda a pessoa destinatária em
`destinatario_pessoa_id`. Assim o aceite vincula a conta a uma pessoa já
existente (sem login) em vez de duplicá-la, e conflitos de cadastro
retornam 409. Detalhes em `docs/convites.md`.

## Importação de extrato e de fatura

Rotas: `POST`/`GET /importacoes-extrato`, `GET
/importacoes-extrato/:id/movimentos` (revisão com sugestões, candidatos e,
na fatura, a conferência do total) e `PUT`/`DELETE
/movimentos-bancarios/:id/decisao`. O código fica em `src/services/extrato/`:

- **leitores**, um por formato, com a mesma saída (`LeituraExtrato`):
  `ofx.ts`, `itauTxt.ts`, `btgXls.ts`, `nubank.ts`, `itauFatura.ts`,
  `btgFatura.ts` e `mercadoPagoPdf.ts`; `index.ts` escolhe o leitor pelo
  conteúdo (`lerExtrato`, e `lerExtratoArquivo` para PDF, assíncrono);
- `planilha.ts` (SheetJS 0.20.3, vendorizado em `vendor/`) e `pdf.ts`
  (`pdfjs-dist`, sem eval nem fontes do sistema);
- `normalizar.ts` (decodificação, valores, datas e a chave natural),
  `importar.ts` (grava o lote e as linhas sem duplicar), `revisao.ts`
  (listagem, sugestões, candidatos, decisão) e `acessoConta.ts` (titular ou
  quem gerencia).

As decisões e o porquê estão em `decisoes-superficie-api.md`. Testes que
dependem de SQL (`*.db.test.ts`) rodam contra o DEV local só com
`TESTE_DB_URL`, sempre dentro de `BEGIN … ROLLBACK`; sem a variável, são
pulados. Extratos reais nunca entram no repositório: as fixtures são
sintéticas.

## Estorno de compra

Um estorno é uma compra com uma parcela **negativa** e `estorno_de_id` (serviço
`services/estorno.ts`). Entra no mês em que o dinheiro volta (na fatura
importada, quando vem dela) e copia quem paga; sem rateio próprio, grava nela o
combinado do mês da compra original. Totais, fatura, projeção e acerto já somam
parcelas; o rateio de valor negativo espelha o positivo, para o estorno total
zerar. Enquanto houver estorno ativo, a compra não se edita nem se exclui.
Nas entradas do extrato, o estorno já registrado só aparece como candidato para
o app que envia `estorno` em `X-App-Suporta` (o anterior mandaria o id da compra
como receita).
**A identificar** (`estorno_a_identificar`): o dinheiro voltou e não se sabe de
qual compra; abate na casa e categoria escolhidas, pelo combinado do mês, e ao
ser ligado herda os dados da compra (já acertado, só dentro da mesma casa e sem
mudar a divisão). Todo teste de "é estorno?" usa `ehEstornoSql`.

**Parcelas canceladas** (a loja parou de cobrar): fora de acerto, saem da compra
e ficam em `parcelas_canceladas_detalhe` para o desfazer. O acerto é um saldo
corrente sobre todas as compras, então a que já entrou num confirmado não muda:
nasce um estorno (`estorno_de_parcelas`) com um valor negativo na fatura ou data
de cada parcela. Na importação da fatura, a parcela continua casando pelo total
original.

Ainda não: compra em outra moeda.

## Pagamento de acerto no extrato

`services/extrato/pagamentoDeAcerto.ts`. `movimentos_bancarios.acerto_pagamento_id`
é uma quarta decisão da linha. Um pagamento tem no máximo uma linha de saída
(quem paga) e uma de entrada (quem recebe), cada uma da própria conta; a linha
ligada entra na conferência e na projeção com o valor e a data dela, e não é
gasto nem receita. Desfazer a decisão solta a linha e mantém o pagamento;
excluir o pagamento no acerto devolve a linha para revisão. Pagamento
registrado sem extrato ainda não mexe em conta nenhuma.

## Transferência entre contas

`services/extrato/transferencia.ts`. A tabela `transferencias` tem origem,
destino, valor e data; `movimentos_bancarios.transferencia_id` é mais uma
decisão da linha, com no máximo uma de saída (origem) e uma de entrada
(destino). Só entre contas que a pessoa importa e que não sejam cartão. Com
titulares diferentes é um **repasse**, concluído num passo por quem acessa as
duas (`criada_por_id` é quem confirmou); quem é titular de um dos lados pode
desfazer. Vale desde o
primeiro lado: a view `transferencias_por_conta` dá o efeito em cada conta, com a
data e o valor da própria linha quando ela existe e, sem ela, os da
transferência; a projeção e a conferência leem essa view. Não é gasto nem
receita. Desfazer cancela a operação (fica registrada, com as linhas que estavam
ligadas) e devolve as linhas para revisão. Ainda não: parear linhas antes de
existir a transferência, ligar valores diferentes, soltar uma ponta só, repasse
para conta que a pessoa não acessa (com confirmação) e repasse que quita acerto.

## Conferência com o saldo do banco

`services/conferenciaSaldo.ts`. A conferência é só leitura; a única escrita é a
correção do saldo de partida pedida pela pessoa (`ajustes_saldo_base`, com o
anterior, para desfazer a última). Os leitores de extrato devolvem o
saldo no fim de cada dia (`saldos`), guardado no lote
(`importacoes_extrato.saldos`). Itaú usa as linhas de saldo (o `LEDGERBAL` é o
do momento da exportação); Nubank OFX usa o `LEDGERBAL`; Nubank CSV não traz;
OFX de outros bancos não foi conferido e é ignorado.

Saldo do Tenência = saldo-base + receitas, débitos diretos e faturas (no
vencimento) posteriores à data do saldo-base. A diferença (banco − Tenência) se
divide em linhas sem efeito, faturas, lançamentos sem linha, linha e lançamento
que não se anulam no período, e o resto sem explicação. Só o titular e quem
gerencia a conta.

### Pares entre extratos

`services/extrato/paresDeTransferencia.ts` propõe como par duas linhas de contas
diferentes que a pessoa importa: mesmo valor, sentido contrário, até 3 dias e uma
pista (nome de quem é titular da outra conta, banco e conta informados, ou linha
marcada como transferência). Confirmar é a decisão `transferencia_par`, que liga
as duas linhas. O Nubank informa banco e conta do outro lado;
`movimentos_bancarios.outro_banco` e `outra_conta_final` só são gravados quando
essa conta é de quem importa. O número de uma conta vem dos arquivos dela ou é
aprendido das transferências ativas cuja linha o informava (`contasConhecidas`);
o aprendido nunca grava nada, e sai quando a transferência é desfeita.

### Casos difíceis

`transferencia_manual` liga linhas com valor ou data diferente (até 15 dias): cada
conta usa o valor da própria linha. `DELETE /movimentos-bancarios/:id/transferencia`
solta uma das duas linhas sem desfazer. Cada criação, ligação, soltura e
desfazimento vira um registro em `transferencia_eventos`.

### Repasse entre pessoas

`services/extrato/repasse.ts`. Sem acesso à conta do outro lado, a transferência
fica com esse lado em branco e `pessoa_pendente_id`; só o saldo conhecido muda.
Confirmar (rota `/repasses` ou ligar a linha do extrato dela) preenche a conta.
Contestar não reverte nada. "Quita o acerto" cria o pagamento no acerto na
confirmação, e desfazer o remove.

## Comprovante é de quem enviou (contrato 3.34.0)

- Quem sai da casa continua vendo, baixando, tornando privado e apagando o que
  enviou (`GET /comprovantes/meus` e `/meus/exportacao`), sem os dados da
  despesa. Ligar, editar, arquivar e ler a nota pedem estar na casa.
- Apagar para sempre é só de quem enviou (e da rotina de retenção). O admin da
  casa arquiva o que é visível para ele.
- Enviar exige grupo com o recurso `envio_comprovante` (migration
  `1785300000031`, que já o liga no grupo VIP). Só o envio é restrito.

## Várias despesas para uma linha do extrato (P6, contrato 3.35.0)

- A tabela `movimento_compras` (migration `1785300000032`) é a verdade dos
  vínculos linha ↔ despesa: única por despesa/parcela e por `(movimento, ordem)`.
  `movimentos_bancarios.compra_id/compra_parcela` guardam só o primeiro vínculo,
  mantido por trigger (`private.espelhar_vinculo_de_compra`), enquanto o código antigo
  puder rodar. A migration `1785300000033` (contrair) remove o espelho e as colunas:
  só depois de a 032 e o código novo estarem em PROD. Daí em diante, "a linha tem
  despesa" e "a primeira despesa" vêm de `movimento_compras` (`temDespesaSql`,
  `semDespesaSql`, `primeiraCompraSql` em `services/extrato/vinculos.ts`). A conferência
  de saldo cobre a linha pela soma de todas as despesas ligadas.
- A linha está resolvida desde o primeiro vínculo; `diferenca` orienta a tela e o
  excesso só avisa. Entrada continua 1:1 (estorno). Código em
  `services/extrato/vinculos.ts` e, no fim de `revisao.ts`, `ligarDespesaALinha`,
  `soltarDespesaDaLinha` e `despesasParaVincular`.
- Rotas: `POST /movimentos-bancarios/:id/vinculos`, `DELETE .../vinculos/:compraId`
  e `GET .../despesas-para-vincular`. A capability `conciliacao-multipla` em
  `X-App-Suporta` troca a decisão `compra` por `compras` (lista + total + diferença);
  sem ela, o formato antigo com a primeira despesa.
- `GET .../combinacoes-por-soma` (`somaDeDespesas.ts` + `sugerirPorSoma`) sugere pares e
  trios de despesas sem vínculo, da mesma conta e até 15 dias da linha, que somam o que
  falta. Só sugere; o app liga uma a uma pelo POST.
- Cancelar uma despesa solta só o vínculo dela; a linha volta a pendente se era o último.

## Carteira de dinheiro vivo

`services/carteira.ts`. Uma conta `dinheiro` por pessoa com login e moeda
(migration `1785300000037`), criada em `/auth/me` depois do país de residência,
ou no primeiro gasto naquela moeda. A despesa com forma `usa_carteira` e sem
conta sai da carteira de quem lança, ou de `dinheiro_de_pessoa_id`, se essa
pessoa autorizou (gravado em `cartao_conta_gestores`). Só titular e autorizados
a veem, com `saldo_atual`; os outros leem "Carteira de {nome}" na despesa. Dela
só mudam o saldo de partida e a autorização. Saque e depósito à mão
(`services/saqueEDeposito.ts`, `POST /transferencias`) são transferências sem
linha de extrato. Desde a migration `1785300000053` (contrato 3.57.0): na revisão, a
linha de saque (ou depósito em dinheiro) sugere a transferência para a carteira de
quem é titular da conta, para o app com `carteira` em `X-App-Suporta`; cada correção
do valor na mão entra em `ajustes_saldo_base` com a opção `carteira`
(`GET /cartoes-contas/{id}/ajustes-da-carteira`); a projeção parte do valor na mão de
agora. Desde a `1785300000054` (contrato 3.58.0), a forma com
`formas_pagamento.aceita_carteira` (o Boleto) também pode sair da carteira. A
carteira segue fora de repasse e importação.

## Idempotência na criação (contrato 3.40.0)

`services/idempotencia.ts` (migration `1785300000039`, tabela `requisicoes_idempotentes`). O app
manda um UUID em `Idempotency-Key` nos POST de despesa, receita, acerto, saque e depósito, estorno,
despesa e receita fixas e meta. A chave é gravada na mesma transação do lançamento: se ele falha, a
chave não é consumida; um segundo envio simultâneo espera na chave primária e recebe a resposta
guardada. Sem o cabeçalho, a rota funciona como antes. Registros com mais de 7 dias são apagados.

## Acerto: fora da conta, quem pagou e substituir (contratos 3.41.0 a 3.43.0)

- `acerto_despesas.contada` (migration `1785300000040`): a despesa que ficou fora da conta não
  conta no snapshot e volta a entrar no próximo acerto; os avisos listam cada uma, por motivo.
- `pagou_pessoa_id` e a tabela `acerto_despesa_partes` (`1785300000041`): o relatório (tela, PDF e
  CSV) mostra quem lançou, quem pagou e a parte de cada pessoa. Acertos anteriores ficam sem esses dados.
- `compras.substitui_compra_id` (`1785300000042`, `services/substituirCompra.ts`): a despesa já
  acertada com valor errado é cancelada (estorno no próximo acerto) e uma nova, com o valor certo, a
  substitui; o relatório junta o par em "era X, agora Y".

## Compra paga por mais de um meio (contrato 3.46.0)

`services/compraEmGrupo.ts` (migration `1785300000043`): uma despesa por meio, ligadas por
`grupo_id`, cada uma com a própria conta (a regra "uma conta por despesa" continua). Editar e
excluir pelo conjunto (`PUT /compras/grupos/:grupoId`). `services/juntarCompras.ts`: "Juntar com
outra despesa" transforma despesas já lançadas num conjunto, com prévia; a principal manda nos campos
comuns, e quem já entrou num acerto é recusada.

## Dívidas (contratos 3.47.0 a 3.56.2)

Rotas em `routes/dividas.ts` (migrations `1785300000044` a `…052`). Tipos: consignado, empréstimo do
banco e parcelamento de fatura (com entrada opcional, que sai da conta corrente; o valor informado é o
**financiado**). `calculoDivida.ts` deduz o juro pela tabela Price a partir do principal, do número e
do valor das parcelas; `antecipacaoDivida.ts` faz a quitação antecipada total ou parcial, com prévia e
desfazer. `jurosDeDivida.ts`: o juro de cada parcela vira despesa pessoal ("Juros e encargos") no
vencimento, no primeiro acesso depois dele (middleware `jurosEmDia`, sem rotina agendada); o
principal nunca vira despesa. Na revisão do extrato, a entrada pode ser o crédito da dívida e a saída
a parcela; a projeção inclui as parcelas e abate a fatura parcelada.

## Importação: planilha com senha e excluir uma importação (contrato 3.60.0)

- `services/extrato/planilhaCifrada.ts`: abre em memória o .xlsx protegido (MS-OFFCRYPTO, formatos
  Agile e Standard) com o `crypto` do Node e o leitor de contêiner do SheetJS. A senha nunca é
  gravada nem registrada. O erro continua `pdf_com_senha`, para o app antigo pedir a senha.
- `services/extrato/excluirImportacao.ts`: `GET /importacoes-extrato/{id}/exclusao` (prévia) e
  `DELETE /importacoes-extrato/{id}`, numa transação. A linha pertence à conta, não à importação: só
  saem as que vieram apenas nesta importação, com a decisão desfeita como no "desfazer"; as que vieram
  também em outra ficam e passam a ter a outra como `primeira_importacao_id`. Os lançamentos ligados
  saem junto se a pessoa escolher (acertada vira estorno).

## Manutenção parcial (contrato 3.61.0)

`services/manutencao.ts` (migration `1785300000055`, tabela `manutencao` de uma linha). Com
`ativa = true`, toda gravação responde 503 com `codigo: "manutencao"` e a leitura continua; os
juros em dia e o `/auth/me` deixam de gravar. `GET /health/manutencao` informa o estado para o app.
Liga e desliga por SQL no Supabase (ver `docs/ambiente/release.md` no workspace).

## Pagamento de fatura (contrato 3.62.0)

`services/pagamentoDeFatura.ts` (migration `1785300000056`). Na linha com motivo `fatura`:

- `fatura_paga_id` liga o pagamento à fatura que pagou (só com motivo `fatura`, por CHECK; quem zera
  o motivo zera também as ligações). A revisão sugere a fatura pelo nome do cartão na descrição ou pelo
  valor que falta, numa janela de 10 dias antes a 40 depois do vencimento.
- A fatura soma os pagamentos (só saídas), a entrada da dívida e o valor financiado, e diz a situação:
  aberta, paga em parte, paga, parcelada ou paga a mais (tolerância de R$ 0,10).
  `GET /faturas/{id}` traz `pagamento`; `GET /faturas/{id}/pagamentos-para-ligar` lista o que ligar.
- `par_pagamento_id`, no crédito do cartão, aponta para a saída da conta (índice único parcial). Par
  sugerido: mesmo valor, até 5 dias, mesma pessoa titular; o crédito do parcelamento nunca faz par.
  Decidir uma ponta marca a outra com a mesma fatura (a do cartão do crédito); desfazer volta as duas.
- Ligar e soltar à mão: `GET /movimentos-bancarios/{id}/faturas-candidatas` e
  `PUT /movimentos-bancarios/{id}/fatura`. Sem `fatura_id` ou `par_movimento_id` (app antigo), a
  ligação existente fica.

## App instalado no iPhone (contrato 3.63.0)

`services/appInstalado.ts` (migration `1785300000058`, tabela `aberturas_app_instalado`, chave
pessoa e tipo de aparelho `iphone`/`ipad`). O app aberto pelo ícone da tela de início manda
`X-App-Instalado` no `GET /auth/me`, que grava o dia no fuso da pessoa (só avança; fica sem gravar em
manutenção) e devolve `app_instalado: { iphone, ipad }` para o app decidir se mostra o cartão de
instalar. Guarda só o tipo de aparelho, sem identificar o aparelho.

## Índices das chaves estrangeiras

Migration `1785300000057`: índices nas chaves usadas em filtro ou junção, ou cuja linha mãe pode ser
apagada (primeira importação da linha, fatura da dívida, repasse pendente, pagamento de acerto da
transferência). As chaves de auditoria (`*_por_id`), a parte fiscal e as tabelas pequenas ficam sem
índice de propósito; o lint `unindexed_foreign_keys` do Supabase continua apontando para elas.

## CPF na importação

`services/extrato/cpf.ts`: CPF válido no texto do banco vira X, dígito a
dígito, antes de montar as chaves (`atribuirChaves`). O tamanho não muda, para
a chave cortar no mesmo ponto. O que foi importado antes passa por
`src/scripts/mascararCpfImportado.ts` (só conta sem `--aplicar`).

## Testes e desenvolvimento

- **TDD é a prática preferencial para código novo e mudanças relevantes**:
  escrever um teste que expresse o comportamento esperado, implementar a
  menor mudança necessária e refatorar mantendo os testes passando.
- **Jest** é o runner padrão para testes unitários do backend.
- Testes unitários devem priorizar regras de domínio, services, utils e
  validações de entrada, isolando banco, autenticação e serviços externos com
  mocks ou fakes.
- Testes de integração devem validar rotas Express, autenticação, autorização,
  transações e queries/migrations quando o comportamento depender da
  integração com PostgreSQL.
- O código legado será coberto progressivamente, começando por regras
  financeiras e fluxos alterados. A ausência atual de testes não deve impedir
  melhorias incrementais.
- Toda correção de bug deve incluir um teste de regressão sempre que o
  comportamento puder ser reproduzido automaticamente.
- Uma mudança só deve ser considerada concluída quando os testes direcionados
  passarem; o conjunto completo deve ser executado quando a alteração afetar
  contratos, autenticação ou infraestrutura compartilhada.