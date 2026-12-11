# Acerto de contas / reembolso — desenho e implementação

> Análise de 2026-07-25. A implementação atual também persiste um relatório
> imutável a cada confirmação. Caso concreto que guiou o desenho: Casa da Mamãe —
> a autora e a irmã compartilham a gestão; o combinado é a irmã bancar 100%, e
> ela reembolsa a autora pelo que a autora desembolsa. Às vezes atrasa, às
> vezes acumula, e existe o cenário de adiantamento ("estou te enviando
> 5000 para os gastos desse mês"). Implementa em código a regra já
> documentada em `regra-rateio-custeio.md`.

## Modelo conceitual: dois lados por pessoa, por mês

- **Devido** — quanto a pessoa *deveria bancar*: por compra, o rateio de
  `compra_pagadores` se existir (exceção pontual), senão o
  `percentuais_custeio` da casa+competência. É a regra de prioridade do
  `regra-rateio-custeio.md`.
- **Desembolsado** — quanto a pessoa *adiantou de fato*: inferido do
  titular do meio de pagamento (`compras.cartao_conta_id` →
  `cartoes_contas.titular_id`). Nenhum lançamento manual novo.
- **Acerto do mês** = desembolsado − devido (positivo = a receber). A soma
  entre as pessoas fecha em zero.

A exceção via `compra_pagadores` se comporta bem: "esse remédio eu banco
100%" faz devido e desembolsado da pessoa se cancelarem — sem reembolso.

## Saldo corrente, não extrato mensal com flag

Atraso, acúmulo e adiantamento inviabilizam "marcar mês como acertado".
O modelo é uma **conta corrente entre as pessoas da casa**:

- **Lado derivado** (nada persistido): os acertos mensais, calculados das
  compras.
- **Lado persistido**: `acerto_pagamentos` registra transferências correntes;
  `acertos` e suas tabelas de snapshot registram cada confirmação. Reembolso e
  adiantamento são o mesmo registro corrente.
- **Saldo corrente** = Σ acertos mensais + Σ pagamentos. Adiantamento gera
  crédito que os gastos vão consumindo; atraso carrega saldo para o mês
  seguinte; "acertado" é o saldo chegar a zero — estado emergente, não
  marcado.

Coerente com *derived views over stored state*: persiste-se o evento real
(a transferência aconteceu), deriva-se o resto. `acerto_pagamentos` NÃO
toca o ledger da casa — a regra de não registrar reembolso como `receita`
(que inflaria o saldo da casa) segue valendo.

## Eixo do acerto: default da casa + exceção por compra

O eixo muda o *quando*, nunca o *quanto* — por isso os dois podem
coexistir sem dupla contagem, desde que cada compra siga exatamente um:

- `casas.acerto_eixo` (`competencia` | `caixa`) — padrão da casa.
  Competência = reembolso pelo valor cheio no mês da compra (geladeira de
  5000 em 10x → 5000 no acerto do mês). Caixa = pinga conforme as parcelas
  desaguam (no crédito: na fatura — o reembolso acompanha o desembolso
  real, com o delay do ciclo do cartão).
- `compras.acerto_eixo` (nullable) — sobrepõe o padrão para aquela compra
  (ex.: a geladeira grande demais para entrar de uma vez). Mesmo padrão de
  precedência do rateio: regra da casa + exceção pontual.
- As colunas existem nas migrations atuais; no service é aplicado somente o
  "eixo efetivo" (override ou default).

## Pessoa sem login ou com e-mail recém-definido

`pessoas.supabase_user_id` e `email` são opcionais; `POST /auth/vincular`
liga um login recém-criado a uma pessoa pré-existente. Fluxo: criar a
pessoa da irmã agora, colocar em `casa_pessoas`, registrar o combinado em
`percentuais_custeio` (irmã 100%); quando ela criar conta, vincular.

Se a pessoa já tiver um usuário Supabase vinculado, mas estiver sem e-mail em
`pessoas.email`, o administrador deve definir o mesmo endereço em:

1. `auth.users.email`, no usuário Supabase vinculado;
2. `pessoas.email`, na pessoa correspondente.

Depois disso, a pessoa pode usar **Esqueci minha senha** para receber o link
de recuperação no novo endereço e definir sua senha. O vínculo continua sendo
feito por `pessoas.supabase_user_id`; o e-mail serve para autenticação,
recuperação, convites e exibição.

## Superfície corrente

- `GET /casas/:id/acerto` — saldo corrente por pessoa + extrato (acertos
  mensais derivados e pagamentos registrados) + avisos.
- `POST /casas/:id/acerto/pagamentos` — registra transferência
  (reembolso/adiantamento).
- `DELETE /casas/:id/acerto/pagamentos/:id` — remove pagamento conforme
  autorização.

## Relatórios persistentes

- `POST /casas/:id/acertos` — confirma o acerto de forma irreversível e exige
  o header `Idempotency-Key`.
- `GET /casas/:id/acertos` — lista relatórios confirmados para usuários
  autorizados pela casa ou pelo snapshot.
- `GET /casas/:id/acertos/:acertoId` — consulta o snapshot imutável.
- `GET /casas/:id/acertos/:acertoId/arquivo?formato=pdf|csv` — gera novamente
  um arquivo a partir do snapshot.

### Período de cada acerto (contrato 3.33.0)

O snapshot guarda a conta corrente inteira; o que é **daquele acerto** é
calculado na leitura (`services/relatorioAcertoPeriodo.ts`), por diferença
para os anteriores da casa. Por isso vale também para os já confirmados, sem
migration.

- Despesas: as que não estavam em nenhum acerto anterior, mesmo com data
  antiga. Parcelada entra uma vez, pelo valor cheio.
- Por pessoa: saldo anterior, quanto pagou, a parte dela, acertos feitos e
  saldo agora.
- Despesa já acertada que mudou de valor ou foi excluída aparece à parte, com o
  antes e o depois. Pagamento apagado também.
- PDF e CSV saem do período; `?completo=true` traz a conta desde o começo.

Cada confirmação persiste o snapshot em `acertos`; repetir a mesma chave de
idempotência não cria um segundo relatório. Gerações de PDF/CSV são
registradas em `acerto_arquivos` e seus sucessos ou falhas em
`acerto_eventos`. Uma falha de arquivo não desfaz o acerto e permite nova
tentativa.

Compras já incluídas em relatório não são apagadas fisicamente; seu
cancelamento gera ajuste de estorno para o próximo acerto.

## Avisos (padrão dos avisos da projeção — guiam, não bloqueiam)

- Mês sem `percentuais_custeio` registrado — o acerto NÃO assume default
  em silêncio (o dashboard assume 100% para quem consulta; aqui isso seria
  silenciosamente errado).
- Compras sem `cartao_conta_id` — desembolsador não inferível, fora do
  acerto.
- `compra_pagadores` com percentuais que não somam 100; os percentuais são
  normalizados e o acerto registra um aviso.

## Quem paga por despesa e pessoa sem login (contrato 3.22.0)

A despesa aceita `pagadores` no POST e no PUT: o rateio dela vale acima do
combinado da casa, no acerto e na "minha parte" do resumo. Caso de uso: uma
compra feita para alguém que vai pagar de volta; o pagamento entra em
"Registrar pagamento". Quem não usa o app entra na casa só com o nome
(`POST /casas/{casaId}/pessoas/sem-login`) e fica fora do combinado de
custeio. `/auth/vincular` só associa um login ao cadastro com o mesmo e-mail.

A escrita em `/compras/{id}/pagadores` segue a regra do PUT da compra: só quem lançou ou administra a
casa, nunca depois de um acerto confirmado. O nome da pessoa não precisa mais ser único no sistema
(migration 020), só dentro da casa.
