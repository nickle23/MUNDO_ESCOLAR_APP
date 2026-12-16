import fs from 'fs';
import path from 'path';
import { getPool } from '../db.js';

// Servicio compartido de respaldos: lo usan el cron diario (scripts/backup.mjs) y el panel admin.
// Capa JSON: un archivo por respaldo en BACKUP_DIR (se conservan los ultimos 180 dias; lo mas viejo se elimina solo).
// Capa nativa .bak: la genera el servidor cada 15 min en /opt/backups/mundo_escolar (solo se lista/descarga aqui).
export const BACKUP_TABLAS = ['CONFIG', 'USUARIOS', 'VENDEDORES', 'CLIENTES', 'INDICE_RUTAS', 'ENTREGAS', 'DEUDAS', 'MOVIMIENTOS', 'SESIONES_USUARIO', 'CARGA_AUTOVENTA', 'VENTAS_AUTOVENTA'];
const RETIENE_DIAS = 180; // 6 meses: pasado ese plazo, el respaldo se elimina automaticamente

export function backupJsonDirs() {
  const dirs = [];
  if (process.env.BACKUP_DIR) dirs.push(process.env.BACKUP_DIR);
  dirs.push('/opt/mundo_escolar/backups');
  try {
    const aqui = path.dirname(new URL(import.meta.url).pathname);
    dirs.push(path.resolve(aqui, '..', '..', '..', 'backups'));
    dirs.push(path.resolve(aqui, '..', '..', 'backups'));
  } catch (e) {}
  return [...new Set(dirs)];
}

export function backupNativoDir() {
  return process.env.BACKUP_NATIVO_DIR || '/opt/backups/mundo_escolar';
}

export async function exportarTablas(pool, generadoPor) {
  const tablas = {};
  for (const t of BACKUP_TABLAS) {
    try { const r = await pool.request().query(`SELECT * FROM dbo.${t}`); tablas[t] = r.recordset; }
    catch (e) { tablas[t] = []; }
  }
  return { version: 1, generadoEn: new Date().toISOString(), generadoPor: generadoPor || 'panel', tablas };
}

function listarDir(dir, ext) {
  try {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter(f => f.toLowerCase().endsWith(ext) && (ext !== '.json' ? true : f.startsWith('backup-')))
      .map(f => {
        const st = fs.statSync(path.join(dir, f));
        return { archivo: f, fecha: st.mtime.toISOString(), bytes: st.size, mb: Math.round((st.size / 1048576) * 100) / 100 };
      })
      .sort((a, b) => (a.archivo < b.archivo ? 1 : -1));
  } catch (e) { return []; }
}

export function listarBackups() {
  const porArchivo = new Map();
  for (const d of backupJsonDirs()) {
    for (const item of listarDir(d, '.json')) {
      if (!porArchivo.has(item.archivo)) porArchivo.set(item.archivo, item);
    }
  }
  const json = [...porArchivo.values()].sort((a, b) => (a.archivo < b.archivo ? 1 : -1));
  const nativos = listarDir(backupNativoDir(), '.bak');
  return { json, nativos, ultimoJson: json[0] || null, ultimoNativo: nativos[0] || null };
}

export function resolverArchivoBackup(archivo) {
  const nombre = path.basename(String(archivo || ''));
  if (!nombre || (!/^backup-.*\.json$/i.test(nombre) && !/\.bak$/i.test(nombre))) throw new Error('Archivo de respaldo inválido.');
  for (const d of [...backupJsonDirs(), backupNativoDir()]) {
    const ruta = path.join(d, nombre);
    try { if (fs.existsSync(ruta)) return { ruta, nombre }; } catch (e) {}
  }
  throw new Error('Archivo de respaldo no encontrado en el servidor.');
}

export async function crearBackupJSON({ generadoPor } = {}) {
  const pool = await getPool();
  const backup = await exportarTablas(pool, generadoPor || 'cron');
  let outDir = process.env.BACKUP_DIR || '';
  if (!outDir) {
    const candidatos = backupJsonDirs();
    outDir = candidatos.find(d => { try { return fs.existsSync(d); } catch (e) { return false; } }) || candidatos[0];
  }
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const nombre = `backup-${stamp}.json`;
  const ruta = path.join(outDir, nombre);
  fs.writeFileSync(ruta, JSON.stringify(backup));
  // Retencion por antiguedad (6 meses): lo mas viejo se elimina solo, para no ocupar espacio en vano
  const limiteRet = Date.now() - RETIENE_DIAS * 86400000;
  for (const f of fs.readdirSync(outDir)) {
    if (!f.startsWith('backup-') || !f.endsWith('.json')) continue;
    try {
      const stF = fs.statSync(path.join(outDir, f));
      if (stF.mtime.getTime() < limiteRet) fs.unlinkSync(path.join(outDir, f));
    } catch (e) {}
  }
  const st = fs.statSync(ruta);
  return { archivo: nombre, ruta, bytes: st.size, mb: Math.round((st.size / 1048576) * 100) / 100 };
}
