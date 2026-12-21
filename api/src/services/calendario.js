import { getPool, sql } from '../db.js';
import { requireAuth } from './auth.js';
import { toNum, round2, toDateStr } from '../utils.js';

// Eventos del calendario (los mismos para cualquier campo de fecha del sistema):
// rutas de la fecha (el repartidor solo ve las suyas), feriados, e inicio/fin de preventas y cuotas por vencer
// (esto ultimo solo para administradores con acceso al modulo PRE VENTAS).
export async function eventosCalendario(params = {}) {
  const user = await requireAuth(params);
  const pool = await getPool();
  const desde = toDateStr(params.desde || '');
  const hasta = toDateStr(params.hasta || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) throw new Error('Rango de fechas inválido.');
  if (hasta < desde) throw new Error('El rango de fechas está invertido.');
  const dias = Math.round((Date.parse(hasta + 'T12:00:00Z') - Date.parse(desde + 'T12:00:00Z')) / 86400000) + 1;
  if (dias > 62) throw new Error('El calendario admite hasta 62 días por consulta.');
  const esAdmin = String(user.rol || '').toUpperCase() === 'ADMIN';
  const eventos = [];

  // Rutas del periodo
  const reqR = pool.request().input('d', sql.Date, desde).input('h', sql.Date, hasta);
  let whereR = '';
  if (!esAdmin) {
    reqR.input('idU', sql.NVarChar(50), String(user.id || '')).input('cond', sql.NVarChar(150), user.conductorHoja || user.nombre || '');
    whereR = "AND (ID_USUARIO=@idU OR ((ID_USUARIO IS NULL OR LTRIM(RTRIM(ID_USUARIO))='') AND UPPER(LTRIM(RTRIM(CONDUCTOR)))=UPPER(LTRIM(RTRIM(@cond)))))";
  }
  try {
    const rR = await reqR.query(`SELECT TOP 300 ID_RUTA, FECHA, CONDUCTOR, ESTADO, ISNULL(TOTAL_ENTREGAS,0) AS TOTAL_ENTREGAS FROM dbo.INDICE_RUTAS WHERE FECHA>=@d AND FECHA<=@h ${whereR} ORDER BY FECHA ASC, ID_RUTA ASC`);
    for (const r of rR.recordset) eventos.push({ fecha: toDateStr(r.FECHA), tipo: 'RUTA', titulo: `Ruta ${r.ID_RUTA}`, detalle: `${r.CONDUCTOR || ''} · ${r.ESTADO || ''} · ${r.TOTAL_ENTREGAS} pedido(s)`, accion: 'ruta', idRuta: r.ID_RUTA });
  } catch (e) {}

  // Feriados nacionales
  try {
    const rF = await pool.request().input('d', sql.Date, desde).input('h', sql.Date, hasta).query('SELECT TOP 100 FECHA, NOMBRE FROM dbo.FERIADOS_ASISTENCIA WHERE FECHA>=@d AND FECHA<=@h ORDER BY FECHA');
    for (const f of rF.recordset) eventos.push({ fecha: toDateStr(f.FECHA), tipo: 'FERIADO', titulo: `Feriado: ${f.NOMBRE || ''}`, detalle: 'Día no laborable', accion: esAdmin ? 'feriado' : '' });
  } catch (e) {}

  // Asistencias ya registradas: solo para quien puede ver la sección (el maestro siempre)
  if (esAdmin) {
    try {
      const uA = (await pool.request().input('id', sql.NVarChar(50), String(user.id)).query('SELECT TOP 1 ES_ADMIN_MAESTRO, PUEDE_VER_ASISTENCIAS FROM dbo.USUARIOS WHERE ID_USUARIO=@id')).recordset[0];
      const puedeAsis = Number(uA?.ES_ADMIN_MAESTRO || 0) === 1 || Number(uA?.PUEDE_VER_ASISTENCIAS || 0) === 1;
      if (puedeAsis) {
        const rA = await pool.request().input('d', sql.Date, desde).input('h', sql.Date, hasta).query(`
          SELECT CONVERT(date, FECHA) AS FECHA, COUNT(*) AS N,
                 SUM(CASE WHEN UPPER(ISNULL(ESTADO,''))='PRESENTE' THEN 1 ELSE 0 END) AS PRESENTES,
                 SUM(CASE WHEN UPPER(ISNULL(ESTADO,''))='TARDANZA' THEN 1 ELSE 0 END) AS TARDANZAS,
                 SUM(CASE WHEN UPPER(ISNULL(ESTADO,''))='FALTA' THEN 1 ELSE 0 END) AS FALTAS
          FROM dbo.REGISTROS_ASISTENCIA WHERE FECHA>=@d AND FECHA<=@h
          GROUP BY CONVERT(date, FECHA) ORDER BY CONVERT(date, FECHA)`);
        for (const a of rA.recordset) eventos.push({ fecha: toDateStr(a.FECHA), tipo: 'ASISTENCIA', titulo: `Asistencias registradas: ${a.N}`, detalle: `Presentes ${a.PRESENTES || 0} · Tardanzas ${a.TARDANZAS || 0}${Number(a.FALTAS || 0) ? ` · Faltas ${a.FALTAS}` : ''}`, accion: 'asistencia' });
      }
    } catch (e) {}
  }

  // Preventas (inicio/fin) y cuotas por vencer: solo con acceso al modulo
  if (esAdmin) {
    let maestro = false, general = false;
    try {
      const u = (await pool.request().input('id', sql.NVarChar(50), String(user.id)).query('SELECT TOP 1 ES_ADMIN_MAESTRO, PUEDE_VER_PREVENTAS FROM dbo.USUARIOS WHERE ID_USUARIO=@id')).recordset[0];
      maestro = Number(u?.ES_ADMIN_MAESTRO || 0) === 1;
      general = maestro || Number(u?.PUEDE_VER_PREVENTAS || 0) === 1;
    } catch (e) {}
    if (general) {
      const acceso = maestro ? '' : ' AND EXISTS (SELECT 1 FROM dbo.PERMISOS_PREVENTA pe WHERE pe.ID_PREVENTA=pv.ID_PREVENTA AND pe.ID_USUARIO=@u AND pe.PUEDE_VER=1)';
      const reqP = pool.request().input('d', sql.Date, desde).input('h', sql.Date, hasta);
      if (!maestro) reqP.input('u', sql.NVarChar(50), String(user.id));
      try {
        const rP = await reqP.query(`SELECT TOP 200 ID_PREVENTA, CODIGO, NOMBRE, FECHA_INICIO, FECHA_FIN FROM dbo.PREVENTAS pv WHERE ((FECHA_INICIO>=@d AND FECHA_INICIO<=@h) OR (FECHA_FIN>=@d AND FECHA_FIN<=@h))${acceso} ORDER BY FECHA_INICIO`);
        for (const p of rP.recordset) {
          const fi = toDateStr(p.FECHA_INICIO), ff = toDateStr(p.FECHA_FIN);
          if (fi && fi >= desde && fi <= hasta) eventos.push({ fecha: fi, tipo: 'PREVENTA', titulo: `Inicio preventa ${p.CODIGO}`, detalle: p.NOMBRE || '', accion: 'preventa', idPreventa: p.ID_PREVENTA });
          if (ff && ff >= desde && ff <= hasta && ff !== fi) eventos.push({ fecha: ff, tipo: 'PREVENTA', titulo: `Fin preventa ${p.CODIGO}`, detalle: p.NOMBRE || '', accion: 'preventa', idPreventa: p.ID_PREVENTA });
        }
      } catch (e) {}
      const reqC = pool.request().input('d', sql.Date, desde).input('h', sql.Date, hasta);
      if (!maestro) reqC.input('u', sql.NVarChar(50), String(user.id));
      try {
        const rC = await reqC.query(`SELECT TOP 300 c.ID_CUOTA, c.ID_PREVENTA, c.FECHA_VENCIMIENTO, c.NUM_CUOTA, c.MONTO_PROGRAMADO, cli.NOMBRE AS CLIENTE, pv.CODIGO FROM dbo.CRONOGRAMA_PREVENTA c INNER JOIN dbo.PREVENTAS pv ON pv.ID_PREVENTA=c.ID_PREVENTA INNER JOIN dbo.CLIENTES cli ON cli.ID_CLIENTE=c.ID_CLIENTE WHERE c.FECHA_VENCIMIENTO>=@d AND c.FECHA_VENCIMIENTO<=@h${acceso} ORDER BY c.FECHA_VENCIMIENTO`);
        for (const c of rC.recordset) eventos.push({ fecha: toDateStr(c.FECHA_VENCIMIENTO), tipo: 'CUOTA', titulo: `Vence cuota #${c.NUM_CUOTA} · ${c.CLIENTE}`, detalle: `${c.CODIGO} · S/ ${round2(toNum(c.MONTO_PROGRAMADO)).toFixed(2)}`, accion: 'cuota', idPreventa: c.ID_PREVENTA });
      } catch (e) {}
    }
  }

  eventos.sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : 0));
  return { ok: true, desde, hasta, eventos };
}
