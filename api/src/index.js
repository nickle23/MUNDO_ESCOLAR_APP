import express from 'express';
import fs from 'fs';
import crypto from 'crypto';
import cors from 'cors';
import dotenv from 'dotenv';
import { ok, fail } from './utils.js';
import { requireAuth, loginUser, logoutUser, reportarUbicacion, sessionPing, registrarEventoSeguridad } from './services/auth.js';
import { getRouteToday, listRoutes, listRouteDates, getRouteById } from './services/routes.js';
import { saveEntrega, finalizarRuta } from './services/saveEntrega.js';
import { getClientDebts, listDeudores, cobrarDeudas, registrarDeudaManual, clienteEstadoCuenta, clienteEstadoCuentaCSV } from './services/debts.js';
import { adminSaveCargaAutoventa, registrarVentaAutoventa, anularVentaAutoventa, buscarClientes } from './services/autoventa.js';
import { adminDashboard, adminListRutas, adminRouteDetail, adminDeudas, adminMovimientos, adminListUsuarios, adminSaveUsuario, adminKickUsuario, adminListClientes, adminSaveCliente, adminDeleteCliente, adminDeleteRuta, adminReopenRuta, adminCreateRuta, adminUpdateRuta, adminAddEntrega, adminDeleteEntrega, adminReorderEntregas, adminFinalizarRuta, adminListVendedores, adminSaveVendedor, adminBackup, adminRestore, adminPresencia, adminBackupListar, adminBackupCrear, adminBackupArchivo, adminMovimientosCSV, adminResetSistema, adminSistemaCompleto, adminSistemaVenta, adminDeleteMovimiento, adminDeleteMovimientosRango, adminCajaDetalle, adminDeleteUsuario, adminDeleteVendedor, adminActivarCobrosRuta, adminDeleteDeuda, requireSeccion } from './services/admin.js';
import { asistenciasEmpleados, asistenciasGuardarEmpleado, asistenciasEliminarEmpleado, asistenciasDia, asistenciasGuardarDia, asistenciasReporte, asistenciasFeriados, asistenciasGuardarFeriado, asistenciasEliminarFeriado, asistenciasEliminarRegistros } from './services/asistencias.js';
import { eventosCalendario } from './services/calendario.js';
import { preventasListar, preventaGuardar, preventaCerrar, preventaReabrir, preventaDetalle, preventaClientes, preventaClienteAgregar, preventaClienteGuardar, preventaCreditos, preventaCreditoGuardar, preventaCreditoAnular, preventaCronograma, preventaCuotaGuardar, preventaCuotaEliminar, preventaPagos, preventaPagoRegistrar, preventaPagoAnular, preventaDespachos, preventaDespachoRegistrar, preventaDespachoAnular, preventaEstadoCuenta, preventaReporteGeneral, preventaPermisos, preventaPermisoGuardar, preventaAuditoria, preventaEliminar, preventaClienteQuitar, preventaCreditoEliminar, preventaClienteCrearAgregar, preventaDespachoEditar, preventaClienteResumen, deudasVigentesCliente } from './services/preventas.js';

dotenv.config();
if (!process.env.TZ) process.env.TZ = 'America/Lima';

// Debe coincidir con APP_VERSION en js/app.js y con CACHE en sw.js (subir los tres juntos en cada release)
const APP_VERSION = 'v258';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(cors({ origin: process.env.CORS_ORIGIN || '*', exposedHeaders: ['Content-Disposition', 'Content-Type', 'Content-Length'] }));
// Cabeceras de seguridad en toda respuesta de la API.
// OJO: X-Content-Type-Options/X-Frame-Options/Referrer-Policy ya los pone nginx en todas las rutas
// (incl. /api): si Express tambien los emite, el cliente recibe valores duplicados (DENY,DENY).
// Aqui solo va Cache-Control, que nginx no define para /api.
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});
// Acepta JSON aunque venga como text/plain (el frontend lo envía así para evitar preflight)
app.use(express.json({ limit: '25mb', type: ['application/json', 'text/plain'] }));
app.use(express.urlencoded({ extended: true }));

function tryParseJson(v) {
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (!s) return v;
  if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
    try { return JSON.parse(s); } catch { return v; }
  }
  return v;
}

function mergeParams(req) {
  let body = req.body;
  if (typeof body === 'string') body = tryParseJson(body);
  if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
  const merged = { ...req.query, ...body };
  for (const k of Object.keys(merged)) merged[k] = tryParseJson(merged[k]);
  return merged;
}

