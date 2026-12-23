import { getPool, sql } from '../db.js';
import { requireAuth, hashPin, pinCoincide, pinEsHash } from './auth.js';
import { toNum, round2, toDateStr, todayISO, parseAgregados, calcAgregadosTotals } from '../utils.js';
import { actualizarSaldoClienteTx, registrarMovimientoTx, crearDeudaTx } from './debts.js';

// Registro de auditoria en MOVIMIENTOS para acciones sueltas (sin transaccion abierta): nunca lanza, no bloquea la operacion principal
async function logMovSuelto(pool, user, data) {
  const tx = new sql.Transaction(pool);
  try {
    await tx.begin();
    await registrarMovimientoTx(tx, {
      tipo: data.tipo, idCliente: data.idCliente || null, clienteNombre: data.clienteNombre || '', idRuta: data.idRuta || '', idEntrega: data.idEntrega || '', idDeuda: data.idDeuda || '',
      montoAplicado: data.montoAplicado || 0, efectivo: data.efectivo || 0, yape: data.yape || 0, transferencia: data.transferencia || 0,
      resultado: data.resultado || '', vencimientoNuevo: '', usuario: user.nombre || user.id, observacion: data.observacion || ''
    });
    await tx.commit();
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    console.warn('[mov-log]', e.message);
  }
}
import { exportarTablas, crearBackupJSON, listarBackups, resolverArchivoBackup, checksumTablas } from './backup.js';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFile, execFileSync } from 'child_process';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { getAutoventaRuta } from './autoventa.js';
import { usuarioPuedeVerPreventa, saldosPreventaPorCliente } from './preventas.js';

// Vendedor responsable de una deuda del momento: el de la fila si viene, si no el vendedor asignado al cliente
async function resolverVendedorParaDeuda(makeReq, vendNombre, idCliente) {
  const nombre = String(vendNombre || '').trim();
  if (nombre) {
    const r = await makeReq().input('vendNombre', sql.NVarChar(200), nombre)
      .query('SELECT TOP 1 ID_VENDEDOR, NOMBRE FROM dbo.VENDEDORES WHERE UPPER(LTRIM(RTRIM(NOMBRE))) = UPPER(LTRIM(RTRIM(@vendNombre)))');
    if (r.recordset[0]) return { idVendedor: String(r.recordset[0].ID_VENDEDOR), vendedor: String(r.recordset[0].NOMBRE || nombre) };
    return { idVendedor: null, vendedor: nombre };
  }
  if (idCliente) {
    const hasVendCli = (await makeReq().query("SELECT COL_LENGTH('dbo.CLIENTES','ID_VENDEDOR') AS c")).recordset[0]?.c != null;
    if (hasVendCli) {
      const r = await makeReq().input('idCliente', sql.NVarChar(50), idCliente)
        .query('SELECT TOP 1 v.ID_VENDEDOR, v.NOMBRE FROM dbo.CLIENTES c JOIN dbo.VENDEDORES v ON v.ID_VENDEDOR = c.ID_VENDEDOR WHERE c.ID_CLIENTE = @idCliente');
      if (r.recordset[0]) return { idVendedor: String(r.recordset[0].ID_VENDEDOR), vendedor: String(r.recordset[0].NOMBRE || '') };
    }
  }
  return { idVendedor: null, vendedor: null };
}

// Un cobro de ruta solo puede enlazarse a una deuda pendiente del mismo cliente
async function validarDeudaCobro(makeReq, idDeudaCobro, idCliente) {
  if (!idDeudaCobro) return;
  const r = await makeReq().input('idDeuda', sql.NVarChar(100), idDeudaCobro).input('idCliente', sql.NVarChar(50), idCliente)
    .query('SELECT TOP 1 ID_DEUDA FROM dbo.DEUDAS WHERE ID_DEUDA=@idDeuda AND ID_CLIENTE=@idCliente AND SALDO_PENDIENTE > 0.009');
  if (!r.recordset[0]) throw new Error('La deuda indicada para cobrar no existe, no pertenece al cliente o ya está saldada. Elige otra deuda o deja "Todas las deudas del cliente".');
}

// Enlaces de cobro de una entrega: array nuevo (cobrosSeleccion/idsCobro) o los campos antiguos de uno solo.
// Formato normalizado: DEU|<idDeuda> o PV|<idPreventa>|<idCuota>
function linksCobroIn(e) {
  const arr = Array.isArray(e?.cobrosSeleccion) ? e.cobrosSeleccion : (Array.isArray(e?.idsCobro) ? e.idsCobro : null);
  if (arr) return [...new Set(arr.map(v => cleanStr(v, 150)).filter(Boolean))];
  const out = [];
  const single = cleanStr(e?.idDeudaCobro, 120);
  if (single) out.push(single.startsWith('DEU|') || single.startsWith('PV|') ? single : 'DEU|' + single);
  const cp = e?.cobroPreventa;
  if (cp && cp.idPreventa && cp.idCuota) out.push(`PV|${cleanStr(cp.idPreventa, 50)}|${cleanStr(cp.idCuota, 50)}`);
  return [...new Set(out)];
}

// Enlace de cobro a una cuota PRE VENTAS: se guarda en ID_DEUDA_COBRO como PV|<idPreventa>|<idCuota>
async function resolverCobroPreventa(makeReq, pool, user, pvLink, idCliente) {
  const idPreventa = cleanStr(pvLink?.idPreventa, 50), idCuota = cleanStr(pvLink?.idCuota, 50);
  if (!idPreventa || !idCuota) throw new Error('Cuota PRE VENTAS inválida: elige una cuota vigente del cliente.');
  if (!(await usuarioPuedeVerPreventa(pool, user, idPreventa))) throw new Error('No tienes acceso a esa preventa. El admin maestro debe autorizarla en PRE VENTAS.');
  const r = await makeReq().input('idCuota', sql.NVarChar(50), idCuota).input('idPv', sql.NVarChar(50), idPreventa).input('idCli', sql.NVarChar(50), idCliente)
    .query(`SELECT TOP 1 c.NUM_CUOTA, c.MONTO_PROGRAMADO, pv.CODIGO, pv.ESTADO, ISNULL((SELECT SUM(p.IMPORTE) FROM dbo.PAGOS_PREVENTA p WHERE p.ID_CUOTA=c.ID_CUOTA AND p.ESTADO='ACTIVO'),0) AS PAGADO
            FROM dbo.CRONOGRAMA_PREVENTA c INNER JOIN dbo.PREVENTAS pv ON pv.ID_PREVENTA=c.ID_PREVENTA
            WHERE c.ID_CUOTA=@idCuota AND c.ID_PREVENTA=@idPv AND c.ID_CLIENTE=@idCli`);
  const row = r.recordset[0];
  if (!row) throw new Error('La cuota PRE VENTAS indicada no existe o no pertenece a este cliente.');
  if (['FINALIZADA', 'CERRADA'].includes(String(row.ESTADO || '').toUpperCase())) throw new Error(`La preventa ${row.CODIGO || ''} está ${String(row.ESTADO).toUpperCase()}: solo se puede consultar.`);
  const saldo = round2(toNum(row.MONTO_PROGRAMADO) - toNum(row.PAGADO));
  if (!(saldo > 0.009)) throw new Error('Esa cuota PRE VENTAS ya está saldada.');
  return { idPreventa, idCuota, codigo: String(row.CODIGO || ''), numCuota: Number(row.NUM_CUOTA || 0), saldo, encoded: `PV|${idPreventa}|${idCuota}` };
}

function requireAdmin(user) {
  const rol = String(user.rol || '').toUpperCase();
  if (rol !== 'ADMIN') throw new Error('No autorizado: se requiere rol ADMIN.');
}

// Control por seccion del panel: el admin maestro siempre entra; los demas segun PERMISOS_USUARIO.
// Sin fila guardada la seccion queda permitida (compatibilidad con usuarios existentes).
export const SECCIONES_PANEL = ['dashboard', 'rutas', 'usuarios', 'vendedores', 'clientes', 'deudas'];
export async function requireSeccion(params, sec) {
  const user = await requireAuth(params);
  requireAdmin(user);
  if (user.esAdminMaestro) return user;
  const seccion = String(sec || '');
  if (!SECCIONES_PANEL.includes(seccion)) return user;
  // La lectura del panel operativo (dashboard) también la necesita la sección Rutas: quien gestiona rutas
  // no debe quedar con la pantalla vacía por no tener Resumen. El resto de secciones exigen la suya.
  const alternativas = seccion === 'dashboard' ? ['dashboard', 'rutas'] : [seccion];
  const pool = await getPool();
  const reqPerm = pool.request().input('id', sql.NVarChar(50), String(user.id || ''));
  alternativas.forEach((s, i) => reqPerm.input('sec' + i, sql.NVarChar(30), s));
  const r = await reqPerm.query(`SELECT SECCION, PERMITIDO FROM dbo.PERMISOS_USUARIO WHERE ID_USUARIO=@id AND SECCION IN (${alternativas.map((_, i) => '@sec' + i).join(',')})`);
  const mapa = new Map(r.recordset.map(x => [String(x.SECCION), Number(x.PERMITIDO)]));
  // Sin fila guardada = permitido (compatibilidad); basta con que una alternativa esté permitida
  const permitido = alternativas.some(s => !mapa.has(s) || mapa.get(s) === 1);
  if (!permitido) throw new Error('No tienes permiso para entrar a esta sección. El admin maestro puede activártela en Usuarios.');
  return user;
}

// FECHA_HORA se guarda en UTC-naive: los rangos por dia se calculan en hora de Peru (UTC-5)
// y se envian como texto UTC para que el driver no los convierta a la hora local del proceso.
// Movimientos exclusivos del admin maestro: el resto de admins NUNCA los ve en listas ni en Excel (borrados, reinicio, respaldos, seguridad, descargas)
export const TIPOS_SOLO_MAESTRO_SQL = `'MOVIMIENTO_ELIMINADO','SISTEMA_REINICIADO','RESPALDO_CREADO','RESPALDO_DESCARGADO','RESPALDO_RESTAURADO','SEGURIDAD','DESCARGA','ASISTENCIA_DIA','EMPLEADO_ASISTENCIA','ASISTENCIA_ELIMINADA','FERIADO_ASISTENCIA'`;

function limaDayRangeUtc(fecha) {
  const ini = new Date(fecha + 'T00:00:00-05:00');
  const fin = new Date(ini.getTime() + 86400000);
  const fmt = (d) => d.toISOString().slice(0, 19).replace('T', ' ');
  return { ini: fmt(ini), fin: fmt(fin) };
}

