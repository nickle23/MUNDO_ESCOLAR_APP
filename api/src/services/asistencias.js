import { getPool, sql } from '../db.js';
import { requireAuth } from './auth.js';
import { toNum, round2, toDateStr, todayISO } from '../utils.js';

// ===== ASISTENCIAS (solo admin maestro; el maestro puede activar el permiso por usuario en Usuarios) =====
function cleanStr(v, max = 200) { return String(v ?? '').trim().slice(0, max); }
function esAdmin(user) { return String(user.rol || '').toUpperCase() === 'ADMIN'; }

async function puedeAsistencias(pool, user) {
  if (!esAdmin(user)) return false;
  try {
    const r = await pool.request().input('id', sql.NVarChar(50), String(user.id || ''))
      .query('SELECT TOP 1 ES_ADMIN_MAESTRO, PUEDE_VER_ASISTENCIAS FROM dbo.USUARIOS WHERE ID_USUARIO=@id');
    const row = r.recordset[0];
    if (!row) return false;
    if (Number(row.ES_ADMIN_MAESTRO || 0) === 1) return true;
    return Number(row.PUEDE_VER_ASISTENCIAS || 0) === 1;
  } catch (e) { return false; }
}

async function assertPuedeAsistencias(pool, user) {
  if (!esAdmin(user)) throw new Error('No autorizado: se requiere rol ADMIN.');
  if (!(await puedeAsistencias(pool, user))) throw new Error('No tienes permiso para ver la sección Asistencias. Pídele al admin maestro que la active en Usuarios.');
}

function horaVal(v, campo) {
  const s = cleanStr(v ?? '', 11);
  if (!s) return null;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) throw new Error(`Hora inválida en ${campo}: "${s}" (usa formato HH:mm, ejemplo 08:05).`);
  return s;
}

export function diaSemana(fechaISO) {
  try {
    const s = new Intl.DateTimeFormat('es-PE', { timeZone: 'UTC', weekday: 'long' }).format(new Date(fechaISO + 'T12:00:00Z'));
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
  } catch (e) { return ''; }
}

function mapEmpleado(r) {
  return {
    idEmpleado: r.ID_EMPLEADO, nombre: r.NOMBRE || '', cargo: r.CARGO || '', jornada: r.JORNADA || '', dni: r.DNI || '', direccion: r.DIRECCION || '',
    horaEntradaProg: r.HORA_ENTRADA_PROG || '', horaSalidaProg: r.HORA_SALIDA_PROG || '',
    telefono: r.TELEFONO || '', activo: !!r.ACTIVO, notas: r.NOTAS || ''
  };
}

function mapRegistro(r) {
  const fecha = toDateStr(r.FECHA);
  return {
    idRegistro: r.ID_REGISTRO || null, idEmpleado: r.ID_EMPLEADO, nombre: r.NOMBRE || '', cargo: r.CARGO || '', jornada: r.JORNADA || '', activo: r.ACTIVO === undefined ? true : !!r.ACTIVO,
    fecha, dia: diaSemana(fecha),
    horaIngreso: r.HORA_INGRESO || '', horaInicioBreak: r.HORA_INICIO_BREAK || '', horaFinBreak: r.HORA_FIN_BREAK || '', horaSalida: r.HORA_SALIDA || '',
    observacion: r.OBSERVACION || ''
  };
}

async function nextEmpleadoId(pool) {
  const r = await pool.request().query("SELECT ID_EMPLEADO AS id FROM dbo.EMPLEADOS_ASISTENCIA WHERE ID_EMPLEADO LIKE 'EMP%'");
  let maxN = 0;
  for (const row of r.recordset) { const m = String(row.id || '').match(/(\d+)$/); if (m) maxN = Math.max(maxN, parseInt(m[1], 10)); }
  return 'EMP' + String(maxN + 1).padStart(3, '0');
}

function validarHorasReg(reg) {
  if (reg.horaInicioBreak && reg.horaFinBreak && reg.horaFinBreak < reg.horaInicioBreak) throw new Error('La hora de fin de break no puede ser anterior a la hora de inicio de break.');
  if (reg.horaIngreso && reg.horaSalida && reg.horaSalida < reg.horaIngreso) throw new Error('La hora de salida no puede ser anterior a la hora de ingreso.');
}