// Límite simple de intentos con PIN por IP (evita fuerza bruta con PINs de 4 dígitos)
const authFailures = new Map();
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_MAX = 10;
const BLOCK_MS = 10 * 60 * 1000;

function clientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}
function isAuthError(e) {
  return /pin inválido|pin requerido/i.test(String(e?.message || ''));
}
function authBlockRemaining(ip) {
  const rec = authFailures.get(ip);
  if (!rec || !rec.blockedUntil) return 0;
  const left = rec.blockedUntil - Date.now();
  return left > 0 ? left : 0;
}
function registerAuthFailure(ip) {
  const now = Date.now();
  let rec = authFailures.get(ip);
  if (!rec || now - (rec.first || 0) > FAIL_WINDOW_MS) rec = { count: 0, first: now, blockedUntil: 0 };
  rec.count += 1;
  if (rec.count >= FAIL_MAX) { rec.blockedUntil = now + BLOCK_MS; rec.count = 0; rec.first = now; }
  authFailures.set(ip, rec);
  if (authFailures.size > 2000) {
    for (const [k, v] of authFailures) {
      if (now - (v.first || 0) > FAIL_WINDOW_MS && (!v.blockedUntil || v.blockedUntil < now)) authFailures.delete(k);
    }
  }
}

async function dispatch(action, params) {
  switch (String(action || '').trim()) {
    case 'ping': return ok({ service: 'mundo-escolar-sql-api', time: new Date().toISOString(), version: APP_VERSION });
    case 'login': return ok({ usuario: await loginUser(params) });
    case 'logout': return await logoutUser(params);
    case 'reportarUbicacion': return await reportarUbicacion(params);
    case 'sessionPing': return await sessionPing(params);
    case 'registrarEventoSeguridad': return await registrarEventoSeguridad(params);
    case 'getRouteToday': return await getRouteToday(params);
    case 'listRoutes': return await listRoutes(params);
    case 'listRouteDates': return await listRouteDates(params);
    case 'getRouteById': return await getRouteById(params);
    case 'saveEntrega': return await saveEntrega(params);
    case 'finalizarRuta': return await finalizarRuta(params);
    case 'getClientDebts': return await getClientDebts(params);
    case 'listDeudores': return await listDeudores(params);
    case 'cobrarDeudas': return await cobrarDeudas(params);
    case 'registrarDeudaManual': return await registrarDeudaManual(params);
    case 'clienteEstadoCuenta': return await clienteEstadoCuenta(params);
    case 'adminSaveCargaAutoventa': return await adminSaveCargaAutoventa(params);
    case 'registrarVentaAutoventa': return await registrarVentaAutoventa(params);
    case 'anularVentaAutoventa': return await anularVentaAutoventa(params);
    case 'buscarClientes': return await buscarClientes(params);
    case 'adminDashboard': return await adminDashboard(params);
    case 'adminListRutas': return await adminListRutas(params);
    case 'adminRouteDetail': return await adminRouteDetail(params);
    case 'adminDeudas': return await adminDeudas(params);
    case 'adminDeleteDeuda': return await adminDeleteDeuda(params);
    case 'adminMovimientos': return await adminMovimientos(params);
    case 'adminListUsuarios': return await adminListUsuarios(params);
    case 'adminSaveUsuario': return await adminSaveUsuario(params);
    case 'adminKickUsuario': return await adminKickUsuario(params);
    case 'adminListClientes': return await adminListClientes(params);
    case 'adminSaveCliente': return await adminSaveCliente(params);
    case 'adminDeleteCliente': return await adminDeleteCliente(params);
    case 'adminDeleteRuta': return await adminDeleteRuta(params);
    case 'adminReopenRuta': return await adminReopenRuta(params);
    case 'adminCreateRuta': return await adminCreateRuta(params);
    case 'adminUpdateRuta': return await adminUpdateRuta(params);
    case 'adminAddEntrega': return await adminAddEntrega(params);
    case 'adminDeleteEntrega': return await adminDeleteEntrega(params);
    case 'adminReorderEntregas': return await adminReorderEntregas(params);
    case 'adminFinalizarRuta': return await adminFinalizarRuta(params);
    case 'adminListVendedores': return await adminListVendedores(params);
    case 'adminSaveVendedor': return await adminSaveVendedor(params);
    case 'adminBackup': return await adminBackup(params);
    case 'adminBackupListar': return await adminBackupListar(params);
    case 'adminBackupCrear': return await adminBackupCrear(params);
    case 'adminPresencia': return await adminPresencia(params);
    case 'adminRestore': return await adminRestore(params);
    case 'adminResetSistema': return await adminResetSistema(params);
    case 'adminDeleteMovimiento': return await adminDeleteMovimiento(params);
    case 'adminDeleteMovimientosRango': return await adminDeleteMovimientosRango(params);
    case 'adminDeleteUsuario': return await adminDeleteUsuario(params);
    case 'adminDeleteVendedor': return await adminDeleteVendedor(params);
    case 'adminActivarCobrosRuta': return await adminActivarCobrosRuta(params);
    case 'adminCajaDetalle': return await adminCajaDetalle(params);
    case 'asistenciasEmpleados': return await asistenciasEmpleados(params);
    case 'asistenciasGuardarEmpleado': return await asistenciasGuardarEmpleado(params);
    case 'asistenciasEliminarEmpleado': return await asistenciasEliminarEmpleado(params);
    case 'asistenciasDia': return await asistenciasDia(params);
    case 'asistenciasGuardarDia': return await asistenciasGuardarDia(params);
    case 'asistenciasReporte': return await asistenciasReporte(params);
    case 'asistenciasFeriados': return await asistenciasFeriados(params);
    case 'asistenciasGuardarFeriado': return await asistenciasGuardarFeriado(params);
    case 'asistenciasEliminarFeriado': return await asistenciasEliminarFeriado(params);
    case 'asistenciasEliminarRegistros': return await asistenciasEliminarRegistros(params);
    // PRE VENTAS (multiples preventas independientes)
    case 'preventasListar': return await preventasListar(params);
    case 'preventaGuardar': return await preventaGuardar(params);
    case 'preventaCerrar': return await preventaCerrar(params);
    case 'preventaReabrir': return await preventaReabrir(params);
    case 'preventaDetalle': return await preventaDetalle(params);
    case 'preventaClientes': return await preventaClientes(params);
    case 'preventaClienteResumen': return await preventaClienteResumen(params);
    case 'preventaClienteAgregar': return await preventaClienteAgregar(params);
    case 'preventaClienteCrearAgregar': return await preventaClienteCrearAgregar(params);
    case 'preventaClienteGuardar': return await preventaClienteGuardar(params);
    case 'preventaCreditos': return await preventaCreditos(params);
    case 'preventaCreditoGuardar': return await preventaCreditoGuardar(params);
    case 'preventaCreditoAnular': return await preventaCreditoAnular(params);
    case 'preventaCronograma': return await preventaCronograma(params);
    case 'preventaCuotaGuardar': return await preventaCuotaGuardar(params);
    case 'preventaCuotaEliminar': return await preventaCuotaEliminar(params);
    case 'preventaPagos': return await preventaPagos(params);
    case 'preventaPagoRegistrar': return await preventaPagoRegistrar(params);
    case 'preventaPagoAnular': return await preventaPagoAnular(params);
    case 'preventaDespachos': return await preventaDespachos(params);
    case 'preventaDespachoRegistrar': return await preventaDespachoRegistrar(params);
    case 'preventaDespachoAnular': return await preventaDespachoAnular(params);
    case 'preventaEstadoCuenta': return await preventaEstadoCuenta(params);
    case 'preventaReporteGeneral': return await preventaReporteGeneral(params);
    case 'preventaPermisos': return await preventaPermisos(params);
    case 'preventaPermisoGuardar': return await preventaPermisoGuardar(params);
    case 'preventaAuditoria': return await preventaAuditoria(params);
    case 'eventosCalendario': return await eventosCalendario(params);
    case 'preventaDespachoEditar': return await preventaDespachoEditar(params);
    case 'preventaEliminar': return await preventaEliminar(params);
    case 'preventaClienteQuitar': return await preventaClienteQuitar(params);
    case 'deudasVigentesCliente': return await deudasVigentesCliente(params);
    case 'preventaCreditoEliminar': return await preventaCreditoEliminar(params);
    default: throw new Error('Acción no soportada: ' + action);
  }
}

