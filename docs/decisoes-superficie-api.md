## Decisão: Superfície de escrita da API (o que é fechado e por quê)

### Contexto

Nem todo recurso do domínio é criado, editado ou removido via API. Foi
decidido deliberadamente fechar ou reduzir a superfície de escrita de vários
recursos, seguindo três princípios:

1. **Catálogos de referência são geridos apenas por admins do sistema** —
   a escrita via API existe, mas é restrita ao papel global `admin_sistema`
   (diferente do admin de casa). Não há seed nas migrations.
2. **Entidades derivadas nascem apenas pelo fluxo que as origina** — não têm
   endpoint próprio de criação.
3. **Nada tem delete físico exposto** — ou é desativação lógica, ou não
   existe remoção.

### Tabelas de referência — leitura geral, escrita só para admin do sistema

As três passam pelo mesmo `src/routes/lookupRouter.ts`:

| Recurso | Rota |
|---|---|
| `categorias` | `src/routes/categorias.ts` |
| `formas_pagamento` | `src/routes/formasPagamento.ts` |
| `origens_receita` | `src/routes/origensReceita.ts` |

- `GET /` (com filtro opcional `?ativo=`) — qualquer usuário autenticado.
- `POST /`, `PUT /:id`, `PATCH /:id/ativar`, `PATCH /:id/desativar` —
  apenas pessoas com `admin_sistema = true` (middleware `adminSistema` em
  `src/middleware/auth.ts`). Sem DELETE físico, como no resto do sistema.

**Admin do sistema ≠ admin de casa**: `admin_sistema` é uma flag global na
tabela `pessoas`, para gestão dos catálogos compartilhados (e futuramente um
painel administrativo no frontend). Admin de casa (`casa_pessoas.papel`)
continua valendo só dentro da casa.

Reforço no banco: policies de RLS de SELECT para `authenticated`
(`1783556122244_add-rls-policies-tabelas-referencia.js`) e de INSERT/UPDATE
condicionadas a `private.admin_sistema()`
(`1783637000000_add-admin-sistema.js`). Não há policy de DELETE.

### Entidades derivadas — sem criação direta

| Recurso | O que a API expõe | Como nasce |
|---|---|---|
| Faturas | `GET /`, `GET /:id` e `PUT /:id` restrito a ajustar datas (abertura/fechamento/vencimento), apenas pelo titular. Sem POST e sem DELETE. | Automaticamente, no fluxo de compras |
| Parcelas | Somente leitura via `GET /compras/:id/parcelas`. Nenhuma rota de escrita. | Geradas junto com a compra |

### Escrita reduzida (sem PUT/DELETE convencionais)

| Recurso | Decisão |
|---|---|
| Percentuais de custeio | Sem PUT e sem DELETE. `POST` faz upsert por (casa, pessoa, competência), restrito a admins da casa. O histórico por competência é a forma de "editar". |
| Casas | Sem DELETE físico — desativação lógica via `PATCH /:id/ativar` e `PATCH /:id/desativar`. |
| Cartões/contas | Sem DELETE físico — mesmo padrão ativar/desativar. |
| Convites | Sem DELETE — o ciclo de vida é aceitar ou expirar, via PATCH. O tipo (`interno`/`email`) é decidido pelo backend, não pelo cliente (ver `convites.md`). |
| Pessoas | Sem DELETE (só GET, POST e PUT). |
| Dashboard e fechamento mensal | Somente GET — são visões calculadas, sem escrita. |

### Despesas fixas — vigência, versionamento e vínculo com compras

`despesas_fixas` é o "contrato" recorrente (aluguel, assinatura); as
ocorrências pagas são compras normais vinculadas a ele.

- **Sem DELETE físico** (nem policy de RLS de DELETE) — o ciclo de vida é
  encerramento via `PATCH /despesas-fixas/:id/encerrar`, que define
  `vigente_ate` (default hoje). Encerrada hoje, segue vigente até o fim do
  dia.
- **"Ativa" é derivado da vigência**, não armazenado: vigente =
  `vigente_ate` nulo ou >= hoje (filtro `?vigente=` no GET).