export async function asistenciasEmpleados(params) {
  const user = await requireAuth(params);
  const pool = await getPool();
  await assertPuedeAsistencias(pool, user);
  const r = await pool.request().query('SELECT * FROM dbo.EMPLEADOS_ASISTENCIA ORDER BY ACTIVO DESC, NOMBRE ASC');
  return { ok: true, empleados: r.recordset.map(mapEmpleado) };
}

export async function asistenciasGuardarEmpleado(params) {
  const user = await requireAuth(params);
  const pool = await getPool();
  await assertPuedeAsistencias(pool, user);
  const emp = params.empleado && typeof params.empleado === 'object' ? params.empleado : params;
  let idEmpleado = cleanStr(emp.idEmpleado || params.idEmpleado, 50);
  const nombre = cleanStr(emp.nombre, 200);
  if (!nombre) throw new Error('El nombre del empleado es obligatorio.');
  const dni = cleanStr(emp.dni, 15);
  if (!dni) throw new Error('El DNI del empleado es obligatorio.');
  if (!/^\d{8}$/.test(dni)) throw new Error('El DNI debe tener exactamente 8 dígitos.');
  const direccion = cleanStr(emp.direccion, 300);
  if (!direccion) throw new Error('La dirección del empleado es obligatoria.');
  const cargo = cleanStr(emp.cargo, 150);
  const jornada = cleanStr(emp.jornada, 100) || 'Completa';
  const horaEntradaProg = horaVal(emp.horaEntradaProg, 'hora de entrada programada');
  const horaSalidaProg = horaVal(emp.horaSalidaProg, 'hora de salida programada');
  const telefono = cleanStr(emp.telefono, 50);
  const notas = cleanStr(emp.notas, 500);
  const activo = emp.activo === false || String(emp.activo) === '0' ? 0 : 1;
  if (!idEmpleado) idEmpleado = await nextEmpleadoId(pool);
  const ex = await pool.request().input('id', sql.NVarChar(50), idEmpleado).query('SELECT TOP 1 ID_EMPLEADO FROM dbo.EMPLEADOS_ASISTENCIA WHERE ID_EMPLEADO=@id');
  const req = pool.request()
    .input('id', sql.NVarChar(50), idEmpleado).input('nombre', sql.NVarChar(200), nombre)
    .input('cargo', sql.NVarChar(150), cargo || null).input('jornada', sql.NVarChar(100), jornada)
    .input('hep', sql.NVarChar(11), horaEntradaProg).input('hsp', sql.NVarChar(11), horaSalidaProg)
    .input('tel', sql.NVarChar(50), telefono || null).input('activo', sql.Bit, activo).input('notas', sql.NVarChar(500), notas || null)
    .input('dni', sql.NVarChar(15), dni).input('dir', sql.NVarChar(300), direccion);
  if (ex.recordset[0]) {
    await req.query('UPDATE dbo.EMPLEADOS_ASISTENCIA SET NOMBRE=@nombre, CARGO=@cargo, JORNADA=@jornada, HORA_ENTRADA_PROG=@hep, HORA_SALIDA_PROG=@hsp, TELEFONO=@tel, ACTIVO=@activo, NOTAS=@notas, DNI=@dni, DIRECCION=@dir, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_EMPLEADO=@id');
  } else {
    await req.query('INSERT INTO dbo.EMPLEADOS_ASISTENCIA (ID_EMPLEADO,NOMBRE,CARGO,JORNADA,HORA_ENTRADA_PROG,HORA_SALIDA_PROG,TELEFONO,ACTIVO,NOTAS,DNI,DIRECCION) VALUES (@id,@nombre,@cargo,@jornada,@hep,@hsp,@tel,@activo,@notas,@dni,@dir)');
  }
  return { ok: true, idEmpleado };
}

