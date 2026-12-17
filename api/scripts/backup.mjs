// Respaldo automatico 4 veces al dia (cron del servidor: 00, 06, 12 y 18 h) — usa el servicio compartido src/services/backup.js
// (misma logica que el boton "Crear respaldo ahora" del panel; retencion por niveles hasta 180 dias)
// Uso: node scripts/backup.mjs   (env: BACKUP_DIR=/opt/mundo_escolar/backups)
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(here, '..', '.env') });

const { crearBackupJSON } = await import('../src/services/backup.js');
const creado = await crearBackupJSON({ generadoPor: 'cron' });
console.log('BACKUP_OK', creado.ruta);
process.exit(0);