- **Reajuste = versionamento explícito**: encerrar o registro atual e criar
  um novo com `despesa_fixa_anterior_id` apontando para ele (a anterior
  precisa estar encerrada e no mesmo escopo). O PUT não bloqueia editar
  `valor_referencia` — corrigir um typo não pode exigir versão nova — mas a
  orientação de produto para contratos de valor `fixo` é versionar.
- **Escopo (casa/pessoa) imutável após a criação**, como em metas; a
  autorização segue o mesmo padrão (leitura: membro da casa ou dono;
  escrita: admin da casa ou dono).
- **Vínculo em compras**: `competencia_referencia` exige `despesa_fixa_id`
  (CHECK no banco); omitida, assume a competência da compra; precisa estar
  na vigência do contrato; despesas anuais só aceitam o mês-âncora (mês de
  `vigente_desde`), evitando falso-gap.
- **Gap detection é derivado, não armazenado**: `GET /despesas-fixas/status`
  calcula as competências esperadas e compara com as compras vinculadas
  (`pago` / `em_dia` / `vencendo_hoje` / `em_atraso`, com folga configurável
  após o `dia_esperado`).
- **Futuro (fora do MVP)**: tabela `despesa_fixa_excecao` para silenciar gap
  legítimo (carência, isenção pontual) e `POST /:id/reajustar` atômico.
  Enquanto não existem, o caminho é ajustar a vigência ou conviver com o
  item em aberto, e versionar em duas chamadas.

### Receitas fixas — espelho de despesas fixas

`receitas_fixas` segue exatamente as decisões de despesas fixas (vigência
derivada, sem DELETE, versionamento por sucessão via
`receita_fixa_anterior_id`, escopo imutável, vínculo das ocorrências em
`receitas` com `competencia_referencia`, mês-âncora para anuais). Diferenças
deliberadas:

- **Catálogo**: `origem_id` → `origens_receita` (o catálogo de receitas),
  não `categorias`.
- **`valor_esperado` é opcional** — receita recorrente de valor incerto
  (freelance) pode não ter estimativa. `tipo_confiabilidade`
  (`fixa`/`variavel`) distingue CLT de freelance na mesma tabela.
- **`dia_esperado_recebimento`** — nome sem conotação de cobrança.
- **Status com 3 estados**: `recebido` / `aguardando` / `atrasado` (sem o
  intermediário "vencendo hoje" das despesas; a folga é só a régua entre
  aguardando e atrasado). Sem estado "interrompida": vigência encerrada para
  de gerar linhas.
- Receita pontual/avulsa continua indo direto em `POST /receitas`, sem
  passar por template.
- **Vínculo pessoal exige `pessoa_id` na receita** (em receitas o campo é
  opcional); e como `competencia` também é opcional, vincular sem nenhuma
  das duas competências é 400.

### Exceções de despesas/receitas fixas — desvio pontual sem versionar

`despesa_fixa_excecoes` e `receita_fixa_excecoes` registram desvios pontuais
de uma competência de contrato vigente. Versionamento (`*_anterior_id`) é
para mudança **permanente**; exceção é para o mês fora do padrão.

- **Tabelas irmãs, não genérica** — FK direta NOT NULL é mais forte que duas
  FKs nullable + CHECK, e evita acoplar domínios que já divergiram
  semanticamente (vencimento vs expectativa, atraso vs interrupção). Visão
  unificada futura, se necessária: VIEW com UNION.
- **Papel duplo**: (1) justificar competência que não terá lançamento
  (isenção, carência) — vira status `justificado`, sai do "em aberto" e
  aparece na visão por competência; (2) anotar desvio de valor de ocorrência
  paga/recebida — auditoria pura, não altera o status (**lançamento vence
  exceção**: pago/recebido = aconteceu; justificado = não aconteceu, com
  motivo).
- **O status atual compara existência, não valor** — `valor_ocorrido` e
  `valor_esperado_original` (snapshot do valor do pai no momento, preenchido
  pelo servidor) ficam como documentação e preparam uma futura checagem de
  coerência de valor, fora de escopo.
- **Uma exceção por competência** (UNIQUE; 409 em duplicata).
- **Exceção TEM DELETE físico** — é anotação corrigível, não histórico
  financeiro (mesma classe de compras/metas); remover reabre o atraso.