function cleanStr(v, max = 200) { return String(v ?? '').trim().slice(0, max); }
// DNI obligatorio en todo registro de persona: 8 digitos. Si aun no se tiene el numero real se usa 00000000
// (rellenado desde la pantalla) y se actualiza despues; nunca se guarda vacio.
function validarDniObligatorio(v) {
  const dni = cleanStr(v, 15);
  if (!dni) throw new Error('El DNI/RUC es obligatorio. Si aún no lo tienes, usa 00000000 y actualízalo después.');
  if (!/^\d{8}$|^\d{11}$/.test(dni)) throw new Error('El DNI/RUC debe tener 8 dígitos (DNI) u 11 (RUC); si aún no lo tienes, usa 00000000.');
  return dni;
}
function fmtFechaISO(v) {
  // La BD del VPS guarda en UTC; se envia el instante en ISO y cada dispositivo lo muestra en su propia zona horaria
  if (!v) return '';
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d)) return String(v);
  return d.toISOString();
}
async function nextId(pool, table, col, prefix, pad = 3) {
  const safeTable = ['USUARIOS','CLIENTES','INDICE_RUTAS','ENTREGAS','VENDEDORES'].includes(table) ? table : null;
  const safeCol = ['ID_USUARIO','ID_CLIENTE','ID_RUTA','ID_ENTREGA','ID_VENDEDOR'].includes(col) ? col : null;
  if (!safeTable || !safeCol) throw new Error('Configuración de ID inválida para ' + table + '.' + col + '.');
  const r = await pool.request().input('p', sql.NVarChar(30), prefix + '%').query(`SELECT ${safeCol} AS id FROM dbo.${safeTable} WHERE ${safeCol} LIKE @p`);
  let maxN = 0;
  for (const row of r.recordset) {
    const m = String(row.id || '').match(/(\d+)$/);
    if (m) maxN = Math.max(maxN, parseInt(m[1], 10));
  }
  return prefix + String(maxN + 1).padStart(pad, '0');
}
function makeId(prefix) { return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2,8).toUpperCase()}`; }

export async function adminDashboard(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  const fecha = toDateStr(params.fecha) || toDateStr(new Date());

  const rutas = await pool.request().input('fecha', sql.Date, fecha).query(`
    SELECT r.ID_RUTA, r.FECHA, r.CONDUCTOR, r.ID_USUARIO, r.HOJA, r.ESTADO, r.TOTAL_ENTREGAS,
      ISNULL(e.TOTAL_BULTOS,0) AS TOTAL_BULTOS, ISNULL(e.MONTO_TOTAL,0) AS MONTO_TOTAL,
      ISNULL(e.RECAUDADO,0) AS RECAUDADO, ISNULL(e.EFECTIVO,0) AS EFECTIVO,
      ISNULL(e.YAPE,0) AS YAPE, ISNULL(e.TRANSFERENCIA,0) AS TRANSFERENCIA,
      ISNULL(e.COBRO_DEUDA,0) AS COBRO_DEUDA
    FROM dbo.INDICE_RUTAS r
    OUTER APPLY (
      SELECT
        SUM(TOT_B) AS TOTAL_BULTOS,
        SUM(MONTO_COBRAR) AS MONTO_TOTAL,
        SUM(TOTAL_PAGADO_HOY + COBRO_DEUDA_ANTERIOR) AS RECAUDADO,
        SUM(EFECTIVO + COBRO_DEUDA_EFECTIVO) AS EFECTIVO,
        SUM(YAPE + COBRO_DEUDA_YAPE) AS YAPE,
        SUM(TRANSFERENCIA + COBRO_DEUDA_TRANSFERENCIA) AS TRANSFERENCIA,
        SUM(COBRO_DEUDA_ANTERIOR) AS COBRO_DEUDA
      FROM dbo.ENTREGAS WHERE ID_RUTA = r.ID_RUTA
    ) e
    WHERE r.FECHA = @fecha
    ORDER BY r.CREADO_EN DESC
  `);

  const deudas = await pool.request().query(`
    SELECT COUNT(*) AS CANT, ISNULL(SUM(CASE WHEN UPPER(ESTADO)<>'ANULADA' AND SALDO_PENDIENTE>0.009 THEN SALDO_PENDIENTE ELSE 0 END),0) AS SALDO
    FROM dbo.DEUDAS
  `);
  // El resumen de deuda pendiente del panel incluye tambien el saldo PRE VENTAS visible para este admin
  const pvResumenMap = await saldosPreventaPorCliente(pool, user);
  const pvSaldoTotal = round2(Object.values(pvResumenMap).reduce((a, x) => a + toNum(x.saldo), 0));
  const pvNCuotas = Object.values(pvResumenMap).reduce((a, x) => a + Number(x.n || 0), 0);

  // Autoventa por ruta del dia: su recaudado tambien forma parte del total a rendir de cada ruta
  const avDashboard = {};
  try {
    const avrD = await pool.request().input('fecha', sql.Date, fecha).query(`SELECT v.ID_RUTA, ISNULL(SUM(v.MONTO),0) AS TOT, ISNULL(SUM(v.EFECTIVO),0) AS EF, ISNULL(SUM(v.YAPE),0) AS YA, ISNULL(SUM(v.TRANSFERENCIA),0) AS TR FROM dbo.VENTAS_AUTOVENTA v INNER JOIN dbo.INDICE_RUTAS r ON r.ID_RUTA = v.ID_RUTA WHERE r.FECHA = @fecha AND v.ESTADO <> 'ANULADA' GROUP BY v.ID_RUTA`);
    avrD.recordset.forEach(x => { avDashboard[String(x.ID_RUTA)] = x; });
  } catch (e) {}

  // Caja del dia por movimientos: SOLO dinero realmente cobrado (pagos de pedidos, abonos de deuda y neto de autoventa).
  // Nunca incluye montos de movimientos informativos (ruta creada, pedido agregado, finalizada, etc.).
  // FECHA_HORA se guarda en UTC: la caja del dia se agrupa por fecha de Peru (UTC-5), no por fecha UTC
  const rangoCaja = limaDayRangeUtc(fecha);
  const cobrosHoyDet = await pool.request().input('ini', sql.NVarChar(30), rangoCaja.ini).input('fin', sql.NVarChar(30), rangoCaja.fin).query(`
    SELECT TIPO, ISNULL(SUM(MONTO_APLICADO),0) AS TOT, ISNULL(SUM(EFECTIVO),0) AS EF, ISNULL(SUM(YAPE),0) AS YA, ISNULL(SUM(TRANSFERENCIA),0) AS TR
    FROM dbo.MOVIMIENTOS
    WHERE FECHA_HORA >= CAST(@ini AS DATETIME2) AND FECHA_HORA < CAST(@fin AS DATETIME2)
      AND (TIPO = 'PAGO_ENTREGA' OR TIPO = 'COBRO_DEUDA' OR (TIPO = 'AUTOVENTA' AND RESULTADO IN ('VENTA_AUTOVENTA','VENTA_ANULADA')))
    GROUP BY TIPO
  `);
  const detPorTipo = {};
  let cobEfT = 0, cobYaT = 0, cobTrT = 0, cobTotT = 0;
  for (const r of cobrosHoyDet.recordset) {
    detPorTipo[String(r.TIPO)] = { total: round2(toNum(r.TOT)), efectivo: round2(toNum(r.EF)), yape: round2(toNum(r.YA)), transferencia: round2(toNum(r.TR)) };
    cobEfT = round2(cobEfT + toNum(r.EF)); cobYaT = round2(cobYaT + toNum(r.YA)); cobTrT = round2(cobTrT + toNum(r.TR)); cobTotT = round2(cobTotT + toNum(r.TOT));
  }
  const cobrosHoy = { recordset: [{ TOTAL: cobTotT, EFECTIVO: cobEfT, YAPE: cobYaT, TRANSFERENCIA: cobTrT }] };

  let enLinea = 0;
  try {
    const hasSesD = (await pool.request().query("SELECT OBJECT_ID('dbo.SESIONES_USUARIO','U') AS o")).recordset[0]?.o != null;
    if (hasSesD) {
      const en = await pool.request().query('SELECT COUNT(*) AS C FROM dbo.SESIONES_USUARIO WHERE ACTIVA=1 AND ULTIMA_VEZ >= DATEADD(minute,-5,SYSUTCDATETIME())');
      enLinea = Number(en.recordset[0]?.C || 0);
    }
  } catch (e) {}

  // Alerta inteligente: saldos VENCIDOS (deuda de ruta y cuotas PRE VENTAS con fecha pasada)
  const vencidos = { ruta: 0, nRuta: 0, preventa: 0, nPreventa: 0 };
  try {
    const vr = await pool.request().input('hoy', sql.Date, todayISO()).query(`
      SELECT ISNULL(SUM(SALDO_PENDIENTE),0) AS SALDO, COUNT(*) AS N
      FROM dbo.DEUDAS WHERE FECHA_VENCIMIENTO IS NOT NULL AND FECHA_VENCIMIENTO < @hoy AND SALDO_PENDIENTE > 0.009 AND UPPER(ISNULL(ESTADO,'')) <> 'ANULADA'`);
    vencidos.ruta = round2(toNum(vr.recordset[0]?.SALDO)); vencidos.nRuta = Number(vr.recordset[0]?.N || 0);
  } catch (e) {}
  try {
    const vp = await pool.request().input('hoy', sql.Date, todayISO()).query(`
      SELECT ISNULL(SUM(CASE WHEN c.MONTO_PROGRAMADO - ISNULL(pp.PAG,0) > 0.009 THEN c.MONTO_PROGRAMADO - ISNULL(pp.PAG,0) ELSE 0 END),0) AS SALDO,
             COUNT(CASE WHEN c.MONTO_PROGRAMADO - ISNULL(pp.PAG,0) > 0.009 THEN 1 END) AS N
      FROM dbo.CRONOGRAMA_PREVENTA c
      INNER JOIN dbo.PREVENTAS pv ON pv.ID_PREVENTA=c.ID_PREVENTA AND UPPER(ISNULL(pv.ESTADO,'')) NOT IN ('FINALIZADA','CERRADA')
      LEFT JOIN (SELECT ID_CUOTA, SUM(CASE WHEN ESTADO='ACTIVO' THEN IMPORTE ELSE 0 END) AS PAG FROM dbo.PAGOS_PREVENTA GROUP BY ID_CUOTA) pp ON pp.ID_CUOTA=c.ID_CUOTA
      WHERE c.FECHA_VENCIMIENTO IS NOT NULL AND c.FECHA_VENCIMIENTO < @hoy`);
    vencidos.preventa = round2(toNum(vp.recordset[0]?.SALDO)); vencidos.nPreventa = Number(vp.recordset[0]?.N || 0);
  } catch (e) {}
  // Alerta inteligente: rutas que quedaron ABIERTAS de dias anteriores (sin finalizar)
  let rutasAbiertasAnteriores = [];
  try {
    const raPrev = await pool.request().input('hoy', sql.Date, todayISO()).query(`
      SELECT TOP 10 ID_RUTA, FECHA, CONDUCTOR, HOJA, ESTADO FROM dbo.INDICE_RUTAS
      WHERE FECHA < @hoy AND UPPER(ISNULL(ESTADO,'')) NOT IN ('FINALIZADA','CERRADA','ANULADA')
      ORDER BY FECHA DESC, CREADO_EN DESC`);
    rutasAbiertasAnteriores = raPrev.recordset.map(r => ({ idRuta: String(r.ID_RUTA), fecha: toDateStr(r.FECHA), conductor: r.CONDUCTOR || '', hoja: r.HOJA || '', estado: String(r.ESTADO || '') }));
  } catch (e) {}

  return {
    ok: true,
    fecha,
    enLinea,
    rutasAbiertasAnteriores,
    vencidos,
    rutas: rutas.recordset.map(r => {
      const avD = avDashboard[String(r.ID_RUTA)] || {};
      const avTotD = round2(toNum(avD.TOT));
      return {
        idRuta: r.ID_RUTA, fecha: toDateStr(r.FECHA), conductor: r.CONDUCTOR, idUsuario: r.ID_USUARIO,
        hoja: r.HOJA, estado: r.ESTADO, totalEntregas: r.TOTAL_ENTREGAS,
        totalBultos: round2(toNum(r.TOTAL_BULTOS)), montoTotal: round2(toNum(r.MONTO_TOTAL)),
        recaudado: round2(toNum(r.RECAUDADO) + avTotD), efectivo: round2(toNum(r.EFECTIVO) + toNum(avD.EF)),
        yape: round2(toNum(r.YAPE) + toNum(avD.YA)), transferencia: round2(toNum(r.TRANSFERENCIA) + toNum(avD.TR)),
        cobroDeuda: round2(toNum(r.COBRO_DEUDA)), autoventaTotal: avTotD
      };
    }),
    resumenDeudas: { cantidad: deudas.recordset[0].CANT, saldoTotal: round2(toNum(deudas.recordset[0].SALDO) + pvSaldoTotal), saldoRuta: round2(toNum(deudas.recordset[0].SALDO)), saldoPreventa: pvSaldoTotal, nPreventa: pvNCuotas },
    cobrosHoy: {
      total: round2(toNum(cobrosHoy.recordset[0].TOTAL)),
      efectivo: round2(toNum(cobrosHoy.recordset[0].EFECTIVO)),
      yape: round2(toNum(cobrosHoy.recordset[0].YAPE)),
      transferencia: round2(toNum(cobrosHoy.recordset[0].TRANSFERENCIA)),
      pagosPedidos: detPorTipo['PAGO_ENTREGA']?.total || 0,
      cobroDeudas: detPorTipo['COBRO_DEUDA']?.total || 0,
      autoventaNeta: detPorTipo['AUTOVENTA']?.total || 0,
      porTipo: detPorTipo
    }
  };
}

// ===== ADMIN: PRESENCIA EN VIVO (ligero, para refrescar sin recargar) =====
export async function adminPresencia(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  const hasSes = (await pool.request().query("SELECT OBJECT_ID('dbo.SESIONES_USUARIO','U') AS o")).recordset[0]?.o != null;
  if (!hasSes) return { ok: true, enLinea: 0, usuarios: [] };
  const hasGeoP = ((await pool.request().query("SELECT COL_LENGTH('dbo.SESIONES_USUARIO','LATITUD') AS c")).recordset[0]?.c != null);
  const r = await pool.request().query(`
    SELECT u.ID_USUARIO, u.NOMBRE, u.ROL, s.DISPOSITIVO, s.ULTIMA_VEZ, s.CONECTADO_EN,
      CASE WHEN s.ULTIMA_VEZ >= DATEADD(minute,-5,SYSUTCDATETIME()) THEN 1 ELSE 0 END AS ENLINEA
      ${hasGeoP ? ', s.LATITUD AS SES_LAT, s.LONGITUD AS SES_LON, s.PRECISION_M AS SES_PREC, s.UBICACION_EN AS SES_UBI_EN' : ', NULL AS SES_LAT, NULL AS SES_LON, NULL AS SES_PREC, NULL AS SES_UBI_EN'}
    FROM dbo.SESIONES_USUARIO s
    INNER JOIN dbo.USUARIOS u ON u.ID_USUARIO = s.ID_USUARIO
    WHERE s.ACTIVA = 1
    ORDER BY u.NOMBRE`);
  const usuarios = r.recordset.map(u => ({
    idUsuario: u.ID_USUARIO,
    nombre: u.NOMBRE || u.ID_USUARIO,
    rol: u.ROL || '',
    sesionDispositivo: u.DISPOSITIVO || '',
    sesionConectadaEn: fmtFechaISO(u.CONECTADO_EN),
    sesionUltimaVez: fmtFechaISO(u.ULTIMA_VEZ),
    sesionLatitud: u.SES_LAT != null ? Number(u.SES_LAT) : null,
    sesionLongitud: u.SES_LON != null ? Number(u.SES_LON) : null,
    sesionPrecisionM: u.SES_PREC != null ? Number(u.SES_PREC) : null,
    sesionUbicacionEn: fmtFechaISO(u.SES_UBI_EN),
    enLinea: !!Number(u.ENLINEA || 0)
  }));
  return { ok: true, enLinea: usuarios.filter(u => u.enLinea).length, usuarios };
}

export async function adminListRutas(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  const limit = Math.max(1, Math.min(100, Number(params.limit || 30)));
  const rr = await pool.request().input('limit', sql.Int, limit).query(`
    SELECT TOP (@limit) r.ID_RUTA, r.FECHA, r.CONDUCTOR, r.ID_USUARIO, r.HOJA, r.ESTADO,
      ISNULL(e.RECAUDADO,0) AS RECAUDADO, ISNULL(e.MONTO_TOTAL,0) AS MONTO_TOTAL
    FROM dbo.INDICE_RUTAS r
    OUTER APPLY (
      SELECT SUM(TOTAL_PAGADO_HOY + COBRO_DEUDA_ANTERIOR) AS RECAUDADO, SUM(MONTO_COBRAR) AS MONTO_TOTAL
      FROM dbo.ENTREGAS WHERE ID_RUTA=r.ID_RUTA
    ) e
    ORDER BY r.FECHA DESC, r.CREADO_EN DESC
  `);
  const avList = {};
  try {
    const avrL = await pool.request().query(`SELECT ID_RUTA, ISNULL(SUM(MONTO),0) AS TOT FROM dbo.VENTAS_AUTOVENTA WHERE ESTADO <> 'ANULADA' GROUP BY ID_RUTA`);
    avrL.recordset.forEach(x => { avList[String(x.ID_RUTA)] = round2(toNum(x.TOT)); });
  } catch (e) {}
  return { ok: true, rutas: rr.recordset.map(r => ({
    idRuta: r.ID_RUTA, fecha: toDateStr(r.FECHA), conductor: r.CONDUCTOR, idUsuario: r.ID_USUARIO,
    hoja: r.HOJA, estado: r.ESTADO, recaudado: round2(toNum(r.RECAUDADO) + (avList[String(r.ID_RUTA)] || 0)), montoTotal: round2(toNum(r.MONTO_TOTAL)), autoventaTotal: avList[String(r.ID_RUTA)] || 0
  })) };
}

export async function adminRouteDetail(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const idRuta = String(params.idRuta || '').trim();
  if (!idRuta) throw new Error('Falta el identificador de la ruta.');
  const pool = await getPool();
  const rr = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).query(`SELECT TOP 1 * FROM dbo.INDICE_RUTAS WHERE ID_RUTA=@idRuta`);
  const route = rr.recordset[0];
  if (!route) throw new Error('Ruta no encontrada.');
  const hasZona = (await pool.request().query("SELECT COL_LENGTH('dbo.ENTREGAS','ZONA') AS c")).recordset[0]?.c != null;
  const hasZonaCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ZONA') AS c")).recordset[0]?.c != null;
  const hasVendNombre = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ID_VENDEDOR') AS c")).recordset[0]?.c != null;
  const hasTelCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','TELEFONO') AS c")).recordset[0]?.c != null;
  const hasTelsCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','TELEFONOS_JSON') AS c")).recordset[0]?.c != null;
  const er = await pool.request().input('idRuta', sql.NVarChar(100), idRuta)
    .query(`SELECT e.*, ${hasZonaCli ? 'c.ZONA' : 'NULL'} AS CLIENTE_ZONA, c.DIRECCION AS CLIENTE_DIRECCION, ${hasTelCli ? 'c.TELEFONO' : 'NULL'} AS CLIENTE_TELEFONO${hasTelsCli ? ', c.TELEFONOS_JSON AS CLIENTE_TELEFONOS_JSON' : ''}${hasVendNombre ? ', v.NOMBRE AS VENDEDOR_CLIENTE' : ', NULL AS VENDEDOR_CLIENTE'}
            FROM dbo.ENTREGAS e
            LEFT JOIN dbo.CLIENTES c ON c.ID_CLIENTE = e.ID_CLIENTE
            ${hasVendNombre ? 'LEFT JOIN dbo.VENDEDORES v ON v.ID_VENDEDOR = c.ID_VENDEDOR' : ''}
            WHERE e.ID_RUTA=@idRuta ORDER BY ISNULL(e.ROW_NUM,999999), e.ID_ENTREGA`);
  const entregas = er.recordset.map(r => {
    const ag = parseAgregados(r.AGREGADOS_JSON);
    const baseB = ag.base?.bultos ?? toNum(r.TOT_B);
    const baseM = ag.base?.monto ?? toNum(r.TOT_MONT || r.MONTO_COBRAR);
    const totals = calcAgregadosTotals(baseB, baseM, ag.items);
    const telefonos = parsePhones(hasTelsCli ? r.CLIENTE_TELEFONOS_JSON : r.CLIENTE_TELEFONO);
    if (!telefonos.length && r.CLIENTE_TELEFONO) telefonos.push({ tipo: 'movil', numero: cleanStr(r.CLIENTE_TELEFONO, 50) });
    const telefono = phonePrimary(telefonos) || cleanStr(r.CLIENTE_TELEFONO, 50) || '';
    const direccion = cleanStr(r.DIRECCION, 300) || cleanStr(r.CLIENTE_DIRECCION, 300) || '';
    const zona = cleanStr(hasZona ? r.ZONA : '', 150) || cleanStr(r.CLIENTE_ZONA, 150) || '';
    const vend = cleanStr(r.VEND, 100) || cleanStr(r.VENDEDOR_CLIENTE, 100) || '';
    return {
      idEntrega: r.ID_ENTREGA, row: r.ROW_NUM, cliente: r.CLIENTE, direccion, zona, idCliente: r.ID_CLIENTE,
      telefono,
      totB: totals.totalBultos, montoCobrar: toNum(r.MONTO_COBRAR || totals.totalMonto), totMont: totals.totalMonto,
      ajusteMonto: r.AJUSTE_MONTO != null ? toNum(r.AJUSTE_MONTO) : 0, ajusteTipo: r.AJUSTE_TIPO || '', ajusteMotivo: r.AJUSTE_MOTIVO || '',
      vueltoMonto: r.VUELTO_MONTO != null ? toNum(r.VUELTO_MONTO) : 0, vueltoVia: r.VUELTO_VIA || '', vueltoNota: r.VUELTO_NOTA || '', recibidoEfectivo: r.RECIBIDO_EFECTIVO != null ? toNum(r.RECIBIDO_EFECTIVO) : null,
      baseBultos: totals.baseBultos, baseMonto: totals.baseMonto, agregados: ag.items,
      efectivo: toNum(r.EFECTIVO), yape: toNum(r.YAPE), transferencia: toNum(r.TRANSFERENCIA),
      totalPagadoHoy: toNum(r.TOTAL_PAGADO_HOY), saldoEntregaHoy: toNum(r.SALDO_ENTREGA_HOY),
      deudaGeneradaHoy: toNum(r.DEUDA_GENERADA_HOY), cobroDeudaAnterior: toNum(r.COBRO_DEUDA_ANTERIOR),
      cobroDeudaEfectivo: toNum(r.COBRO_DEUDA_EFECTIVO), cobroDeudaYape: toNum(r.COBRO_DEUDA_YAPE), cobroDeudaTransferencia: toNum(r.COBRO_DEUDA_TRANSFERENCIA),
      venceDeuda: toDateStr(r.VENCE_DEUDA), idDeudaGenerada: String(r.ID_DEUDA_GENERADA || ''),
      estadoEntrega: r.ESTADO_ENTREGA, observacion: r.OBSERVACION || '', vend,
      esSoloCobro: !!r.ES_SOLO_COBRO, idDeudaCobro: String(r.ID_DEUDA_COBRO || ''), idsCobro: (() => { try { const d = JSON.parse(r.IDS_COBRO || '[]'); return Array.isArray(d) ? d : []; } catch (e) { return []; } })(), detalleCobroDeuda: (() => { try { const d = JSON.parse(r.DETALLE_COBRO_DEUDA || '[]'); return Array.isArray(d) ? d : []; } catch (e) { return []; } })(),
      agregadosJson: r.AGREGADOS_JSON || null
    };
  });
  const avDet = await getAutoventaRuta(pool, idRuta);
  return { ok: true, ruta: { idRuta: route.ID_RUTA, fecha: toDateStr(route.FECHA), conductor: route.CONDUCTOR, idUsuario: route.ID_USUARIO || null, estado: route.ESTADO, hoja: route.HOJA, cobrosTemporales: Number(route.COBROS_TEMPORALES_ACTIVOS || 0) === 1, autoventa: avDet }, entregas, autoventa: avDet };
}

export async function adminDeudas(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  const hasVend = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ID_VENDEDOR') AS c")).recordset[0]?.c != null;
  const hasVendEnt = (await pool.request().query("SELECT COL_LENGTH('dbo.ENTREGAS','VEND') AS c")).recordset[0]?.c != null;
  const hasZonaCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ZONA') AS c")).recordset[0]?.c != null;
  const hasVendDeuda = (await pool.request().query("SELECT COL_LENGTH('dbo.DEUDAS','VENDEDOR') AS c")).recordset[0]?.c != null;
  // Vendedor que importa: el responsable guardado en la DEUDA (al registrarla, segun su fecha);
  // respaldo: responsable del pedido de origen (ENTREGAS.VEND); luego el vendedor del cliente.
  const vendOrder = hasVendDeuda
    ? `COALESCE(NULLIF(d.VENDEDOR,''), ${hasVendEnt ? "NULLIF(eo.VEND,'')" : 'NULL'}, ${hasVend ? 'v.NOMBRE' : 'NULL'}, 'ZZZ')`
    : hasVendEnt && hasVend ? "COALESCE(NULLIF(eo.VEND,''), v.NOMBRE, 'ZZZ')" : hasVendEnt ? "COALESCE(NULLIF(eo.VEND,''), 'ZZZ')" : hasVend ? "ISNULL(v.NOMBRE,'ZZZ')" : "'ZZZ'";
  const q = await pool.request().query(`
    SELECT d.ID_DEUDA, d.ID_CLIENTE, d.CLIENTE_NOMBRE, d.FECHA_ORIGEN, d.MONTO_ORIGINAL, d.SALDO_PENDIENTE,
           d.FECHA_VENCIMIENTO, d.ESTADO, d.ID_RUTA_ORIGEN, d.ID_ENTREGA_ORIGEN, d.OBSERVACION,
           c.DIRECCION AS CLIENTE_DIRECCION, ${hasZonaCli ? 'c.ZONA' : 'NULL'} AS CLIENTE_ZONA, c.TELEFONO AS CLIENTE_TELEFONO,
           ${hasVendDeuda ? 'd.VENDEDOR AS VENDEDOR_DEUDA' : "'' AS VENDEDOR_DEUDA"},
           ${hasVendEnt ? 'eo.VEND AS VENDEDOR_ENTREGA' : "'' AS VENDEDOR_ENTREGA"}
           ${hasVend ? ", c.ID_VENDEDOR, v.NOMBRE AS VENDEDOR_NOMBRE" : ", NULL AS ID_VENDEDOR, NULL AS VENDEDOR_NOMBRE"}
    FROM dbo.DEUDAS d
    LEFT JOIN dbo.CLIENTES c ON c.ID_CLIENTE = d.ID_CLIENTE
    ${hasVendEnt ? "LEFT JOIN dbo.ENTREGAS eo ON eo.ID_ENTREGA = d.ID_ENTREGA_ORIGEN" : ""}
    ${hasVend ? "LEFT JOIN dbo.VENDEDORES v ON v.ID_VENDEDOR = c.ID_VENDEDOR" : ""}
    WHERE UPPER(d.ESTADO) <> 'ANULADA' AND d.SALDO_PENDIENTE > 0.009
    ORDER BY ${vendOrder}, d.CLIENTE_NOMBRE, d.FECHA_VENCIMIENTO ASC, d.CREADO_EN ASC
  `);
  // Control completo por cliente: lo que debe en ruta + lo que debe en PRE VENTAS
  const pvMap = await saldosPreventaPorCliente(pool, user);
  const deudas = q.recordset.map(r => ({
    idDeuda: r.ID_DEUDA, idCliente: r.ID_CLIENTE, clienteNombre: r.CLIENTE_NOMBRE, fechaOrigen: toDateStr(r.FECHA_ORIGEN),
    montoOriginal: round2(toNum(r.MONTO_ORIGINAL)), saldoPendiente: round2(toNum(r.SALDO_PENDIENTE)),
    fechaVencimiento: toDateStr(r.FECHA_VENCIMIENTO), estado: r.ESTADO, idRutaOrigen: r.ID_RUTA_ORIGEN,
    idEntregaOrigen: r.ID_ENTREGA_ORIGEN, observacion: r.OBSERVACION || '',
    direccion: r.CLIENTE_DIRECCION || '', zona: r.CLIENTE_ZONA || '', telefono: r.CLIENTE_TELEFONO || '',
    idVendedor: r.ID_VENDEDOR || '', vendedorNombre: String(r.VENDEDOR_DEUDA || '').trim() || String(r.VENDEDOR_ENTREGA || '').trim() || r.VENDEDOR_NOMBRE || '',
    saldoPreventa: pvMap[String(r.ID_CLIENTE || '')]?.saldo || 0, nPreventa: pvMap[String(r.ID_CLIENTE || '')]?.n || 0
  }));
  // Un cliente con SOLO saldo PRE VENTAS (sin deuda de ruta) tambien debe aparecer en este control:
  // sin esto, su saldo quedaba invisible en Deudas/Movimientos aunque si existia en PRE VENTAS.
  const idsConRuta = new Set(deudas.map(d => String(d.idCliente || '')));
  for (const idPv of Object.keys(pvMap).filter(id => id && !idsConRuta.has(id))) {
    const cr = await pool.request().input('id', sql.NVarChar(50), idPv)
      .query(`SELECT TOP 1 c.NOMBRE, c.DIRECCION, ${hasZonaCli ? 'c.ZONA' : 'NULL'} AS ZONA, c.TELEFONO ${hasVend ? ", c.ID_VENDEDOR, v.NOMBRE AS VENDEDOR_NOMBRE" : ", NULL AS ID_VENDEDOR, NULL AS VENDEDOR_NOMBRE"} FROM dbo.CLIENTES c ${hasVend ? "LEFT JOIN dbo.VENDEDORES v ON v.ID_VENDEDOR=c.ID_VENDEDOR" : ""} WHERE c.ID_CLIENTE=@id`);
    const c = cr.recordset[0] || {};
    deudas.push({
      idDeuda: '', idCliente: idPv, clienteNombre: c.NOMBRE || idPv, fechaOrigen: '', montoOriginal: 0, saldoPendiente: 0,
      fechaVencimiento: '', estado: '', idRutaOrigen: '', idEntregaOrigen: '', observacion: '',
      direccion: c.DIRECCION || '', zona: c.ZONA || '', telefono: c.TELEFONO || '',
      idVendedor: c.ID_VENDEDOR || '', vendedorNombre: c.VENDEDOR_NOMBRE || '',
      saldoPreventa: pvMap[idPv]?.saldo || 0, nPreventa: pvMap[idPv]?.n || 0, esSoloPreventa: true
    });
  }
  return { ok: true, deudas };
}

// Eliminar una deuda registrada por error: solo el admin maestro o un admin con PUEDE_ELIMINAR_DEUDAS, y siempre con su PIN.
// Nunca se pierde historial: solo se permite si la deuda no tiene abonos y no está ligada a un pedido;
// el borrado deja una constancia DEUDA_ELIMINADA en MOVIMIENTOS con el resumen de lo eliminado.
export async function adminDeleteDeuda(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  if (!user.esAdminMaestro && !user.puedeEliminarDeudas) throw new Error('No tienes permiso para eliminar deudas. Solo el admin maestro o un admin autorizado (Usuarios → “Puede eliminar deudas”) puede hacerlo.');
  const pool = await getPool();
  const idDeuda = cleanStr(params.idDeuda, 100);
  if (!idDeuda) throw new Error('Falta la deuda a eliminar.');
  const confirmPin = cleanStr(params.confirmPin ?? params.password ?? params.contrasena, 50);
  if (!confirmPin) throw new Error('Ingresa tu contraseña para eliminar la deuda.');
  const pr = await pool.request().input('id', sql.NVarChar(50), user.id).query('SELECT TOP 1 PIN FROM dbo.USUARIOS WHERE ID_USUARIO=@id AND ACTIVO=1');
  if (!pr.recordset[0] || !pinCoincide(pr.recordset[0].PIN, confirmPin)) throw new Error('Contraseña incorrecta. No se eliminó nada.');
  const dr = await pool.request().input('id', sql.NVarChar(100), idDeuda).query('SELECT TOP 1 * FROM dbo.DEUDAS WHERE ID_DEUDA=@id');
  const d = dr.recordset[0];
  if (!d) throw new Error('La deuda indicada no existe (puede que ya se haya eliminado).');
  if (String(d.ESTADO || '').toUpperCase() === 'ANULADA') throw new Error('La deuda ya está anulada.');
  const monto = round2(toNum(d.MONTO_ORIGINAL)), saldo = round2(toNum(d.SALDO_PENDIENTE));
  const abonado = round2(monto - saldo);
  const pagos = Number((await pool.request().input('id', sql.NVarChar(100), idDeuda).query("SELECT COUNT(*) AS n FROM dbo.MOVIMIENTOS WHERE ID_DEUDA=@id AND TIPO='COBRO_DEUDA'")).recordset[0]?.n || 0);
  if (abonado > 0.009 || pagos > 0) throw new Error(`Esta deuda ya tiene abonos (${pagos} movimiento(s), abonado S/ ${abonado.toFixed(2)}): no se elimina para no perder el historial de cobros. Corrige el saldo cobrándola o anúlala desde su pedido de origen.`);
  const hasSolo = (await pool.request().query("SELECT COL_LENGTH('dbo.ENTREGAS','ID_DEUDA_COBRO') AS c")).recordset[0]?.c != null;
  const ref = (await pool.request().input('id', sql.NVarChar(100), idDeuda).query(`SELECT TOP 1 ID_RUTA, ID_ENTREGA FROM dbo.ENTREGAS WHERE ID_DEUDA_GENERADA=@id${hasSolo ? ' OR ID_DEUDA_COBRO=@id' : ''}`)).recordset[0];
  if (ref) throw new Error(`Esta deuda está ligada al pedido ${ref.ID_ENTREGA || ''} de la ruta ${ref.ID_RUTA || ''}: no se elimina sola. Anúlala desde ese pedido o elimina el pedido si fue un error.`);
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await registrarMovimientoTx(tx, { tipo: 'DEUDA_ELIMINADA', idCliente: String(d.ID_CLIENTE || '') || null, clienteNombre: d.CLIENTE_NOMBRE || '', idRuta: String(d.ID_RUTA_ORIGEN || ''), idEntrega: String(d.ID_ENTREGA_ORIGEN || ''), idDeuda, montoAplicado: 0, efectivo: 0, yape: 0, transferencia: 0, resultado: 'DEUDA_ELIMINADA', vencimientoNuevo: '', usuario: user.nombre || user.id, observacion: `Deuda eliminada (registrada por error): ${idDeuda} · ${d.CLIENTE_NOMBRE || d.ID_CLIENTE} · original S/ ${monto.toFixed(2)} · vencía ${toDateStr(d.FECHA_VENCIMIENTO) || '-'} · sin abonos. Eliminada por ${user.nombre || user.id}.` });
    const del = await new sql.Request(tx).input('id', sql.NVarChar(100), idDeuda).query('DELETE FROM dbo.DEUDAS WHERE ID_DEUDA=@id');
    if (!Number(del.rowsAffected?.[0] || 0)) throw new Error('La deuda ya no existe: no se eliminó nada.');
    if (d.ID_CLIENTE) await actualizarSaldoClienteTx(tx, String(d.ID_CLIENTE));
    await tx.commit();
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
  return { ok: true, idDeuda, idCliente: String(d.ID_CLIENTE || '') };
}

export async function adminMovimientos(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  const desde = toDateStr(params.desde) || '';
  const hasta = toDateStr(params.hasta) || '';
  const conRango = !!(desde && hasta);
  const limit = Math.max(1, Math.min(conRango ? 500 : 200, Number(params.limit || (conRango ? 500 : 50))));
  const reqMov = pool.request().input('limit', sql.Int, limit);
  const conds = [];
  if (conRango) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta) || hasta < desde) throw new Error('Rango de fechas inválido.');
    const diasR = Math.round((new Date(hasta + 'T12:00:00Z') - new Date(desde + 'T12:00:00Z')) / 86400000);
    if (diasR > 366) throw new Error('El rango máximo es de 366 días.');
    const rIni = limaDayRangeUtc(desde), rFin = limaDayRangeUtc(hasta);
    reqMov.input('ini', sql.NVarChar(30), rIni.ini).input('fin', sql.NVarChar(30), rFin.fin);
    conds.push('FECHA_HORA >= CAST(@ini AS DATETIME2) AND FECHA_HORA < CAST(@fin AS DATETIME2)');
  }
  if (!user.esAdminMaestro) conds.push(`TIPO NOT IN (${TIPOS_SOLO_MAESTRO_SQL})`);
  const q = await reqMov.query(`
    SELECT TOP (@limit) ID_MOVIMIENTO, FECHA_HORA, TIPO, ID_CLIENTE, CLIENTE_NOMBRE, ID_RUTA, ID_ENTREGA, ID_DEUDA,
           MONTO_APLICADO, EFECTIVO, YAPE, TRANSFERENCIA, RESULTADO, USUARIO, OBSERVACION
    FROM dbo.MOVIMIENTOS
    ${conds.length ? 'WHERE ' + conds.join(' AND ') : ''}
    ORDER BY FECHA_HORA DESC
  `);
  return { ok: true, movimientos: q.recordset.map(r => ({
    idMovimiento: r.ID_MOVIMIENTO, fechaHora: fmtFechaISO(r.FECHA_HORA), tipo: r.TIPO, idCliente: r.ID_CLIENTE,
    clienteNombre: r.CLIENTE_NOMBRE, idRuta: r.ID_RUTA, idDeuda: r.ID_DEUDA,
    montoAplicado: round2(toNum(r.MONTO_APLICADO)), efectivo: round2(toNum(r.EFECTIVO)),
    yape: round2(toNum(r.YAPE)), transferencia: round2(toNum(r.TRANSFERENCIA)),
    resultado: r.RESULTADO, usuario: r.USUARIO, observacion: r.OBSERVACION || ''
  })), desde: conRango ? desde : null, hasta: conRango ? hasta : null };
}
// Detalle que compone un total cobrado: movimientos de dinero real de las rutas de la fecha (alcance RUTAS)
// o registrados en la fecha de Peru (alcance CAJA). Sirve para abrir el total y ver cada movimiento.
export async function adminCajaDetalle(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  const fecha = toDateStr(params.fecha) || todayISO();
  const alcance = String(params.alcance || 'CAJA').toUpperCase() === 'RUTAS' ? 'RUTAS' : 'CAJA';
  const moneyWhere = `(m.TIPO = 'PAGO_ENTREGA' OR m.TIPO = 'COBRO_DEUDA' OR (m.TIPO = 'AUTOVENTA' AND m.RESULTADO IN ('VENTA_AUTOVENTA','VENTA_ANULADA')))`;
  const req = pool.request();
  let where;
  if (alcance === 'RUTAS') {
    req.input('fecha', sql.Date, fecha);
    where = `${moneyWhere} AND m.ID_RUTA IN (SELECT ID_RUTA FROM dbo.INDICE_RUTAS WHERE FECHA = @fecha)`;
  } else {
    const rango = limaDayRangeUtc(fecha);
    req.input('ini', sql.NVarChar(30), rango.ini).input('fin', sql.NVarChar(30), rango.fin);
    where = `${moneyWhere} AND m.FECHA_HORA >= CAST(@ini AS DATETIME2) AND m.FECHA_HORA < CAST(@fin AS DATETIME2)`;
  }
  const q = await req.query(`
    SELECT TOP 500 m.ID_MOVIMIENTO, m.FECHA_HORA, m.TIPO, m.ID_CLIENTE, m.CLIENTE_NOMBRE, m.ID_RUTA, m.ID_ENTREGA, m.ID_DEUDA,
           m.MONTO_APLICADO, m.EFECTIVO, m.YAPE, m.TRANSFERENCIA, m.RESULTADO, m.USUARIO, m.OBSERVACION
    FROM dbo.MOVIMIENTOS m
    WHERE ${where}
    ORDER BY m.FECHA_HORA DESC, m.ID_MOVIMIENTO DESC
  `);
  const movimientos = q.recordset.map(r => ({
    idMovimiento: r.ID_MOVIMIENTO, fechaHora: fmtFechaISO(r.FECHA_HORA), tipo: r.TIPO, idCliente: r.ID_CLIENTE,
    clienteNombre: r.CLIENTE_NOMBRE, idRuta: r.ID_RUTA, idDeuda: r.ID_DEUDA,
    montoAplicado: round2(toNum(r.MONTO_APLICADO)), efectivo: round2(toNum(r.EFECTIVO)),
    yape: round2(toNum(r.YAPE)), transferencia: round2(toNum(r.TRANSFERENCIA)),
    resultado: r.RESULTADO, usuario: r.USUARIO, observacion: r.OBSERVACION || ''
  }));
  const total = round2(movimientos.reduce((a, m) => a + m.montoAplicado, 0));
  return { ok: true, fecha, alcance, total, movimientos };
}

// ===== ADMIN: USUARIOS =====
// Descarga CSV de movimientos por rango de fechas (fechas del negocio, America/Lima)
function csvEsc(v) {
  const s = String(v ?? '');
  return /[";\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function fmtFechaHoraLima(v) {
  if (!v) return '';
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d)) return String(v);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(d);
  const g = t => (parts.find(p => p.type === t) || {}).value || '';
  return `${g('day')}-${g('month')}-${g('year')} ${g('hour')}:${g('minute')}:${g('second')}`;
}
export async function adminMovimientosCSV(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  const desde = toDateStr(params.desde) || todayISO();
  const hasta = toDateStr(params.hasta) || desde;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) throw new Error('Fechas inválidas para descargar movimientos.');
  if (hasta < desde) throw new Error('La fecha hasta no puede ser anterior a la fecha desde.');
  const dias = Math.round((new Date(hasta + 'T12:00:00Z') - new Date(desde + 'T12:00:00Z')) / 86400000);
  if (dias > 366) throw new Error('El rango máximo de descarga es de 366 días. Divide el periodo en partes.');
  const rangoCsv = limaDayRangeUtc(desde);
  const rangoFinCsv = limaDayRangeUtc(hasta);
  const q = await pool.request()
    .input('ini', sql.NVarChar(30), rangoCsv.ini)
    .input('fin', sql.NVarChar(30), rangoFinCsv.fin)
    .query(`SELECT ID_MOVIMIENTO, FECHA_HORA, TIPO, RESULTADO, ID_CLIENTE, CLIENTE_NOMBRE, ID_RUTA, ID_ENTREGA, ID_DEUDA, MONTO_APLICADO, EFECTIVO, YAPE, TRANSFERENCIA, USUARIO, OBSERVACION
            FROM dbo.MOVIMIENTOS WHERE FECHA_HORA >= CAST(@ini AS DATETIME2) AND FECHA_HORA < CAST(@fin AS DATETIME2)${user.esAdminMaestro ? '' : ` AND TIPO NOT IN (${TIPOS_SOLO_MAESTRO_SQL})`} ORDER BY FECHA_HORA ASC, ID_MOVIMIENTO ASC`);
  const tipoLblCsv = (t) => ({ PAGO_ENTREGA: 'Pago de pedido', COBRO_DEUDA: 'Abono de deuda', DEUDA_MANUAL: 'Deuda registrada', RUTA_CREADA: 'Ruta creada', RUTA_EDITADA: 'Ruta editada', RUTA_FINALIZADA: 'Ruta finalizada', RUTA_REABRIDA: 'Ruta reabierta', RUTA_ELIMINADA: 'Ruta eliminada', PEDIDO_AGREGADO: 'Pedido agregado', PEDIDO_ELIMINADO: 'Pedido eliminado', CARGA_AUTOVENTA: 'Carga de autoventa', AUTOVENTA: 'Venta de autoventa', USUARIO_GUARDADO: 'Usuario guardado', USUARIO_DESCONECTADO: 'Usuario desconectado', CLIENTE_GUARDADO: 'Cliente guardado', CLIENTE_ELIMINADO: 'Cliente eliminado', VENDEDOR_GUARDADO: 'Vendedor guardado', SISTEMA_REINICIADO: 'Sistema reiniciado', SESION: 'Sesión', ENTREGA_GUARDADA: 'Pedido guardado', ENTREGA_ESTADO: 'Estado del pedido', RUTA_ORDEN: 'Orden de ruta', RESPALDO_CREADO: 'Respaldo creado', RESPALDO_DESCARGADO: 'Respaldo descargado', RESPALDO_RESTAURADO: 'Respaldo restaurado', DESCARGA: 'Descarga', MOVIMIENTO_ELIMINADO: 'Registro eliminado', SEGURIDAD: 'Seguridad', USUARIO_ELIMINADO: 'Usuario eliminado', VENDEDOR_ELIMINADO: 'Vendedor eliminado', COBROS_TEMPORALES: 'Cobros temporales de ruta' }[String(t || '').toUpperCase()] || String(t || ''));
  const resLblCsv = (r) => ({ PAGO_COMPLETO: 'Pago completo', PAGO_PARCIAL_GENERA_DEUDA: 'Pago parcial (genera deuda)', CANCELA_DEUDA: 'Deuda cancelada', ABONO_DEUDA: 'Abono a deuda', DEUDA_REGISTRADA: 'Deuda registrada', VENTA_AUTOVENTA: 'Venta registrada', VENTA_ANULADA: 'Venta anulada', CARGA_GUARDADA: 'Carga guardada', RUTA_CREADA: 'Ruta creada', RUTA_EDITADA: 'Ruta editada', RUTA_FINALIZADA: 'Ruta finalizada', RUTA_REABRIDA: 'Ruta reabierta', RUTA_ELIMINADA: 'Ruta eliminada', PEDIDO_AGREGADO: 'Pedido agregado', PEDIDO_ELIMINADO: 'Pedido eliminado', USUARIO_CREADO: 'Usuario creado', USUARIO_ACTUALIZADO: 'Usuario actualizado', DESCONEXION_FORZADA: 'Desconexión forzada', CLIENTE_CREADO: 'Cliente creado', CLIENTE_ACTUALIZADO: 'Cliente actualizado', CLIENTE_ELIMINADO: 'Cliente eliminado', VENDEDOR_CREADO: 'Vendedor creado', VENDEDOR_ACTUALIZADO: 'Vendedor actualizado', SESION_INICIADA: 'Sesión iniciada', SESION_CERRADA: 'Sesión cerrada', ORDEN_GUARDADO: 'Orden guardado', RESPALDO_CREADO: 'Respaldo creado', RESPALDO_RESTAURADO: 'Respaldo restaurado', SISTEMA_COMPLETO: 'Sistema completo', EXCEL_MOVIMIENTOS: 'Excel de movimientos', EXCEL_ESTADO_CUENTA: 'Excel de estado de cuenta', MOVIMIENTO_ELIMINADO: 'Registro eliminado', ELIMINACION_MASIVA: 'Eliminación masiva', SEGURIDAD: 'Seguridad', USUARIO_ELIMINADO: 'Usuario eliminado', VENDEDOR_ELIMINADO: 'Vendedor eliminado', COBROS_TEMPORALES: 'Cobros temporales de ruta' }[String(r || '').toUpperCase()] || String(r || ''));
  const dineroCsv = (v) => round2(toNum(v)).toFixed(2).replace('.', ',');
  const head = ['N°', 'Fecha y hora', 'Tipo', 'Resultado', 'Cliente', 'ID Cliente', 'Ruta', 'Entrega', 'Deuda', 'Monto aplicado (S/)', 'Efectivo (S/)', 'Yape (S/)', 'Transferencia (S/)', 'Usuario', 'Observación'];
  const lines = [head.map(csvEsc).join(';')];
  let sumM = 0, sumE = 0, sumY = 0, sumT = 0;
  q.recordset.forEach((m, i) => {
    const mA = round2(toNum(m.MONTO_APLICADO)), mE = round2(toNum(m.EFECTIVO)), mY = round2(toNum(m.YAPE)), mT = round2(toNum(m.TRANSFERENCIA));
    sumM = round2(sumM + mA); sumE = round2(sumE + mE); sumY = round2(sumY + mY); sumT = round2(sumT + mT);
    lines.push([
      i + 1, fmtFechaHoraLima(m.FECHA_HORA), tipoLblCsv(m.TIPO), resLblCsv(m.RESULTADO), m.CLIENTE_NOMBRE || '', m.ID_CLIENTE || '', m.ID_RUTA || '', m.ID_ENTREGA || '', m.ID_DEUDA || '',
      dineroCsv(mA), dineroCsv(mE), dineroCsv(mY), dineroCsv(mT),
      m.USUARIO || '', m.OBSERVACION || ''
    ].map(csvEsc).join(';'));
  });
  lines.push(['', '', 'TOTALES DEL PERIODO', '', '', '', '', '', '', dineroCsv(sumM), dineroCsv(sumE), dineroCsv(sumY), dineroCsv(sumT), '', `${q.recordset.length} movimiento(s)`].map(csvEsc).join(';'));
  await logMovSuelto(pool, user, { tipo: 'DESCARGA', resultado: 'EXCEL_MOVIMIENTOS', observacion: `Excel de movimientos descargado (${desde} a ${hasta}, ${q.recordset.length} filas)` });
  return { csv: '﻿' + lines.join('\r\n'), nombre: `movimientos-${desde}-a-${hasta}.csv`, filas: q.recordset.length };
}

export async function adminListUsuarios(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  const hasTel = (await pool.request().query("SELECT COL_LENGTH('dbo.USUARIOS','TELEFONOS_JSON') AS c")).recordset[0]?.c != null;
  const hasDir = (await pool.request().query("SELECT COL_LENGTH('dbo.USUARIOS','DIRECCION') AS c")).recordset[0]?.c != null;
  const hasDirs = (await pool.request().query("SELECT COL_LENGTH('dbo.USUARIOS','DIRECCIONES_JSON') AS c")).recordset[0]?.c != null;
  const hasCumple = (await pool.request().query("SELECT COL_LENGTH('dbo.USUARIOS','FECHA_CUMPLEANOS') AS c")).recordset[0]?.c != null;
  const hasDniL = (await pool.request().query("SELECT COL_LENGTH('dbo.USUARIOS','DNI') AS c")).recordset[0]?.c != null;
  const hasTel1 = (await pool.request().query("SELECT COL_LENGTH('dbo.USUARIOS','TELEFONO') AS c")).recordset[0]?.c != null;
  const permColsL = (await pool.request().query("SELECT COL_LENGTH('dbo.USUARIOS','PUEDE_VER_RUTAS_ANTIGUAS') AS A, COL_LENGTH('dbo.USUARIOS','PUEDE_VER_RUTAS_FUTURAS') AS F, COL_LENGTH('dbo.USUARIOS','PUEDE_VER_DEUDAS') AS D, COL_LENGTH('dbo.USUARIOS','PUEDE_VER_ASISTENCIAS') AS S, COL_LENGTH('dbo.USUARIOS','PUEDE_VER_PREVENTAS') AS V, COL_LENGTH('dbo.USUARIOS','PUEDE_ELIMINAR_DEUDAS') AS E, COL_LENGTH('dbo.USUARIOS','PUEDE_VER_PINES') AS PP")).recordset[0] || {};
  const hasPvaL = permColsL.A != null, hasPvfL = permColsL.F != null, hasPvdL = permColsL.D != null, hasPasL = permColsL.S != null, hasPvpL = permColsL.V != null, hasPedL = permColsL.E != null, hasPpinL = permColsL.PP != null;
  // Los PIN solo los ve el maestro, quien tenga el permiso explicito, o el propio dueño de la cuenta
  const puedeVerPines = !!user.esAdminMaestro || !!user.puedeVerPines;
  const hasMaestro = ((await pool.request().query("SELECT COL_LENGTH('dbo.USUARIOS','ES_ADMIN_MAESTRO') AS c")).recordset[0]?.c != null);
  let permisosMap = {};
  try {
    const pr = await pool.request().query('SELECT ID_USUARIO, SECCION, PERMITIDO FROM dbo.PERMISOS_USUARIO');
    for (const x of pr.recordset) { const k = String(x.ID_USUARIO); permisosMap[k] = permisosMap[k] || {}; permisosMap[k][String(x.SECCION)] = Number(x.PERMITIDO) === 1; }
  } catch (e) {}
  const hasSes = (await pool.request().query("SELECT OBJECT_ID('dbo.SESIONES_USUARIO','U') AS o")).recordset[0]?.o != null;
  const hasGeo = hasSes && ((await pool.request().query("SELECT COL_LENGTH('dbo.SESIONES_USUARIO','LATITUD') AS c")).recordset[0]?.c != null);
  const hasDesc = hasSes && ((await pool.request().query("SELECT COL_LENGTH('dbo.SESIONES_USUARIO','DESCONECTADO_EN') AS c")).recordset[0]?.c != null);
  const fmtDT = fmtFechaISO;
  const r = await pool.request().query(`
    SELECT ID_USUARIO, NOMBRE, CONDUCTOR_HOJA, PIN, ROL, ACTIVO, PUEDE_COBRAR_DEUDAS, NOTAS
    ${hasTel1?', TELEFONO':''}${hasTel?', TELEFONOS_JSON':''}${hasDir?', DIRECCION':''}${hasDirs?', DIRECCIONES_JSON':''}${hasCumple?', FECHA_CUMPLEANOS':''}${hasDniL?', DNI':''}${hasPvaL?', PUEDE_VER_RUTAS_ANTIGUAS':''}${hasPvfL?', PUEDE_VER_RUTAS_FUTURAS':''}${hasPvdL?', PUEDE_VER_DEUDAS':''}${hasPasL?', PUEDE_VER_ASISTENCIAS':''}${hasPvpL?', PUEDE_VER_PREVENTAS':''}${hasPedL?', PUEDE_ELIMINAR_DEUDAS':''}${hasPpinL?', PUEDE_VER_PINES':''}${hasMaestro?', ES_ADMIN_MAESTRO':''}
    ${hasSes ? ', s.DISPOSITIVO AS SES_DISPOSITIVO, s.CONECTADO_EN AS SES_CONECTADO, s.ULTIMA_VEZ AS SES_ULTIMA, s.IP AS SES_IP, s.ENLINEA AS SES_ENLINEA' : ', NULL AS SES_DISPOSITIVO, NULL AS SES_CONECTADO, NULL AS SES_ULTIMA, NULL AS SES_IP, 0 AS SES_ENLINEA'}${hasGeo ? ', s.LATITUD AS SES_LAT, s.LONGITUD AS SES_LON, s.PRECISION_M AS SES_PREC, s.UBICACION_EN AS SES_UBI_EN' : ', NULL AS SES_LAT, NULL AS SES_LON, NULL AS SES_PREC, NULL AS SES_UBI_EN'}${hasSes ? ', u.U_DISPOSITIVO AS SESU_DISPOSITIVO, u.U_CONECTADO AS SESU_CONECTADO, u.U_ULTIMA AS SESU_ULTIMA, u.U_DESCONECTADO AS SESU_DESCONECTADO' : ', NULL AS SESU_DISPOSITIVO, NULL AS SESU_CONECTADO, NULL AS SESU_ULTIMA, NULL AS SESU_DESCONECTADO'}
    FROM dbo.USUARIOS
    ${hasSes ? `OUTER APPLY (SELECT TOP 1 DISPOSITIVO, CONECTADO_EN, ULTIMA_VEZ, IP, CASE WHEN ULTIMA_VEZ >= DATEADD(minute,-5,SYSUTCDATETIME()) THEN 1 ELSE 0 END AS ENLINEA${hasGeo ? ', LATITUD, LONGITUD, PRECISION_M, UBICACION_EN' : ', NULL AS LATITUD, NULL AS LONGITUD, NULL AS PRECISION_M, NULL AS UBICACION_EN'} FROM dbo.SESIONES_USUARIO WHERE ID_USUARIO=dbo.USUARIOS.ID_USUARIO AND ACTIVA=1 ORDER BY CONECTADO_EN DESC) s` : 'OUTER APPLY (SELECT NULL AS DISPOSITIVO, NULL AS CONECTADO_EN, NULL AS ULTIMA_VEZ, NULL AS IP, 0 AS ENLINEA, NULL AS LATITUD, NULL AS LONGITUD, NULL AS PRECISION_M, NULL AS UBICACION_EN WHERE 1=0) s'}
    ${hasSes ? `OUTER APPLY (SELECT TOP 1 DISPOSITIVO AS U_DISPOSITIVO, CONECTADO_EN AS U_CONECTADO, ULTIMA_VEZ AS U_ULTIMA, ${hasDesc ? 'DESCONECTADO_EN AS U_DESCONECTADO' : 'NULL AS U_DESCONECTADO'} FROM dbo.SESIONES_USUARIO WHERE ID_USUARIO=dbo.USUARIOS.ID_USUARIO ORDER BY CONECTADO_EN DESC) u` : 'OUTER APPLY (SELECT NULL AS U_DISPOSITIVO, NULL AS U_CONECTADO, NULL AS U_ULTIMA, NULL AS U_DESCONECTADO WHERE 1=0) u'}
    ORDER BY ROL, NOMBRE
  `);
  return { ok: true, usuarios: r.recordset.map(u => {
    const telefonos = parsePhones(hasTel ? u.TELEFONOS_JSON : (hasTel1?u.TELEFONO:''));
    if (!telefonos.length && hasTel1 && u.TELEFONO) telefonos.push({tipo:'movil',numero:cleanStr(u.TELEFONO,50)});
    const direcciones = parseAddresses(hasDirs?u.DIRECCIONES_JSON:null, hasDir?u.DIRECCION:'');
    const ultima = u.SES_ULTIMA ? (u.SES_ULTIMA instanceof Date ? u.SES_ULTIMA : new Date(u.SES_ULTIMA)) : null;
    return {
      idUsuario: u.ID_USUARIO, nombre: u.NOMBRE || '', conductorHoja: u.CONDUCTOR_HOJA || '', dni: hasDniL ? (u.DNI || '') : '',
      // PIN enmascarado salvo maestro, permiso explicito o la propia cuenta
      pin: pinEsHash(u.PIN) ? '••••••' : (puedeVerPines || String(u.ID_USUARIO) === String(user.id)) ? (u.PIN || '') : (u.PIN ? '••••' : ''),
      puedeVerPines: hasPpinL ? !!u.PUEDE_VER_PINES : false,
      secciones: permisosMap[String(u.ID_USUARIO)] || {},
      rol: u.ROL || 'REPARTIDOR', activo: !!u.ACTIVO, puedeCobrarDeudas: !!u.PUEDE_COBRAR_DEUDAS, notas: u.NOTAS || '',
      puedeVerRutasAntiguas: hasPvaL ? !!u.PUEDE_VER_RUTAS_ANTIGUAS : true, puedeVerRutasFuturas: hasPvfL ? !!u.PUEDE_VER_RUTAS_FUTURAS : true, puedeVerDeudas: hasPvdL ? !!u.PUEDE_VER_DEUDAS : true, puedeVerAsistencias: hasPasL ? !!u.PUEDE_VER_ASISTENCIAS : false, puedeVerPreventas: hasPvpL ? !!u.PUEDE_VER_PREVENTAS : false, puedeEliminarDeudas: hasPedL ? !!u.PUEDE_ELIMINAR_DEUDAS : false,
      esAdminMaestro: hasMaestro ? !!u.ES_ADMIN_MAESTRO : false,
      telefono: phonePrimary(telefonos), telefonos, direccion: addressPrimary(direcciones, hasDir?u.DIRECCION:''), direcciones, fechaCumpleanos: hasCumple?toDateStr(u.FECHA_CUMPLEANOS):'',
      sesionActiva: !!u.SES_CONECTADO, sesionDispositivo: u.SES_DISPOSITIVO || '', sesionIp: u.SES_IP || '',
      sesionConectadaEn: fmtDT(u.SES_CONECTADO), sesionUltimaVez: fmtDT(u.SES_ULTIMA),
      ultimaSesionDispositivo: u.SESU_DISPOSITIVO || '', ultimaSesionConectadaEn: fmtDT(u.SESU_CONECTADO),
      ultimaSesionUltimaVez: fmtDT(u.SESU_ULTIMA), ultimaSesionDesconectadoEn: fmtDT(u.SESU_DESCONECTADO),
      sesionLatitud: u.SES_LAT != null ? Number(u.SES_LAT) : null, sesionLongitud: u.SES_LON != null ? Number(u.SES_LON) : null,
      sesionPrecisionM: u.SES_PREC != null ? Number(u.SES_PREC) : null, sesionUbicacionEn: fmtDT(u.SES_UBI_EN),
      enLinea: !!Number(u.SES_ENLINEA || 0)
    };
  }) };
}

export async function adminKickUsuario(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const idUsuario = cleanStr(params.idUsuario, 50);
  if (!idUsuario) throw new Error('Falta el identificador del usuario.');
  const pool = await getPool();
  const tRowK = (await pool.request().input('id', sql.NVarChar(50), idUsuario).query('SELECT TOP 1 ES_ADMIN_MAESTRO FROM dbo.USUARIOS WHERE ID_USUARIO=@id')).recordset[0];
  if (tRowK && Number(tRowK.ES_ADMIN_MAESTRO || 0) === 1 && String(user.id || '') !== String(idUsuario)) throw new Error('El admin maestro no puede ser desconectado por otro usuario.');
  try {
    const has = (await pool.request().query("SELECT OBJECT_ID('dbo.SESIONES_USUARIO','U') AS o")).recordset[0]?.o != null;
    if (has) await pool.request().input('id', sql.NVarChar(50), idUsuario).query('UPDATE dbo.SESIONES_USUARIO SET ACTIVA=0, DESCONECTADO_EN=SYSUTCDATETIME() WHERE ID_USUARIO=@id AND ACTIVA=1');
  } catch (e) {}
  await logMovSuelto(pool, user, { tipo: 'USUARIO_DESCONECTADO', resultado: 'DESCONEXION_FORZADA', observacion: `Administrador desconecto forzadamente al usuario ${idUsuario}` });
  return { ok: true, idUsuario };
}

export async function adminSaveUsuario(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  let idUsuario = cleanStr(params.idUsuario, 50);
  if (!idUsuario) idUsuario = await nextId(pool, 'USUARIOS', 'ID_USUARIO', 'USR', 3);
  const nombre = cleanStr(params.nombre, 150);
  const conductorHoja = cleanStr(params.conductorHoja, 150) || nombre;
  let pinUsuario = cleanStr(params.userPin ?? params.pinUsuario ?? params.nuevoPin, 50);
  if (pinUsuario && /^[•·*]+$/.test(pinUsuario)) pinUsuario = ''; // viene enmascarado (hash): se conserva el actual
  const rol = cleanStr(params.rol, 30).toUpperCase() || 'REPARTIDOR';
  const activo = params.activo === false || String(params.activo) === '0' ? 0 : 1;
  const puedeCobrarIn = params.puedeCobrarDeudas === true || String(params.puedeCobrarDeudas) === '1' ? 1 : 0;
  const notas = cleanStr(params.notas, 500);
  const telefonos = parsePhones(params.telefonos ?? params.telefono);
  let telefono = phonePrimary(telefonos);
  if (!telefono) {
    const rawTel = params.telefono;
    telefono = (rawTel && typeof rawTel === 'object') ? cleanStr(rawTel.numero ?? rawTel.num ?? rawTel.value ?? '', 50) : cleanStr(rawTel, 50);
  }
  telefono = String(telefono ?? '').slice(0, 50);
  const direcciones = parseAddresses(params.direcciones ?? params.direccion, params.direccion);
  const direccion = addressPrimary(direcciones, params.direccion);
  const fechaCumpleanos = toDateStr(params.fechaCumpleanos || params.cumpleanos) || null;
  if (!nombre) throw new Error('Nombre es requerido.');
  // Al editar: si el PIN viene vacío (p. ej. un admin sin permiso para verlo) se conserva el actual, nunca se borra
  if (!pinUsuario) {
    const pinRow = await pool.request().input('id', sql.NVarChar(50), idUsuario).query('SELECT TOP 1 PIN FROM dbo.USUARIOS WHERE ID_USUARIO=@id');
    pinUsuario = String(pinRow.recordset[0]?.PIN || '');
  }
  if (!pinUsuario) throw new Error('PIN es requerido.');
  if (!['ADMIN','REPARTIDOR'].includes(rol)) throw new Error('Rol inválido.');
  const dni = validarDniObligatorio(params.dni);
  // PIN único por usuario: sin esto, dos cuentas con el mismo PIN se cruzan al ingresar
  const pinDup = await pool.request().input('pin', sql.NVarChar(50), pinUsuario).input('pinHash', sql.NVarChar(66), pinEsHash(pinUsuario) ? pinUsuario : hashPin(pinUsuario)).input('id', sql.NVarChar(50), idUsuario)
    .query('SELECT TOP 1 ID_USUARIO, NOMBRE, ACTIVO FROM dbo.USUARIOS WHERE (PIN=@pin OR PIN=@pinHash) AND ID_USUARIO<>@id ORDER BY ACTIVO DESC, ID_USUARIO ASC');
  if (pinDup.recordset[0]) {
    const uDup = pinDup.recordset[0];
    throw new Error(`Ese PIN ya está en uso por ${uDup.NOMBRE || uDup.ID_USUARIO}${uDup.ACTIVO ? '' : ' (usuario inactivo)'} (${uDup.ID_USUARIO}). Usa un PIN nuevo y único.`);
  }
  const hasTel1 = (await pool.request().query("SELECT COL_LENGTH('dbo.USUARIOS','TELEFONO') AS c")).recordset[0]?.c != null;
  const hasTel = (await pool.request().query("SELECT COL_LENGTH('dbo.USUARIOS','TELEFONOS_JSON') AS c")).recordset[0]?.c != null;
  const hasDir = (await pool.request().query("SELECT COL_LENGTH('dbo.USUARIOS','DIRECCION') AS c")).recordset[0]?.c != null;
  const hasDirs = (await pool.request().query("SELECT COL_LENGTH('dbo.USUARIOS','DIRECCIONES_JSON') AS c")).recordset[0]?.c != null;
  const hasCumple = (await pool.request().query("SELECT COL_LENGTH('dbo.USUARIOS','FECHA_CUMPLEANOS') AS c")).recordset[0]?.c != null;
  const hasDni = (await pool.request().query("SELECT COL_LENGTH('dbo.USUARIOS','DNI') AS c")).recordset[0]?.c != null;
  const permCols = (await pool.request().query("SELECT COL_LENGTH('dbo.USUARIOS','PUEDE_VER_RUTAS_ANTIGUAS') AS A, COL_LENGTH('dbo.USUARIOS','PUEDE_VER_RUTAS_FUTURAS') AS F, COL_LENGTH('dbo.USUARIOS','PUEDE_VER_DEUDAS') AS D, COL_LENGTH('dbo.USUARIOS','PUEDE_VER_ASISTENCIAS') AS S, COL_LENGTH('dbo.USUARIOS','PUEDE_VER_PREVENTAS') AS V, COL_LENGTH('dbo.USUARIOS','PUEDE_ELIMINAR_DEUDAS') AS E, COL_LENGTH('dbo.USUARIOS','PUEDE_VER_PINES') AS PP")).recordset[0] || {};
  const hasPva = permCols.A != null, hasPvf = permCols.F != null, hasPvd = permCols.D != null, hasPas = permCols.S != null, hasPvp = permCols.V != null, hasPed = permCols.E != null, hasPpin = permCols.PP != null;
  const exists = await pool.request().input('id', sql.NVarChar(50), idUsuario).query('SELECT TOP 1 ID_USUARIO, PIN AS PIN_ACTUAL, ROL, ES_ADMIN_MAESTRO, PUEDE_COBRAR_DEUDAS AS PCD_ACTUAL FROM dbo.USUARIOS WHERE ID_USUARIO=@id');
  // Admin maestro: cuenta intocable para terceros (solo el mismo maestro se modifica; su rol y vigencia no cambian)
  const targetRow = exists.recordset[0] || null;
  const actorEsMaestro = !!user.esAdminMaestro;
  const targetEsMaestro = !!(targetRow && Number(targetRow.ES_ADMIN_MAESTRO || 0) === 1);
  const targetEsAdmin = !!targetRow && String(targetRow.ROL || '').toUpperCase() === 'ADMIN';
  if (targetEsMaestro && String(user.id || '') !== String(idUsuario)) throw new Error('El admin maestro solo puede ser modificado por sí mismo.');
  if (targetEsMaestro && rol !== 'ADMIN') throw new Error('El admin maestro siempre conserva el rol Administrador.');
  if (targetEsMaestro && !activo) throw new Error('El admin maestro no puede desactivarse.');
  if (!actorEsMaestro && (rol === 'ADMIN' || targetEsAdmin) && String(user.id || '') !== String(idUsuario)) throw new Error('Solo el admin maestro puede crear o modificar cuentas administradoras.');
  // LOS PERMISOS SOLO LOS CAMBIA EL ADMIN MAESTRO: cualquier otro admin conserva lo que ya estaba
  const puedeCobrar = actorEsMaestro ? puedeCobrarIn : Number(targetRow?.PCD_ACTUAL || 0);
  const parseFlag = (v, def) => (v === undefined || v === null) ? def : ((v === true || String(v) === '1' || String(v).toLowerCase() === 'true') ? 1 : 0);
  const flagMaestro = (v, def) => actorEsMaestro ? parseFlag(v, def) : def;
  let actuales = { pva: 1, pvf: 1, pvd: 1, pas: 0, pvp: 0, ped: 0, ppin: 0 };
  if (exists.recordset[0] && (hasPva || hasPvf || hasPvd || hasPas || hasPvp)) {
    try {
      const cur = await pool.request().input('id', sql.NVarChar(50), idUsuario).query('SELECT PUEDE_VER_RUTAS_ANTIGUAS AS PVA, PUEDE_VER_RUTAS_FUTURAS AS PVF, PUEDE_VER_DEUDAS AS PVD, PUEDE_VER_ASISTENCIAS AS PAS, PUEDE_VER_PREVENTAS AS PVP, PUEDE_ELIMINAR_DEUDAS AS PED, PUEDE_VER_PINES AS PPIN FROM dbo.USUARIOS WHERE ID_USUARIO=@id');
      const cr = cur.recordset[0];
      if (cr) actuales = { pva: cr.PVA == null ? 1 : Number(cr.PVA), pvf: cr.PVF == null ? 1 : Number(cr.PVF), pvd: cr.PVD == null ? 1 : Number(cr.PVD), pas: cr.PAS == null ? 0 : Number(cr.PAS), pvp: cr.PVP == null ? 0 : Number(cr.PVP), ped: cr.PED == null ? 0 : Number(cr.PED), ppin: cr.PPIN == null ? 0 : Number(cr.PPIN) };
    } catch (e) {}
  }
  const pva = flagMaestro(params.puedeVerRutasAntiguas, actuales.pva);
  const pvf = flagMaestro(params.puedeVerRutasFuturas, actuales.pvf);
  const pvd = flagMaestro(params.puedeVerDeudas, actuales.pvd);
  const pas = flagMaestro(params.puedeVerAsistencias, actuales.pas);
  const pvp = flagMaestro(params.puedeVerPreventas, actuales.pvp);
  const ped = flagMaestro(params.puedeEliminarDeudas, actuales.ped);
  // Ver PIN ajeno: SOLO el admin maestro lo otorga o lo quita
  const ppin = user.esAdminMaestro ? parseFlag(params.puedeVerPines, actuales.ppin) : actuales.ppin;
  const editingSelf = String(user.id || '').trim() === String(idUsuario).trim();
  if (editingSelf && rol !== 'ADMIN') throw new Error('No puedes quitarte el rol de administrador desde tu propia sesión.');
  if (editingSelf && !activo) throw new Error('No puedes desactivar tu propio usuario.');
  // Permisos por seccion del panel: SOLO el admin maestro los cambia
  const seccionesIn = (actorEsMaestro && params.secciones && typeof params.secciones === 'object') ? params.secciones : null;
  if (seccionesIn && editingSelf && !user.esAdminMaestro && seccionesIn.usuarios === false) throw new Error('No puedes quitarte el acceso a la sección Usuarios desde tu propia sesión.');
  const pinAGuardar = pinEsHash(pinUsuario) ? pinUsuario : hashPin(pinUsuario);
  const req = pool.request().input('id',sql.NVarChar(50),idUsuario).input('nombre',sql.NVarChar(150),nombre).input('conductor',sql.NVarChar(150),conductorHoja).input('pin',sql.NVarChar(100),pinAGuardar).input('rol',sql.NVarChar(30),rol).input('activo',sql.Bit,activo).input('pcd',sql.Bit,puedeCobrar).input('notas',sql.NVarChar(500),notas);
  if (hasTel1) req.input('tel', sql.NVarChar(50), telefono);
  if (hasTel) req.input('tels', sql.NVarChar(sql.MAX), JSON.stringify(telefonos));
  if (hasDir) req.input('dir', sql.NVarChar(300), direccion);
  if (hasDirs) req.input('dirs', sql.NVarChar(sql.MAX), JSON.stringify(direcciones));
  if (hasCumple) req.input('cumple', sql.Date, fechaCumpleanos);
  if (hasDni) req.input('dni', sql.NVarChar(15), dni);
  if (hasPva) req.input('pva', sql.Bit, pva);
  if (hasPvf) req.input('pvf', sql.Bit, pvf);
  if (hasPvd) req.input('pvd', sql.Bit, pvd);
  if (hasPas) req.input('pas', sql.Bit, pas);
  if (hasPvp) req.input('pvp', sql.Bit, pvp);
  if (hasPed) req.input('ped', sql.Bit, ped);
  if (hasPpin) req.input('ppin', sql.Bit, ppin);
  if (exists.recordset[0]) await req.query(`UPDATE dbo.USUARIOS SET NOMBRE=@nombre, CONDUCTOR_HOJA=@conductor, PIN=@pin, ROL=@rol, ACTIVO=@activo, PUEDE_COBRAR_DEUDAS=@pcd, NOTAS=@notas${hasTel1?', TELEFONO=@tel':''}${hasTel?', TELEFONOS_JSON=@tels':''}${hasDir?', DIRECCION=@dir':''}${hasDirs?', DIRECCIONES_JSON=@dirs':''}${hasCumple?', FECHA_CUMPLEANOS=@cumple':''}${hasDni?', DNI=@dni':''}${hasPva?', PUEDE_VER_RUTAS_ANTIGUAS=@pva':''}${hasPvf?', PUEDE_VER_RUTAS_FUTURAS=@pvf':''}${hasPvd?', PUEDE_VER_DEUDAS=@pvd':''}${hasPas?', PUEDE_VER_ASISTENCIAS=@pas':''}${hasPvp?', PUEDE_VER_PREVENTAS=@pvp':''}${hasPed?', PUEDE_ELIMINAR_DEUDAS=@ped':''}${hasPpin?', PUEDE_VER_PINES=@ppin':''}, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_USUARIO=@id`);
  else await req.query(`INSERT INTO dbo.USUARIOS (ID_USUARIO,NOMBRE,CONDUCTOR_HOJA,PIN,ROL,ACTIVO,PUEDE_COBRAR_DEUDAS,NOTAS${hasTel1?',TELEFONO':''}${hasTel?',TELEFONOS_JSON':''}${hasDir?',DIRECCION':''}${hasDirs?',DIRECCIONES_JSON':''}${hasCumple?',FECHA_CUMPLEANOS':''}${hasDni?',DNI':''}${hasPva?',PUEDE_VER_RUTAS_ANTIGUAS':''}${hasPvf?',PUEDE_VER_RUTAS_FUTURAS':''}${hasPvd?',PUEDE_VER_DEUDAS':''}${hasPas?',PUEDE_VER_ASISTENCIAS':''}${hasPvp?',PUEDE_VER_PREVENTAS':''}${hasPed?',PUEDE_ELIMINAR_DEUDAS':''}${hasPpin?',PUEDE_VER_PINES':''}) VALUES (@id,@nombre,@conductor,@pin,@rol,@activo,@pcd,@notas${hasTel1?',@tel':''}${hasTel?',@tels':''}${hasDir?',@dir':''}${hasDirs?',@dirs':''}${hasCumple?',@cumple':''}${hasDni?',@dni':''}${hasPva?',@pva':''}${hasPvf?',@pvf':''}${hasPvd?',@pvd':''}${hasPas?',@pas':''}${hasPvp?',@pvp':''}${hasPed?',@ped':''}${hasPpin?',@ppin':''})`);
  if (seccionesIn) {
    for (const s of SECCIONES_PANEL) {
      const raw = seccionesIn[s];
      const val = raw === undefined ? true : (raw === true || String(raw) === '1' || String(raw).toLowerCase() === 'true');
      await pool.request().input('id', sql.NVarChar(50), idUsuario).input('sec', sql.NVarChar(30), s).input('perm', sql.Bit, val ? 1 : 0).input('usr', sql.NVarChar(150), user.nombre || user.id)
        .query("IF EXISTS (SELECT 1 FROM dbo.PERMISOS_USUARIO WHERE ID_USUARIO=@id AND SECCION=@sec) UPDATE dbo.PERMISOS_USUARIO SET PERMITIDO=@perm, ACTUALIZADO_POR=@usr, ACTUALIZADO_EN=SYSUTCDATETIME() WHERE ID_USUARIO=@id AND SECCION=@sec; ELSE INSERT INTO dbo.PERMISOS_USUARIO (ID_USUARIO,SECCION,PERMITIDO,ACTUALIZADO_POR) VALUES (@id,@sec,@perm,@usr);");
    }
  }
  let pinCambio = false;
  try {
    const pinActualDb = String(exists.recordset[0]?.PIN_ACTUAL || '');
    pinCambio = !!exists.recordset[0] && !(pinEsHash(pinUsuario) ? pinActualDb === pinUsuario : pinCoincide(pinActualDb, pinUsuario));
    if (exists.recordset[0] && (pinCambio || !activo)) {
      await pool.request().input('id', sql.NVarChar(50), idUsuario).query('UPDATE dbo.SESIONES_USUARIO SET ACTIVA=0, DESCONECTADO_EN=SYSUTCDATETIME() WHERE ID_USUARIO=@id AND ACTIVA=1');
    }
  } catch (e) {}
  await logMovSuelto(pool, user, { tipo: 'USUARIO_GUARDADO', resultado: exists.recordset[0] ? 'USUARIO_ACTUALIZADO' : 'USUARIO_CREADO', observacion: `Usuario ${idUsuario} (${rol}) ${activo ? 'activo' : 'INACTIVO'}${pinCambio ? ' · PIN cambiado (sesiones cerradas)' : ''}${!activo ? ' · sesiones cerradas' : ''}` });
  return { ok:true, idUsuario };
}



// ===== ADMIN: VENDEDORES =====
function parsePhones(v) {
  let arr = [];
  if (Array.isArray(v)) arr = v;
  else if (typeof v === 'string' && v.trim()) { try { const j = JSON.parse(v); if (Array.isArray(j)) arr = j; else arr = [v]; } catch { arr = v.split(/[\n,;]+/); } }
  const out = [];
  for (const x of arr) {
    if (x && typeof x === 'object') {
      const numero = cleanStr(x.numero ?? x.value ?? x.telefono ?? x.tel ?? '', 50);
      if (!numero) continue;
      out.push({ tipo: cleanStr(x.tipo || 'movil', 20).toLowerCase(), numero });
    } else {
      const numero = cleanStr(x, 50);
      if (numero) out.push({ tipo: 'movil', numero });
    }
  }
  const seen = new Set();
  return out.filter(p => { const k=p.tipo+'|'+p.numero; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 10);
}
function phonePrimary(telefonos){ const arr=parsePhones(telefonos); return arr[0]?.numero || ''; }
function parseAddresses(v, fallback='') {
  let arr = [];
  if (Array.isArray(v)) arr = v;
  else if (typeof v === 'string' && v.trim()) { try { const j=JSON.parse(v); if (Array.isArray(j)) arr=j; else arr=[v]; } catch { arr=[v]; } }
  if (!arr.length && fallback) arr=[fallback];
  const out=[];
  for (const x of arr) {
    if (x && typeof x==='object') { const direccion=cleanStr(x.direccion ?? x.value ?? x.dir ?? '',300); if(!direccion) continue; out.push({tipo:cleanStr(x.tipo||'casa',20).toLowerCase(), direccion}); }
    else { const direccion=cleanStr(x,300); if(direccion) out.push({tipo:'casa', direccion}); }
  }
  return out.slice(0,5);
}
function addressPrimary(dirs, fallback=''){ const arr=parseAddresses(dirs,fallback); return arr[0]?.direccion || cleanStr(fallback,300); }

export async function adminListVendedores(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  const has = (await pool.request().query("SELECT OBJECT_ID('dbo.VENDEDORES','U') AS o")).recordset[0]?.o != null;
  if (!has) return { ok: true, vendedores: [], missingTable: true };
  const hasTel = (await pool.request().query("SELECT COL_LENGTH('dbo.VENDEDORES','TELEFONOS_JSON') AS c")).recordset[0]?.c != null;
  const hasDir = (await pool.request().query("SELECT COL_LENGTH('dbo.VENDEDORES','DIRECCION') AS c")).recordset[0]?.c != null;
  const hasDirs = (await pool.request().query("SELECT COL_LENGTH('dbo.VENDEDORES','DIRECCIONES_JSON') AS c")).recordset[0]?.c != null;
  const hasCumple = (await pool.request().query("SELECT COL_LENGTH('dbo.VENDEDORES','FECHA_CUMPLEANOS') AS c")).recordset[0]?.c != null;
  const hasDniL = (await pool.request().query("SELECT COL_LENGTH('dbo.VENDEDORES','DNI') AS c")).recordset[0]?.c != null;
  const r = await pool.request().query(`SELECT ID_VENDEDOR, NOMBRE, TELEFONO, ACTIVO, NOTAS${hasTel?', TELEFONOS_JSON':''}${hasDir?', DIRECCION':''}${hasDirs?', DIRECCIONES_JSON':''}${hasCumple?', FECHA_CUMPLEANOS':''}${hasDniL?', DNI':''} FROM dbo.VENDEDORES ORDER BY NOMBRE`);
  return { ok: true, vendedores: r.recordset.map(v => {
    const telefonos = parsePhones(hasTel ? v.TELEFONOS_JSON : v.TELEFONO);
    if (!telefonos.length && v.TELEFONO) telefonos.push({tipo:'movil', numero: cleanStr(v.TELEFONO,50)});
    const direcciones = parseAddresses(hasDirs ? v.DIRECCIONES_JSON : null, hasDir?v.DIRECCION:'');
    return { idVendedor: v.ID_VENDEDOR, nombre: v.NOMBRE||'', dni: hasDniL?(v.DNI||''):'', telefono: phonePrimary(telefonos), telefonos, direccion: addressPrimary(direcciones, hasDir?v.DIRECCION:''), direcciones, fechaCumpleanos: hasCumple?toDateStr(v.FECHA_CUMPLEANOS):'', activo: !!v.ACTIVO, notas: v.NOTAS||'' };
  }) };
}

export async function adminSaveVendedor(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  const has = (await pool.request().query("SELECT OBJECT_ID('dbo.VENDEDORES','U') AS o")).recordset[0]?.o != null;
  if (!has) throw new Error('No existe la tabla de vendedores. Ejecuta sql/migration_vendedores.sql en la base de datos.');
  const hasTel = (await pool.request().query("SELECT COL_LENGTH('dbo.VENDEDORES','TELEFONOS_JSON') AS c")).recordset[0]?.c != null;
  const hasDir = (await pool.request().query("SELECT COL_LENGTH('dbo.VENDEDORES','DIRECCION') AS c")).recordset[0]?.c != null;
  const hasDirs = (await pool.request().query("SELECT COL_LENGTH('dbo.VENDEDORES','DIRECCIONES_JSON') AS c")).recordset[0]?.c != null;
  const hasCumple = (await pool.request().query("SELECT COL_LENGTH('dbo.VENDEDORES','FECHA_CUMPLEANOS') AS c")).recordset[0]?.c != null;
  const hasDni = (await pool.request().query("SELECT COL_LENGTH('dbo.VENDEDORES','DNI') AS c")).recordset[0]?.c != null;
  let idVendedor = cleanStr(params.idVendedor, 50);
  const nombre = cleanStr(params.nombre, 200);
  const telefonos = parsePhones(params.telefonos ?? params.telefono);
  let telefono = phonePrimary(telefonos);
  if (!telefono) {
    const rawTel = params.telefono;
    telefono = (rawTel && typeof rawTel === 'object') ? cleanStr(rawTel.numero ?? rawTel.num ?? rawTel.value ?? '', 50) : cleanStr(rawTel, 50);
  }
  telefono = String(telefono ?? '').slice(0, 50);
  const direcciones = parseAddresses(params.direcciones ?? params.direccion, params.direccion);
  const direccion = addressPrimary(direcciones, params.direccion);
  const fechaCumpleanos = toDateStr(params.fechaCumpleanos || params.cumpleanos) || null;
  const activo = String(params.activo ?? '1') === '1' || params.activo === true;
  const notas = cleanStr(params.notas, 500);
  if (!nombre) throw new Error('Nombre de vendedor es requerido.');
  const dni = validarDniObligatorio(params.dni);
  if (!idVendedor) idVendedor = await nextId(pool, 'VENDEDORES', 'ID_VENDEDOR', 'VEND', 3);
  const ex = await pool.request().input('id', sql.NVarChar(50), idVendedor).query('SELECT TOP 1 ID_VENDEDOR FROM dbo.VENDEDORES WHERE ID_VENDEDOR=@id');
  const req = pool.request().input('id', sql.NVarChar(50), idVendedor).input('nombre', sql.NVarChar(200), nombre).input('tel', sql.NVarChar(50), String(telefono ?? '').slice(0,50)).input('activo', sql.Bit, activo?1:0).input('notas', sql.NVarChar(sql.MAX), notas);
  if (hasTel) req.input('tels', sql.NVarChar(sql.MAX), JSON.stringify(telefonos));
  if (hasDir) req.input('dir', sql.NVarChar(300), direccion);
  if (hasDirs) req.input('dirs', sql.NVarChar(sql.MAX), JSON.stringify(direcciones));
  if (hasCumple) req.input('cumple', sql.Date, fechaCumpleanos);
  if (hasDni) req.input('dni', sql.NVarChar(15), dni);
  if (ex.recordset[0]) await req.query(`UPDATE dbo.VENDEDORES SET NOMBRE=@nombre, TELEFONO=@tel${hasTel?', TELEFONOS_JSON=@tels':''}${hasDir?', DIRECCION=@dir':''}${hasDirs?', DIRECCIONES_JSON=@dirs':''}${hasCumple?', FECHA_CUMPLEANOS=@cumple':''}${hasDni?', DNI=@dni':''}, ACTIVO=@activo, NOTAS=@notas, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_VENDEDOR=@id`);
  else await req.query(`INSERT INTO dbo.VENDEDORES (ID_VENDEDOR,NOMBRE,TELEFONO${hasTel?',TELEFONOS_JSON':''}${hasDir?',DIRECCION':''}${hasDirs?',DIRECCIONES_JSON':''}${hasCumple?',FECHA_CUMPLEANOS':''}${hasDni?',DNI':''},ACTIVO,NOTAS) VALUES (@id,@nombre,@tel${hasTel?',@tels':''}${hasDir?',@dir':''}${hasDirs?',@dirs':''}${hasCumple?',@cumple':''}${hasDni?',@dni':''},@activo,@notas)`);
  await logMovSuelto(pool, user, { tipo: 'VENDEDOR_GUARDADO', resultado: ex.recordset[0] ? 'VENDEDOR_ACTUALIZADO' : 'VENDEDOR_CREADO', observacion: `Vendedor ${idVendedor} (${nombre}) ${activo ? 'activo' : 'inactivo'}` });
  return { ok: true, idVendedor };
}

// ===== ADMIN: CLIENTES =====
export async function adminListClientes(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  const hasVend = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ID_VENDEDOR') AS c")).recordset[0]?.c != null;
  const hasTel = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','TELEFONOS_JSON') AS c")).recordset[0]?.c != null;
  const hasDirs = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','DIRECCIONES_JSON') AS c")).recordset[0]?.c != null;
  const hasCumple = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','FECHA_CUMPLEANOS') AS c")).recordset[0]?.c != null;
  const hasZona = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ZONA') AS c")).recordset[0]?.c != null;
  const hasDniL = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','DNI') AS c")).recordset[0]?.c != null;
  const q = cleanStr(params.q, 100);
  const req = pool.request();
  let where = 'WHERE 1=1';
  if (q) { req.input('q', sql.NVarChar(120), `%${q}%`); where += ` AND (c.ID_CLIENTE LIKE @q OR c.NOMBRE LIKE @q OR c.DIRECCION LIKE @q${hasZona ? " OR c.ZONA LIKE @q" : ""}${hasDniL ? " OR c.DNI LIKE @q" : ""} OR c.TELEFONO LIKE @q${hasVend?" OR v.NOMBRE LIKE @q":""})`; }
  const r = await req.query(`SELECT TOP 200 c.ID_CLIENTE, c.NOMBRE, c.DIRECCION, ${hasZona ? 'c.ZONA' : 'NULL AS ZONA'}, c.TELEFONO, c.ACTIVO, c.SALDO_PENDIENTE, c.NOTAS${hasDniL?', c.DNI':''}${hasTel?', c.TELEFONOS_JSON':''}${hasDirs?', c.DIRECCIONES_JSON':''}${hasCumple?', c.FECHA_CUMPLEANOS':''}${hasVend?", c.ID_VENDEDOR, v.NOMBRE AS VENDEDOR_NOMBRE":", NULL AS ID_VENDEDOR, NULL AS VENDEDOR_NOMBRE"} FROM dbo.CLIENTES c ${hasVend?"LEFT JOIN dbo.VENDEDORES v ON v.ID_VENDEDOR=c.ID_VENDEDOR":""} ${where} ORDER BY c.NOMBRE`);
  return { ok: true, clientes: r.recordset.map(c => {
    const telefonos = parsePhones(hasTel ? c.TELEFONOS_JSON : c.TELEFONO);
    if (!telefonos.length && c.TELEFONO) telefonos.push({tipo:'movil', numero: cleanStr(c.TELEFONO,50)});
    const direcciones = parseAddresses(hasDirs ? c.DIRECCIONES_JSON : null, c.DIRECCION || '');
    return {
      idCliente: c.ID_CLIENTE, nombre: c.NOMBRE||'', dni: hasDniL?(c.DNI||''):'', direccion: addressPrimary(direcciones, c.DIRECCION||''), direcciones, zona: c.ZONA||'',
      telefono: phonePrimary(telefonos)||cleanStr(c.TELEFONO,50)||'', telefonos,
      fechaCumpleanos: hasCumple?toDateStr(c.FECHA_CUMPLEANOS):'',
      idVendedor: c.ID_VENDEDOR||'', vendedorNombre: c.VENDEDOR_NOMBRE||'',
      activo: !!c.ACTIVO, saldoPendiente: round2(toNum(c.SALDO_PENDIENTE)), notas: c.NOTAS||''
    };
  }) };
}

export async function adminSaveCliente(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  const hasVend = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ID_VENDEDOR') AS c")).recordset[0]?.c != null;
  const hasTel = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','TELEFONOS_JSON') AS c")).recordset[0]?.c != null;
  const hasDirs = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','DIRECCIONES_JSON') AS c")).recordset[0]?.c != null;
  const hasCumple = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','FECHA_CUMPLEANOS') AS c")).recordset[0]?.c != null;
  const hasZona = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ZONA') AS c")).recordset[0]?.c != null;
  const hasDni = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','DNI') AS c")).recordset[0]?.c != null;
  let idCliente = cleanStr(params.idCliente, 50);
  const nombre = cleanStr(params.nombre, 200);
  const dni = validarDniObligatorio(params.dni);
  if (!idCliente && nombre) {
    const dup = await pool.request().input('nombre', sql.NVarChar(200), nombre)
      .query('SELECT TOP 1 ID_CLIENTE, NOMBRE FROM dbo.CLIENTES WHERE UPPER(LTRIM(RTRIM(NOMBRE))) = UPPER(LTRIM(RTRIM(@nombre)))');
    if (dup.recordset[0]) return { ok: true, idCliente: dup.recordset[0].ID_CLIENTE, duplicado: true, nombreExistente: dup.recordset[0].NOMBRE || nombre };
  }
  if (!idCliente) idCliente = await nextId(pool, 'CLIENTES', 'ID_CLIENTE', 'CLI', 4);
  const direcciones = parseAddresses(params.direcciones ?? params.direccion, params.direccion);
  const direccion = addressPrimary(direcciones, params.direccion);
  const zona = cleanStr(params.zona, 150);
  const telefonos = parsePhones(params.telefonos ?? params.telefono);
  let telefono = phonePrimary(telefonos);
  if (!telefono) {
    const rawTel = params.telefono;
    telefono = (rawTel && typeof rawTel === 'object') ? cleanStr(rawTel.numero ?? rawTel.num ?? rawTel.value ?? '', 50) : cleanStr(rawTel, 50);
  }
  telefono = String(telefono ?? '').slice(0, 50);
  const fechaCumpleanos = toDateStr(params.fechaCumpleanos || params.cumpleanos) || null;
  const notas = cleanStr(params.notas, 500);
  const idVendedor = cleanStr(params.idVendedor, 50) || null;
  const activo = params.activo === false || String(params.activo) === '0' ? 0 : 1;
  if (!nombre) throw new Error('Nombre de cliente es requerido.');

  const exists = await pool.request().input('id', sql.NVarChar(50), idCliente).query('SELECT TOP 1 ID_CLIENTE FROM dbo.CLIENTES WHERE ID_CLIENTE=@id');
  const req = pool.request()
      .input('id', sql.NVarChar(50), idCliente).input('nombre', sql.NVarChar(200), nombre)
      .input('dir', sql.NVarChar(300), direccion).input('zona', sql.NVarChar(150), zona)
      .input('tel', sql.NVarChar(50), String(telefono ?? '').slice(0,50)).input('notas', sql.NVarChar(500), notas)
      .input('activo', sql.Bit, activo);
  if (hasVend) req.input('idVendedor', sql.NVarChar(50), idVendedor);
  if (hasDni) req.input('dni', sql.NVarChar(15), dni);
  if (hasTel) req.input('tels', sql.NVarChar(sql.MAX), JSON.stringify(telefonos));
  if (hasDirs) req.input('dirs', sql.NVarChar(sql.MAX), JSON.stringify(direcciones));
  if (hasCumple) req.input('cumple', sql.Date, fechaCumpleanos);
  if (exists.recordset[0]) {
    await req.query(`UPDATE dbo.CLIENTES SET NOMBRE=@nombre, DIRECCION=@dir${hasZona ? ', ZONA=@zona' : ''}, TELEFONO=@tel${hasDni?', DNI=@dni':''}${hasTel?', TELEFONOS_JSON=@tels':''}${hasDirs?', DIRECCIONES_JSON=@dirs':''}${hasCumple?', FECHA_CUMPLEANOS=@cumple':''}, NOTAS=@notas, ACTIVO=@activo${hasVend?', ID_VENDEDOR=@idVendedor':''}, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_CLIENTE=@id`);
  } else {
    await req.query(`INSERT INTO dbo.CLIENTES (ID_CLIENTE,NOMBRE,DIRECCION${hasZona?',ZONA':''},TELEFONO${hasDni?',DNI':''}${hasTel?',TELEFONOS_JSON':''}${hasDirs?',DIRECCIONES_JSON':''}${hasCumple?',FECHA_CUMPLEANOS':''}${hasVend?',ID_VENDEDOR':''},NOTAS,ACTIVO,FECHA_ALTA,SALDO_PENDIENTE) VALUES (@id,@nombre,@dir${hasZona?',@zona':''},@tel${hasDni?',@dni':''}${hasTel?',@tels':''}${hasDirs?',@dirs':''}${hasCumple?',@cumple':''}${hasVend?',@idVendedor':''},@notas,@activo,CAST(DATEADD(hour,-5,SYSUTCDATETIME()) AS DATE),0)`);
  }
  await logMovSuelto(pool, user, { tipo: 'CLIENTE_GUARDADO', idCliente, clienteNombre: nombre, resultado: exists.recordset[0] ? 'CLIENTE_ACTUALIZADO' : 'CLIENTE_CREADO', observacion: `Cliente ${idCliente} (${nombre}) ${activo ? 'activo' : 'inactivo'}` });
  return { ok: true, idCliente };
}

// ===== ADMIN: CREAR RUTA =====
export async function adminCreateRuta(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();

  const fecha = toDateStr(params.fecha) || todayISO();
  const idUsuario = cleanStr(params.idUsuario, 50);
  const conductor = cleanStr(params.conductor, 150);
  const hoja = cleanStr(params.hoja, 150) || `RUTA ${fecha}`;
  let idRuta = cleanStr(params.idRuta, 100);
  const entregas = Array.isArray(params.entregas) ? params.entregas : [];

  if (!idUsuario && !conductor) throw new Error('Selecciona un repartidor o conductor.');
  if (entregas.length === 0) throw new Error('Agrega al menos una entrega.');
  if (entregas.length > 200) throw new Error('Máximo 200 entregas por ruta.');

  // Resolver usuario
  let usuarioRow = null;
  if (idUsuario) {
    const ur = await pool.request().input('id', sql.NVarChar(50), idUsuario).query('SELECT TOP 1 ID_USUARIO,NOMBRE,CONDUCTOR_HOJA,ACTIVO,ROL FROM dbo.USUARIOS WHERE ID_USUARIO=@id');
    usuarioRow = ur.recordset[0];
  }
  const conductorFinal = conductor || usuarioRow?.CONDUCTOR_HOJA || usuarioRow?.NOMBRE || '';
  const idUsuarioFinal = usuarioRow?.ID_USUARIO || idUsuario || null;
  if (!conductorFinal) throw new Error('No se pudo determinar el conductor.');

  if (!idRuta) {
    idRuta = await nextId(pool, 'INDICE_RUTAS', 'ID_RUTA', 'RUTA', 4);
  }

  const existsRuta = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).query('SELECT TOP 1 ID_RUTA FROM dbo.INDICE_RUTAS WHERE ID_RUTA=@idRuta');
  if (existsRuta.recordset[0]) throw new Error('Ya existe una ruta con ese ID. Cambia el ID o deja que se genere automáticamente.');

  const dupR = await pool.request().input('fecha', sql.Date, fecha).input('idUsuario', sql.NVarChar(50), idUsuarioFinal||'').input('conductor', sql.NVarChar(150), conductorFinal)
    .query(`SELECT COUNT(*) AS c FROM dbo.INDICE_RUTAS WHERE FECHA=@fecha AND UPPER(ESTADO)<>'ANULADA' AND ((@idUsuario<>'' AND ID_USUARIO=@idUsuario) OR (@idUsuario='' AND UPPER(LTRIM(RTRIM(CONDUCTOR)))=UPPER(LTRIM(RTRIM(@conductor)))))`);
  const rutaWarning = (dupR.recordset[0]?.c || 0) > 0 ? 'Este repartidor ya tiene otra ruta en esta fecha. Se creó la ruta adicional correctamente.' : null;

  // Prevalidar/crear clientes y preparar entregas
  const prepared = [];
  const soloKeysRuta = new Set();
  for (let i = 0; i < entregas.length; i++) {
    const e = entregas[i] || {};
    const clienteNombre = cleanStr(e.cliente, 200);
    const direccion = cleanStr(e.direccion, 300);
    let idCliente = cleanStr(e.idCliente, 50);
    const baseB = round2(toNum(e.baseBultos ?? e.totB));
    const baseM = round2(toNum(e.baseMonto ?? e.montoCobrar ?? e.totMont));
    const ag = parseAgregados(e.agregados ?? e.AGREGADOS_JSON);
    const totals = calcAgregadosTotals(baseB, baseM, ag.items);
    const esSoloCobro = e.esSoloCobro === true || String(e.esSoloCobro) === '1' || String(e.esSoloCobro).toLowerCase() === 'true';
    const linksIn = esSoloCobro ? linksCobroIn(e) : [];
    const totB = esSoloCobro ? 0 : totals.totalBultos;
    const monto = esSoloCobro ? 0 : totals.totalMonto;
    const vend = cleanStr(e.vend, 100);
    const obs = cleanStr(e.observacion, 500);
    if (!clienteNombre) throw new Error(`Entrega #${i + 1}: falta cliente.`);
    if (monto < 0 || totB < 0) throw new Error(`Entrega #${i + 1} (${clienteNombre}): bultos/monto no pueden ser negativos.`);
    const dmIn = e.deudaMomento && typeof e.deudaMomento === 'object' ? e.deudaMomento : null;
    const montoMomento = (esSoloCobro && dmIn) ? round2(toNum(dmIn.monto)) : 0;
    if (dmIn && !esSoloCobro) throw new Error(`Entrega #${i + 1} (${clienteNombre}): la deuda del momento solo aplica en cobros de ruta.`);
    if (esSoloCobro && !cleanStr(e.idCliente, 50)) throw new Error(`Entrega #${i + 1} (${clienteNombre}): en un cobro de ruta elige un cliente registrado de la lista.`);
    if (dmIn && esSoloCobro && linksIn.length) throw new Error(`Entrega #${i + 1} (${clienteNombre}): elige deudas/cuotas registradas o marca la deuda del momento, no ambas.`);
    if (dmIn && esSoloCobro && !(montoMomento > 0)) throw new Error(`Entrega #${i + 1} (${clienteNombre}): ingresa el monto de la deuda recordada (mayor que cero).`);

    if (!idCliente) {
      // Buscar cliente existente por nombre exacto (case-insensitive)
      const found = await pool.request().input('nombre', sql.NVarChar(200), clienteNombre)
        .query('SELECT TOP 1 ID_CLIENTE, DIRECCION FROM dbo.CLIENTES WHERE UPPER(LTRIM(RTRIM(NOMBRE))) = UPPER(LTRIM(RTRIM(@nombre)))');
      if (found.recordset[0]) {
        idCliente = found.recordset[0].ID_CLIENTE;
      } else {
        idCliente = await nextId(pool, 'CLIENTES', 'ID_CLIENTE', 'CLI', 4);
        const hasZonaCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ZONA') AS c")).recordset[0]?.c != null;
        const hasDniCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','DNI') AS c")).recordset[0]?.c != null;
        const reqCli = pool.request()
          .input('id', sql.NVarChar(50), idCliente).input('nombre', sql.NVarChar(200), clienteNombre)
          .input('dir', sql.NVarChar(300), direccion).input('zona', sql.NVarChar(150), cleanStr(e.zona,150));
        // Cliente creado desde la ruta sin pedir DNI: queda 00000000 y se actualiza luego en Clientes
        await reqCli.query(hasZonaCli
          ? `INSERT INTO dbo.CLIENTES (ID_CLIENTE,NOMBRE,DIRECCION,ZONA${hasDniCli?',DNI':''},ACTIVO,FECHA_ALTA,SALDO_PENDIENTE) VALUES (@id,@nombre,@dir,@zona${hasDniCli?",'00000000'":''},1,CAST(DATEADD(hour,-5,SYSUTCDATETIME()) AS DATE),0)`
          : `INSERT INTO dbo.CLIENTES (ID_CLIENTE,NOMBRE,DIRECCION${hasDniCli?',DNI':''},ACTIVO,FECHA_ALTA,SALDO_PENDIENTE) VALUES (@id,@nombre,@dir${hasDniCli?",'00000000'":''},1,CAST(DATEADD(hour,-5,SYSUTCDATETIME()) AS DATE),0)`);
      }
    } else {
      const c = await pool.request().input('id', sql.NVarChar(50), idCliente).query('SELECT TOP 1 ID_CLIENTE, NOMBRE, DIRECCION FROM dbo.CLIENTES WHERE ID_CLIENTE=@id');
      if (!c.recordset[0]) {
        const hasZonaCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ZONA') AS c")).recordset[0]?.c != null;
        const hasDniCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','DNI') AS c")).recordset[0]?.c != null;
        const reqCli = pool.request()
          .input('id', sql.NVarChar(50), idCliente).input('nombre', sql.NVarChar(200), clienteNombre)
          .input('dir', sql.NVarChar(300), direccion).input('zona', sql.NVarChar(150), cleanStr(e.zona,150));
        // Cliente creado desde la ruta sin pedir DNI: queda 00000000 y se actualiza luego en Clientes
        await reqCli.query(hasZonaCli
          ? `INSERT INTO dbo.CLIENTES (ID_CLIENTE,NOMBRE,DIRECCION,ZONA${hasDniCli?',DNI':''},ACTIVO,FECHA_ALTA,SALDO_PENDIENTE) VALUES (@id,@nombre,@dir,@zona${hasDniCli?",'00000000'":''},1,CAST(DATEADD(hour,-5,SYSUTCDATETIME()) AS DATE),0)`
          : `INSERT INTO dbo.CLIENTES (ID_CLIENTE,NOMBRE,DIRECCION${hasDniCli?',DNI':''},ACTIVO,FECHA_ALTA,SALDO_PENDIENTE) VALUES (@id,@nombre,@dir${hasDniCli?",'00000000'":''},1,CAST(DATEADD(hour,-5,SYSUTCDATETIME()) AS DATE),0)`);
      } else if (direccion || cleanStr(e.zona,150)) {
        const hasZonaCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ZONA') AS c")).recordset[0]?.c != null;
        const reqUp = pool.request().input('id', sql.NVarChar(50), idCliente).input('dir', sql.NVarChar(300), direccion || null).input('zona', sql.NVarChar(150), cleanStr(e.zona,150) || null);
        await reqUp.query(`UPDATE dbo.CLIENTES SET DIRECCION=COALESCE(NULLIF(@dir,''),DIRECCION)${hasZonaCli ? ", ZONA=COALESCE(NULLIF(@zona,''),ZONA)" : ""}, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_CLIENTE=@id`);
      }
    }

    // Validar cada deuda/cuota seleccionada (existe, es del cliente, sigue vigente) y normalizar su enlace
    const linksValidos = [];
    for (const l of linksIn) {
      if (l.startsWith('PV|')) {
        const partes = l.split('|');
        const info = await resolverCobroPreventa(() => pool.request(), pool, user, { idPreventa: partes[1], idCuota: partes[2] }, idCliente);
        linksValidos.push(info.encoded);
      } else {
        const idD = l.replace(/^DEU\|/, '');
        await validarDeudaCobro(() => pool.request(), idD, idCliente);
        linksValidos.push('DEU|' + idD);
      }
    }
    const linksUnicos = [...new Set(linksValidos)];
    const idDeudaCobro = linksUnicos[0] ? (linksUnicos[0].startsWith('DEU|') ? linksUnicos[0].slice(4) : linksUnicos[0]) : null;
    if (esSoloCobro && !dmIn) {
      for (const lk of linksUnicos) {
        const soloKey = `${idCliente}|${lk}`;
        if (soloKeysRuta.has(soloKey)) throw new Error(`Entrega #${i + 1} (${clienteNombre}): ya agregaste un cobro para esta misma deuda/cuota de este cliente en esta ruta.`);
        soloKeysRuta.add(soloKey);
      }
    }

    prepared.push({
      idEntrega: cleanStr(e.idEntrega, 100) || `${idRuta}_E${String(i + 1).padStart(3,'0')}`,
      rowNum: i + 1,
      direccion,
      zona: cleanStr(e.zona, 150),
      clienteNombre, idCliente, totB, monto, vend, obs: linksUnicos.length > 1 ? `${obs ? obs + ' · ' : ''}Cobro de ${linksUnicos.length} deudas/cuotas` : obs,
      esSoloCobro, idDeudaCobro, idsCobroJson: linksUnicos.length ? JSON.stringify(linksUnicos) : null,
      deudaMomentoMonto: montoMomento, deudaMomentoConcepto: cleanStr(dmIn?.concepto, 300),
      agregadosJson: esSoloCobro ? null : ((ag.items.length || ag.base) ? JSON.stringify({ base: { bultos: totals.baseBultos, monto: totals.baseMonto }, items: totals.items }) : null)
    });
  }

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const rq = new sql.Request(tx);
    await rq
      .input('idRuta', sql.NVarChar(100), idRuta)
      .input('fecha', sql.Date, fecha)
      .input('conductor', sql.NVarChar(150), conductorFinal)
      .input('idUsuario', sql.NVarChar(50), idUsuarioFinal)
      .input('hoja', sql.NVarChar(150), hoja)
      .input('total', sql.Int, prepared.length)
      .query(`INSERT INTO dbo.INDICE_RUTAS (ID_RUTA,FECHA,CONDUCTOR,ID_USUARIO,HOJA,ESTADO,TOTAL_ENTREGAS) VALUES (@idRuta,@fecha,@conductor,@idUsuario,@hoja,'ABIERTA',@total)`);
    // Si la ruta incluye cobros, el repartidor queda habilitado para cobrarlos en esta ruta (temporal, hasta finalizarla)
    const nCobrosRuta = prepared.filter(x => x.esSoloCobro).length;
    if (nCobrosRuta > 0) {
      const hasCobrosTmp = (await new sql.Request(tx).query("SELECT COL_LENGTH('dbo.INDICE_RUTAS','COBROS_TEMPORALES_ACTIVOS') AS c")).recordset[0]?.c != null;
      if (hasCobrosTmp) {
        await new sql.Request(tx).input('idRuta', sql.NVarChar(100), idRuta).query('UPDATE dbo.INDICE_RUTAS SET COBROS_TEMPORALES_ACTIVOS=1 WHERE ID_RUTA=@idRuta');
        await registrarMovimientoTx(tx, { tipo: 'COBROS_TEMPORALES', idCliente: null, clienteNombre: '', idRuta, idEntrega: '', idDeuda: '', montoAplicado: 0, efectivo: 0, yape: 0, transferencia: 0, resultado: 'COBROS_ACTIVADOS', vencimientoNuevo: '', usuario: user.nombre || user.id, observacion: `Cobros habilitados temporalmente en la ruta ${idRuta} (${nCobrosRuta} cobro(s) incluidos al crearla). Se apagan al finalizarla.` });
      }
    }

    const hasZonaEnt = (await new sql.Request(tx).query("SELECT COL_LENGTH('dbo.ENTREGAS','ZONA') AS c")).recordset[0]?.c != null;
    const hasSoloEnt = (await new sql.Request(tx).query("SELECT COL_LENGTH('dbo.ENTREGAS','ES_SOLO_COBRO') AS c")).recordset[0]?.c != null;
    const hasIdsCobro = (await new sql.Request(tx).query("SELECT COL_LENGTH('dbo.ENTREGAS','IDS_COBRO') AS c")).recordset[0]?.c != null;
    const colsSolo = (hasSoloEnt ? ',ES_SOLO_COBRO,ID_DEUDA_COBRO' : '') + (hasIdsCobro ? ',IDS_COBRO' : '');
    const valsSolo = (hasSoloEnt ? ',@esSolo,@idDeudaCobro' : '') + (hasIdsCobro ? ',@idsCobro' : '');
    const clientesSaldoRuta = new Set();
    for (const e of prepared) {
      if (e.esSoloCobro && e.deudaMomentoMonto > 0) {
        const vencD = new Date(fecha + 'T12:00:00Z'); vencD.setUTCDate(vencD.getUTCDate() + 7);
        const vencISO = vencD.toISOString().slice(0, 10);
        const obsDeudaD = 'Deuda del momento registrada al crear el cobro en la ruta' + (e.deudaMomentoConcepto ? ': ' + e.deudaMomentoConcepto : '');
        const vendDeudaD = await resolverVendedorParaDeuda(() => new sql.Request(tx), e.vend, e.idCliente);
        e.idDeudaCobro = await crearDeudaTx(tx, { idCliente: e.idCliente, clienteNombre: e.clienteNombre, monto: e.deudaMomentoMonto, vencimiento: vencISO, fechaOrigen: fecha, idRutaOrigen: idRuta, idEntregaOrigen: e.idEntrega, observacion: obsDeudaD, creadoPor: user.nombre || user.id, idVendedor: vendDeudaD.idVendedor, vendedor: vendDeudaD.vendedor });
        await registrarMovimientoTx(tx, { tipo: 'DEUDA_MANUAL', idCliente: e.idCliente, clienteNombre: e.clienteNombre, idRuta, idEntrega: e.idEntrega, idDeuda: e.idDeudaCobro, montoAplicado: e.deudaMomentoMonto, efectivo: 0, yape: 0, transferencia: 0, resultado: 'DEUDA_REGISTRADA', vencimientoNuevo: vencISO, usuario: user.nombre || user.id, observacion: obsDeudaD });
        e.obs = (e.obs ? e.obs + ' · ' : '') + `Deuda del momento ${e.idDeudaCobro} S/ ${round2(e.deudaMomentoMonto).toFixed(2)}`;
        clientesSaldoRuta.add(e.idCliente);
      }
      const er = new sql.Request(tx);
      er
        .input('idEntrega', sql.NVarChar(100), e.idEntrega)
        .input('idRuta', sql.NVarChar(100), idRuta)
        .input('rowNum', sql.Int, e.rowNum)
        .input('direccion', sql.NVarChar(300), e.direccion)
        .input('zona', sql.NVarChar(150), e.zona || '')
        .input('cliente', sql.NVarChar(200), e.clienteNombre)
        .input('idCliente', sql.NVarChar(50), e.idCliente)
        .input('totB', sql.Decimal(12,2), e.totB)
        .input('totMont', sql.Decimal(12,2), e.monto)
        .input('montoCobrar', sql.Decimal(12,2), e.monto)
        .input('vend', sql.NVarChar(100), e.vend)
        .input('obs', sql.NVarChar(sql.MAX), e.obs)
        .input('estado', sql.NVarChar(30), e.esSoloCobro ? 'SOLO_COBRO' : 'PENDIENTE')
        .input('agregados', sql.NVarChar(sql.MAX), e.agregadosJson);
      if (hasSoloEnt) er.input('esSolo', sql.Bit, e.esSoloCobro ? 1 : 0).input('idDeudaCobro', sql.NVarChar(100), e.idDeudaCobro || null);
      if (hasIdsCobro) er.input('idsCobro', sql.NVarChar(sql.MAX), e.idsCobroJson || null);
      await er.query(hasZonaEnt
        ? `INSERT INTO dbo.ENTREGAS (ID_ENTREGA,ID_RUTA,ROW_NUM,DIRECCION,ZONA,CLIENTE,ID_CLIENTE,TOT_B,TOT_MONT,MONTO_COBRAR,VEND,OBSERVACION,AGREGADOS_JSON,ESTADO_ENTREGA${colsSolo})
           VALUES (@idEntrega,@idRuta,@rowNum,@direccion,@zona,@cliente,@idCliente,@totB,@totMont,@montoCobrar,@vend,@obs,@agregados,@estado${valsSolo})`
        : `INSERT INTO dbo.ENTREGAS (ID_ENTREGA,ID_RUTA,ROW_NUM,DIRECCION,CLIENTE,ID_CLIENTE,TOT_B,TOT_MONT,MONTO_COBRAR,VEND,OBSERVACION,AGREGADOS_JSON,ESTADO_ENTREGA${colsSolo})
           VALUES (@idEntrega,@idRuta,@rowNum,@direccion,@cliente,@idCliente,@totB,@totMont,@montoCobrar,@vend,@obs,@agregados,@estado${valsSolo})`);
    }

    for (const idCliSaldo of clientesSaldoRuta) await actualizarSaldoClienteTx(tx, idCliSaldo);

    const avItems = Array.isArray(params.autoventa) ? params.autoventa : [];
    if (avItems.length > 50) throw new Error('Máximo 50 productos de autoventa por ruta.');
    for (const it of avItems) {
      const producto = cleanStr(it?.producto, 200);
      const cantidad = round2(toNum(it?.cantidad));
      const precio = round2(toNum(it?.precioUnitario ?? it?.precio));
      if (!producto && !(cantidad > 0) && !(precio > 0)) continue;
      if (!producto) throw new Error('Autoventa: falta el nombre del producto.');
      if (!(cantidad > 0)) throw new Error(`Autoventa "${producto}": la cantidad debe ser mayor que cero.`);
      if (precio < 0) throw new Error(`Autoventa "${producto}": el precio no puede ser negativo.`);
      const rqAv = new sql.Request(tx);
      rqAv.input('idCarga', sql.NVarChar(100), makeId('CAV'))
        .input('idRuta', sql.NVarChar(100), idRuta)
        .input('producto', sql.NVarChar(200), producto)
        .input('cantidad', sql.Decimal(12, 2), cantidad)
        .input('precio', sql.Decimal(12, 2), precio);
      await rqAv.query('INSERT INTO dbo.CARGA_AUTOVENTA (ID_CARGA,ID_RUTA,PRODUCTO,CANTIDAD,PRECIO_UNITARIO,CANTIDAD_VENDIDA) VALUES (@idCarga,@idRuta,@producto,@cantidad,@precio,0)');
    }

    await registrarMovimientoTx(tx, { tipo: 'RUTA_CREADA', idCliente: null, clienteNombre: '', idRuta, idEntrega: '', idDeuda: '', montoAplicado: round2(prepared.reduce((a, e) => a + toNum(e.monto), 0)), efectivo: 0, yape: 0, transferencia: 0, resultado: 'RUTA_CREADA', vencimientoNuevo: '', usuario: user.nombre || user.id, observacion: `Ruta creada para ${conductorFinal}: ${prepared.filter(x => !x.esSoloCobro).length} pedido(s)${prepared.some(x => x.esSoloCobro) ? ` · ${prepared.filter(x => x.esSoloCobro).length} cobro(s)` : ""}` + (avItems.filter(x => cleanStr(x?.producto, 200)).length ? ` · Autoventa: ${avItems.filter(x => cleanStr(x?.producto, 200)).length} producto(s)` : '') });

    await tx.commit();
    return { ok: true, idRuta, totalEntregas: prepared.length, warning: rutaWarning };
  } catch (err) {
    try { await tx.rollback(); } catch {}
    throw err;
  }
}