export async function asistenciasEliminarEmpleado(params) {
  const user = await requireAuth(params);
  const pool = await getPool();
  await assertPuedeAsistencias(pool, user);
  const idEmpleado = cleanStr(params.idEmpleado, 50);
  if (!idEmpleado) throw new Error('Falta el empleado.');
  const cnt = await pool.request().input('id', sql.NVarChar(50), idEmpleado).query('SELECT COUNT(*) AS n FROM dbo.REGISTROS_ASISTENCIA WHERE ID_EMPLEADO=@id');
  if (Number(cnt.recordset[0]?.n || 0) > 0) throw new Error('Este empleado ya tiene registros de asistencia: no se puede eliminar. Desactívalo en su lugar.');
  await pool.request().input('id', sql.NVarChar(50), idEmpleado).query('DELETE FROM dbo.EMPLEADOS_ASISTENCIA WHERE ID_EMPLEADO=@id');
  return { ok: true, idEmpleado };
}

function fechaValida(v) { const f = toDateStr(v || ''); if (!/^\d{4}-\d{2}-\d{2}$/.test(f)) throw new Error('Selecciona una fecha válida.'); return f; }

export async function asistenciasDia(params) {
  const user = await requireAuth(params);
  const pool = await getPool();
  await assertPuedeAsistencias(pool, user);
  const fecha = fechaValida(params.fecha || todayISO());
  const r = await pool.request().input('fecha', sql.Date, fecha).query(`
    SELECT e.ID_EMPLEADO, e.NOMBRE, e.CARGO, e.JORNADA, e.HORA_ENTRADA_PROG, e.HORA_SALIDA_PROG, e.TELEFONO, e.ACTIVO, e.NOTAS,
           a.ID_REGISTRO, a.FECHA, a.HORA_INGRESO, a.HORA_INICIO_BREAK, a.HORA_FIN_BREAK, a.HORA_SALIDA, a.OBSERVACION
    FROM dbo.EMPLEADOS_ASISTENCIA e
    LEFT JOIN dbo.REGISTROS_ASISTENCIA a ON a.ID_EMPLEADO = e.ID_EMPLEADO AND a.FECHA = @fecha
    ORDER BY e.ACTIVO DESC, e.NOMBRE ASC`);
  return { ok: true, fecha, dia: diaSemana(fecha), registros: r.recordset.map(mapRegistro) };
}

