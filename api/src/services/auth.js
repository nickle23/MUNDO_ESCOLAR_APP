import { getPool, sql } from '../db.js';
import crypto from 'crypto';

export function hashToken(t) { return crypto.createHash('sha256').update(String(t || '')).digest('hex'); }

// PINs guardados como 'h:' + SHA-256 (nunca en texto plano en BD ni en respaldos).
// La verificacion acepta el formato viejo en plano (migracion oportunista al entrar) y el nuevo hasheado.
export function hashPin(pin) { return 'h:' + crypto.createHash('sha256').update(String(pin ?? '')).digest('hex'); }
export function pinEsHash(almacenado) { return String(almacenado || '').startsWith('h:'); }
export function pinCoincide(almacenado, provisto) {
  const a = String(almacenado ?? '');
  const p = String(provisto ?? '').trim();
  if (!a || !p) return false;
  return pinEsHash(a) ? a === hashPin(p) : a === p;
}

async function verifyPin(params = {}) {
  const pin = String(params.pin || '').trim();
  if (!pin) throw new Error('PIN requerido.');
  const pool = await getPool();
  let r;
  try {
    r = await pool.request()
      .input('pin', sql.NVarChar(50), pin)
      .input('pinHash', sql.NVarChar(66), hashPin(pin))
      .query(`
        SELECT TOP 1 ID_USUARIO, NOMBRE, CONDUCTOR_HOJA, ROL, PUEDE_COBRAR_DEUDAS, ACTIVO, PIN,
               PUEDE_VER_RUTAS_ANTIGUAS, PUEDE_VER_RUTAS_FUTURAS, PUEDE_VER_DEUDAS, ES_ADMIN_MAESTRO, PUEDE_VER_ASISTENCIAS, PUEDE_VER_PREVENTAS, PUEDE_ELIMINAR_DEUDAS, PUEDE_VER_PINES,
               (SELECT COUNT(*) FROM dbo.USUARIOS WHERE (PIN = @pin OR PIN = @pinHash) AND ACTIVO = 1) AS NCONPIN
        FROM dbo.USUARIOS
        WHERE (PIN = @pin OR PIN = @pinHash) AND ACTIVO = 1
      `);
  } catch (e) {
    r = await pool.request()
      .input('pin', sql.NVarChar(50), pin)
      .input('pinHash', sql.NVarChar(66), hashPin(pin))
      .query(`
        SELECT TOP 1 ID_USUARIO, NOMBRE, CONDUCTOR_HOJA, ROL, PUEDE_COBRAR_DEUDAS, ACTIVO, PIN, ES_ADMIN_MAESTRO,
               (SELECT COUNT(*) FROM dbo.USUARIOS WHERE (PIN = @pin OR PIN = @pinHash) AND ACTIVO = 1) AS NCONPIN
        FROM dbo.USUARIOS
        WHERE (PIN = @pin OR PIN = @pinHash) AND ACTIVO = 1
      `);
  }
  const row = r.recordset[0];
  if (!row) throw new Error('PIN inválido o usuario inactivo.');
  if (Number(row.NCONPIN || 0) > 1) throw new Error('Este PIN está asignado a más de un usuario. Contacta al administrador para corregirlo.');
  // Migracion oportunista: PIN legado en plano -> se guarda hasheado al entrar correctamente
  if (row.PIN && !pinEsHash(row.PIN)) {
    try { await pool.request().input('id', sql.NVarChar(50), String(row.ID_USUARIO)).input('h', sql.NVarChar(66), hashPin(pin)).query('UPDATE dbo.USUARIOS SET PIN=@h WHERE ID_USUARIO=@id'); } catch (e) {}
  }
  // Permisos por seccion del panel: sin fila guardada la seccion queda permitida (compatibilidad)
  const SECCIONES_PANEL = ['dashboard', 'rutas', 'usuarios', 'vendedores', 'clientes', 'deudas'];
  const secciones = {};
  for (const s of SECCIONES_PANEL) secciones[s] = true;
  try {
    const ps = await pool.request().input('id', sql.NVarChar(50), String(row.ID_USUARIO)).query('SELECT SECCION, PERMITIDO FROM dbo.PERMISOS_USUARIO WHERE ID_USUARIO=@id');
    for (const x of ps.recordset) { if (SECCIONES_PANEL.includes(String(x.SECCION))) secciones[String(x.SECCION)] = Number(x.PERMITIDO) === 1; }
  } catch (e) {}
  return {
    secciones,
    id: String(row.ID_USUARIO),
    nombre: String(row.NOMBRE || ''),
    conductorHoja: String(row.CONDUCTOR_HOJA || ''),
    rol: String(row.ROL || 'REPARTIDOR'),
    puedeCobrarDeudas: !!row.PUEDE_COBRAR_DEUDAS,
    puedeVerRutasAntiguas: row.PUEDE_VER_RUTAS_ANTIGUAS == null ? true : !!row.PUEDE_VER_RUTAS_ANTIGUAS,
    puedeVerRutasFuturas: row.PUEDE_VER_RUTAS_FUTURAS == null ? true : !!row.PUEDE_VER_RUTAS_FUTURAS,
    puedeVerDeudas: row.PUEDE_VER_DEUDAS == null ? true : !!row.PUEDE_VER_DEUDAS,
    puedeVerAsistencias: row.PUEDE_VER_ASISTENCIAS == null ? false : !!row.PUEDE_VER_ASISTENCIAS,
    puedeVerPreventas: row.PUEDE_VER_PREVENTAS == null ? false : !!row.PUEDE_VER_PREVENTAS,
    puedeEliminarDeudas: row.PUEDE_ELIMINAR_DEUDAS == null ? false : !!row.PUEDE_ELIMINAR_DEUDAS,
    puedeVerPines: row.PUEDE_VER_PINES == null ? false : !!row.PUEDE_VER_PINES,
    esAdminMaestro: !!row.ES_ADMIN_MAESTRO,
  };
}

