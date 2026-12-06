// Máscara de CPF no que foi importado antes dela (LGPD, 05/12/2026).
//
// Sem --aplicar só conta: faz tudo numa transação e desfaz. Nenhum valor é
// mostrado.
//   DEV:   npx dotenv -e .env.dev -- npx ts-node --transpile-only src/scripts/mascararCpfImportado.ts [--aplicar]
//   PROD:  depois do backup, no Railway:
//          node dist/scripts/mascararCpfImportado.js --aplicar

import pool from '../db';
import { limparCpfImportado } from '../services/extrato/limparCpf';

async function main() {
  const aplicar = process.argv.includes('--aplicar');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const total = await limparCpfImportado(client);
    await client.query(aplicar ? 'COMMIT' : 'ROLLBACK');
    console.log(`Com CPF no texto: ${total.movimentos} linhas importadas, ${total.despesas} despesas e ${total.receitas} receitas lançadas a partir delas.`);
    console.log(aplicar ? 'Mascarado.' : 'Nada foi alterado (sem --aplicar).');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  await pool.end();
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