// ===== ADMIN: EDITAR RUTA YA CREADA (fecha / repartidor / hoja) =====
// Solo cambia la cabecera en INDICE_RUTAS: los pedidos, pagos y deudas vinculadas a la ruta no se alteran.
export async function adminUpdateRuta(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  const idRuta = cleanStr(params.idRuta, 100);
  if (!idRuta) throw new Error('Falta el identificador de la ruta.');
  const rr = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).query('SELECT TOP 1 * FROM dbo.INDICE_RUTAS WHERE ID_RUTA=@idRuta');
  const cur = rr.recordset[0];
  if (!cur) throw new Error('Ruta no encontrada.');

  const fechaNueva = toDateStr(params.fecha) || toDateStr(cur.FECHA) || todayISO();
  const idUsuarioIn = cleanStr(params.idUsuario, 50);
  let conductorFinal = cleanStr(params.conductor, 150);
  let idUsuarioFinal = idUsuarioIn || null;
  if (idUsuarioIn) {
    const ur = await pool.request().input('id', sql.NVarChar(50), idUsuarioIn).query('SELECT TOP 1 ID_USUARIO,NOMBRE,CONDUCTOR_HOJA FROM dbo.USUARIOS WHERE ID_USUARIO=@id');
    const urow = ur.recordset[0];
    if (!urow) throw new Error('El repartidor seleccionado no existe.');
    idUsuarioFinal = urow.ID_USUARIO;
    if (!conductorFinal) conductorFinal = cleanStr(urow.CONDUCTOR_HOJA || urow.NOMBRE, 150);
  }
  if (!conductorFinal) conductorFinal = cleanStr(cur.CONDUCTOR, 150);
  // Salvaguarda: si no viene usuario y el conductor es el actual, se conserva el repartidor asignado (nunca desasignar por accidente)
  if (!idUsuarioFinal && conductorFinal && conductorFinal === cleanStr(cur.CONDUCTOR, 150)) idUsuarioFinal = cur.ID_USUARIO || null;
  const hojaNueva = (params.hoja !== undefined && params.hoja !== null) ? (cleanStr(params.hoja, 150) || `RUTA ${fechaNueva}`) : cleanStr(cur.HOJA, 150);

  const dupR = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).input('fecha', sql.Date, fechaNueva).input('idUsuario', sql.NVarChar(50), idUsuarioFinal || '').input('conductor', sql.NVarChar(150), conductorFinal)
    .query(`SELECT COUNT(*) AS c FROM dbo.INDICE_RUTAS WHERE ID_RUTA<>@idRuta AND FECHA=@fecha AND UPPER(ESTADO)<>'ANULADA' AND ((@idUsuario<>'' AND ID_USUARIO=@idUsuario) OR (@idUsuario='' AND UPPER(LTRIM(RTRIM(CONDUCTOR)))=UPPER(LTRIM(RTRIM(@conductor)))))`);
  const warning = (dupR.recordset[0]?.c || 0) > 0 ? 'Este repartidor ya tiene otra ruta en esta fecha. Igual se guardaron los cambios.' : null;

  await pool.request()
    .input('idRuta', sql.NVarChar(100), idRuta)
    .input('fecha', sql.Date, fechaNueva)
    .input('conductor', sql.NVarChar(150), conductorFinal)
    .input('idUsuario', sql.NVarChar(50), idUsuarioFinal)
    .input('hoja', sql.NVarChar(150), hojaNueva)
    .query(`UPDATE dbo.INDICE_RUTAS SET FECHA=@fecha, ID_USUARIO=@idUsuario, CONDUCTOR=@conductor, HOJA=@hoja, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_RUTA=@idRuta`);
  await logMovSuelto(pool, user, { tipo: 'RUTA_EDITADA', idRuta, resultado: 'RUTA_EDITADA', observacion: `Ruta ${idRuta} editada: fecha ${toDateStr(cur.FECHA)} → ${fechaNueva} · repartidor ${cur.CONDUCTOR || '-'} → ${conductorFinal} · hoja ${cleanStr(cur.HOJA, 150) || '-'} → ${hojaNueva}` });
  return { ok: true, idRuta, fecha: fechaNueva, idUsuario: idUsuarioFinal, conductor: conductorFinal, hoja: hojaNueva, warning };
}


