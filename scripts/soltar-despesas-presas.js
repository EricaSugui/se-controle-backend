// Solta do acerto as despesas que ficaram "presas": estão fora da conta (sem
// conta, mês sem combinado ou divisão inválida) e, mesmo assim, entraram no
// snapshot de acertos antigos, então não se editam nem se cancelam. Marca as
// linhas de `acerto_despesas` como `contada = false`; a linha NÃO é apagada, e
// os relatórios antigos continuam como foram. Plano:
// docs/planos/acerto-relatorio-e-avisos.md (workspace), "Script único em PROD".
//
// Roda DEPOIS do deploy do back que respeita a coluna `contada` (migration
// 1785300000040). Primeiro SEM --aplicar: só mostra o que faria.
//
//   npm run build
//   DATABASE_URL=<banco> node scripts/soltar-despesas-presas.js <compra_id> [<compra_id> ...]
//   DATABASE_URL=<banco> node scripts/soltar-despesas-presas.js --aplicar <compra_id> [...]
//
// Os ids vêm da consulta docs/produto/conferencia-acerto-despesas-presas.sql
// (workspace), coluna compra_id com presa = 'sim'. O script só solta o id que o
// próprio cálculo do acerto considera fora da conta hoje; outro id é recusado.

const { calcularAcerto, idsForaDaConta } = require('../dist/services/acertoContas');
const pool = require('../dist/db').default;

(async () => {
  const args = process.argv.slice(2);
  const aplicar = args.includes('--aplicar');
  const ids = [...new Set(args.filter((a) => a !== '--aplicar').map(Number))];
  if (ids.length === 0 || ids.some((n) => !Number.isInteger(n) || n <= 0)) {
    console.error('Uso: node scripts/soltar-despesas-presas.js [--aplicar] <compra_id> [<compra_id> ...]');
    process.exitCode = 1;
    return;
  }
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL não definida.');
    process.exitCode = 1;
    return;
  }

  const { rows: compras } = await pool.query(
    `SELECT c.id, c.casa_id, c.data::text AS data, c.status, COALESCE(NULLIF(c.descricao, ''), 'Compra sem descrição') AS descricao
       FROM compras c WHERE c.id = ANY($1)`,
    [ids]
  );
  const porId = new Map(compras.map((c) => [c.id, c]));
  const foraPorCasa = new Map();
  for (const casaId of new Set(compras.map((c) => c.casa_id))) {
    foraPorCasa.set(casaId, new Set(idsForaDaConta(await calcularAcerto(casaId))));
  }

  console.log(aplicar ? 'APLICANDO\n' : 'SIMULAÇÃO (nada será gravado; use --aplicar)\n');
  const alvos = [];
  for (const id of ids) {
    const compra = porId.get(id);
    if (!compra) { console.log(`#${id}: compra não encontrada — ignorada`); continue; }
    const rotulo = `#${id} ${compra.data} "${compra.descricao}" (casa ${compra.casa_id})`;
    if (compra.status !== 'ativa') { console.log(`${rotulo}: não está ativa — ignorada`); continue; }
    if (!foraPorCasa.get(compra.casa_id).has(id)) {
      console.log(`${rotulo}: o acerto NÃO a considera fora da conta — ignorada (corrija-a na tela)`);
      continue;
    }
    const { rows } = await pool.query('SELECT id, acerto_id FROM acerto_despesas WHERE origem_id = $1 AND contada ORDER BY id', [id]);
    if (rows.length === 0) { console.log(`${rotulo}: já está solta — nada a fazer`); continue; }
    console.log(`${rotulo}: ${rows.length} linha(s) de acerto (acertos ${rows.map((r) => r.acerto_id).join(', ')}) → contada = false`);
    alvos.push(...rows.map((r) => r.id));
  }

  if (alvos.length === 0) { console.log('\nNada a fazer.'); return; }
  if (!aplicar) { console.log(`\nMarcaria ${alvos.length} linha(s). Rode de novo com --aplicar para gravar.`); return; }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rowCount } = await client.query('UPDATE acerto_despesas SET contada = false WHERE id = ANY($1) AND contada', [alvos]);
    await client.query('COMMIT');
    console.log(`\nPronto: ${rowCount} linha(s) marcadas como contada = false.`);
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => pool.end());