- Autorização derivada do pai: lê quem lê o contrato, escreve quem escreve
  nele.
- Fora de escopo: motivos categorizados (texto livre por ora) e sugestão
  automática de exceção por padrão histórico.

### Contas e saldo projetado — evolução de cartoes_contas, sem tabela nova

Contas correntes/aplicações NÃO viraram tabela própria: `cartoes_contas` é a
entidade única (1 linha por instrumento), com `tipo` distinguindo `credito` /
`debito` / `aplicacao`. O achado central do desenho: o elo que faltava não
era "portador" (quem gastou já é `compras.pessoa_id`) e sim **fatura → conta
que paga** (`conta_debito_id` nos cartões de crédito, mesma titularidade).

- **`titular_id` é obrigatório** (NOT NULL + RESTRICT) — cartão órfão quebra
  agregação por conta e RLS de faturas.
- **`saldo_base` + `saldo_base_data`** moram na conta (par obrigatório;
  multi-conta por pessoa é real, sem fallback em pessoa). O saldo vale no fim
  do dia de referência; a projeção soma eventos com data posterior.
- **Conta destino/meio padrão nos contratos**: `receitas_fixas.conta_destino_id`
  e `despesas_fixas.cartao_conta_padrao_id`, com **herança server-side** nos
  lançamentos vinculados — campo OMITIDO herda; `null` explícito não
  (pix/dinheiro deliberado). Mesma distinção undefined/null do default de
  `competencia_referencia`.
- **PIX exige conta, dinheiro não**: flag `exige_conta` no catálogo
  `formas_pagamento` (curado pelo admin do sistema), sem enum novo. Compra
  com forma exigente e sem conta após a herança → 400. Dinheiro físico é a
  única categoria legitimamente sem conta — fica fora da projeção.
  **Divergência (conferida em 2026-11-28):** em PROD todas as formas estão
  com `exige_conta = false`, inclusive PIX — a regra existe no código, mas o
  catálogo não a liga. Intenção da autora: **PIX, Débito e Crédito** devem
  exigir conta (o cartão também é um meio com conta própria); Boleto e
  Dinheiro, não. Pendente no `backlog.md`.
- **Saldo é opt-in por conta × casa**: `compartilha_saldo` em
  `cartao_casa_visibilidade`, separado do `compartilhado` de lançamentos —
  consentimentos independentes (casal compartilha tudo; filha compartilha
  lançamentos sem expor saldo).
- **`GET /saldo-projetado`** é derivado, nunca armazenado: saldo_base +
  receitas lançadas/esperadas − parcelas de débito − faturas a vencer −
  despesas esperadas, respeitando exceções (justificados fora) e o fuso do
  usuário. Sem double-count por construção (esperado não lançado não está em
  fatura; lançado sai dos esperados). Avisos apontam configuração incompleta
  em vez de falhar.
- Fora de escopo: `portador_id` formal (cosmético — `compras.pessoa_id` já
  rastreia quem gastou).

### Importação de extrato e de fatura — evidência separada do lançamento

Contratos 3.13.0 (extrato de conta) e 3.14.0 (fatura de cartão), em PROD
desde 2026-11-28. Plano no workspace: `docs/planos/importacao-extrato-p4a.md`.

- **Importar não é lançar.** A linha do extrato (`movimentos_bancarios`) é
  evidência bancária; compra e receita continuam sendo os eventos do domínio.
  Cada linha recebe no máximo uma decisão: vínculo a compra (e, na fatura, à
  **parcela** da compra), vínculo a receita, ou "não é gasto nem receita" com
  motivo (`fatura`, `transferencia`, `estorno`, `outro`). O status (pendente
  ou resolvido) é derivado dessas colunas, nunca gravado.
- **Tabelas só do backend**: `importacoes_extrato`, `movimentos_bancarios` e
  `importacao_movimentos` têm RLS negando tudo a `anon`/`authenticated`
  (como `convites`). Extrato é dado sensível e nada no app lê essas tabelas
  pela API REST.
- **O arquivo não é guardado**, só as linhas lidas e a linha original de
  cada uma. Cabeçalhos com nome, CPF, agência e conta são descartados na
  leitura; do nome do arquivo saem as sequências de 11+ dígitos (CPF).