export async function adminAddEntrega(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  const idRuta = cleanStr(params.idRuta, 100);
  if (!idRuta) throw new Error('Falta el identificador de la ruta.');
  const rr = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).query('SELECT TOP 1 * FROM dbo.INDICE_RUTAS WHERE ID_RUTA=@idRuta');
  const route = rr.recordset[0];
  if (!route) throw new Error('Ruta no encontrada.');

  const e = params.entrega || params;
  const clienteNombre = cleanStr(e.cliente || e.clienteNombre, 200);
  const direccion = cleanStr(e.direccion, 300);
  const zona = cleanStr(e.zona, 150);
  let idCliente = cleanStr(e.idCliente, 50);
  const baseB = round2(toNum(e.baseBultos ?? e.totB));
  const baseM = round2(toNum(e.baseMonto ?? e.montoCobrar ?? e.totMont));
  const ag = parseAgregados(e.agregados ?? e.AGREGADOS_JSON);
  const totals = calcAgregadosTotals(baseB, baseM, ag.items);
  const esSoloCobro = e.esSoloCobro === true || String(e.esSoloCobro) === '1' || String(e.esSoloCobro).toLowerCase() === 'true';
  const linksIn = esSoloCobro ? linksCobroIn(e) : [];
  const totB = esSoloCobro ? 0 : totals.totalBultos;
  const monto = esSoloCobro ? 0 : totals.totalMonto;
  const vend = cleanStr(e.vend, 100);
  const obs = cleanStr(e.observacion, 500);
  if (!clienteNombre) throw new Error('Falta cliente.');
  if (monto < 0 || totB < 0) throw new Error('Bultos/monto no pueden ser negativos.');

  if (!idCliente) {
    const found = await pool.request().input('nombre', sql.NVarChar(200), clienteNombre)
      .query('SELECT TOP 1 ID_CLIENTE FROM dbo.CLIENTES WHERE UPPER(LTRIM(RTRIM(NOMBRE))) = UPPER(LTRIM(RTRIM(@nombre)))');
    if (found.recordset[0]) idCliente = String(found.recordset[0].ID_CLIENTE);
  }
  const hasZonaCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ZONA') AS c")).recordset[0]?.c != null;
  const hasDniCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','DNI') AS c")).recordset[0]?.c != null;
  if (!idCliente) {
    idCliente = await nextId(pool, 'CLIENTES', 'ID_CLIENTE', 'CLI', 4);
    const reqCli = pool.request().input('id', sql.NVarChar(50), idCliente).input('nombre', sql.NVarChar(200), clienteNombre)
        .input('dir', sql.NVarChar(300), direccion).input('zona', sql.NVarChar(150), zona);
    // Cliente creado desde el pedido sin pedir DNI: queda 00000000 y se actualiza luego en Clientes
    await reqCli.query(hasZonaCli
      ? `INSERT INTO dbo.CLIENTES (ID_CLIENTE,NOMBRE,DIRECCION,ZONA${hasDniCli?',DNI':''},ACTIVO,FECHA_ALTA,SALDO_PENDIENTE) VALUES (@id,@nombre,@dir,@zona${hasDniCli?",'00000000'":''},1,CAST(DATEADD(hour,-5,SYSUTCDATETIME()) AS DATE),0)`
      : `INSERT INTO dbo.CLIENTES (ID_CLIENTE,NOMBRE,DIRECCION${hasDniCli?',DNI':''},ACTIVO,FECHA_ALTA,SALDO_PENDIENTE) VALUES (@id,@nombre,@dir${hasDniCli?",'00000000'":''},1,CAST(DATEADD(hour,-5,SYSUTCDATETIME()) AS DATE),0)`);
  } else {
    const c = await pool.request().input('id', sql.NVarChar(50), idCliente).query('SELECT TOP 1 ID_CLIENTE FROM dbo.CLIENTES WHERE ID_CLIENTE=@id');
    if (!c.recordset[0]) {
      const reqCli = pool.request().input('id', sql.NVarChar(50), idCliente).input('nombre', sql.NVarChar(200), clienteNombre)
        .input('dir', sql.NVarChar(300), direccion).input('zona', sql.NVarChar(150), zona);
      await reqCli.query(hasZonaCli
        ? `INSERT INTO dbo.CLIENTES (ID_CLIENTE,NOMBRE,DIRECCION,ZONA${hasDniCli?',DNI':''},ACTIVO,FECHA_ALTA,SALDO_PENDIENTE) VALUES (@id,@nombre,@dir,@zona${hasDniCli?",'00000000'":''},1,CAST(DATEADD(hour,-5,SYSUTCDATETIME()) AS DATE),0)`
        : `INSERT INTO dbo.CLIENTES (ID_CLIENTE,NOMBRE,DIRECCION${hasDniCli?',DNI':''},ACTIVO,FECHA_ALTA,SALDO_PENDIENTE) VALUES (@id,@nombre,@dir${hasDniCli?",'00000000'":''},1,CAST(DATEADD(hour,-5,SYSUTCDATETIME()) AS DATE),0)`);
    } else if (direccion || zona) {
      const reqUp = pool.request().input('id', sql.NVarChar(50), idCliente).input('dir', sql.NVarChar(300), direccion || null).input('zona', sql.NVarChar(150), zona || null);
      await reqUp.query(`UPDATE dbo.CLIENTES SET DIRECCION=COALESCE(NULLIF(@dir,''),DIRECCION)${hasZonaCli ? ", ZONA=COALESCE(NULLIF(@zona,''),ZONA)" : ""}, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_CLIENTE=@id`);
    }
  }

  if (esSoloCobro && !cleanStr(e.idCliente, 50)) throw new Error('En un cobro de ruta elige un cliente registrado de la lista.');
  const linksValidosAdd = [];
  for (const l of linksIn) {
    if (l.startsWith('PV|')) {
      const partes = l.split('|');
      const info = await resolverCobroPreventa(() => pool.request(), pool, user, { idPreventa: partes[1], idCuota: partes[2] }, idCliente);
      linksValidosAdd.push(info.encoded);
    } else {
      const idD = l.replace(/^DEU\|/, '');
      await validarDeudaCobro(() => pool.request(), idD, idCliente);
      linksValidosAdd.push('DEU|' + idD);
    }
  }
  const linksUnicosAdd = [...new Set(linksValidosAdd)];
  const idDeudaCobro = linksUnicosAdd[0] ? (linksUnicosAdd[0].startsWith('DEU|') ? linksUnicosAdd[0].slice(4) : linksUnicosAdd[0]) : null;
  if (esSoloCobro && linksUnicosAdd.length) {
    const hasSoloDup = (await pool.request().query("SELECT COL_LENGTH('dbo.ENTREGAS','ES_SOLO_COBRO') AS c")).recordset[0]?.c != null;
    const hasIdsDup = (await pool.request().query("SELECT COL_LENGTH('dbo.ENTREGAS','IDS_COBRO') AS c")).recordset[0]?.c != null;
    if (hasSoloDup) {
      for (const lk of linksUnicosAdd) {
        const dupC = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).input('idCliente', sql.NVarChar(50), idCliente).input('lk', sql.NVarChar(150), lk)
          .query(`SELECT TOP 1 ID_ENTREGA FROM dbo.ENTREGAS WHERE ID_RUTA=@idRuta AND ISNULL(ES_SOLO_COBRO,0)=1 AND ID_CLIENTE=@idCliente AND (ISNULL(ID_DEUDA_COBRO,'')=@lk${hasIdsDup ? " OR EXISTS (SELECT 1 FROM OPENJSON(ISNULL(IDS_COBRO,'[]')) j WHERE j.value=@lk)" : ""})`);
        if (dupC.recordset[0]) throw new Error('Esta ruta ya tiene un cobro para cobrar esa misma deuda/cuota de este cliente.');
      }
    }
  }

  const mr = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).query('SELECT ISNULL(MAX(ROW_NUM),0) AS mx, COUNT(*) AS c FROM dbo.ENTREGAS WHERE ID_RUTA=@idRuta');
  const rowNum = Number(mr.recordset[0]?.mx || 0) + 1;
  const totalCount = Number(mr.recordset[0]?.c || 0) + 1;
  let idEntrega = cleanStr(e.idEntrega, 100) || `${idRuta}_E${String(rowNum).padStart(3,'0')}`;
  const ex = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).input('idEntrega', sql.NVarChar(100), idEntrega)
    .query('SELECT TOP 1 ID_ENTREGA FROM dbo.ENTREGAS WHERE ID_RUTA=@idRuta AND ID_ENTREGA=@idEntrega');
  if (ex.recordset[0]) idEntrega = `${idRuta}_E${Date.now().toString().slice(-6)}`;

  const agregadosJson = esSoloCobro ? null : ((ag.items.length || baseB || baseM) ? JSON.stringify({ base: { bultos: totals.baseBultos, monto: totals.baseMonto }, items: totals.items }) : null);
  // Deuda del momento (no registrada): se crea enlazada a este pedido solo cobro para cobrarla en la visita
  const dmIn = e.deudaMomento && typeof e.deudaMomento === 'object' ? e.deudaMomento : null;
  const montoMomento = dmIn ? round2(toNum(dmIn.monto)) : 0;
  let idDeudaMomento = null;
  let obsFinal = obs;
  if (linksUnicosAdd.length > 1) obsFinal = (obsFinal ? obsFinal + ' · ' : '') + `Cobro de ${linksUnicosAdd.length} deudas/cuotas`;
  if (dmIn && (montoMomento > 0 || dmIn.monto !== undefined)) {
    if (!esSoloCobro) throw new Error('La deuda del momento solo aplica en pedidos solo cobro.');
    if (linksUnicosAdd.length) throw new Error('Elige deudas/cuotas registradas o marca la deuda del momento, no ambas.');
    if (!(montoMomento > 0)) throw new Error('Ingresa el monto de la deuda recordada (mayor que cero).');
    if (!idCliente) throw new Error('Selecciona primero el cliente para registrar la deuda del momento.');
    if (!idDeudaCobro) {
      const baseFecha = toDateStr(route.FECHA) || todayISO();
      const vencD = new Date(baseFecha + 'T12:00:00Z'); vencD.setUTCDate(vencD.getUTCDate() + 7);
      const vencISO = vencD.toISOString().slice(0, 10);
      const concepto = cleanStr(dmIn.concepto, 300);
      const obsDeuda = 'Deuda del momento registrada al crear el pedido solo cobro' + (concepto ? ': ' + concepto : '');
      const txDm = new sql.Transaction(pool);
      await txDm.begin();
      try {
        const vendDeuda = await resolverVendedorParaDeuda(() => new sql.Request(txDm), vend, idCliente);
        idDeudaMomento = await crearDeudaTx(txDm, { idCliente, clienteNombre, monto: montoMomento, vencimiento: vencISO, fechaOrigen: baseFecha, idRutaOrigen: idRuta, idEntregaOrigen: idEntrega, observacion: obsDeuda, creadoPor: user.nombre || user.id, idVendedor: vendDeuda.idVendedor, vendedor: vendDeuda.vendedor });
        await registrarMovimientoTx(txDm, { tipo: 'DEUDA_MANUAL', idCliente, clienteNombre, idRuta, idEntrega, idDeuda: idDeudaMomento, montoAplicado: montoMomento, efectivo: 0, yape: 0, transferencia: 0, resultado: 'DEUDA_REGISTRADA', vencimientoNuevo: vencISO, usuario: user.nombre || user.id, observacion: obsDeuda });
        await actualizarSaldoClienteTx(txDm, idCliente);
        await txDm.commit();
      } catch (err) { try { await txDm.rollback(); } catch (_) {} throw err; }
      obsFinal = (obs ? obs + ' · ' : '') + `Deuda del momento ${idDeudaMomento} S/ ${montoMomento.toFixed(2)}`;
    }
  }
  const idDeudaCobroFinal = idDeudaCobro || idDeudaMomento;
  const idsCobroJsonAdd = linksUnicosAdd.length ? JSON.stringify(linksUnicosAdd) : null;
  const hasZonaEnt = (await pool.request().query("SELECT COL_LENGTH('dbo.ENTREGAS','ZONA') AS c")).recordset[0]?.c != null;
  const hasSoloEnt = (await pool.request().query("SELECT COL_LENGTH('dbo.ENTREGAS','ES_SOLO_COBRO') AS c")).recordset[0]?.c != null;
  const hasIdsCobroAdd = (await pool.request().query("SELECT COL_LENGTH('dbo.ENTREGAS','IDS_COBRO') AS c")).recordset[0]?.c != null;
  const rq = pool.request()
    .input('idEntrega', sql.NVarChar(100), idEntrega)
    .input('idRuta', sql.NVarChar(100), idRuta)
    .input('rowNum', sql.Int, rowNum)
    .input('direccion', sql.NVarChar(300), direccion)
    .input('zona', sql.NVarChar(150), zona)
    .input('cliente', sql.NVarChar(200), clienteNombre)
    .input('idCliente', sql.NVarChar(50), idCliente)
    .input('totB', sql.Decimal(12,2), totB)
    .input('totMont', sql.Decimal(12,2), monto)
    .input('montoCobrar', sql.Decimal(12,2), monto)
    .input('vend', sql.NVarChar(100), vend)
    .input('obs', sql.NVarChar(sql.MAX), obsFinal)
    .input('estado', sql.NVarChar(30), esSoloCobro ? 'SOLO_COBRO' : 'PENDIENTE')
    .input('agregados', sql.NVarChar(sql.MAX), agregadosJson);
  if (hasSoloEnt) rq.input('esSolo', sql.Bit, esSoloCobro ? 1 : 0).input('idDeudaCobro', sql.NVarChar(100), idDeudaCobroFinal);
  if (hasIdsCobroAdd) rq.input('idsCobro', sql.NVarChar(sql.MAX), idsCobroJsonAdd);
  const colsSoloAdd = (hasSoloEnt ? ',ES_SOLO_COBRO,ID_DEUDA_COBRO' : '') + (hasIdsCobroAdd ? ',IDS_COBRO' : '');
  const valsSoloAdd = (hasSoloEnt ? ',@esSolo,@idDeudaCobro' : '') + (hasIdsCobroAdd ? ',@idsCobro' : '');
  await rq.query(hasZonaEnt
    ? `INSERT INTO dbo.ENTREGAS (ID_ENTREGA,ID_RUTA,ROW_NUM,DIRECCION,ZONA,CLIENTE,ID_CLIENTE,TOT_B,TOT_MONT,MONTO_COBRAR,VEND,OBSERVACION,AGREGADOS_JSON,ESTADO_ENTREGA${colsSoloAdd})
       VALUES (@idEntrega,@idRuta,@rowNum,@direccion,@zona,@cliente,@idCliente,@totB,@totMont,@montoCobrar,@vend,@obs,@agregados,@estado${valsSoloAdd})`
    : `INSERT INTO dbo.ENTREGAS (ID_ENTREGA,ID_RUTA,ROW_NUM,DIRECCION,CLIENTE,ID_CLIENTE,TOT_B,TOT_MONT,MONTO_COBRAR,VEND,OBSERVACION,AGREGADOS_JSON,ESTADO_ENTREGA${colsSoloAdd})
       VALUES (@idEntrega,@idRuta,@rowNum,@direccion,@cliente,@idCliente,@totB,@totMont,@montoCobrar,@vend,@obs,@agregados,@estado${valsSoloAdd})`);
  await pool.request().input('idRuta', sql.NVarChar(100), idRuta)
    .query('UPDATE dbo.INDICE_RUTAS SET TOTAL_ENTREGAS=(SELECT COUNT(*) FROM dbo.ENTREGAS WHERE ID_RUTA=@idRuta), ACTUALIZADO_EN=SYSDATETIME() WHERE ID_RUTA=@idRuta');
  // Al agregar un cobro, el repartidor queda habilitado para cobrarlo en esta ruta (temporal, hasta finalizarla)
  if (esSoloCobro) {
    const hasCobrosTmpAdd = (await new sql.Request(pool).query("SELECT COL_LENGTH('dbo.INDICE_RUTAS','COBROS_TEMPORALES_ACTIVOS') AS c")).recordset[0]?.c != null;
    if (hasCobrosTmpAdd) {
      await pool.request().input('idRuta', sql.NVarChar(100), idRuta).query('UPDATE dbo.INDICE_RUTAS SET COBROS_TEMPORALES_ACTIVOS=1 WHERE ID_RUTA=@idRuta');
      await logMovSuelto(pool, user, { tipo: 'COBROS_TEMPORALES', idCliente: idCliente || null, clienteNombre: clienteNombre || '', idRuta, idEntrega, resultado: 'COBROS_ACTIVADOS', observacion: `Cobros habilitados temporalmente en la ruta ${idRuta} al agregarle un cobro. Se apagan al finalizarla.` });
    }
  }
  await logMovSuelto(pool, user, { tipo: 'PEDIDO_AGREGADO', idCliente: idCliente || null, clienteNombre: clienteNombre || '', idRuta, idEntrega, montoAplicado: round2(toNum(monto)), resultado: 'PEDIDO_AGREGADO', observacion: esSoloCobro ? `Cobro agregado a ruta ${idRuta}: ${clienteNombre || ''}${idDeudaCobroFinal ? ' · ' + idDeudaCobroFinal : ' · solo cobro'}` : `Pedido agregado a ruta ${idRuta}: ${clienteNombre || ''} · ${round2(toNum(totB))} bultos · S/ ${round2(toNum(monto)).toFixed(2)}` });
  return { ok: true, idRuta, idEntrega, idDeudaCobro: idDeudaCobroFinal, deudaMomento: idDeudaMomento ? montoMomento : 0 };
}