// Cada acción del panel exige el permiso de su sección (control total por usuario; el maestro siempre entra)
const SECCION_DE_ACCION = {
  adminDashboard: 'dashboard', adminCajaDetalle: 'dashboard', adminPresencia: 'dashboard', adminBackup: 'dashboard', adminBackupListar: 'dashboard', adminBackupCrear: 'dashboard', adminBackupArchivo: 'dashboard', adminBackupDescargar: 'dashboard', adminRestore: 'dashboard', adminResetSistema: 'dashboard', adminSistemaCompleto: 'dashboard', adminSistemaVenta: 'dashboard',
  adminListRutas: 'rutas', adminRouteDetail: 'rutas', adminCreateRuta: 'rutas', adminUpdateRuta: 'rutas', adminAddEntrega: 'rutas', adminDeleteEntrega: 'rutas', adminReorderEntregas: 'rutas', adminFinalizarRuta: 'rutas', adminReopenRuta: 'rutas', adminDeleteRuta: 'rutas', adminActivarCobrosRuta: 'rutas',
  adminSaveUsuario: 'usuarios', adminKickUsuario: 'usuarios', adminDeleteUsuario: 'usuarios',
  adminSaveVendedor: 'vendedores', adminDeleteVendedor: 'vendedores',
  adminSaveCliente: 'clientes', adminDeleteCliente: 'clientes',
  adminDeudas: 'deudas', adminDeleteDeuda: 'deudas', adminMovimientos: 'deudas', adminMovimientosDescargar: 'deudas', adminDeleteMovimiento: 'deudas', adminDeleteMovimientosRango: 'deudas',
};