const SESION_CERRADA = 'Sesión cerrada o iniciada en otro dispositivo. Ingresa tu PIN nuevamente.';

export async function requireAuth(params = {}) {
  let user;
  try {
    user = await verifyPin(params);
  } catch (e) {
    // Con token de sesion presente, si la identidad ya no existe (usuario borrado/desactivado o sistema reiniciado)
    // la respuesta es SESION_CERRADA: la app del dispositivo cierra sesion al instante en lugar de quedarse abierta.
    if (String(params.token || params.sesionToken || '').trim()) throw new Error(SESION_CERRADA);
    throw e;
  }
  const token = String(params.token || params.sesionToken || '').trim();
  const pool = await getPool();
  let rows = [];
  try {
    const r = await pool.request().input('id', sql.NVarChar(50), user.id)
      .query('SELECT TOP 1 ID_SESION, TOKEN_HASH, DATEDIFF(day, CONECTADO_EN, SYSUTCDATETIME()) AS DIAS FROM dbo.SESIONES_USUARIO WHERE ID_USUARIO=@id AND ACTIVA=1 ORDER BY CONECTADO_EN DESC');
    rows = r.recordset || [];
  } catch (e) { return user; }
  if (!rows.length) {
    if (token) throw new Error(SESION_CERRADA);
    return user;
  }
  if (Number(rows[0].DIAS || 0) > 7) {
    try { await pool.request().input('sid', sql.NVarChar(64), String(rows[0].ID_SESION)).query('UPDATE dbo.SESIONES_USUARIO SET ACTIVA=0, DESCONECTADO_EN=SYSUTCDATETIME() WHERE ID_SESION=@sid'); } catch (e) {}
    throw new Error(SESION_CERRADA);
  }
  // Comparacion en tiempo constante del hash del token (evita filtrar informacion por tiempos de respuesta)
  const hashEsperado = Buffer.from(String(rows[0].TOKEN_HASH || ''), 'utf8');
  const hashRecibido = Buffer.from(hashToken(token), 'utf8');
  if (!token || hashEsperado.length !== hashRecibido.length || !crypto.timingSafeEqual(hashEsperado, hashRecibido)) throw new Error(SESION_CERRADA);
  try {
    await pool.request().input('sid', sql.NVarChar(64), String(rows[0].ID_SESION))
      .query('UPDATE dbo.SESIONES_USUARIO SET ULTIMA_VEZ=SYSUTCDATETIME() WHERE ID_SESION=@sid AND ULTIMA_VEZ < DATEADD(minute,-1,SYSUTCDATETIME())');
  } catch (e) {}
  return { ...user, idSesion: String(rows[0].ID_SESION) };
}