- **Leitura no back**, a partir dos bytes (o front manda base64; o parser
  JSON da rota aceita 2 MB). Formatos detectados pelo conteúdo: OFX, TXT do
  Itaú, Excel do BTG, CSV do Nubank (conta e cartão), fatura do cartão Nubank (PDF), fatura do Itaú (`.xlsx`), fatura do BTG
  (`.xlsx`/`.ods`), extrato da conta do Itaú e do Mercado Pago e fatura do
  cartão Mercado Pago (PDF, via `pdfjs-dist`, que exige Node >= 22.13). PDF com senha: a senha vem no POST, é usada só em
  memória e nunca gravada (`pdf_com_senha`, `senha_incorreta`). Planilha com
  senha não é aberta: a mensagem explica como salvar sem senha.
- **Identidade da linha (reimportar não duplica)**: `fitid` do banco quando
  existe (OFX, CSV do Nubank, ID da operação com o valor no extrato do
  Mercado Pago, código de autorização do BTG com parcela e sinal); senão chave natural (data e hora, valor, descrição normalizada em
  25 caracteres, parcela "N/M" e ordinal). Linha já vista mantém a decisão e
  tem os campos vazios completados (o TXT do Itaú completa ação e favorecido
  do OFX).
- **PDF do Itaú × TXT/OFX:** o PDF não tem a descrição curta nem
  identificador; entre esses formatos a linha é reconhecida por conta, data e
  valor, com o nome como desempate, e cada movimento serve a uma linha só
  (`entreFormatos.ts`). O mesmo vale entre a fatura do Itaú em PDF e em
  planilha, considerando também o número da parcela.
- **Vínculo por compra + número da parcela** (`compra_parcela`), não pelo id
  da parcela: `PUT /compras` apaga e recria as parcelas. Unicidade por
  (compra, parcela); compra à vista continua com uma linha só.
- **Sugestões só sugerem** (memória da última decisão para a mesma
  descrição, pagamento de fatura, transferência para a titular, estorno,
  candidato de "já lançado", tarifas em "Impostos e taxas"). Nada é
  decidido sem a pessoa.
- **Quem gerencia a conta** (`cartao_conta_gestores`): além do titular,
  importa extratos e edita a conta; não troca o titular nem a lista, não
  ativa nem desativa. Quem cadastra conta para outra pessoa passa a
  gerenciá-la. Um trigger impede a troca de titular pela API REST por quem
  não é o titular.
- Depois do 3.14.0, a linha ganhou outros destinos: estorno de uma compra,
  pagamento de acerto, transferência entre contas e repasse (tabela
  `transferencias`, com histórico próprio). Ver `architecture.md`.
- Fora de escopo por ora: relações 1:N e N:1 entre linha e lançamento e painel
  de regras.

### Apagar de verdade — as exceções

O princípio "desativar, não apagar" vale para o domínio. Fora dele: o
comprovante pode ser **apagado para sempre** por quem o enviou (o arquivo e os
dados lidos saem; a despesa fica) e pela rotina de retenção; e o que foi
registrado por engano pode ser desfeito (estorno, pagamento de acerto,
transferência e repasse, estes com histórico).

### Fuso horário — "hoje" é do usuário, não do servidor

Toda lógica sensível a "hoje" (status de despesas/receitas fixas, filtro
`?vigente=`, default do encerrar) usa o fuso da pessoa autenticada
(`pessoas.fuso_horario`, IANA, default `America/Sao_Paulo`), não UTC nem o
relógio do servidor. Editável via `PUT /pessoas/:id`; validado com `Intl`
(qualquer fuso IANA). Datas **gravadas** (`data`, `competencia`) sempre foram
fornecidas pelo cliente e não são afetadas.

### Por quê

- Catálogos (categorias, formas de pagamento, origens de receita) mudam
  raramente e valem para todos os usuários; expor escrita via API criaria
  necessidade de controle de permissão global sem benefício real.
- Faturas e parcelas são consequência de uma compra — permitir criação
  avulsa quebraria a consistência entre compra, parcelas e fatura.
- Delete físico destruiria histórico financeiro; desativação lógica
  preserva relatórios e referências antigas.