export async function adminDeleteEntrega(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const idRuta = cleanStr(params.idRuta, 100);
  const idEntrega = cleanStr(params.idEntrega, 100);
  if (!idRuta || !idEntrega) throw new Error('Faltan idRuta/idEntrega.');
  const pool = await getPool();
  const er = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).input('idEntrega', sql.NVarChar(100), idEntrega)
    .query('SELECT TOP 1 ID_ENTREGA, ID_CLIENTE, CLIENTE, MONTO_COBRAR, TOT_B, TOTAL_PAGADO_HOY, COBRO_DEUDA_ANTERIOR, DEUDA_GENERADA_HOY, ESTADO_ENTREGA FROM dbo.ENTREGAS WHERE ID_RUTA=@idRuta AND ID_ENTREGA=@idEntrega');
  const ent = er.recordset[0];
  if (!ent) throw new Error('Pedido no encontrado.');
  const paid = round2(toNum(ent.TOTAL_PAGADO_HOY) + toNum(ent.COBRO_DEUDA_ANTERIOR));
  const hasDebt = round2(toNum(ent.DEUDA_GENERADA_HOY)) > 0.009;
  const estado = String(ent.ESTADO_ENTREGA||'').toUpperCase();
  if (paid > 0.009 || hasDebt || ['PAGADO','PARCIAL','CREDITO','ENTREGADO'].includes(estado)) {
    throw new Error('No se puede eliminar: el pedido ya tiene pagos/deuda o fue procesado. Edítalo en su lugar.');
  }
  // Borrado atomico y limpio: movimientos del pedido fuera, pedido fuera, orden renumerado sin saltos y total de ruta correcto
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const rq = new sql.Request(tx);
    rq.input('idRuta', sql.NVarChar(100), idRuta).input('idEntrega', sql.NVarChar(100), idEntrega);
    // Los movimientos NO se borran nunca (historial inalterable): se registra la eliminacion del pedido como movimiento mas
    await registrarMovimientoTx(tx, { tipo: 'PEDIDO_ELIMINADO', idCliente: String(ent.ID_CLIENTE || '') || null, clienteNombre: ent.CLIENTE || '', idRuta, idEntrega, idDeuda: '', montoAplicado: 0, efectivo: 0, yape: 0, transferencia: 0, resultado: 'PEDIDO_ELIMINADO', vencimientoNuevo: '', usuario: user.nombre || user.id, observacion: `Pedido eliminado: ${ent.CLIENTE || ''} · ${round2(toNum(ent.TOT_B))} bultos · S/ ${round2(toNum(ent.MONTO_COBRAR)).toFixed(2)}` });
    await rq.query('DELETE FROM dbo.ENTREGAS WHERE ID_RUTA=@idRuta AND ID_ENTREGA=@idEntrega');
    await rq.query(`WITH t AS (SELECT ID_ENTREGA, ROW_NUMBER() OVER (ORDER BY ISNULL(ROW_NUM,999999), ID_ENTREGA) AS rn FROM dbo.ENTREGAS WHERE ID_RUTA=@idRuta)
            UPDATE e SET ROW_NUM=t.rn FROM dbo.ENTREGAS e JOIN t ON t.ID_ENTREGA=e.ID_ENTREGA WHERE e.ID_RUTA=@idRuta`);
    await rq.query('UPDATE dbo.INDICE_RUTAS SET TOTAL_ENTREGAS=(SELECT COUNT(*) FROM dbo.ENTREGAS WHERE ID_RUTA=@idRuta), ACTUALIZADO_EN=SYSDATETIME() WHERE ID_RUTA=@idRuta');
    await tx.commit();
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
  return { ok: true, idRuta, idEntrega };
}

