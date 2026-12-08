import { Pool, types } from 'pg';

// NUMERIC (OID 1700) vem como string por padrão; o contrato da API declara number.
types.setTypeParser(1700, (value) => parseFloat(value));

// O Supabase local do DEV (127.0.0.1/localhost) não aceita SSL; os bancos
// da nuvem (PROD e TCC) usam SSL como sempre.
const bancoLocal = /@(127\.0\.0\.1|localhost)[:/]/.test(process.env.DATABASE_URL ?? '');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: bancoLocal ? false : { rejectUnauthorized: false },
  // Abrir conexão com o banco na nuvem custa perto de 1 s (back e banco em
  // regiões diferentes). O padrão fecha a ociosa em 10 s.
  idleTimeoutMillis: 5 * 60 * 1000,
  keepAlive: true,
});

// O banco ou a rede podem fechar uma conexão ociosa. O pool a descarta e abre
// outra, mas sem este ouvinte o erro derrubaria o processo.
pool.on('error', (err) => {
  console.error('[db] conexão ociosa encerrada', err.message);
});

export default pool;
