// Respaldo automatico de la base de datos a JSON (invocar desde cron, diario 03:00)
// Uso: node scripts/backup.mjs   (env: BACKUP_DIR=/opt/mundo_escolar/backups)
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import sql from 'mssql';

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(here, '..', '.env') });
const outDir = process.env.BACKUP_DIR || path.join(here, '..', '..', 'backups');
fs.mkdirSync(outDir, { recursive: true });

const TABLAS = ['CONFIG', 'USUARIOS', 'VENDEDORES', 'CLIENTES', 'INDICE_RUTAS', 'ENTREGAS', 'DEUDAS', 'MOVIMIENTOS', 'SESIONES_USUARIO'];
const cfg = {
  server: process.env.DB_SERVER || '127.0.0.1',
  port: Number(process.env.DB_PORT || 1433),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || 'MUNDO_ESCOLAR',
  options: {
    encrypt: String(process.env.DB_ENCRYPT || 'false') === 'true',
    trustServerCertificate: String(process.env.DB_TRUST_SERVER_CERT || 'true') === 'true',
  },
};

const pool = await sql.connect(cfg);
const tablas = {};
for (const t of TABLAS) {
  try { const r = await pool.request().query(`SELECT * FROM dbo.${t}`); tablas[t] = r.recordset; }
  catch (e) { tablas[t] = []; console.warn('[backup] tabla', t, e.message); }
}
await pool.close();

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const file = path.join(outDir, `backup-${stamp}.json`);
fs.writeFileSync(file, JSON.stringify({ version: 1, generadoEn: new Date().toISOString(), generadoPor: 'cron', tablas }));

const files = fs.readdirSync(outDir).filter(f => f.startsWith('backup-') && f.endsWith('.json')).sort();
while (files.length > 14) {
  const old = files.shift();
  try { fs.unlinkSync(path.join(outDir, old)); } catch (e) {}
}
console.log('BACKUP_OK', file);