export async function adminReopenRuta(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const idRuta = cleanStr(params.idRuta, 100);
  if (!idRuta) throw new Error('Falta el identificador de la ruta.');
  const pool = await getPool();
  const rr = await pool.request().input('idRuta', sql.NVarChar(100), idRuta)
    .query('SELECT TOP 1 ID_RUTA, ESTADO FROM dbo.INDICE_RUTAS WHERE ID_RUTA=@idRuta');
  const route = rr.recordset[0];
  if (!route) throw new Error('Ruta no encontrada.');
  const estado = String(route.ESTADO || '').toUpperCase();
  if (estado === 'ANULADA') throw new Error('La ruta está anulada.');
  if (estado !== 'FINALIZADA' && estado !== 'CERRADA') return { ok: true, idRuta, estado: route.ESTADO || 'ABIERTA', yaAbierta: true };
  await pool.request().input('idRuta', sql.NVarChar(100), idRuta)
    .query("UPDATE dbo.INDICE_RUTAS SET ESTADO='ABIERTA', ACTUALIZADO_EN=SYSDATETIME() WHERE ID_RUTA=@idRuta");
  await logMovSuelto(pool, user, { tipo: 'RUTA_REABRIDA', idRuta, resultado: 'RUTA_REABRIDA', observacion: `Ruta ${idRuta} reabierta (vuelve a ABIERTA)` });
  return { ok: true, idRuta, estado: 'ABIERTA' };
}

export async function adminDeleteRuta(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const idRuta = cleanStr(params.idRuta, 100);
  if (!idRuta) throw new Error('Falta el identificador de la ruta.');
  const pool = await getPool();
  await assertMaestroVerificado(pool, user);
  const rr = await pool.request().input('idRuta', sql.NVarChar(100), idRuta)
    .query('SELECT TOP 1 ID_RUTA, FECHA, CONDUCTOR, ESTADO FROM dbo.INDICE_RUTAS WHERE ID_RUTA=@idRuta');
  const route = rr.recordset[0];
  if (!route) throw new Error('Ruta no encontrada.');

  const checks = [
    { q: "SELECT COUNT(*) c FROM dbo.ENTREGAS WHERE ID_RUTA=@id AND (ISNULL(TOTAL_PAGADO_HOY,0)<>0 OR ISNULL(COBRO_DEUDA_ANTERIOR,0)<>0 OR ISNULL(DEUDA_GENERADA_HOY,0)<>0)", msg: 'la ruta tiene pagos o deudas registradas' },
    { q: "SELECT COUNT(*) c FROM dbo.MOVIMIENTOS WHERE ID_RUTA=@id", msg: 'la ruta tiene movimientos registrados' },
    { q: "SELECT COUNT(*) c FROM dbo.DEUDAS WHERE ID_RUTA_ORIGEN=@id AND UPPER(ISNULL(ESTADO,''))<>'ANULADA'", msg: 'la ruta tiene deudas asociadas' },
  ];
  const advertencias = [];
  for (const c of checks) {
    const qr = await pool.request().input('id', sql.NVarChar(100), idRuta).query(c.q);
    if (Number(qr.recordset[0]?.c || 0) > 0) advertencias.push(`No se puede eliminar: ${c.msg}. Puedes finalizarla o dejarla como historial.`);
  }

  if (params.verificar === true || String(params.verificar) === '1' || String(params.verificar || '').toLowerCase() === 'true') {
    return { ok: true, idRuta, puedeEliminar: true, advertencias, tienePagosODeudas: advertencias.length > 0 };
  }

  const confirmPin = cleanStr(params.confirmPin ?? params.password ?? params.contrasena, 50);
  if (!confirmPin) throw new Error('Ingresa tu contraseña para eliminar definitivamente la ruta.');
  const pr = await pool.request().input('id', sql.NVarChar(50), user.id).query('SELECT TOP 1 PIN FROM dbo.USUARIOS WHERE ID_USUARIO=@id AND ACTIVO=1');
  const pinReal = cleanStr(pr.recordset[0]?.PIN, 50);
  if (!pinReal || !pinCoincide(pinReal, confirmPin)) throw new Error('Contraseña incorrecta. La ruta no fue eliminada.');

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const txi = new sql.Request(tx);
    const cli = await txi.input('idRuta', sql.NVarChar(100), idRuta).query(
      `SELECT DISTINCT ID_CLIENTE AS id FROM dbo.ENTREGAS WHERE ID_RUTA=@idRuta AND ID_CLIENTE IS NOT NULL
       UNION SELECT DISTINCT ID_CLIENTE AS id FROM dbo.DEUDAS WHERE ID_RUTA_ORIGEN=@idRuta
       UNION SELECT DISTINCT ID_CLIENTE AS id FROM dbo.VENTAS_AUTOVENTA WHERE ID_RUTA=@idRuta AND ID_CLIENTE IS NOT NULL`);
    const clientes = cli.recordset.map(x => String(x.id || '').trim()).filter(Boolean);
    // Snapshot previo al borrado para el registro inalterable de eliminacion (los movimientos de la ruta SE CONSERVAN)
    const snapR = await new sql.Request(tx).input('idRuta', sql.NVarChar(100), idRuta).query(`SELECT COUNT(*) AS nEnt, ISNULL(SUM(ISNULL(TOTAL_PAGADO_HOY,0)+ISNULL(COBRO_DEUDA_ANTERIOR,0)),0) AS totPagado FROM dbo.ENTREGAS WHERE ID_RUTA=@idRuta`);
    const snapD = await new sql.Request(tx).input('idRuta', sql.NVarChar(100), idRuta).query(`SELECT COUNT(*) AS nDeu, ISNULL(SUM(SALDO_PENDIENTE),0) AS totDeu FROM dbo.DEUDAS WHERE ID_RUTA_ORIGEN=@idRuta AND UPPER(ESTADO)<>'ANULADA'`);
    let avVendido = 0;
    try { const avR = await new sql.Request(tx).input('idRuta', sql.NVarChar(100), idRuta).query(`SELECT ISNULL(SUM(MONTO),0) AS tot FROM dbo.VENTAS_AUTOVENTA WHERE ID_RUTA=@idRuta AND ESTADO<>'ANULADA'`); avVendido = round2(toNum(avR.recordset[0]?.tot)); } catch (e) {}
    const sEnt = snapR.recordset[0] || {}; const sDeu = snapD.recordset[0] || {};
    await registrarMovimientoTx(tx, { tipo: 'RUTA_ELIMINADA', idCliente: null, clienteNombre: '', idRuta, idEntrega: '', idDeuda: '', montoAplicado: round2(toNum(sEnt.totPagado) + avVendido), efectivo: 0, yape: 0, transferencia: 0, resultado: 'RUTA_ELIMINADA', vencimientoNuevo: '', usuario: user.nombre || user.id, observacion: `Eliminación forzada de ruta ${idRuta} (${toDateStr(route.FECHA)} · ${route.CONDUCTOR || ''}): ${sEnt.nEnt || 0} pedidos, pagado S/ ${round2(toNum(sEnt.totPagado)).toFixed(2)}, autoventa S/ ${avVendido.toFixed(2)}, deudas anuladas ${sDeu.nDeu || 0} (S/ ${round2(toNum(sDeu.totDeu)).toFixed(2)})` });
    await new sql.Request(tx).input('idRuta', sql.NVarChar(100), idRuta)
      .query(`UPDATE dbo.DEUDAS SET SALDO_PENDIENTE=0, ESTADO='ANULADA', OBSERVACION=ISNULL(OBSERVACION,'') + ' | Anulada por eliminación de la ruta ' + @idRuta, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_RUTA_ORIGEN=@idRuta AND UPPER(ESTADO)<>'ANULADA'`);
    // Orden correcto: primero las ventas y luego su carga (nunca dejar ventas huerfanas de su carga ni viceversa)
    await new sql.Request(tx).input('idRuta', sql.NVarChar(100), idRuta).query('DELETE FROM dbo.VENTAS_AUTOVENTA WHERE ID_RUTA=@idRuta');
    await new sql.Request(tx).input('idRuta', sql.NVarChar(100), idRuta).query('DELETE FROM dbo.CARGA_AUTOVENTA WHERE ID_RUTA=@idRuta');
    await new sql.Request(tx).input('idRuta', sql.NVarChar(100), idRuta).query('DELETE FROM dbo.ENTREGAS WHERE ID_RUTA=@idRuta');
    await new sql.Request(tx).input('idRuta', sql.NVarChar(100), idRuta).query('DELETE FROM dbo.INDICE_RUTAS WHERE ID_RUTA=@idRuta');
    for (const idc of clientes) { try { await actualizarSaldoClienteTx(tx, idc); } catch {} }
    await tx.commit();
  } catch (e) {
    try { await tx.rollback(); } catch {}
    throw e;
  }
  return { ok: true, idRuta, fecha: toDateStr(route.FECHA), conductor: route.CONDUCTOR || '', eliminadaForzada: advertencias.length > 0, advertencias };
}

// Elimina un usuario por completo (sus sesiones mueren al instante; el historial de movimientos se conserva).
// Protecciones: nadie se borra a sí mismo, el admin maestro es intocable y solo el maestro elimina cuentas administradoras.
// Permiso TEMPORAL de cobro de deudas solo para una ruta (repartidor sin el permiso global):
// se activa desde el panel admin y se apaga solo al finalizar la ruta.
export async function adminActivarCobrosRuta(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const idRuta = cleanStr(params.idRuta, 100);
  if (!idRuta) throw new Error('Falta el identificador de la ruta.');
  const activo = params.activo === true || String(params.activo) === '1' || String(params.activo).toLowerCase() === 'true';
  const pool = await getPool();
  const hasCol = (await pool.request().query("SELECT COL_LENGTH('dbo.INDICE_RUTAS','COBROS_TEMPORALES_ACTIVOS') AS c")).recordset[0]?.c != null;
  if (!hasCol) throw new Error('La tabla de rutas aún no está actualizada. Reinicia el servicio e inténtalo de nuevo.');
  const rr = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).query('SELECT TOP 1 ID_RUTA, ESTADO, CONDUCTOR, ID_USUARIO FROM dbo.INDICE_RUTAS WHERE ID_RUTA=@idRuta');
  const route = rr.recordset[0];
  if (!route) throw new Error('Ruta no encontrada.');
  if (['FINALIZADA', 'CERRADA', 'ANULADA'].includes(String(route.ESTADO || '').toUpperCase())) throw new Error('La ruta está cerrada: no se pueden activar cobros temporales.');
  await pool.request().input('idRuta', sql.NVarChar(100), idRuta).input('activo', sql.Bit, activo ? 1 : 0)
    .query('UPDATE dbo.INDICE_RUTAS SET COBROS_TEMPORALES_ACTIVOS=@activo, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_RUTA=@idRuta');
  await logMovSuelto(pool, user, { tipo: 'COBROS_TEMPORALES', idRuta, resultado: activo ? 'ACTIVADOS' : 'DESACTIVADOS', observacion: `Cobros temporales ${activo ? 'ACTIVADOS' : 'DESACTIVADOS'} para la ruta ${idRuta} (repartidor ${route.CONDUCTOR || route.ID_USUARIO || '-'})` });
  return { ok: true, idRuta, activo };
}