export async function reportarUbicacion(params = {}) {
  const user = await requireAuth(params);
  const lat = Number(params.latitud ?? params.lat);
  const lon = Number(params.longitud ?? params.lon ?? params.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    throw new Error('Ubicación inválida.');
  }
  const precision = Math.max(0, Math.min(100000, Math.round(Number(params.precision) || 0)));
  const pool = await getPool();
  try {
    await pool.request()
      .input('sid', sql.NVarChar(64), String(user.idSesion || ''))
      .input('lat', sql.Decimal(10, 6), lat)
      .input('lon', sql.Decimal(10, 6), lon)
      .input('prec', sql.Decimal(10, 0), precision)
      .query('UPDATE dbo.SESIONES_USUARIO SET LATITUD=@lat, LONGITUD=@lon, PRECISION_M=@prec, UBICACION_EN=SYSUTCDATETIME(), ULTIMA_VEZ=SYSUTCDATETIME() WHERE ID_SESION=@sid AND ACTIVA=1');
  } catch (e) {
    return { ok: true, sinColumnas: true };
  }
  return { ok: true };
}

// Registro en MOVIMIENTOS desde auth (sin dependencias circulares): nunca bloquea la operacion principal
async function logMovAuth(user, tipo, resultado, observacion) {
  try {
    const pool = await getPool();
    const id = 'MOV_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8).toUpperCase();
    await pool.request()
      .input('id', sql.NVarChar(100), id)
      .input('tipo', sql.NVarChar(40), tipo)
      .input('res', sql.NVarChar(60), resultado || null)
      .input('usr', sql.NVarChar(150), user?.nombre || user?.id || null)
      .input('obs', sql.NVarChar(sql.MAX), observacion || null)
      .query(`INSERT INTO dbo.MOVIMIENTOS (ID_MOVIMIENTO,FECHA_HORA,TIPO,ID_CLIENTE,CLIENTE_NOMBRE,ID_RUTA,ID_ENTREGA,ID_DEUDA,MONTO_APLICADO,EFECTIVO,YAPE,TRANSFERENCIA,RESULTADO,VENCIMIENTO_NUEVO,USUARIO,OBSERVACION)
        VALUES (@id,SYSUTCDATETIME(),@tipo,NULL,NULL,NULL,NULL,NULL,0,0,0,0,@res,NULL,@usr,@obs)`);
  } catch (e) {}
}

export async function logoutUser(params = {}) {
  try {
    const user = await requireAuth(params);
    if (user.idSesion) {
      const pool = await getPool();
      await pool.request().input('sid', sql.NVarChar(64), String(user.idSesion))
        .query('UPDATE dbo.SESIONES_USUARIO SET ACTIVA=0, DESCONECTADO_EN=SYSUTCDATETIME() WHERE ID_SESION=@sid');
      await logMovAuth(user, 'SESION', 'SESION_CERRADA', `Sesión cerrada por el usuario (dispositivo registrado en su sesión)`);
    }
  } catch (e) {}
  return { ok: true };
}

// Modelo aproximado desde el User-Agent (respaldo cuando el cliente no envia el modelo real)
export function modeloDesdeUA(ua) {
  const s = String(ua || '');
  if (!s) return '';
  const andSeg = s.match(/Android[^;]*;\s*([^;)]+?)(?:\s+Build\/|\)|;)/i);
  if (andSeg) {
    const m = andSeg[1].trim();
    if (m && !/^(wv|mobile|safari|chrome)$/i.test(m)) return m;
  }
  if (/iPhone/.test(s)) return 'iPhone';
  if (/iPad/.test(s)) return 'iPad';
  if (/Windows NT/.test(s)) return 'Windows (PC)';
  if (/Macintosh|Mac OS X/.test(s)) return 'macOS (Mac)';
  if (/CrOS/.test(s)) return 'ChromeOS';
  if (/Linux/.test(s)) return 'Linux (PC)';
  return '';
}

// Chequeo ligero de sesion: si el admin expulsa al usuario, su siguiente chequeo (<=5s) detecta la sesion cerrada y la app lo desconecta al instante
export async function sessionPing(params = {}) {
  const user = await requireAuth(params);
  return { ok: true, usuario: { id: user.id, nombre: user.nombre, rol: user.rol } };
}