export async function asistenciasGuardarDia(params) {
  const user = await requireAuth(params);
  const pool = await getPool();
  await assertPuedeAsistencias(pool, user);
  const fecha = fechaValida(params.fecha || todayISO());
  const items = Array.isArray(params.registros) ? params.registros : [];
  if (items.length > 500) throw new Error('Demasiados registros para guardar de una vez.');
  const preparados = items.map(it => {
    const reg = {
      idEmpleado: cleanStr(it.idEmpleado, 50),
      horaIngreso: horaVal(it.horaIngreso, 'hora de ingreso'),
      horaInicioBreak: horaVal(it.horaInicioBreak, 'inicio de break'),
      horaFinBreak: horaVal(it.horaFinBreak, 'fin de break'),
      horaSalida: horaVal(it.horaSalida, 'hora de salida'),
      observacion: cleanStr(it.observacion, 500)
    };
    if (!reg.idEmpleado) throw new Error('Falta el empleado en un registro del día.');
    validarHorasReg(reg);
    return reg;
  });
  const tx = new sql.Transaction(pool);
  await tx.begin();
  let guardados = 0, eliminados = 0;
  try {
    for (const reg of preparados) {
      const exE = await new sql.Request(tx).input('id', sql.NVarChar(50), reg.idEmpleado).query('SELECT TOP 1 ID_EMPLEADO FROM dbo.EMPLEADOS_ASISTENCIA WHERE ID_EMPLEADO=@id');
      if (!exE.recordset[0]) throw new Error('El empleado ' + reg.idEmpleado + ' no existe.');
      const exR = await new sql.Request(tx).input('id', sql.NVarChar(50), reg.idEmpleado).input('fecha', sql.Date, fecha)
        .query('SELECT TOP 1 ID_REGISTRO FROM dbo.REGISTROS_ASISTENCIA WHERE ID_EMPLEADO=@id AND FECHA=@fecha');
      const sinDatos = !reg.horaIngreso && !reg.horaInicioBreak && !reg.horaFinBreak && !reg.horaSalida && !reg.observacion;
      if (sinDatos) {
        if (exR.recordset[0]) { await new sql.Request(tx).input('id', sql.NVarChar(50), reg.idEmpleado).input('fecha', sql.Date, fecha).query('DELETE FROM dbo.REGISTROS_ASISTENCIA WHERE ID_EMPLEADO=@id AND FECHA=@fecha'); eliminados++; }
        continue;
      }
      const rq = new sql.Request(tx)
        .input('idEmp', sql.NVarChar(50), reg.idEmpleado).input('fecha', sql.Date, fecha)
        .input('hi', sql.NVarChar(11), reg.horaIngreso).input('hib', sql.NVarChar(11), reg.horaInicioBreak)
        .input('hfb', sql.NVarChar(11), reg.horaFinBreak).input('hs', sql.NVarChar(11), reg.horaSalida)
        .input('obs', sql.NVarChar(500), reg.observacion || null).input('usr', sql.NVarChar(150), user.nombre || user.id);
      if (exR.recordset[0]) {
        await rq.query('UPDATE dbo.REGISTROS_ASISTENCIA SET HORA_INGRESO=@hi, HORA_INICIO_BREAK=@hib, HORA_FIN_BREAK=@hfb, HORA_SALIDA=@hs, OBSERVACION=@obs, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_EMPLEADO=@idEmp AND FECHA=@fecha');
      } else {
        const idReg = 'ASI_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8).toUpperCase();
        rq.input('idReg', sql.NVarChar(100), idReg);
        await rq.query('INSERT INTO dbo.REGISTROS_ASISTENCIA (ID_REGISTRO,ID_EMPLEADO,FECHA,HORA_INGRESO,HORA_INICIO_BREAK,HORA_FIN_BREAK,HORA_SALIDA,OBSERVACION,CREADO_POR) VALUES (@idReg,@idEmp,@fecha,@hi,@hib,@hfb,@hs,@obs,@usr)');
      }
      guardados++;
    }
    await tx.commit();
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
  return { ok: true, fecha, dia: diaSemana(fecha), guardados, eliminados };
}

export async function asistenciasReporte(params) {
  const user = await requireAuth(params);
  const pool = await getPool();
  await assertPuedeAsistencias(pool, user);
  const desde = fechaValida(params.desde || todayISO());
  const hastaRaw = toDateStr(params.hasta || '');
  const hasta = /^\d{4}-\d{2}-\d{2}$/.test(hastaRaw) ? hastaRaw : desde;
  if (hasta < desde) throw new Error('La fecha hasta no puede ser anterior a la fecha desde.');
  const idEmpleado = cleanStr(params.idEmpleado, 50);
  const req = pool.request().input('desde', sql.Date, desde).input('hasta', sql.Date, hasta);
  if (idEmpleado) req.input('idEmp', sql.NVarChar(50), idEmpleado);
  const r = await req.query(`
    SELECT a.ID_REGISTRO, a.ID_EMPLEADO, a.FECHA, a.HORA_INGRESO, a.HORA_INICIO_BREAK, a.HORA_FIN_BREAK, a.HORA_SALIDA, a.OBSERVACION,
           e.NOMBRE, e.CARGO, e.JORNADA, e.DNI, e.DIRECCION
    FROM dbo.REGISTROS_ASISTENCIA a
    INNER JOIN dbo.EMPLEADOS_ASISTENCIA e ON e.ID_EMPLEADO = a.ID_EMPLEADO
    WHERE a.FECHA >= @desde AND a.FECHA <= @hasta${idEmpleado ? ' AND a.ID_EMPLEADO = @idEmp' : ''}
    ORDER BY a.FECHA ASC, CASE WHEN a.HORA_INGRESO IS NULL THEN 1 ELSE 0 END, a.HORA_INGRESO ASC, e.NOMBRE ASC`);
  return { ok: true, desde, hasta, total: r.recordset.length, registros: r.recordset.map(mapRegistro) };
}