export async function adminDeleteUsuario(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const idUsuario = cleanStr(params.idUsuario, 50);
  if (!idUsuario) throw new Error('Falta el identificador del usuario.');
  if (String(user.id || '') === String(idUsuario)) throw new Error('No puedes eliminar tu propia cuenta.');
  const pool = await getPool();
  const t = (await pool.request().input('id', sql.NVarChar(50), idUsuario).query('SELECT TOP 1 * FROM dbo.USUARIOS WHERE ID_USUARIO=@id')).recordset[0];
  if (!t) throw new Error('Usuario no encontrado.');
  if (Number(t.ES_ADMIN_MAESTRO || 0) === 1) throw new Error('El admin maestro no se puede eliminar.');
  if (!user.esAdminMaestro && String(t.ROL || '').toUpperCase() === 'ADMIN') throw new Error('Solo el admin maestro puede eliminar cuentas administradoras.');
  // Candado de alineacion: las rutas asignadas apuntan a este usuario (FK_RUTAS_USUARIO); se bloquea con mensaje claro en vez de fallar a mitad de camino
  const nRutas = await pool.request().input('id', sql.NVarChar(50), idUsuario).query('SELECT COUNT(*) AS c FROM dbo.INDICE_RUTAS WHERE ID_USUARIO=@id');
  if (Number(nRutas.recordset[0]?.c || 0) > 0) throw new Error(`Este usuario tiene ${nRutas.recordset[0].c} ruta(s) asignada(s): reasígnalas a otro usuario o desactívalo en su lugar.`);
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await new sql.Request(tx).input('id', sql.NVarChar(50), idUsuario).query('DELETE FROM dbo.SESIONES_USUARIO WHERE ID_USUARIO=@id');
    await new sql.Request(tx).input('id', sql.NVarChar(50), idUsuario).query('DELETE FROM dbo.PERMISOS_USUARIO WHERE ID_USUARIO=@id');
    await registrarMovimientoTx(tx, { tipo: 'USUARIO_ELIMINADO', idCliente: null, clienteNombre: '', idRuta: '', idEntrega: '', idDeuda: '', montoAplicado: 0, efectivo: 0, yape: 0, transferencia: 0, resultado: 'USUARIO_ELIMINADO', vencimientoNuevo: '', usuario: user.nombre || user.id, observacion: `Usuario eliminado: ${idUsuario} (${t.NOMBRE || ''} · ${t.ROL || ''} · hoja ${t.CONDUCTOR_HOJA || '-'})` });
    await new sql.Request(tx).input('id', sql.NVarChar(50), idUsuario).query('DELETE FROM dbo.USUARIOS WHERE ID_USUARIO=@id');
    await tx.commit();
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
  return { ok: true, idUsuario };
}

// Elimina un vendedor solo si no tiene clientes asociados (si los tiene, debe desactivarse desde Editar)
export async function adminDeleteVendedor(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const idVendedor = cleanStr(params.idVendedor, 50);
  if (!idVendedor) throw new Error('Falta el identificador del vendedor.');
  const pool = await getPool();
  const v = (await pool.request().input('id', sql.NVarChar(50), idVendedor).query('SELECT TOP 1 ID_VENDEDOR, NOMBRE FROM dbo.VENDEDORES WHERE ID_VENDEDOR=@id')).recordset[0];
  if (!v) throw new Error('Vendedor no encontrado.');
  const links = await pool.request().input('id', sql.NVarChar(50), idVendedor).query('SELECT COUNT(*) AS c FROM dbo.CLIENTES WHERE ID_VENDEDOR=@id');
  if (Number(links.recordset[0]?.c || 0) > 0) throw new Error('Este vendedor tiene clientes asociados y no se puede eliminar. Desactívalo desde Editar.');
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await registrarMovimientoTx(tx, { tipo: 'VENDEDOR_ELIMINADO', idCliente: null, clienteNombre: '', idRuta: '', idEntrega: '', idDeuda: '', montoAplicado: 0, efectivo: 0, yape: 0, transferencia: 0, resultado: 'VENDEDOR_ELIMINADO', vencimientoNuevo: '', usuario: user.nombre || user.id, observacion: `Vendedor eliminado: ${idVendedor} (${v.NOMBRE || ''})` });
    await new sql.Request(tx).input('id', sql.NVarChar(50), idVendedor).query('DELETE FROM dbo.VENDEDORES WHERE ID_VENDEDOR=@id');
    await tx.commit();
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
  return { ok: true, idVendedor };
}

export async function adminDeleteCliente(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const idCliente = cleanStr(params.idCliente, 50);
  if (!idCliente) throw new Error('Falta el identificador del cliente.');
  const pool = await getPool();
  const cr = await pool.request().input('id', sql.NVarChar(50), idCliente).query('SELECT TOP 1 ID_CLIENTE, NOMBRE FROM dbo.CLIENTES WHERE ID_CLIENTE=@id');
  const cli = cr.recordset[0];
  if (!cli) throw new Error('Cliente no encontrado.');

  const checks = [
    { q: 'SELECT COUNT(*) c FROM dbo.ENTREGAS WHERE ID_CLIENTE=@id', msg: 'el cliente tiene entregas/rutas asociadas' },
    { q: "SELECT COUNT(*) c FROM dbo.DEUDAS WHERE ID_CLIENTE=@id", msg: 'el cliente tiene deudas registradas en su historial (pendientes, pagadas o anuladas)' },
    { q: "SELECT COUNT(*) c FROM dbo.VENTAS_AUTOVENTA WHERE ID_CLIENTE=@id", msg: 'el cliente tiene ventas de autoventa registradas' },
    { q: "SELECT COUNT(*) c FROM dbo.MOVIMIENTOS WHERE ID_CLIENTE=@id AND TIPO NOT IN ('CLIENTE_GUARDADO','CLIENTE_ELIMINADO')", msg: 'el cliente tiene movimientos registrados' },
  ];
  for (const c of checks) {
    const rr = await pool.request().input('id', sql.NVarChar(50), idCliente).query(c.q);
    if (Number(rr.recordset[0]?.c || 0) > 0) throw new Error(`No se puede eliminar: ${c.msg}. Puedes desactivarlo.`);
  }
  const txDelCli = new sql.Transaction(pool);
  await txDelCli.begin();
  try {
    await registrarMovimientoTx(txDelCli, { tipo: 'CLIENTE_ELIMINADO', idCliente, clienteNombre: cli.NOMBRE || '', idRuta: '', idEntrega: '', idDeuda: '', montoAplicado: 0, efectivo: 0, yape: 0, transferencia: 0, resultado: 'CLIENTE_ELIMINADO', vencimientoNuevo: '', usuario: user.nombre || user.id, observacion: `Cliente eliminado: ${idCliente} (${cli.NOMBRE || ''})` });
    await new sql.Request(txDelCli).input('id', sql.NVarChar(50), idCliente).query('DELETE FROM dbo.CLIENTES WHERE ID_CLIENTE=@id');
    await txDelCli.commit();
  } catch (e) {
    try { await txDelCli.rollback(); } catch (_) {}
    throw e;
  }
  return { ok: true, idCliente, nombre: cli.NOMBRE || '' };
}

export async function adminReorderEntregas(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const idRuta = cleanStr(params.idRuta, 100);
  const ids = Array.isArray(params.orden) ? params.orden.map(x => cleanStr(x, 100)).filter(Boolean) : [];
  if (!idRuta) throw new Error('Falta el identificador de la ruta.');
  if (!ids.length) throw new Error('Falta el orden de entregas.');
  const pool = await getPool();
  const rr = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).query('SELECT ID_ENTREGA FROM dbo.ENTREGAS WHERE ID_RUTA=@idRuta');
  const existing = rr.recordset.map(r => String(r.ID_ENTREGA));
  if (!existing.length) throw new Error('La ruta no tiene entregas.');
  const setIds = new Set(ids);
  const ordered = ids.filter(id => existing.includes(id));
  for (const id of existing) { if (!setIds.has(id)) ordered.push(id); }
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    for (let i = 0; i < ordered.length; i++) {
      const req = new sql.Request(tx);
      await req.input('idRuta', sql.NVarChar(100), idRuta)
        .input('idEntrega', sql.NVarChar(100), ordered[i])
        .input('rowNum', sql.Int, i + 1)
        .query('UPDATE dbo.ENTREGAS SET ROW_NUM=@rowNum, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_RUTA=@idRuta AND ID_ENTREGA=@idEntrega');
    }
    await tx.commit();
  } catch (e) { try { await tx.rollback(); } catch {} throw e; }
  await logMovSuelto(pool, user, { tipo: 'RUTA_ORDEN', idRuta, resultado: 'ORDEN_GUARDADO', observacion: `Orden de visita actualizado en ruta ${idRuta} (${ordered.length} pedidos)` });
  return { ok: true, idRuta, total: ordered.length };
}

export async function adminFinalizarRuta(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const idRuta = cleanStr(params.idRuta || params.ruta?.idRuta, 100);
  if (!idRuta) throw new Error('Falta el identificador de la ruta.');
  const pool = await getPool();
  const rr = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).query('SELECT TOP 1 ID_RUTA, ESTADO, FECHA FROM dbo.INDICE_RUTAS WHERE ID_RUTA=@idRuta');
  const route = rr.recordset[0];
  if (!route) throw new Error('Ruta no encontrada.');
  if (String(route.ESTADO || '').toUpperCase() === 'ANULADA') throw new Error('La ruta está anulada.');
  if (String(route.ESTADO || '').toUpperCase() === 'FINALIZADA') return { ok: true, ruta: { idRuta, estado: 'FINALIZADA', yaFinalizada: true } };
  const totR = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).query(`
    SELECT ISNULL(SUM(EFECTIVO),0) AS EF, ISNULL(SUM(YAPE),0) AS YA, ISNULL(SUM(TRANSFERENCIA),0) AS TR,
           ISNULL(SUM(ISNULL(TOTAL_PAGADO_HOY,0)+ISNULL(COBRO_DEUDA_ANTERIOR,0)),0) AS TOT, COUNT(*) AS N,
           ISNULL(SUM(COBRO_DEUDA_EFECTIVO),0) AS CEF, ISNULL(SUM(COBRO_DEUDA_YAPE),0) AS CYA, ISNULL(SUM(COBRO_DEUDA_TRANSFERENCIA),0) AS CTR
    FROM dbo.ENTREGAS WHERE ID_RUTA=@idRuta`);
  let avTot = { EF: 0, YA: 0, TR: 0, TOT: 0 };
  try {
    const avR = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).query(`SELECT ISNULL(SUM(EFECTIVO),0) AS EF, ISNULL(SUM(YAPE),0) AS YA, ISNULL(SUM(TRANSFERENCIA),0) AS TR, ISNULL(SUM(MONTO),0) AS TOT FROM dbo.VENTAS_AUTOVENTA WHERE ID_RUTA=@idRuta AND ESTADO<>'ANULADA'`);
    avTot = avR.recordset[0] || avTot;
  } catch (e) {}
  const tF = totR.recordset[0] || {};
  const montoFinal = round2(toNum(tF.TOT) + toNum(avTot.TOT));
  const txFin = new sql.Transaction(pool);
  await txFin.begin();
  try {
    await new sql.Request(txFin).input('idRuta', sql.NVarChar(100), idRuta).query("UPDATE dbo.INDICE_RUTAS SET ESTADO='FINALIZADA', COBROS_TEMPORALES_ACTIVOS=0, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_RUTA=@idRuta");
    await registrarMovimientoTx(txFin, {
      tipo: 'RUTA_FINALIZADA', idCliente: null, clienteNombre: '', idRuta, idEntrega: '', idDeuda: '',
      montoAplicado: montoFinal,
      efectivo: round2(toNum(tF.EF) + toNum(tF.CEF) + toNum(avTot.EF)), yape: round2(toNum(tF.YA) + toNum(tF.CYA) + toNum(avTot.YA)), transferencia: round2(toNum(tF.TR) + toNum(tF.CTR) + toNum(avTot.TR)),
      resultado: 'RUTA_FINALIZADA', vencimientoNuevo: '', usuario: user.nombre || user.id,
      observacion: `Ruta finalizada: ${tF.N || 0} pedidos · Autoventa S/ ${round2(toNum(avTot.TOT)).toFixed(2)}`
    });
    await txFin.commit();
  } catch (e) {
    try { await txFin.rollback(); } catch (_) {}
    throw e;
  }
  return { ok: true, ruta: { idRuta, estado: 'FINALIZADA' }, totalRecaudado: montoFinal };
}

// ===== ADMIN: RESPALDOS =====
const BACKUP_TABLAS = ['CONFIG', 'USUARIOS', 'PERMISOS_USUARIO', 'VENDEDORES', 'CLIENTES', 'INDICE_RUTAS', 'ENTREGAS', 'DEUDAS', 'MOVIMIENTOS', 'SESIONES_USUARIO', 'CARGA_AUTOVENTA', 'VENTAS_AUTOVENTA', 'EMPLEADOS_ASISTENCIA', 'REGISTROS_ASISTENCIA', 'FERIADOS_ASISTENCIA'];
const BACKUP_ORDEN_BORRADO = ['REGISTROS_ASISTENCIA', 'EMPLEADOS_ASISTENCIA', 'FERIADOS_ASISTENCIA', 'VENTAS_AUTOVENTA', 'CARGA_AUTOVENTA', 'SESIONES_USUARIO', 'MOVIMIENTOS', 'DEUDAS', 'ENTREGAS', 'INDICE_RUTAS', 'CLIENTES', 'VENDEDORES', 'PERMISOS_USUARIO', 'USUARIOS', 'CONFIG'];
// PRE VENTAS (hijos antes que padres por sus FKs: PAGOS->CRONOGRAMA->PREVENTA_CLIENTES->PREVENTAS)
const ORDEN_BORRADO_PV = ['PAGOS_PREVENTA', 'DESPACHOS_PREVENTA', 'CRONOGRAMA_PREVENTA', 'CREDITOS_PREVENTA', 'PERMISOS_PREVENTA', 'AUDITORIA_PREVENTA', 'PREVENTA_CLIENTES', 'PREVENTAS'];

export async function adminBackup(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  await assertMaestroVerificado(pool, user);
  const backup = await exportarTablas(pool, user.nombre || user.id || 'panel');
  await logMovSuelto(pool, user, { tipo: 'RESPALDO_DESCARGADO', resultado: 'RESPALDO_DESCARGADO', observacion: 'Respaldo JSON de datos descargado desde el panel' });
  return { ok: true, backup };
}

export async function adminBackupListar(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  await assertMaestroVerificado(await getPool(), user);
  return { ok: true, ...listarBackups() };
}

export async function adminBackupCrear(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  await assertMaestroVerificado(pool, user);
  const creado = await crearBackupJSON({ generadoPor: user.nombre || user.id || 'panel' });
  await logMovSuelto(pool, user, { tipo: 'RESPALDO_CREADO', resultado: 'RESPALDO_CREADO', observacion: `Respaldo creado en el servidor: ${creado.archivo}` });
  return { ok: true, creado: { archivo: creado.archivo, mb: creado.mb, bytes: creado.bytes }, ...listarBackups() };
}

// Resuelve un archivo de respaldo JSON del servidor para descargarlo; valida auth y sanitiza el nombre
export async function adminBackupArchivo(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  await assertMaestroVerificado(pool, user);
  const r = resolverArchivoBackup(params.archivo);
  await logMovSuelto(pool, user, { tipo: 'RESPALDO_DESCARGADO', resultado: 'RESPALDO_DESCARGADO', observacion: `Archivo de respaldo descargado: ${r.nombre}` });
  return r;
}

export async function adminRestore(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  await assertMaestroVerificado(pool, user);
  const confirmPin = cleanStr(params.confirmPin ?? params.password ?? params.contrasena, 50);
  if (!confirmPin) throw new Error('Ingresa tu contraseña para restaurar el respaldo.');
  const pr = await pool.request().input('id', sql.NVarChar(50), user.id).query('SELECT TOP 1 PIN FROM dbo.USUARIOS WHERE ID_USUARIO=@id AND ACTIVO=1');
  if (!pr.recordset[0] || !pinCoincide(pr.recordset[0].PIN, confirmPin)) throw new Error('Contraseña incorrecta. No se restauró nada.');
  const backup = params.backup;
  if (!backup || typeof backup !== 'object' || !backup.tablas || !Array.isArray(backup.tablas.USUARIOS) || !backup.tablas.USUARIOS.length) {
    throw new Error('Respaldo inválido o vacío.');
  }
  // Integridad del archivo unico: las tablas canonicas como arreglos y, si el respaldo trae checksum/conteos, deben calzar exacto.
  // Se aceptan tablas extra (agregadas al sistema despues): entran al final del orden seguro y tambien se verifican.
  const tablasBackup = [...BACKUP_TABLAS, ...Object.keys(backup.tablas).filter(t => !BACKUP_TABLAS.includes(t))];
  // Compatibilidad: respaldos anteriores a la seccion Asistencias no traen sus dos tablas; se verifican tal cual vienen y luego se completan vacias
  const tablasNuevasAsist = ['EMPLEADOS_ASISTENCIA', 'REGISTROS_ASISTENCIA', 'FERIADOS_ASISTENCIA'];
  for (const t of tablasBackup) if (!Array.isArray(backup.tablas[t]) && !tablasNuevasAsist.includes(t)) throw new Error('Respaldo incompleto: falta la tabla ' + t + '. No se restauró nada.');
  if (backup.checksumSha256 && backup.checksumSha256 !== checksumTablas(backup.tablas)) throw new Error('El checksum del respaldo no coincide: el archivo está dañado o fue modificado. No se restauró nada.');
  if (backup.conteos) for (const t of tablasBackup) if (Array.isArray(backup.tablas[t]) && Number(backup.conteos[t] ?? -1) !== backup.tablas[t].length) throw new Error('Los conteos del respaldo no calzan con su contenido. No se restauró nada.');
  for (const t of tablasNuevasAsist) if (!Array.isArray(backup.tablas[t])) backup.tablas[t] = [];
  if (backup.conteos) for (const t of tablasNuevasAsist) if (backup.conteos[t] !== undefined && Number(backup.conteos[t]) !== backup.tablas[t].length) throw new Error('Los conteos del respaldo no calzan con su contenido. No se restauró nada.');
  const colsDe = async (t) => {
    // Por la MISMA conexion de la transaccion: otra conexion del pool se bloquea con los
    // bloqueos de esquema que dejan los ALTER TABLE ... NOCHECK dentro de la transaccion
    const r = await new sql.Request(tx).input('t', sql.NVarChar(100), t)
      .query("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA='dbo' AND TABLE_NAME=@t");
    return new Set(r.recordset.map(x => String(x.COLUMN_NAME)));
  };
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    // Unica via autorizada para borrar movimientos: contexto de sesion solo durante la restauracion confirmada
    await new sql.Request(tx).query("EXEC sp_set_session_context N'ME_PERMITIR_BORRADO_MOVIMIENTOS', '1'");
    const ordenBorrar = [...new Set([...ORDEN_BORRADO_PV, ...tablasBackup.filter(t => !BACKUP_TABLAS.includes(t)), ...BACKUP_ORDEN_BORRADO])];
    for (const t of tablasBackup) {
      const hasT = (await new sql.Request(tx).query(`SELECT OBJECT_ID('dbo.${t}','U') AS o`)).recordset[0]?.o != null;
      if (hasT) await new sql.Request(tx).query(`ALTER TABLE dbo.${t} NOCHECK CONSTRAINT ALL`);
    }
    for (const t of ordenBorrar) {
      const has = (await new sql.Request(tx).query(`SELECT OBJECT_ID('dbo.${t}','U') AS o`)).recordset[0]?.o != null;
      if (has) await new sql.Request(tx).query(`DELETE FROM dbo.${t}`);
    }
    for (const t of tablasBackup) {
      const filas = Array.isArray(backup.tablas[t]) ? backup.tablas[t] : [];
      if (!filas.length) continue;
      const colsSet = await colsDe(t);
      if (!colsSet.size) continue;
      const colSet = new Set();
      for (const f of filas) { if (f && typeof f === 'object') Object.keys(f).forEach(k => { if (colsSet.has(k)) colSet.add(k); }); }
      const colList = [...colSet];
      if (!colList.length) continue;
      // Insercion por lotes (una fila por viaje tardaba demasiado y agotaba el timeout del driver)
      const validas = filas.filter(f => f && typeof f === 'object');
      const porLote = Math.max(1, Math.min(200, Math.floor(1900 / colList.length)));
      for (let i = 0; i < validas.length; i += porLote) {
        const lote = validas.slice(i, i + porLote);
        const req = new sql.Request(tx);
        req.timeout = 120000;
        const grupos = lote.map((fila, fi) => `(${colList.map((c, ci) => { req.input(`v${fi}_${ci}`, fila[c] === undefined ? null : fila[c]); return `@v${fi}_${ci}`; }).join(',')})`);
        await req.query(`INSERT INTO dbo.${t} (${colList.join(',')}) VALUES ${grupos.join(',')}`);
      }
    }
    // Verificacion final dentro de la transaccion: cada tabla debe quedar con exactamente las filas del respaldo
    for (const t of tablasBackup) {
      const esperado = backup.tablas[t].length;
      const actual = (await new sql.Request(tx).query(`SELECT COUNT(*) AS n FROM dbo.${t}`)).recordset[0]?.n;
      if (Number(actual) !== esperado) throw new Error(`La restauración no quedó completa en la tabla ${t} (${actual} de ${esperado} filas). No se restauró nada.`);
    }
    for (const t of tablasBackup) {
      const hasT = (await new sql.Request(tx).query(`SELECT OBJECT_ID('dbo.${t}','U') AS o`)).recordset[0]?.o != null;
      if (hasT) await new sql.Request(tx).query(`ALTER TABLE dbo.${t} WITH CHECK CHECK CONSTRAINT ALL`);
    }
    await tx.commit();
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
  await logMovSuelto(pool, user, { tipo: 'RESPALDO_RESTAURADO', resultado: 'RESPALDO_RESTAURADO', observacion: 'Respaldo restaurado desde el panel: los datos anteriores fueron reemplazados por los del archivo' });
  return { ok: true, restaurado: true };
}

// ===== SOLO ADMIN MAESTRO: reinicio limpio del sistema y paquete completo de emergencia =====
async function assertMaestroVerificado(pool, user) {
  if (!user.esAdminMaestro) throw new Error('Solo el admin maestro puede ejecutar esta acción.');
  const r = await pool.request().input('id', sql.NVarChar(50), String(user.id || '')).query("SELECT TOP 1 ES_ADMIN_MAESTRO FROM dbo.USUARIOS WHERE ID_USUARIO=@id");
  if (!r.recordset[0] || Number(r.recordset[0].ES_ADMIN_MAESTRO || 0) !== 1) throw new Error('Solo el admin maestro puede ejecutar esta acción.');
}

// Reinicia el sistema a cero (nuevo año / fin de pruebas): conserva unicamente la cuenta del admin maestro.
// Antes de borrar crea un respaldo JSON previo en el servidor y lo deja como primer movimiento del historial nuevo.
export async function adminResetSistema(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  await assertMaestroVerificado(pool, user);
  const confirmPin = cleanStr(params.confirmPin ?? params.password ?? params.contrasena, 50);
  if (!confirmPin) throw new Error('Ingresa tu contraseña para reiniciar el sistema.');
  const pr = await pool.request().input('id', sql.NVarChar(50), user.id).query('SELECT TOP 1 PIN FROM dbo.USUARIOS WHERE ID_USUARIO=@id AND ACTIVO=1');
  if (!pr.recordset[0] || !pinCoincide(pr.recordset[0].PIN, confirmPin)) throw new Error('Contraseña incorrecta. No se reinició nada.');
  let respaldoPrevio = '';
  try { const rb = await crearBackupJSON({ generadoPor: 'previo-reinicio-' + user.id }); respaldoPrevio = rb.archivo || ''; } catch (e) {}
  const maestroRes = await pool.request().input('id', sql.NVarChar(50), String(user.id)).query('SELECT * FROM dbo.USUARIOS WHERE ID_USUARIO=@id');
  const maestroRow = maestroRes.recordset[0];
  if (!maestroRow) throw new Error('No se encontró tu cuenta maestra. No se reinició nada.');
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    await new sql.Request(tx).query("EXEC sp_set_session_context N'ME_PERMITIR_BORRADO_MOVIMIENTOS', '1'");
    const todasTablas = (await new sql.Request(tx).query("SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA='dbo' AND TABLE_TYPE='BASE TABLE'")).recordset.map(x => String(x.TABLE_NAME));
    const ordenReset = [...new Set([...ORDEN_BORRADO_PV, ...BACKUP_ORDEN_BORRADO, ...todasTablas])];
    for (const t of ordenReset) {
      if (todasTablas.includes(t)) await new sql.Request(tx).query(`ALTER TABLE dbo.${t} NOCHECK CONSTRAINT ALL`);
    }
    for (const t of ordenReset) {
      if (todasTablas.includes(t)) await new sql.Request(tx).query(`DELETE FROM dbo.${t}`);
    }
    for (const t of ordenReset) {
      if (todasTablas.includes(t)) await new sql.Request(tx).query(`ALTER TABLE dbo.${t} WITH CHECK CHECK CONSTRAINT ALL`);
    }
    const colsSet = new Set((await new sql.Request(tx).query("SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA='dbo' AND TABLE_NAME='USUARIOS'")).recordset.map(x => String(x.COLUMN_NAME)));
    const colList = Object.keys(maestroRow).filter(c => colsSet.has(c));
    const rq = new sql.Request(tx);
    colList.forEach((c, i) => rq.input('v' + i, maestroRow[c] === undefined ? null : maestroRow[c]));
    await rq.query(`INSERT INTO dbo.USUARIOS (${colList.join(',')}) VALUES (${colList.map((c, i) => '@v' + i).join(',')})`);
    await registrarMovimientoTx(tx, { tipo: 'SISTEMA_REINICIADO', idCliente: null, clienteNombre: '', idRuta: '', idEntrega: '', idDeuda: '', montoAplicado: 0, efectivo: 0, yape: 0, transferencia: 0, resultado: 'SISTEMA_REINICIADO', vencimientoNuevo: '', usuario: maestroRow.NOMBRE || user.id, observacion: 'Sistema reiniciado por el admin maestro. Respaldo previo en el servidor: ' + (respaldoPrevio || 'no disponible') });
    await tx.commit();
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
  return { ok: true, reiniciado: true, respaldoPrevio };
}

