// Rotina de retenção dos comprovantes (LGPD, decisão de 01/12/2026): apaga o
// arquivo e os dados lidos da nota quando o prazo da casa acaba (5 anos
// completos depois do ano da despesa; a despesa continua).
//
// Sem --aplicar só mostra o que seria apagado (a conferência vem antes).
//   DEV:   npm run comprovantes:retencao            (só conta)
//          npm run comprovantes:retencao -- --aplicar
//   PROD:  rodar no Railway (tem as variáveis do banco e do R2):
//          node dist/scripts/comprovantesRetencao.js --aplicar
// Fazer uma exportação para quem precisar antes de aplicar.

import pool from '../db';
import { armazenamentoS3, configurado } from '../services/comprovantes/armazenamento';
import { aplicarRetencao } from '../services/comprovantes/servico';

async function main() {
  const aplicar = process.argv.includes('--aplicar');
  if (aplicar && !configurado()) throw new Error('Armazenamento não configurado (COMPROVANTES_S3_*): nada a apagar aqui.');

  const { vencidos, apagados } = await aplicarRetencao(pool, armazenamentoS3, { aplicar });
  const porCasa = new Map<number, number>();
  for (const v of vencidos) porCasa.set(v.casa_id, (porCasa.get(v.casa_id) ?? 0) + 1);

  console.log(`Vencidos pela retenção: ${vencidos.length}${porCasa.size ? ` (por casa: ${[...porCasa].map(([c, n]) => `#${c}=${n}`).join(', ')})` : ''}`);
  console.log(aplicar ? `Apagados: ${apagados}` : 'Nada foi apagado (sem --aplicar).');
  await pool.end();
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
