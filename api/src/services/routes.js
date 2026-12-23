import { getPool, sql } from '../db.js';
import { requireAuth } from './auth.js';
import { toNum, round2, norm, toDateStr, todayISO, parseAgregados, calcAgregadosTotals } from '../utils.js';
import { getDebtsForClients } from './debts.js';
import { getAutoventaRuta } from './autoventa.js';

function cleanStr(v, max = 0) {
  let s = String(v ?? '').trim();
  if (max > 0) s = s.slice(0, max);
  return s;
}
function parsePhones(v) {
  let arr = [];
  if (Array.isArray(v)) arr = v;
  else if (typeof v === 'string' && v.trim()) { try { const j = JSON.parse(v); if (Array.isArray(j)) arr = j; else arr = [v]; } catch { arr = v.split(/[\n,;]+/); } }
  const out = [];
  for (const x of arr) {
    if (x && typeof x === 'object') {
      const numero = cleanStr(x.numero ?? x.value ?? x.telefono ?? x.tel ?? '', 50);
      if (numero) out.push({ tipo: cleanStr(x.tipo || 'movil', 20).toLowerCase(), numero });
    } else {
      const numero = cleanStr(x, 50);
      if (numero) out.push({ tipo: 'movil', numero });
    }
  }
  const seen = new Set();
  return out.filter(p => { const k = p.tipo + '|' + p.numero; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 10);
}
function phonePrimary(telefonos) { const arr = parsePhones(telefonos); return arr[0]?.numero || ''; }

function mapEntrega(r) {
  const ag = parseAgregados(r.AGREGADOS_JSON);
  const baseB = ag.base?.bultos ?? toNum(r.TOT_B);
  const baseM = ag.base?.monto ?? toNum(r.TOT_MONT || r.MONTO_COBRAR);
  const totals = calcAgregadosTotals(baseB, baseM, ag.items);
  return {
    idEntrega: String(r.ID_ENTREGA || ''),
    row: r.ROW_NUM,
    direccion: r.DIRECCION || '',
    zona: r.ZONA || '',
    cliente: r.CLIENTE || '',
    idCliente: String(r.ID_CLIENTE || ''),
    bo: r.BO || '', a1: r.A1 || '', a2: r.A2 || '', a3: r.A3 || '',
    totB: totals.totalBultos, totMont: totals.totalMonto,
    montoCobrar: toNum(r.MONTO_COBRAR || totals.totalMonto),
    ajusteMonto: r.AJUSTE_MONTO != null ? toNum(r.AJUSTE_MONTO) : 0, ajusteTipo: r.AJUSTE_TIPO || '', ajusteMotivo: r.AJUSTE_MOTIVO || '',
    vueltoMonto: r.VUELTO_MONTO != null ? toNum(r.VUELTO_MONTO) : 0, vueltoVia: r.VUELTO_VIA || '', vueltoNota: r.VUELTO_NOTA || '', recibidoEfectivo: r.RECIBIDO_EFECTIVO != null ? toNum(r.RECIBIDO_EFECTIVO) : null,
    baseBultos: totals.baseBultos, baseMonto: totals.baseMonto,
    agregados: ag.items, agregadosBultos: totals.addBultos, agregadosMonto: totals.addMonto,
    vend: r.VEND || '',
    observacion: r.OBSERVACION || '',
    efectivo: toNum(r.EFECTIVO), yape: toNum(r.YAPE), transferencia: toNum(r.TRANSFERENCIA),
    totalPagadoHoy: toNum(r.TOTAL_PAGADO_HOY),
    saldoEntregaHoy: toNum(r.SALDO_ENTREGA_HOY),
    deudaGeneradaHoy: toNum(r.DEUDA_GENERADA_HOY),
    venceDeuda: toDateStr(r.VENCE_DEUDA),
    cobroDeudaAnterior: toNum(r.COBRO_DEUDA_ANTERIOR),
    cobroDeudaEfectivo: toNum(r.COBRO_DEUDA_EFECTIVO),
    cobroDeudaYape: toNum(r.COBRO_DEUDA_YAPE),
    cobroDeudaTransferencia: toNum(r.COBRO_DEUDA_TRANSFERENCIA),
    detalleCobroDeuda: r.DETALLE_COBRO_DEUDA || '',
    estadoEntrega: String(r.ESTADO_ENTREGA || 'PENDIENTE').toUpperCase(),
    esSoloCobro: !!r.ES_SOLO_COBRO, idDeudaCobro: String(r.ID_DEUDA_COBRO || ''),
    idsCobro: (() => { try { const a = JSON.parse(r.IDS_COBRO || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } })(),
    idDeudaGenerada: String(r.ID_DEUDA_GENERADA || ''),
    ultimaEdicion: r.ULTIMA_EDICION,
    editadoPor: r.EDITADO_POR || '',
  };
}

function calcTotales(entregas) {
  const t = { bultos:0,monto:0,efectivo:0,yape:0,transferencia:0,cobroDeudaEfectivo:0,cobroDeudaYape:0,cobroDeudaTransferencia:0 };
  for (const e of entregas) {
    t.bultos = round2(t.bultos + toNum(e.totB));
    t.monto = round2(t.monto + toNum(e.montoCobrar));
    t.efectivo = round2(t.efectivo + toNum(e.efectivo));
    t.yape = round2(t.yape + toNum(e.yape));
    t.transferencia = round2(t.transferencia + toNum(e.transferencia));
    t.cobroDeudaEfectivo = round2(t.cobroDeudaEfectivo + toNum(e.cobroDeudaEfectivo));
    t.cobroDeudaYape = round2(t.cobroDeudaYape + toNum(e.cobroDeudaYape));
    t.cobroDeudaTransferencia = round2(t.cobroDeudaTransferencia + toNum(e.cobroDeudaTransferencia));
  }
  t.recaudadoTotal = round2(t.efectivo+t.yape+t.transferencia+t.cobroDeudaEfectivo+t.cobroDeudaYape+t.cobroDeudaTransferencia);
  return t;
}

async function assertRouteAssigned(pool, route, user) {
  if (!route) throw new Error('Ruta no encontrada.');
  const estado = norm(route.ESTADO);
  if (estado === 'ANULADA') throw new Error('Esta ruta está anulada.');
  const userId = String(user.id || '').trim();
  const routeUserId = String(route.ID_USUARIO || '').trim();
  const userConductor = norm(user.conductorHoja || user.nombre);
  const routeConductor = norm(route.CONDUCTOR);
  const matchUser = userId && routeUserId && userId === routeUserId;
  const matchCond = !routeUserId && userConductor && routeConductor === userConductor;
  if (!(matchUser || matchCond)) throw new Error('No autorizado: esta ruta no está asignada a tu usuario.');
}

async function getRoutePayloadByRow(pool, routeRow, user) {
  const hasZona = (await pool.request().query("SELECT COL_LENGTH('dbo.ENTREGAS','ZONA') AS c")).recordset[0]?.c != null;
  const hasZonaCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ZONA') AS c")).recordset[0]?.c != null;
  const hasVendNombre = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ID_VENDEDOR') AS c")).recordset[0]?.c != null;
  const hasTelCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','TELEFONO') AS c")).recordset[0]?.c != null;
  const hasTelsCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','TELEFONOS_JSON') AS c")).recordset[0]?.c != null;
  const er = await pool.request().input('idRuta', sql.NVarChar(100), routeRow.ID_RUTA)
    .query(`SELECT e.*, ${hasZonaCli ? 'c.ZONA' : 'NULL'} AS CLIENTE_ZONA, c.DIRECCION AS CLIENTE_DIRECCION, ${hasTelCli ? 'c.TELEFONO' : 'NULL'} AS CLIENTE_TELEFONO${hasTelsCli ? ', c.TELEFONOS_JSON AS CLIENTE_TELEFONOS_JSON' : ''}${hasVendNombre ? ', v.NOMBRE AS VENDEDOR_CLIENTE' : ', NULL AS VENDEDOR_CLIENTE'}
            FROM dbo.ENTREGAS e
            LEFT JOIN dbo.CLIENTES c ON c.ID_CLIENTE = e.ID_CLIENTE
            ${hasVendNombre ? 'LEFT JOIN dbo.VENDEDORES v ON v.ID_VENDEDOR = c.ID_VENDEDOR' : ''}
            WHERE e.ID_RUTA=@idRuta ORDER BY ISNULL(e.ROW_NUM,999999), e.ID_ENTREGA`);
  const entregas = er.recordset.map(r => {
    const m = mapEntrega(r);
    m.direccion = m.direccion || r.CLIENTE_DIRECCION || '';
    m.zona = m.zona || r.CLIENTE_ZONA || r.ZONA || '';
    m.vend = m.vend || r.VENDEDOR_CLIENTE || '';
    const telefonos = parsePhones(hasTelsCli ? r.CLIENTE_TELEFONOS_JSON : r.CLIENTE_TELEFONO);
    if (!telefonos.length && r.CLIENTE_TELEFONO) telefonos.push({ tipo: 'movil', numero: cleanStr(r.CLIENTE_TELEFONO, 50) });
    m.telefono = m.telefono || phonePrimary(telefonos) || cleanStr(r.CLIENTE_TELEFONO, 50) || '';
    return m;
  });
  const ids = [...new Set(entregas.map(e => e.idCliente).filter(Boolean))];
  const deudasPorCliente = (ids.length && user.puedeVerDeudas !== false) ? await getDebtsForClients(pool, ids) : {};
  const autoventa = await getAutoventaRuta(pool, routeRow.ID_RUTA);
  const totales = calcTotales(entregas);
  // La autoventa recaudada tambien es dinero de la ruta: suma al total general, con su desglose propio
  totales.autoventaEfectivo = round2(autoventa.totales.efectivo || 0);
  totales.autoventaYape = round2(autoventa.totales.yape || 0);
  totales.autoventaTransferencia = round2(autoventa.totales.transferencia || 0);
  totales.autoventaTotal = round2(autoventa.totales.totalVendido || 0);
  totales.autoventaNVentas = Number(autoventa.totales.nVentas || 0);
  totales.recaudadoTotal = round2(totales.recaudadoTotal + totales.autoventaTotal);
  return {
    ok: true,
    usuario: user,
    ruta: {
      idRuta: String(routeRow.ID_RUTA), fecha: toDateStr(routeRow.FECHA), conductor: routeRow.CONDUCTOR || '',
      idUsuario: String(routeRow.ID_USUARIO || ''), spreadsheetId: routeRow.SPREADSHEET_ID || '',
      spreadsheetUrl: routeRow.SPREADSHEET_URL || '', hoja: routeRow.HOJA || '', estado: String(routeRow.ESTADO || ''), cobrosTemporales: Number(routeRow.COBROS_TEMPORALES_ACTIVOS || 0) === 1,
    },
    entregas,
    deudasPorCliente,
    totales,
    autoventa,
  };
}

export async function getRouteToday(params) {
  const user = await requireAuth(params);
  const fecha = toDateStr(params.fecha) || todayISO();
  const hoyB = todayISO();
  if (fecha && fecha < hoyB && user.puedeVerRutasAntiguas === false) {
    return { ok: true, usuario: user, ruta: null, entregas: [], deudasPorCliente: {}, totales: null, rutasHoy: [], sinRuta: true, sinPermiso: 'ANTIGUAS', fecha };
  }
  if (fecha && fecha > hoyB && user.puedeVerRutasFuturas === false) {
    return { ok: true, usuario: user, ruta: null, entregas: [], deudasPorCliente: {}, totales: null, rutasHoy: [], sinRuta: true, sinPermiso: 'FUTURAS', fecha };
  }
  const requestedId = String(params.idRuta || params.ruta?.idRuta || '').trim();
  const pool = await getPool();
  const rr = await pool.request()
    .input('fecha', sql.Date, fecha)
    .input('idUsuario', sql.NVarChar(50), user.id)
    .input('conductor', sql.NVarChar(150), user.conductorHoja || user.nombre || '')
    .query(`
      SELECT r.*, ISNULL(e.TOTAL_ENTREGAS_CALC,0) AS TOTAL_ENTREGAS_CALC
      FROM dbo.INDICE_RUTAS r
      OUTER APPLY (SELECT COUNT(*) AS TOTAL_ENTREGAS_CALC FROM dbo.ENTREGAS WHERE ID_RUTA=r.ID_RUTA) e
      WHERE r.FECHA = @fecha AND UPPER(r.ESTADO) <> 'ANULADA'
        AND (
          (r.ID_USUARIO IS NOT NULL AND LTRIM(RTRIM(r.ID_USUARIO)) <> '' AND r.ID_USUARIO = @idUsuario)
          OR ((r.ID_USUARIO IS NULL OR LTRIM(RTRIM(r.ID_USUARIO)) = '') AND UPPER(LTRIM(RTRIM(r.CONDUCTOR))) = UPPER(LTRIM(RTRIM(@conductor))))
        )
      ORDER BY CASE WHEN UPPER(r.ESTADO) IN ('FINALIZADA','CERRADA') THEN 1 ELSE 0 END, r.CREADO_EN ASC, r.ID_RUTA ASC
    `);
  const rows = rr.recordset || [];
  if (!rows.length) {
    // Sin ruta en la fecha pedida: en la carga inicial (permitirReciente) se muestra la ruta
    // abierta mas reciente del repartidor (p. ej. la de ayer que quedo sin finalizar), para que
    // el trabajo pendiente no quede invisible al dia siguiente. Solo aplica sin idRuta explicito.
    const permitirReciente = requestedId ? false : (params.permitirReciente === true || params.permitirReciente === 'true' || params.permitirReciente === 1 || params.permitirReciente === '1');
    if (permitirReciente) {
      const soloAbiertas = user.puedeVerRutasAntiguas === false;
      const fr = await pool.request()
        .input('fecha', sql.Date, fecha)
        .input('idUsuario', sql.NVarChar(50), user.id)
        .input('conductor', sql.NVarChar(150), user.conductorHoja || user.nombre || '')
        .query(`
          SELECT TOP 1 r.*, ISNULL(e.TOTAL_ENTREGAS_CALC,0) AS TOTAL_ENTREGAS_CALC
          FROM dbo.INDICE_RUTAS r
          OUTER APPLY (SELECT COUNT(*) AS TOTAL_ENTREGAS_CALC FROM dbo.ENTREGAS WHERE ID_RUTA=r.ID_RUTA) e
          WHERE r.FECHA < @fecha AND UPPER(r.ESTADO) <> 'ANULADA'
            ${soloAbiertas ? "AND UPPER(ISNULL(r.ESTADO,'')) NOT IN ('FINALIZADA','CERRADA')" : ""}
            AND (
              (r.ID_USUARIO IS NOT NULL AND LTRIM(RTRIM(r.ID_USUARIO)) <> '' AND r.ID_USUARIO = @idUsuario)
              OR ((r.ID_USUARIO IS NULL OR LTRIM(RTRIM(r.ID_USUARIO)) = '') AND UPPER(LTRIM(RTRIM(r.CONDUCTOR))) = UPPER(LTRIM(RTRIM(@conductor))))
            )
          ORDER BY CASE WHEN UPPER(r.ESTADO) IN ('FINALIZADA','CERRADA') THEN 1 ELSE 0 END, r.FECHA DESC, r.CREADO_EN DESC
        `);
      const frRow = (fr.recordset || [])[0];
      if (frRow) {
        await assertRouteAssigned(pool, frRow, user);
        const payload = await getRoutePayloadByRow(pool, frRow, user);
        payload.rutaReciente = true;
        payload.fechaSolicitada = fecha;
        payload.rutasHoy = [{ idRuta: String(frRow.ID_RUTA), fecha: toDateStr(frRow.FECHA), conductor: frRow.CONDUCTOR || '', idUsuario: String(frRow.ID_USUARIO || ''), hoja: frRow.HOJA || '', estado: String(frRow.ESTADO || ''), totalEntregas: Number(frRow.TOTAL_ENTREGAS_CALC ?? 0) }];
        return payload;
      }
    }
    return { ok: true, usuario: user, ruta: null, entregas: [], deudasPorCliente: {}, totales: null, rutasHoy: [], sinRuta: true, fecha };
  }
  const rutasHoy = rows.map(r => ({
    idRuta: String(r.ID_RUTA),
    fecha: toDateStr(r.FECHA),
    conductor: r.CONDUCTOR || '',
    idUsuario: String(r.ID_USUARIO || ''),
    hoja: r.HOJA || '',
    estado: String(r.ESTADO || ''),
    totalEntregas: Number(r.TOTAL_ENTREGAS_CALC ?? r.TOTAL_ENTREGAS ?? 0)
  }));
  let selected = rows.find(r => String(r.ID_RUTA) === requestedId);
  if (!selected) selected = rows.find(r => !['FINALIZADA','CERRADA'].includes(norm(r.ESTADO))) || rows[0];
  await assertRouteAssigned(pool, selected, user);
  const payload = await getRoutePayloadByRow(pool, selected, user);
  payload.rutasHoy = rutasHoy;
  return payload;
}

export async function listRoutes(params) {
  const user = await requireAuth(params);
  const limit = Math.max(1, Math.min(30, Number(params.limit || 15)));
  const pool = await getPool();
  const rr = await pool.request()
    .input('idUsuario', sql.NVarChar(50), user.id)
    .input('conductor', sql.NVarChar(150), user.conductorHoja || user.nombre || '')
    .input('limit', sql.Int, limit)
    .input('hoy', sql.Date, todayISO())
    .input('verAnt', sql.Bit, user.puedeVerRutasAntiguas === false ? 0 : 1)
    .input('verFut', sql.Bit, user.puedeVerRutasFuturas === false ? 0 : 1)
    .query(`
      SELECT TOP (@limit) ID_RUTA, FECHA, CONDUCTOR, ID_USUARIO, HOJA, ESTADO
      FROM dbo.INDICE_RUTAS
      WHERE UPPER(ESTADO) <> 'ANULADA' AND (@verAnt=1 OR FECHA >= @hoy) AND (@verFut=1 OR FECHA <= @hoy) AND (
        (ID_USUARIO IS NOT NULL AND LTRIM(RTRIM(ID_USUARIO)) <> '' AND ID_USUARIO=@idUsuario)
        OR ((ID_USUARIO IS NULL OR LTRIM(RTRIM(ID_USUARIO))='') AND UPPER(LTRIM(RTRIM(CONDUCTOR)))=UPPER(LTRIM(RTRIM(@conductor))))
      )
      ORDER BY FECHA DESC, CREADO_EN DESC
    `);
  return { ok: true, rutas: rr.recordset.map(r => ({ idRuta: r.ID_RUTA, fecha: toDateStr(r.FECHA), conductor: r.CONDUCTOR, idUsuario: r.ID_USUARIO, hoja: r.HOJA, estado: r.ESTADO })) };
}

export async function listRouteDates(params) {
  const user = await requireAuth(params);
  const pool = await getPool();
  const hoy = todayISO();
  let desde = toDateStr(params.desde || params.fechaDesde) || (hoy.slice(0, 8) + '01');
  let hasta = toDateStr(params.hasta || params.fechaHasta) || hoy;
  if (hasta < desde) [desde, hasta] = [hasta, desde];
  const maxHasta = new Date(desde + 'T12:00:00Z');
  maxHasta.setUTCDate(maxHasta.getUTCDate() + 119);
  const maxHastaStr = toDateStr(maxHasta.toISOString().slice(0, 10));
  if (hasta > maxHastaStr) hasta = maxHastaStr;
  const isAdmin = String(user.rol || '').toUpperCase() === 'ADMIN';
  const req = pool.request()
    .input('desde', sql.Date, desde)
    .input('hasta', sql.Date, hasta)
    .input('hoy', sql.Date, hoy);
  let ownFilter = '';
  if (!isAdmin) {
    req.input('idUsuario', sql.NVarChar(50), user.id)
       .input('conductor', sql.NVarChar(150), user.conductorHoja || user.nombre || '')
       .input('verAnt', sql.Bit, user.puedeVerRutasAntiguas === false ? 0 : 1)
       .input('verFut', sql.Bit, user.puedeVerRutasFuturas === false ? 0 : 1);
    ownFilter = `AND (@verAnt=1 OR FECHA >= @hoy) AND (@verFut=1 OR FECHA <= @hoy) AND (
      (ID_USUARIO IS NOT NULL AND LTRIM(RTRIM(ID_USUARIO)) <> '' AND ID_USUARIO=@idUsuario)
      OR ((ID_USUARIO IS NULL OR LTRIM(RTRIM(ID_USUARIO))='') AND UPPER(LTRIM(RTRIM(CONDUCTOR)))=UPPER(LTRIM(RTRIM(@conductor))))
    )`;
  }
  const r = await req.query(`
    SELECT CAST(FECHA AS DATE) AS FECHA, COUNT(*) AS TOTAL,
           SUM(CASE WHEN UPPER(ISNULL(ESTADO,'')) NOT IN ('FINALIZADA','CERRADA') THEN 1 ELSE 0 END) AS ABIERTAS
    FROM dbo.INDICE_RUTAS
    WHERE FECHA >= @desde AND FECHA <= @hasta AND UPPER(ISNULL(ESTADO,'')) <> 'ANULADA'
      ${ownFilter}
    GROUP BY CAST(FECHA AS DATE)
    ORDER BY FECHA ASC
  `);
  return {
    ok: true, desde, hasta, esAdmin: isAdmin,
    fechas: r.recordset.map(x => ({ fecha: toDateStr(x.FECHA), total: Number(x.TOTAL || 0), abiertas: Number(x.ABIERTAS || 0) })).filter(x => x.fecha)
  };
}

export async function getRouteById(params) {
  const user = await requireAuth(params);
  const idRuta = String(params.idRuta || params.ruta?.idRuta || '').trim();
  if (!idRuta) throw new Error('Falta el identificador de la ruta.');
  const pool = await getPool();
  const rr = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).query(`SELECT TOP 1 * FROM dbo.INDICE_RUTAS WHERE ID_RUTA=@idRuta`);
  const route = rr.recordset[0];
  if (!route) throw new Error('Ruta no encontrada.');
  const hoyB = todayISO();
  const fRuta = toDateStr(route.FECHA);
  if (fRuta && fRuta < hoyB && user.puedeVerRutasAntiguas === false) throw new Error('No tienes permiso para ver rutas antiguas.');
  if (fRuta && fRuta > hoyB && user.puedeVerRutasFuturas === false) throw new Error('No tienes permiso para ver rutas futuras.');
  await assertRouteAssigned(pool, route, user);
  return getRoutePayloadByRow(pool, route, user);
}