// Registro de eventos de seguridad del cliente (intento de captura de pantalla, etc.)
export async function registrarEventoSeguridad(params = {}) {
  const user = await requireAuth(params);
  const evento = String(params.evento || '').trim().toUpperCase().slice(0, 40);
  const permitidos = ['CAPTURA_PANTALLA', 'MENU_CONTEXTO'];
  if (!permitidos.includes(evento)) return { ok: true };
  const detalle = String(params.detalle || '').trim().slice(0, 300);
  await logMovAuth(user, 'SEGURIDAD', evento, detalle || evento);
  return { ok: true };
}

export async function loginUser(params = {}) {
  const user = await verifyPin(params);
  const pool = await getPool();
  let dispositivo = String(params.dispositivo || params.device || '').trim().slice(0, 300) || null;
  const uaHeader = String(params._ua || params.userAgent || '').trim();
  if (uaHeader) {
    const modeloUA = modeloDesdeUA(uaHeader);
    if (modeloUA) {
      if (!dispositivo) dispositivo = modeloUA;
      else if (/android/i.test(uaHeader) && !dispositivo.includes(modeloUA)) dispositivo = `${modeloUA} · ${dispositivo}`.slice(0, 300);
    }
  }
  const ip = String(params._ip || params.ip || '').trim().slice(0, 100) || null;
  // Un solo dispositivo a la vez, ESTRICTO: una sesion activa JAMAS se cierra desde otro ingreso.
  // Solo se libera si el propio usuario cierra sesion, si el administrador lo desconecta, o si vencio (7 dias).
  try {
    await pool.request().input('id', sql.NVarChar(50), user.id)
      .query('UPDATE dbo.SESIONES_USUARIO SET ACTIVA=0, DESCONECTADO_EN=SYSUTCDATETIME() WHERE ID_USUARIO=@id AND ACTIVA=1 AND CONECTADO_EN < DATEADD(day,-7,SYSUTCDATETIME())');
  } catch (e) {}
  let prev = null;
  try {
    const pr = await pool.request().input('id', sql.NVarChar(50), user.id)
      .query('SELECT TOP 1 ID_SESION, DISPOSITIVO FROM dbo.SESIONES_USUARIO WHERE ID_USUARIO=@id AND ACTIVA=1 ORDER BY CONECTADO_EN DESC');
    prev = pr.recordset[0] || null;
  } catch (e) { prev = null; }
  const yaConectado = () => new Error(`Este usuario ya tiene una sesión abierta en: ${String(prev?.DISPOSITIVO || 'otro dispositivo')}. Por seguridad no se permite otro ingreso: cierra sesión en ese dispositivo, o pide al administrador que la desconecte.`);
  if (prev) throw yaConectado();
  const token = crypto.randomBytes(24).toString('hex');
  const idSesion = 'SES_' + Date.now().toString(36).toUpperCase() + '_' + crypto.randomBytes(6).toString('hex').toUpperCase();
  try {
    await pool.request()
      .input('sid', sql.NVarChar(64), idSesion)
      .input('id', sql.NVarChar(50), user.id)
      .input('hash', sql.NVarChar(128), hashToken(token))
      .input('disp', sql.NVarChar(300), dispositivo)
      .input('ip', sql.NVarChar(100), ip)
      .query('INSERT INTO dbo.SESIONES_USUARIO (ID_SESION, ID_USUARIO, TOKEN_HASH, DISPOSITIVO, IP, CONECTADO_EN, ULTIMA_VEZ, ACTIVA) VALUES (@sid,@id,@hash,@disp,@ip,SYSUTCDATETIME(),SYSUTCDATETIME(),1)');
  } catch (e) {
    // Indice unico de sesion activa: si otro ingreso gano la carrera, se rechaza igual (nunca dos sesiones)
    if (/IX_SESIONES_UNA_ACTIVA|duplicate key/i.test(String(e.message || ''))) throw yaConectado();
    throw e;
  }
  // Limpieza ordenada: sesiones inactivas de mas de 7 dias se borran (la tabla no crece para siempre)
  try { await pool.request().query('DELETE FROM dbo.SESIONES_USUARIO WHERE ACTIVA=0 AND ULTIMA_VEZ < DATEADD(day,-7,SYSUTCDATETIME())'); } catch (e) {}
  await logMovAuth(user, 'SESION', 'SESION_INICIADA', `Sesión iniciada${dispositivo ? ' · ' + dispositivo : ''}${ip ? ' · IP ' + ip : ''}`);
  return { ...user, token, idSesion };
}