app.all('/api', async (req, res) => {
  const ip = clientIp(req);
  let params = {};
  let failKey = ip;
  try {
    params = mergeParams(req);
    params._ip = ip;
    params._ua = String(req.headers['user-agent'] || '');
    const action = params.action;
    if (!action) return res.status(400).json(fail('Acción no especificada.'));
    // Anti fuerza-bruta POR CREDENCIAL (IP + PIN) en TODA acción que use el PIN, no solo login:
    // así no se puede adivinar el PIN probando por otros endpoints. Los fallos de un usuario nunca bloquean a otro que comparte red.
    failKey = `${ip}|${crypto.createHash('sha256').update(String(params.pin || '')).digest('hex').slice(0, 16)}`;
    if (action !== 'ping') {
      const blocked = authBlockRemaining(failKey);
      if (blocked > 0) {
        const mins = Math.max(1, Math.ceil(blocked / 60000));
        return res.status(429).json(fail(`Demasiados intentos fallidos con este PIN. Intenta de nuevo en ${mins} minuto(s).`));
      }
    }
    const secAccion = SECCION_DE_ACCION[action];
    if (secAccion) await requireSeccion(params, secAccion);
    if (action === 'adminSistemaCompleto') {
      const f = await adminSistemaCompleto(params);
      return res.download(f.ruta, f.nombre, () => { try { fs.unlinkSync(f.ruta); } catch (e) {} });
    }
    if (action === 'adminSistemaVenta') {
      const f = await adminSistemaVenta(params);
      return res.download(f.ruta, f.nombre, () => { try { fs.unlinkSync(f.ruta); } catch (e) {} });
    }
    if (action === 'adminBackupDescargar') {
      const f = await adminBackupArchivo(params);
      return res.download(f.ruta, f.nombre);
    }
    if (action === 'clienteEstadoCuentaDescargar') {
      const r = await clienteEstadoCuentaCSV(params);
      res.setHeader('Content-Disposition', `attachment; filename="${r.nombre}"`);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      return res.send(r.csv);
    }
    if (action === 'adminMovimientosDescargar') {
      const r = await adminMovimientosCSV(params);
      res.setHeader('Content-Disposition', `attachment; filename="${r.nombre}"`);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      return res.send(r.csv);
    }
    const result = await dispatch(action, params);
    if (action === 'login') authFailures.delete(failKey);
    res.json(result);
  } catch (e) {
    if (isAuthError(e)) registerAuthFailure(failKey);
    console.error('[api]', e);
    res.status(200).json(fail(e)); // 200 para compatibilidad con frontend actual que lee JSON ok:false
  }
});

app.get('/api/ping', async (_req, res) => res.json(await dispatch('ping', {})));

const port = Number(process.env.PORT || 3001);
app.listen(port, () => {
  console.log(`Mundo Escolar API escuchando en http://localhost:${port}`);
  console.log(`Ping: http://localhost:${port}/api/ping`);
});
