import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getPool } from '../db.js';

// Servicio compartido de respaldos: lo usan el cron horario (scripts/backup.mjs) y el panel admin.
// UN SOLO formato automatico: JSON (portable y restaurable desde el propio panel con el PIN maestro).
// Retencion por niveles: todo lo de las ultimas 48 horas; despues, 1 respaldo por dia hasta cumplir 180 dias.
export const BACKUP_TABLAS = ['CONFIG', 'USUARIOS', 'VENDEDORES', 'CLIENTES', 'INDICE_RUTAS', 'ENTREGAS', 'DEUDAS', 'MOVIMIENTOS', 'SESIONES_USUARIO', 'CARGA_AUTOVENTA', 'VENTAS_AUTOVENTA'];
const RETIENE_DIAS = 180; // 6 meses: pasado ese plazo, el respaldo se elimina automaticamente
const RETIENE_HORAS_COMPLETO = 48; // primeras 48 h se conserva cada respaldo horario

export function checksumTablas(tablas) {
  return crypto.createHash('sha256').update(JSON.stringify(tablas || {})).digest('hex');
}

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

export async function exportarTablas(pool, generadoPor) {
  const tablas = {};
  for (const t of BACKUP_TABLAS) {
    // Un respaldo jamas debe salir "con exito" con una tabla vacia por un error de lectura: se falla fuerte
    let r;
    try { r = await pool.request().query(`SELECT * FROM dbo.${t}`); }
    catch (e) { throw new Error(`No se pudo leer la tabla ${t} para el respaldo: ${e.message}`); }
    tablas[t] = r.recordset;
  }
  const conteos = {};
  for (const t of BACKUP_TABLAS) conteos[t] = tablas[t].length;
  return { version: 1, generadoEn: new Date().toISOString(), generadoPor: generadoPor || 'panel', tablas, conteos, checksumSha256: checksumTablas(tablas) };
}

function limpiarRetencion(outDir) {
  let nombres = [];
  try { nombres = fs.readdirSync(outDir); } catch (e) { return; }
  const ahora = Date.now();
  const limiteCompleto = ahora - RETIENE_HORAS_COMPLETO * 3600000;
  const limiteDias = ahora - RETIENE_DIAS * 86400000;
  const items = [];
  for (const f of nombres) {
    if (!f.startsWith('backup-') || !f.endsWith('.json')) continue;
    try { items.push({ f, mtime: fs.statSync(path.join(outDir, f)).mtime.getTime() }); } catch (e) {}
  }
  items.sort((a, b) => b.mtime - a.mtime);
  const diasVistos = new Set();
  for (const it of items) {
    try {
      if (it.mtime < limiteDias) { fs.unlinkSync(path.join(outDir, it.f)); continue; }
      if (it.mtime < limiteCompleto) {
        const dia = new Date(it.mtime).toISOString().slice(0, 10);
        if (diasVistos.has(dia)) fs.unlinkSync(path.join(outDir, it.f));
        else diasVistos.add(dia);
      }
    } catch (e) {}
  }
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
  return { json, ultimoJson: json[0] || null };
}

export function resolverArchivoBackup(archivo) {
  const nombre = path.basename(String(archivo || ''));
  if (!nombre || !/^backup-.*\.json$/i.test(nombre)) throw new Error('Archivo de respaldo inválido.');
  for (const d of backupJsonDirs()) {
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
  // Escritura atomica: primero un temporal y luego se renombra; un respaldo nunca queda a medias
  const rutaTmp = ruta + '.tmp';
  fs.writeFileSync(rutaTmp, JSON.stringify(backup));
  fs.renameSync(rutaTmp, ruta);
  limpiarRetencion(outDir);
  const st = fs.statSync(ruta);
  return { archivo: nombre, ruta, bytes: st.size, mb: Math.round((st.size / 1048576) * 100) / 100 };
}