// Paquete completo de emergencia para el admin maestro: TODO el codigo vivo del servidor + datos (JSON) + configuracion + nginx + guia.
// Se copia el arbol completo en el momento de la descarga (no una lista fija), asi siempre lleva las ultimas actualizaciones.
export async function adminSistemaCompleto(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  await assertMaestroVerificado(pool, user);
  await logMovSuelto(pool, user, { tipo: 'RESPALDO_DESCARGADO', resultado: 'SISTEMA_COMPLETO', observacion: 'Paquete completo del sistema (código + datos + configuración) generado para descarga' });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'me-sistema-'));
  const stage = path.join(stageRoot, 'sistema');
  const appDir = path.join(stage, 'app'); const bdDir = path.join(stage, 'bd'); const cfgDir = path.join(stage, 'config'); const ngDir = path.join(stage, 'nginx');
  [appDir, bdDir, cfgDir, ngDir].forEach(d => fs.mkdirSync(d, { recursive: true }));
  const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const excluir = (s) => {
    const segs = s.split(path.sep);
    if (['node_modules', '.git', 'backups', 'deploy-backups', '.venv', '__pycache__'].some(seg => segs.includes(seg))) return false;
    const base = segs[segs.length - 1] || '';
    // Fuera del paquete: respaldos viejos de .env, copias " - copia" y scripts de prueba locales
    if (base.startsWith('.env.bak') || base.includes(' - copia') || /^qa-.*\.mjs$/i.test(base)) return false;
    return true;
  };
  // TODO el arbol vivo (frontend, API, docs, scripts, sql, gas...): cualquier archivo o carpeta nueva entra sola
  fs.cpSync(appRoot, appDir, { recursive: true, filter: excluir });
  const envSrc = path.join(appRoot, 'api', '.env');
  if (fs.existsSync(envSrc)) { try { fs.copyFileSync(envSrc, path.join(cfgDir, 'api.env.REAL.txt')); } catch (e) {} }
  // Bloques nginx de la app (para recrear el servidor tal cual)
  try {
    const dirsNg = ['/etc/nginx/conf.d', '/etc/nginx/sites-enabled'];
    for (const dn of dirsNg) {
      if (!fs.existsSync(dn)) continue;
      for (const f of fs.readdirSync(dn)) {
        try {
          const fp = path.join(dn, f);
          if (!fs.statSync(fp).isFile()) continue;
          const contenido = fs.readFileSync(fp, 'utf8');
          if (contenido.includes('mundo_escolar') || contenido.includes('77.216.245.160')) fs.copyFileSync(fp, path.join(ngDir, f));
        } catch (e) {}
      }
    }
  } catch (e) {}
  const datos = await exportarTablas(pool, 'sistema-completo-' + user.id);
  fs.writeFileSync(path.join(bdDir, 'respaldo-datos.json'), JSON.stringify(datos));
  // Version del sistema y commit desplegado, para que el paquete diga exactamente que actualizacion lleva
  let version = '';
  try { const m = fs.readFileSync(path.join(appRoot, 'js', 'app.js'), 'utf8').match(/APP_VERSION\s*=\s*["']([^"']+)["']/); version = m ? m[1] : ''; } catch (e) {}
  let commit = '';
  try { commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: appRoot, encoding: 'utf8' }).trim(); } catch (e) { commit = ''; }
  const leeme = [
    'MUNDO ESCOLAR - PAQUETE COMPLETO DE EMERGENCIA',
    `Version: ${version || 'desconocida'}  |  Commit: ${commit || 'no disponible'}  |  Generado: ${new Date().toISOString()}`,
    'De uso exclusivo del admin maestro. Guardar en USB/disco externo seguro.',
    '',
    'CONTENIDO',
    '- app/        Codigo COMPLETO del sistema tal como estaba en el servidor al descargar (panel web, API, docs, scripts, sql, gas, etc.).',
    '- bd/respaldo-datos.json   Respaldo unico de datos del momento de la descarga (JSON, restaurable desde el panel).',
    '- config/api.env.REAL.txt  Variables de entorno reales del servidor (credenciales: tratar como secreto).',
    '- nginx/      Bloques de nginx de la app, si se encontraron.',
    '- MANIFIESTO.txt  Version, commit y hash SHA-256 de cada archivo para verificar el paquete.',
    '',
    'VERIFICAR EL PAQUETE (opcional)',
    'Extrae el .tar.gz y compara: sha256sum -c desde la lista de MANIFIESTO.txt (cada linea: hash, bytes y ruta).',
    '',
    'RESTAURACION EN UN SERVIDOR NUEVO (resumen)',
    '1) Instalar SQL Server y Node.js. Crear la base de datos MUNDO_ESCOLAR.',
    '2) Copiar app/ a la ruta elegida; en app/api ejecutar: npm install',
    '3) Colocar config/api.env.REAL.txt como app/api/.env (o crear el .env con esas mismas claves).',
    '4) Levantar la API con PM2 (pm2 start src/index.js --name mundo-escolar-api) y publicar app/ con nginx usando los bloques de nginx/.',
    '5) Abrir la app (el esquema se crea solo al arrancar) e importar bd/respaldo-datos.json desde el panel: Respaldos > Restaurar respaldo, con el PIN del admin maestro.',
    '6) Ingresar con el PIN del admin maestro y verificar tus datos.',
    '',
    'El esquema de la base tambien esta en app/sql/schema.sql por si se crea la base desde cero.'
  ].join('\n');
  fs.writeFileSync(path.join(stage, 'LEEME-RESTAURACION.txt'), leeme);
  // Manifiesto con el hash SHA-256 de cada archivo incluido: permite verificar el paquete tras descargarlo o extraerlo
  const archivosPaquete = [];
  const recorrer = (dir, rel = '') => {
    for (const f of fs.readdirSync(dir)) {
      const abs = path.join(dir, f); const relF = rel ? path.join(rel, f) : f;
      const st = fs.statSync(abs);
      if (st.isDirectory()) recorrer(abs, relF);
      else archivosPaquete.push({ rel: relF.split(path.sep).join('/'), bytes: st.size, sha: crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex') });
    }
  };
  recorrer(stage);
  const manifiesto = [
    'MUNDO ESCOLAR - MANIFIESTO DEL PAQUETE COMPLETO',
    `Version: ${version || 'desconocida'}  |  Commit desplegado: ${commit || 'no disponible'}  |  Generado: ${new Date().toISOString()}`,
    `Archivos: ${archivosPaquete.length}`,
    '',
    'sha256  bytes  archivo (relativo a la raiz del paquete)',
    ...archivosPaquete.sort((a, b) => (a.rel < b.rel ? -1 : 1)).map(x => `${x.sha}  ${x.bytes}  ${x.rel}`)
  ].join('\n');
  fs.writeFileSync(path.join(stage, 'MANIFIESTO.txt'), manifiesto);
  const nombre = `mundo-escolar-SISTEMA-COMPLETO-${stamp}.tar.gz`;
  const outPath = path.join(os.tmpdir(), nombre);
  await new Promise((resolve, reject) => execFile('tar', ['-czf', outPath, '-C', stageRoot, 'sistema'], (err) => err ? reject(new Error('No se pudo comprimir el sistema: ' + err.message)) : resolve()));
  try { fs.rmSync(stageRoot, { recursive: true, force: true }); } catch (e) {}
  return { ruta: outPath, nombre };
}

// Paquete en blanco para VENTA / configuracion desde cero (solo admin maestro): el MISMO codigo vivo
// del servidor en el momento de la descarga (se copia el arbol completo, asi siempre va actualizado),
// pero SIN datos de esta empresa: sin respaldos de datos reales, sin api/.env con credenciales y con
// los textos visibles de marca reemplazados por genericos. Incluye la plantilla de BD vacia (tablas en
// cero + CONFIG con claves y valores en blanco + usuario maestro inicial), el SQL del primer usuario,
// la plantilla de .env (solo nombres de claves) y una guia paso a paso para el comprador.
export async function adminSistemaVenta(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  await assertMaestroVerificado(pool, user);
  await logMovSuelto(pool, user, { tipo: 'RESPALDO_DESCARGADO', resultado: 'SISTEMA_VENTA', observacion: 'Paquete en blanco para venta/configuracion desde cero generado' });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'me-venta-'));
  const stage = path.join(stageRoot, 'sistema-venta');
  const appDir = path.join(stage, 'app'); const bdDir = path.join(stage, 'bd'); const cfgDir = path.join(stage, 'config'); const ngDir = path.join(stage, 'nginx'); const sqlDir = path.join(stage, 'sql');
  [appDir, bdDir, cfgDir, ngDir, sqlDir].forEach(d => fs.mkdirSync(d, { recursive: true }));
  const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const excluir = (s) => {
    const segs = s.split(path.sep);
    if (['node_modules', '.git', 'backups', 'deploy-backups', '.venv', '__pycache__'].some(seg => segs.includes(seg))) return false;
    const base = segs[segs.length - 1] || '';
    // Fuera del paquete de venta: credenciales reales (.env), respaldos viejos, copias y scripts de prueba
    if (base === '.env' || base.startsWith('.env.bak') || base.includes(' - copia') || /^qa-.*\.mjs$/i.test(base)) return false;
    return true;
  };
  fs.cpSync(appRoot, appDir, { recursive: true, filter: excluir });
  // Textos visibles de marca -> genericos (solo archivos de texto; los binarios no se tocan)
  const reemplazos = [
    ['DISTRIBUIDORA MUNDO ESCOLAR S.A.C.', 'TU DISTRIBUIDORA S.A.C.'],
    ['Mundo Escolar', 'Tu Empresa'],
    ['mundo-escolar', 'tu-empresa'],
    ['mundo_escolar', 'tu_empresa'],
    ['77.216.245.160', 'tu-servidor']
  ];
  const extTexto = ['.html', '.js', '.json', '.md', '.css', '.sql', '.txt', '.mjs', '.ps1', '.sh'];
  let archivosLimpiados = 0;
  const limpiarTextos = (dir) => {
    for (const f of fs.readdirSync(dir)) {
      const fp = path.join(dir, f);
      const st = fs.statSync(fp);
      if (st.isDirectory()) { limpiarTextos(fp); continue; }
      if (!extTexto.includes(path.extname(f).toLowerCase())) continue;
      let txt;
      try { txt = fs.readFileSync(fp, 'utf8'); } catch (e) { continue; }
      let nuevo = txt;
      for (const [a, b] of reemplazos) nuevo = nuevo.split(a).join(b);
      if (nuevo !== txt) { fs.writeFileSync(fp, nuevo); archivosLimpiados++; }
    }
  };
  limpiarTextos(appDir);
  // Plantilla de BD en blanco: mismas tablas que un respaldo normal, todas vacias; CONFIG solo con claves
  // (valores en blanco/genericos, sin datos reales) y un usuario maestro inicial para poder entrar.
  const datosReales = await exportarTablas(pool, 'sistema-venta-' + user.id);
  const tablasVacias = {};
  for (const t of Object.keys(datosReales.tablas)) tablasVacias[t] = [];
  let configPlantilla = [];
  try {
    const rc = await pool.request().query('SELECT CLAVE, DESCRIPCION FROM dbo.CONFIG ORDER BY CLAVE');
    configPlantilla = rc.recordset.map(r => {
      const clave = String(r.CLAVE || '');
      let valor = '';
      if (/EMPRESA|NOMBRE|RAZON/i.test(clave)) valor = 'TU EMPRESA';
      else if (/(TZ|TIMEZONE|ZONA_HORARIA)/i.test(clave)) valor = 'America/Lima';
      else if (/MONEDA/i.test(clave)) valor = 'S/';
      return { CLAVE: clave, VALOR: valor, DESCRIPCION: r.DESCRIPCION || null };
    });
  } catch (e) { configPlantilla = []; }
  if ('CONFIG' in tablasVacias) tablasVacias.CONFIG = configPlantilla;
  if ('USUARIOS' in tablasVacias) {
    tablasVacias.USUARIOS = [{
      ID_USUARIO: 'ADMIN1', NOMBRE: 'ADMINISTRADOR', CONDUCTOR_HOJA: 'ADMINISTRADOR', PIN: '1234',
      ACTIVO: 1, ROL: 'ADMIN', NOTAS: 'Usuario maestro inicial de la plantilla. Cambia el PIN en el primer ingreso (Usuarios).',
      PUEDE_COBRAR_DEUDAS: 1, PUEDE_VER_RUTAS_ANTIGUAS: 1, PUEDE_VER_RUTAS_FUTURAS: 1, PUEDE_VER_DEUDAS: 1,
      ES_ADMIN_MAESTRO: 1, PUEDE_VER_ASISTENCIAS: 1, PUEDE_VER_PREVENTAS: 1, PUEDE_ELIMINAR_DEUDAS: 1, PUEDE_VER_PINES: 1
    }];
  }
  const conteos = {};
  for (const t of Object.keys(tablasVacias)) conteos[t] = tablasVacias[t].length;
  const plantilla = { version: 1, generadoEn: new Date().toISOString(), generadoPor: 'plantilla-venta-' + user.id, tablas: tablasVacias, conteos, checksumSha256: checksumTablas(tablasVacias) };
  fs.writeFileSync(path.join(bdDir, 'plantilla-en-blanco.json'), JSON.stringify(plantilla));
  // SQL del primer usuario maestro (para una BD recien creada con schema.sql, antes del primer ingreso)
  const sqlPrimerAdmin = [
    '/* Primer usuario maestro - ejecutar en SSMS sobre tu base (despues de app/sql/schema.sql).',
    '   Usuario: ADMIN1  |  PIN inicial: 1234  ->  CAMBIALO en el primer ingreso (panel > Usuarios). */',
    'IF DB_ID(N\'MUNDO_ESCOLAR\') IS NOT NULL',
    'BEGIN',
    '  USE MUNDO_ESCOLAR;',
    '  IF NOT EXISTS (SELECT 1 FROM dbo.USUARIOS WHERE ID_USUARIO = \'ADMIN1\')',
    '  BEGIN',
    '    INSERT INTO dbo.USUARIOS (ID_USUARIO,NOMBRE,CONDUCTOR_HOJA,PIN,ROL,ACTIVO,PUEDE_COBRAR_DEUDAS,PUEDE_VER_RUTAS_ANTIGUAS,PUEDE_VER_RUTAS_FUTURAS,PUEDE_VER_DEUDAS,ES_ADMIN_MAESTRO,PUEDE_VER_ASISTENCIAS,PUEDE_ELIMINAR_DEUDAS,PUEDE_VER_PINES,NOTAS)',
    '    VALUES (\'ADMIN1\', N\'ADMINISTRADOR\', N\'ADMINISTRADOR\', \'1234\', \'ADMIN\', 1, 1, 1, 1, 1, 1, 1, 1, 1, N\'Usuario maestro inicial de la plantilla. Cambia el PIN en el primer ingreso.\');',
    '  END',
    'END',
    'GO'
  ].join('\n');
  fs.writeFileSync(path.join(sqlDir, '01-usuario-maestro-inicial.sql'), sqlPrimerAdmin);
  // Plantilla de .env: solo los NOMBRES de claves (desde el .env real si existe), jamas valores
  let clavesEnv = ['DB_SERVER', 'DB_PORT', 'DB_USER', 'DB_PASSWORD', 'DB_NAME', 'DB_ENCRYPT', 'DB_TRUST_SERVER_CERT', 'PORT', 'BACKUP_DIR'];
  try {
    const envTxt = fs.readFileSync(path.join(appRoot, 'api', '.env'), 'utf8');
    const ks = [...envTxt.matchAll(/^([A-Z_][A-Z0-9_]*)=/gim)].map(m => m[1]);
    if (ks.length) clavesEnv = [...new Set(ks)];
  } catch (e) {}
  const envPlantilla = [
    '# Copia este archivo como app/api/.env y completa cada valor con los datos de TU servidor.',
    '# JAMAS compartas tu .env real: contiene credenciales de acceso a tu base de datos.',
    '',
    ...clavesEnv.map(k => k + '=')
  ].join('\n');
  fs.writeFileSync(path.join(cfgDir, 'api.env.plantilla.txt'), envPlantilla);
  // Bloque nginx generico (el comprador ajusta dominio y ruta)
  const nginxPlantilla = [
    '# Plantilla nginx generica - ajusta server_name y la raiz a tu servidor.',
    '# Publica la carpeta app/ (el frontend) y pasa /api al Node (puerto 3001).',
    'server {',
    '    listen 80;',
    '    server_name tu-dominio.com;',
    '',
    '    root /ruta/a/tu_empresa_app;',
    '    index index.html;',
    '',
    '    location /api {',
    '        proxy_pass http://127.0.0.1:3001;',
    '        proxy_set_header Host $host;',
    '        proxy_set_header X-Real-IP $remote_addr;',
    '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
    '        proxy_set_header X-Forwarded-Proto $scheme;',
    '    }',
    '',
    '    location / {',
    '        try_files $uri $uri/ /index.html;',
    '    }',
    '}'
  ].join('\n');
  fs.writeFileSync(path.join(ngDir, 'plantilla-nginx.txt'), nginxPlantilla);
  let version = '';
  try { const m = fs.readFileSync(path.join(appRoot, 'js', 'app.js'), 'utf8').match(/APP_VERSION\s*=\s*["']([^"']+)["']/); version = m ? m[1] : ''; } catch (e) {}
  const leeme = [
    'SISTEMA EN BLANCO PARA VENTA / CONFIGURACION DESDE CERO',
    'Version del codigo: ' + (version || 'desconocida') + '  |  Generado: ' + new Date().toISOString(),
    '',
    'QUE ES ESTE PAQUETE',
    'Es el sistema completo (codigo vivo) SIN los datos de la empresa original: no trae clientes, rutas,',
    'deudas, pedidos ni usuarios reales, ni el archivo .env con credenciales. Los textos visibles de la',
    'marca original fueron reemplazados por genericos (Tu Empresa / TU DISTRIBUIDORA S.A.C.) en ' + archivosLimpiados + ' archivo(s).',
    'Revisa esos textos y pon el nombre de TU empresa antes de usarlo en serio.',
    '',
    'CONTENIDO',
    '- app/        Codigo completo del sistema (panel web, API, sql/schema.sql, docs, scripts).',
    '- bd/plantilla-en-blanco.json  Base de datos vacia lista para restaurar desde el panel (Respaldos > Restaurar):',
    '                todas las tablas en cero, CONFIG solo con claves en blanco y el usuario maestro inicial.',
    '- sql/01-usuario-maestro-inicial.sql  Crea el usuario maestro ADMIN1 (PIN inicial 1234) en una BD recien creada.',
    '- config/api.env.plantilla.txt  Nombres de variables a completar en app/api/.env (sin valores de nadie).',
    '- nginx/plantilla-nginx.txt     Bloque nginx generico para publicar la app.',
    '- MANIFIESTO.txt  Hash SHA-256 de cada archivo para verificar el paquete.',
    '',
    'INSTALACION PASO A PASO',
    '1) Instala SQL Server 2022 y Node.js 18 o superior en tu servidor.',
    '2) En SSMS ejecuta app/sql/schema.sql (crea la base MUNDO_ESCOLAR y todas las tablas).',
    '3) Ejecuta sql/01-usuario-maestro-inicial.sql (crea el acceso ADMIN1 / PIN 1234).',
    '4) Copia config/api.env.plantilla.txt como app/api/.env y completa DB_SERVER, DB_USER, DB_PASSWORD, DB_NAME y PORT.',
    '5) En app/api ejecuta: npm install',
    '6) Levanta la API: pm2 start src/index.js --name tu-empresa-api   (o: node src/index.js)',
    '7) Publica la carpeta app/ con nginx usando nginx/plantilla-nginx.txt (ajusta dominio y ruta).',
    '8) Entra a la app con el PIN 1234 y CAMBIA el PIN del maestro en Panel > Usuarios apenas entres.',
    '9) Crea tus repartidores, vendedores, clientes y rutas desde cero. La base queda vacia, lista para operar.',
    '',
    'OPCIONAL: si prefieres partir exactamente de la plantilla, ya dentro del panel ve a Respaldos >',
    'Restaurar respaldo y sube bd/plantilla-en-blanco.json (con tu PIN maestro). Esto deja la BD en cero',
    'con el mismo usuario ADMIN1 / 1234: cambia el PIN de inmediato.'
  ].join('\n');
  fs.writeFileSync(path.join(stage, 'LEEME-VENTA.txt'), leeme);
  const archivosPaquete = [];
  const recorrer = (dir, rel = '') => {
    for (const f of fs.readdirSync(dir)) {
      const abs = path.join(dir, f); const relF = rel ? path.join(rel, f) : f;
      const st = fs.statSync(abs);
      if (st.isDirectory()) recorrer(abs, relF);
      else archivosPaquete.push({ rel: relF.split(path.sep).join('/'), bytes: st.size, sha: crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex') });
    }
  };
  recorrer(stage);
  const manifiesto = [
    'MANIFIESTO DEL PAQUETE EN BLANCO PARA VENTA',
    'Version del codigo: ' + (version || 'desconocida') + '  |  Generado: ' + new Date().toISOString(),
    'Archivos: ' + archivosPaquete.length,
    '',
    'sha256  bytes  archivo (relativo a la raiz del paquete)',
    ...archivosPaquete.sort((a, b) => (a.rel < b.rel ? -1 : 1)).map(x => x.sha + '  ' + x.bytes + '  ' + x.rel)
  ].join('\n');
  fs.writeFileSync(path.join(stage, 'MANIFIESTO.txt'), manifiesto);
  const nombre = 'mundo-escolar-SISTEMA-VENTA-PLANTILLA-' + stamp + '.tar.gz';
  const outPath = path.join(os.tmpdir(), nombre);
  await new Promise((resolve, reject) => execFile('tar', ['-czf', outPath, '-C', stageRoot, 'sistema-venta'], (err) => err ? reject(new Error('No se pudo comprimir el paquete de venta: ' + err.message)) : resolve()));
  try { fs.rmSync(stageRoot, { recursive: true, force: true }); } catch (e) {}
  return { ruta: outPath, nombre };
}

// SOLO ADMIN MAESTRO: elimina UN registro de MOVIMIENTOS (con confirmacion de contraseña).
// El borrado deja siempre su propio movimiento de auditoria con el resumen de lo eliminado.
export async function adminDeleteMovimiento(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  await assertMaestroVerificado(pool, user);
  const idMovimiento = cleanStr(params.idMovimiento, 100);
  if (!idMovimiento) throw new Error('Falta el movimiento a eliminar.');
  const confirmPin = cleanStr(params.confirmPin ?? params.password ?? params.contrasena, 50);
  if (!confirmPin) throw new Error('Ingresa tu contraseña para eliminar el registro.');
  const pr = await pool.request().input('id', sql.NVarChar(50), user.id).query('SELECT TOP 1 PIN FROM dbo.USUARIOS WHERE ID_USUARIO=@id AND ACTIVO=1');
  if (!pr.recordset[0] || !pinCoincide(pr.recordset[0].PIN, confirmPin)) throw new Error('Contraseña incorrecta. No se eliminó nada.');
  const cur = await pool.request().input('id', sql.NVarChar(100), idMovimiento).query('SELECT TOP 1 * FROM dbo.MOVIMIENTOS WHERE ID_MOVIMIENTO=@id');
  const mov = cur.recordset[0];
  if (!mov) throw new Error('El movimiento indicado no existe.');
  const resumen = `${mov.TIPO || '-'} · ${toDateStr(mov.FECHA_HORA) || ''} · ${mov.CLIENTE_NOMBRE || mov.ID_CLIENTE || mov.ID_RUTA || ''} · S/ ${round2(toNum(mov.MONTO_APLICADO)).toFixed(2)} · Usuario: ${mov.USUARIO || '-'}`;
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    // Establecer contexto de sesión para permitir borrado (solo si el usuario tiene permiso)
    await new sql.Request(tx).query("EXEC sp_set_session_context N'ME_PERMITIR_BORRADO_MOVIMIENTOS', '1'");
    const del = await new sql.Request(tx).input('id', sql.NVarChar(100), idMovimiento).query('DELETE FROM dbo.MOVIMIENTOS WHERE ID_MOVIMIENTO=@id');
    const afectadas = Number(del.rowsAffected?.[0] || 0);
    if (!afectadas) throw new Error('El movimiento indicado no existe.');
    await registrarMovimientoTx(tx, { tipo: 'MOVIMIENTO_ELIMINADO', idCliente: null, clienteNombre: '', idRuta: String(mov.ID_RUTA || ''), idEntrega: String(mov.ID_ENTREGA || ''), idDeuda: '', montoAplicado: 0, efectivo: 0, yape: 0, transferencia: 0, resultado: 'MOVIMIENTO_ELIMINADO', vencimientoNuevo: '', usuario: user.nombre || user.id, observacion: `Registro eliminado por el admin maestro: ${idMovimiento} (${resumen})` });
    await tx.commit();
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
  return { ok: true, eliminado: idMovimiento };
}

// Eliminacion masiva de movimientos (solo admin maestro, con PIN): por rango de fechas (dia de Peru) o todos.
// Deja exactamente una constancia MOVIMIENTO_ELIMINADO con el conteo y el alcance de lo borrado.
export async function adminDeleteMovimientosRango(params) {
  const user = await requireAuth(params);
  requireAdmin(user);
  const pool = await getPool();
  await assertMaestroVerificado(pool, user);
  const confirmPin = cleanStr(params.confirmPin ?? params.password ?? params.contrasena, 50);
  if (!confirmPin) throw new Error('Ingresa tu contraseña para eliminar movimientos.');
  const pr = await pool.request().input('id', sql.NVarChar(50), user.id).query('SELECT TOP 1 PIN FROM dbo.USUARIOS WHERE ID_USUARIO=@id AND ACTIVO=1');
  if (!pr.recordset[0] || !pinCoincide(pr.recordset[0].PIN, confirmPin)) throw new Error('Contraseña incorrecta. No se eliminó nada.');
  const todos = params.todos === true || params.todos === 'true' || params.todos === 1 || params.todos === '1';
  const desde = toDateStr(params.desde || '');
  const hasta = toDateStr(params.hasta || '');
  let ini = null, fin = null;
  if (!todos) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) throw new Error('Selecciona las fechas desde y hasta, o elige eliminar todos los registros.');
    if (hasta < desde) throw new Error('La fecha hasta no puede ser anterior a la fecha desde.');
    ini = limaDayRangeUtc(desde).ini;
    fin = limaDayRangeUtc(hasta).fin;
  }
  const tx = new sql.Transaction(pool);
  await tx.begin();
  let eliminados = 0;
  try {
    await new sql.Request(tx).query("EXEC sp_set_session_context N'ME_PERMITIR_BORRADO_MOVIMIENTOS', '1'");
    let del;
    if (todos) {
      del = await new sql.Request(tx).query('DELETE FROM dbo.MOVIMIENTOS');
    } else {
      del = await new sql.Request(tx).input('ini', sql.NVarChar(30), ini).input('fin', sql.NVarChar(30), fin)
        .query('DELETE FROM dbo.MOVIMIENTOS WHERE FECHA_HORA >= CAST(@ini AS DATETIME2) AND FECHA_HORA < CAST(@fin AS DATETIME2)');
    }
    eliminados = Number(del.rowsAffected?.[0] || 0);
    const alcance = todos ? 'TODOS los registros' : `del rango ${desde} al ${hasta} (hora de Perú)`;
    await registrarMovimientoTx(tx, { tipo: 'MOVIMIENTO_ELIMINADO', idCliente: null, clienteNombre: '', idRuta: '', idEntrega: '', idDeuda: '', montoAplicado: 0, efectivo: 0, yape: 0, transferencia: 0, resultado: 'ELIMINACION_MASIVA', vencimientoNuevo: '', usuario: user.nombre || user.id, observacion: `Eliminación masiva por el admin maestro: ${eliminados} registro(s) eliminado(s) ${alcance}. Esta constancia es el único registro que queda de esa eliminación.` });
    await tx.commit();
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
  return { ok: true, eliminados, todos, desde: todos ? null : desde, hasta: todos ? null : hasta };
}


