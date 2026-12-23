import { getPool, sql } from '../db.js';
import { requireAuth, pinCoincide } from './auth.js';
import { toNum, round2, toDateStr, todayISO, feriadosPeru } from '../utils.js';
import { registrarMovimientoTx } from './debts.js';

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

// Toda accion de Asistencias queda registrada en el historial auditable (MOVIMIENTOS) dentro de la misma transaccion:
// si el registro falla, la accion completa se revierte (nada queda guardado sin constancia).
async function auditarAsistenciaTx(tx, user, tipo, resultado, observacion) {
  await registrarMovimientoTx(tx, { tipo, idCliente: null, clienteNombre: '', idRuta: '', idEntrega: '', idDeuda: '', montoAplicado: 0, efectivo: 0, yape: 0, transferencia: 0, resultado, vencimientoNuevo: '', usuario: user.nombre || user.id, observacion });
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
    horasJornada: r.HORAS_JORNADA != null ? Number(r.HORAS_JORNADA) : null,
    fechaIngreso: r.FECHA_INGRESO ? toDateStr(r.FECHA_INGRESO) : '',
    telefono: r.TELEFONO || '', activo: !!r.ACTIVO, notas: r.NOTAS || ''
  };
}

function minutosTurno(reg) {
  const ing = minsDe(reg.horaIngreso), sal = minsDe(reg.horaSalida);
  if (ing == null || sal == null) return { bruto: null, breakMin: null, neto: null };
  let bruto = sal - ing; if (bruto < 0) bruto += 1440; // turno que cruza medianoche
  const b1 = minsDe(reg.horaInicioBreak), b2 = minsDe(reg.horaFinBreak);
  const breakMin = (b1 != null && b2 != null) ? Math.max(0, b2 - b1) : 0;
  return { bruto, breakMin, neto: Math.max(0, bruto - breakMin) };
}

function minutosEsperados(empLike) {
  const hj = Number(empLike?.horasJornada ?? empLike?.HORAS_JORNADA);
  if (Number.isFinite(hj) && hj > 0) return Math.round(hj * 60);
  const pe = minsDe(empLike?.horaEntradaProg ?? empLike?.HORA_ENTRADA_PROG), ps = minsDe(empLike?.horaSalidaProg ?? empLike?.HORA_SALIDA_PROG);
  if (pe != null && ps != null) { let d = ps - pe; if (d < 0) d += 1440; if (d > 0) return d; }
  return 480; // jornada por defecto: 8 horas
}

function saldoRegistro(reg, empLike, esFeriado = false) {
  const just = !!reg.justificada;
  if (reg.estado === 'FALTA') {
    if (just) return { netos: 0, esperados: 0, saldo: 0 };
    const esp = minutosEsperados(empLike);
    return { netos: 0, esperados: esp, saldo: -esp };
  }
  if (reg.estado === 'FERIADO' || reg.estado === 'DESCANSO') {
    const m = minutosTurno(reg);
    if (m.neto == null) return { netos: 0, esperados: 0, saldo: 0 };
    return { netos: m.neto, esperados: 0, saldo: m.neto };
  }
  const m = minutosTurno(reg);
  if (m.neto == null) return { netos: null, esperados: null, saldo: null, bruto: m.bruto, breakMin: m.breakMin };
  const esp = esFeriado ? 0 : minutosEsperados(empLike);
  return { netos: m.neto, esperados: esp, saldo: m.neto - esp, bruto: m.bruto, breakMin: m.breakMin };
}

const TOLERANCIA_MIN = 10; // minutos de tolerancia sobre la hora de entrada programada antes de contar tardanza
const ESTADOS_MANUALES = ['FALTA', 'FERIADO', 'DESCANSO'];
function minsDe(hhmm) { if (!hhmm) return null; const p = String(hhmm).split(':').map(Number); return (p[0] || 0) * 60 + (p[1] || 0); }
function estadoCalculado(reg, horaEntradaProg) {
  if (ESTADOS_MANUALES.includes(reg.estadoManual)) return reg.estadoManual;
  const ing = minsDe(reg.horaIngreso), prog = minsDe(horaEntradaProg);
  if (ing != null && prog != null && ing > prog + TOLERANCIA_MIN) return 'TARDANZA';
  return 'PRESENTE';
}

function mapRegistro(r) {
  const fecha = toDateStr(r.FECHA);
  const base = {
    idRegistro: r.ID_REGISTRO || null, idEmpleado: r.ID_EMPLEADO, nombre: r.NOMBRE || '', cargo: r.CARGO || '', jornada: r.JORNADA || '', activo: r.ACTIVO === undefined ? true : !!r.ACTIVO,
    dni: r.DNI || '', direccion: r.DIRECCION || '', horaEntradaProg: r.HORA_ENTRADA_PROG || '', horaSalidaProg: r.HORA_SALIDA_PROG || '',
    horasJornada: r.HORAS_JORNADA != null ? Number(r.HORAS_JORNADA) : null,
    fecha, dia: diaSemana(fecha), estado: r.ID_REGISTRO ? (r.ESTADO || 'PRESENTE') : (r.ESTADO || ''), esFaltaGenerada: !!r.FALTA_GENERADA,
    horaIngreso: r.HORA_INGRESO || '', horaInicioBreak: r.HORA_INICIO_BREAK || '', horaFinBreak: r.HORA_FIN_BREAK || '', horaSalida: r.HORA_SALIDA || '',
    justificada: !!r.JUSTIFICADA, justificacion: r.JUSTIFICACION || '',
    observacion: r.OBSERVACION || ''
  };
  const saldo = saldoRegistro(base, base, !!r.ES_FERIADO);
  base.minutosBrutos = saldo.bruto ?? null;
  base.minutosBreak = saldo.breakMin ?? null;
  base.minutosTrabajados = saldo.netos;
  base.minutosEsperados = saldo.esperados;
  base.saldoMinutos = saldo.saldo;
  return base;
}

async function nextEmpleadoId(pool) {
  const r = await pool.request().query("SELECT ID_EMPLEADO AS id FROM dbo.EMPLEADOS_ASISTENCIA WHERE ID_EMPLEADO LIKE 'EMP%'");
  let maxN = 0;
  for (const row of r.recordset) { const m = String(row.id || '').match(/(\d+)$/); if (m) maxN = Math.max(maxN, parseInt(m[1], 10)); }
  return 'EMP' + String(maxN + 1).padStart(3, '0');
}

function validarHorasReg(reg) {
  if (reg.horaInicioBreak && reg.horaFinBreak && reg.horaFinBreak < reg.horaInicioBreak) throw new Error('La hora de fin de break no puede ser anterior a la hora de inicio de break.');
  if (reg.horaIngreso && reg.horaSalida) {
    let bruto = minsDe(reg.horaSalida) - minsDe(reg.horaIngreso); if (bruto < 0) bruto += 1440; // turno nocturno que cruza medianoche
    if (bruto <= 0 || bruto > 18 * 60) throw new Error('El turno (ingreso a salida) no puede superar 18 horas: revisa las horas marcadas.');
  }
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
  if (!dni) throw new Error('El DNI/RUC del empleado es obligatorio.');
  if (!/^\d{8}$|^\d{11}$/.test(dni)) throw new Error('El DNI/RUC debe tener 8 dígitos (DNI) u 11 (RUC).');
  const direccion = cleanStr(emp.direccion, 300);
  if (!direccion) throw new Error('La dirección del empleado es obligatoria.');
  const cargo = cleanStr(emp.cargo, 150);
  const jornada = cleanStr(emp.jornada, 100) || 'Completa';
  const horaEntradaProg = horaVal(emp.horaEntradaProg, 'hora de entrada programada');
  const horaSalidaProg = horaVal(emp.horaSalidaProg, 'hora de salida programada');
  const telefono = cleanStr(emp.telefono, 50);
  const notas = cleanStr(emp.notas, 500);
  let horasJornada = null;
  if (emp.horasJornada !== undefined && emp.horasJornada !== null && String(emp.horasJornada).trim() !== '') {
    const hj = round2(toNum(emp.horasJornada));
    if (!(hj > 0 && hj <= 16)) throw new Error('Las horas por día (jornada) deben estar entre 0.5 y 16.');
    horasJornada = hj;
  }
  const activo = emp.activo === false || String(emp.activo) === '0' ? 0 : 1;
  const fechaIngreso = toDateStr(emp.fechaIngreso || '') || null;
  if (!idEmpleado) idEmpleado = await nextEmpleadoId(pool);
  const txEmp = new sql.Transaction(pool);
  await txEmp.begin();
  try {
    const ex = await new sql.Request(txEmp).input('id', sql.NVarChar(50), idEmpleado).query('SELECT TOP 1 ID_EMPLEADO FROM dbo.EMPLEADOS_ASISTENCIA WHERE ID_EMPLEADO=@id');
    const esActualizacion = !!ex.recordset[0];
    const req = new sql.Request(txEmp)
      .input('id', sql.NVarChar(50), idEmpleado).input('nombre', sql.NVarChar(200), nombre)
      .input('cargo', sql.NVarChar(150), cargo || null).input('jornada', sql.NVarChar(100), jornada)
      .input('hep', sql.NVarChar(11), horaEntradaProg).input('hsp', sql.NVarChar(11), horaSalidaProg)
      .input('tel', sql.NVarChar(50), telefono || null).input('activo', sql.Bit, activo).input('notas', sql.NVarChar(500), notas || null)
      .input('dni', sql.NVarChar(15), dni).input('dir', sql.NVarChar(300), direccion).input('hj', sql.Decimal(6, 2), horasJornada)
      .input('fing', sql.Date, fechaIngreso);
    if (esActualizacion) {
      await req.query('UPDATE dbo.EMPLEADOS_ASISTENCIA SET NOMBRE=@nombre, CARGO=@cargo, JORNADA=@jornada, HORA_ENTRADA_PROG=@hep, HORA_SALIDA_PROG=@hsp, HORAS_JORNADA=@hj, FECHA_INGRESO=@fing, TELEFONO=@tel, ACTIVO=@activo, NOTAS=@notas, DNI=@dni, DIRECCION=@dir, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_EMPLEADO=@id');
    } else {
      await req.query('INSERT INTO dbo.EMPLEADOS_ASISTENCIA (ID_EMPLEADO,NOMBRE,CARGO,JORNADA,HORA_ENTRADA_PROG,HORA_SALIDA_PROG,HORAS_JORNADA,FECHA_INGRESO,TELEFONO,ACTIVO,NOTAS,DNI,DIRECCION) VALUES (@id,@nombre,@cargo,@jornada,@hep,@hsp,@hj,@fing,@tel,@activo,@notas,@dni,@dir)');
    }
    await auditarAsistenciaTx(txEmp, user, 'EMPLEADO_ASISTENCIA', esActualizacion ? 'EMPLEADO_ACTUALIZADO' : 'EMPLEADO_CREADO', `Empleado de asistencia ${esActualizacion ? 'actualizado' : 'registrado'}: ${idEmpleado} (${nombre} · DNI ${dni} · ${cargo || jornada}${horasJornada ? ` · ${horasJornada} h/día` : ''} · ${activo ? 'Activo' : 'Inactivo'})`);
    await txEmp.commit();
  } catch (e) {
    try { await txEmp.rollback(); } catch (_) {}
    throw e;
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
  const empRow = (await pool.request().input('id', sql.NVarChar(50), idEmpleado).query('SELECT TOP 1 NOMBRE, DNI FROM dbo.EMPLEADOS_ASISTENCIA WHERE ID_EMPLEADO=@id')).recordset[0];
  const txDel = new sql.Transaction(pool);
  await txDel.begin();
  try {
    await new sql.Request(txDel).input('id', sql.NVarChar(50), idEmpleado).query('DELETE FROM dbo.EMPLEADOS_ASISTENCIA WHERE ID_EMPLEADO=@id');
    await auditarAsistenciaTx(txDel, user, 'EMPLEADO_ASISTENCIA', 'EMPLEADO_ELIMINADO', `Empleado de asistencia eliminado: ${idEmpleado} (${empRow?.NOMBRE || ''} · DNI ${empRow?.DNI || '-'})`);
    await txDel.commit();
  } catch (e) {
    try { await txDel.rollback(); } catch (_) {}
    throw e;
  }
  return { ok: true, idEmpleado };
}

function fechaValida(v) { const f = toDateStr(v || ''); if (!/^\d{4}-\d{2}-\d{2}$/.test(f)) throw new Error('Selecciona una fecha válida.'); return f; }

export async function asistenciasDia(params) {
  const user = await requireAuth(params);
  const pool = await getPool();
  await assertPuedeAsistencias(pool, user);
  const fecha = fechaValida(params.fecha || todayISO());
  const r = await pool.request().input('fecha', sql.Date, fecha).query(`
    SELECT e.ID_EMPLEADO, e.NOMBRE, e.CARGO, e.JORNADA, e.HORA_ENTRADA_PROG, e.HORA_SALIDA_PROG, e.HORAS_JORNADA, e.TELEFONO, e.ACTIVO, e.NOTAS, e.DNI, e.DIRECCION,
           a.ID_REGISTRO, a.FECHA, a.HORA_INGRESO, a.HORA_INICIO_BREAK, a.HORA_FIN_BREAK, a.HORA_SALIDA, a.ESTADO, a.JUSTIFICADA, a.JUSTIFICACION, a.OBSERVACION
    FROM dbo.EMPLEADOS_ASISTENCIA e
    LEFT JOIN dbo.REGISTROS_ASISTENCIA a ON a.ID_EMPLEADO = e.ID_EMPLEADO AND a.FECHA = @fecha
    ORDER BY e.ACTIVO DESC, e.NOMBRE ASC`);
  const fer = await pool.request().input('fecha', sql.Date, fecha).query('SELECT FECHA, NOMBRE FROM dbo.FERIADOS_ASISTENCIA WHERE FECHA=@fecha');
  const feriado = fer.recordset[0] ? { fecha: toDateStr(fer.recordset[0].FECHA), nombre: fer.recordset[0].NOMBRE || '' } : null;
  return { ok: true, fecha, dia: diaSemana(fecha), feriado, registros: r.recordset.map(mapRegistro) };
}

export async function asistenciasGuardarDia(params) {
  const user = await requireAuth(params);
  const pool = await getPool();
  await assertPuedeAsistencias(pool, user);
  const fecha = fechaValida(params.fecha || todayISO());
  const items = Array.isArray(params.registros) ? params.registros : [];
  if (items.length > 500) throw new Error('Demasiados registros para guardar de una vez.');
  const preparados = items.map(it => {
    const estadoManual = cleanStr(it.estado, 20).toUpperCase();
    if (estadoManual && !['PRESENTE', 'TARDANZA', ...ESTADOS_MANUALES].includes(estadoManual)) throw new Error('Estado inválido: ' + estadoManual + '. Usa Presente/Tardanza automáticos, Falta, Feriado o Descanso.');
    const justificadaIn = it.justificada === true || it.justificada === 1 || String(it.justificada) === '1';
    const justMotivo = cleanStr(it.justificacion ?? it.motivoJustificacion, 300);
    if (justificadaIn && !justMotivo) throw new Error('Indica el motivo de la justificación.');
    const reg = {
      idEmpleado: cleanStr(it.idEmpleado, 50),
      horaIngreso: horaVal(it.horaIngreso, 'hora de ingreso'),
      horaInicioBreak: horaVal(it.horaInicioBreak, 'inicio de break'),
      horaFinBreak: horaVal(it.horaFinBreak, 'fin de break'),
      horaSalida: horaVal(it.horaSalida, 'hora de salida'),
      observacion: cleanStr(it.observacion, 500),
      estadoManual: ESTADOS_MANUALES.includes(estadoManual) ? estadoManual : '',
      justificadaIn, justMotivo
    };
    if (!reg.idEmpleado) throw new Error('Falta el empleado en un registro del día.');
    if (reg.estadoManual) { reg.horaIngreso = null; reg.horaInicioBreak = null; reg.horaFinBreak = null; reg.horaSalida = null; }
    else validarHorasReg(reg);
    return reg;
  });
  const tx = new sql.Transaction(pool);
  await tx.begin();
  let guardados = 0, eliminados = 0;
  try {
    for (const reg of preparados) {
      const exE = await new sql.Request(tx).input('id', sql.NVarChar(50), reg.idEmpleado).query('SELECT TOP 1 ID_EMPLEADO, HORA_ENTRADA_PROG FROM dbo.EMPLEADOS_ASISTENCIA WHERE ID_EMPLEADO=@id');
      if (!exE.recordset[0]) throw new Error('El empleado ' + reg.idEmpleado + ' no existe.');
      reg.estado = estadoCalculado(reg, exE.recordset[0].HORA_ENTRADA_PROG || '');
      // Justificar una ausencia sin hora de ingreso (modo automatico) significa Falta justificada, no Presente
      if (!reg.estadoManual && reg.justificadaIn && !reg.horaIngreso && !reg.horaInicioBreak && !reg.horaFinBreak && !reg.horaSalida) reg.estado = 'FALTA';
      const justifAplica = !!reg.justificadaIn && (reg.estado === 'FALTA' || reg.estado === 'TARDANZA');
      reg.justificada = justifAplica ? 1 : 0;
      reg.justificacion = justifAplica ? reg.justMotivo : null;
      const exR = await new sql.Request(tx).input('id', sql.NVarChar(50), reg.idEmpleado).input('fecha', sql.Date, fecha)
        .query('SELECT TOP 1 ID_REGISTRO FROM dbo.REGISTROS_ASISTENCIA WHERE ID_EMPLEADO=@id AND FECHA=@fecha');
      const sinDatos = !reg.estadoManual && !reg.justificadaIn && !reg.horaIngreso && !reg.horaInicioBreak && !reg.horaFinBreak && !reg.horaSalida && !reg.observacion;
      if (sinDatos) {
        if (exR.recordset[0]) { await new sql.Request(tx).input('id', sql.NVarChar(50), reg.idEmpleado).input('fecha', sql.Date, fecha).query('DELETE FROM dbo.REGISTROS_ASISTENCIA WHERE ID_EMPLEADO=@id AND FECHA=@fecha'); eliminados++; }
        continue;
      }
      const rq = new sql.Request(tx)
        .input('idEmp', sql.NVarChar(50), reg.idEmpleado).input('fecha', sql.Date, fecha)
        .input('hi', sql.NVarChar(11), reg.horaIngreso).input('hib', sql.NVarChar(11), reg.horaInicioBreak)
        .input('hfb', sql.NVarChar(11), reg.horaFinBreak).input('hs', sql.NVarChar(11), reg.horaSalida)
        .input('obs', sql.NVarChar(500), reg.observacion || null).input('usr', sql.NVarChar(150), user.nombre || user.id)
        .input('estado', sql.NVarChar(20), reg.estado)
        .input('jus', sql.Bit, reg.justificada).input('jusm', sql.NVarChar(300), reg.justificacion);
      if (exR.recordset[0]) {
        await rq.query('UPDATE dbo.REGISTROS_ASISTENCIA SET HORA_INGRESO=@hi, HORA_INICIO_BREAK=@hib, HORA_FIN_BREAK=@hfb, HORA_SALIDA=@hs, ESTADO=@estado, JUSTIFICADA=@jus, JUSTIFICACION=@jusm, OBSERVACION=@obs, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_EMPLEADO=@idEmp AND FECHA=@fecha');
      } else {
        const idReg = 'ASI_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8).toUpperCase();
        rq.input('idReg', sql.NVarChar(100), idReg);
        await rq.query('INSERT INTO dbo.REGISTROS_ASISTENCIA (ID_REGISTRO,ID_EMPLEADO,FECHA,HORA_INGRESO,HORA_INICIO_BREAK,HORA_FIN_BREAK,HORA_SALIDA,ESTADO,JUSTIFICADA,JUSTIFICACION,OBSERVACION,CREADO_POR) VALUES (@idReg,@idEmp,@fecha,@hi,@hib,@hfb,@hs,@estado,@jus,@jusm,@obs,@usr)');
      }
      guardados++;
    }
    if (guardados + eliminados > 0) {
      await auditarAsistenciaTx(tx, user, 'ASISTENCIA_DIA', 'ASISTENCIA_GUARDADA', `Registro diario de asistencia del ${fecha}: ${guardados} registro(s) guardado(s)${eliminados ? `, ${eliminados} vaciado(s) por quedar sin datos` : ''}`);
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
  const diasRango = Math.round((Date.parse(hasta + 'T12:00:00Z') - Date.parse(desde + 'T12:00:00Z')) / 86400000) + 1;
  if (diasRango > 366) throw new Error('El rango del reporte no puede superar 366 días. Acorta las fechas e inténtalo de nuevo.');
  const idEmpleado = cleanStr(params.idEmpleado, 50);
  const req = pool.request().input('desde', sql.Date, desde).input('hasta', sql.Date, hasta);
  if (idEmpleado) req.input('idEmp', sql.NVarChar(50), idEmpleado);
  const r = await req.query(`
    SELECT a.ID_REGISTRO, a.ID_EMPLEADO, a.FECHA, a.HORA_INGRESO, a.HORA_INICIO_BREAK, a.HORA_FIN_BREAK, a.HORA_SALIDA, a.ESTADO, a.JUSTIFICADA, a.JUSTIFICACION, a.OBSERVACION,
           e.NOMBRE, e.CARGO, e.JORNADA, e.DNI, e.DIRECCION, e.HORA_ENTRADA_PROG, e.HORA_SALIDA_PROG, e.HORAS_JORNADA
    FROM dbo.REGISTROS_ASISTENCIA a
    INNER JOIN dbo.EMPLEADOS_ASISTENCIA e ON e.ID_EMPLEADO = a.ID_EMPLEADO
    WHERE a.FECHA >= @desde AND a.FECHA <= @hasta${idEmpleado ? ' AND a.ID_EMPLEADO = @idEmp' : ''}
    ORDER BY a.FECHA ASC, CASE WHEN a.HORA_INGRESO IS NULL THEN 1 ELSE 0 END, a.HORA_INGRESO ASC, e.NOMBRE ASC`);
  const ferR = await pool.request().input('desde', sql.Date, desde).input('hasta', sql.Date, hasta)
    .query('SELECT FECHA, NOMBRE FROM dbo.FERIADOS_ASISTENCIA WHERE FECHA >= @desde AND FECHA <= @hasta');
  const feriadoPorFecha = {};
  for (const f of ferR.recordset) feriadoPorFecha[toDateStr(f.FECHA)] = f.NOMBRE || 'Feriado';
  const reales = r.recordset.map(mapRegistro);
  // En un feriado, lo trabajado cuenta completo como extras (esperado 0), no contra la jornada diaria
  for (const reg of reales) {
    if (feriadoPorFecha[reg.fecha] && (reg.estado === 'PRESENTE' || reg.estado === 'TARDANZA')) {
      const s = saldoRegistro(reg, reg, true);
      reg.minutosEsperados = s.esperados; reg.saldoMinutos = s.saldo;
    }
  }
  // Faltas/feriados generados: por cada empleado activo y cada dia del rango sin registro explicito
  const empR = idEmpleado
    ? await pool.request().input('idEmp', sql.NVarChar(50), idEmpleado).query('SELECT * FROM dbo.EMPLEADOS_ASISTENCIA WHERE ID_EMPLEADO=@idEmp')
    : await pool.request().query('SELECT * FROM dbo.EMPLEADOS_ASISTENCIA WHERE ACTIVO=1 ORDER BY NOMBRE ASC');
  const empleadosRep = empR.recordset.map(mapEmpleado);
  const existentes = new Set(reales.map(x => x.idEmpleado + '|' + x.fecha));
  const generados = [];
  const incluirGeneradas = !(params.incluirGeneradas === false || params.incluirGeneradas === '0' || params.incluirGeneradas === 0);
  for (const emp of incluirGeneradas ? empleadosRep : []) {
    const cursor = new Date(desde + 'T12:00:00Z');
    for (let i = 0; i < diasRango; i++) {
      const f = cursor.toISOString().slice(0, 10);
      if (emp.fechaIngreso && f < emp.fechaIngreso) { cursor.setUTCDate(cursor.getUTCDate() + 1); continue; }
      if (!existentes.has(emp.idEmpleado + '|' + f)) {
        const esFeriado = !!feriadoPorFecha[f];
        generados.push({
          idRegistro: null, idEmpleado: emp.idEmpleado, nombre: emp.nombre, cargo: emp.cargo, jornada: emp.jornada, activo: true,
          dni: emp.dni || '', direccion: emp.direccion || '', horaEntradaProg: emp.horaEntradaProg || '', horaSalidaProg: emp.horaSalidaProg || '', horasJornada: emp.horasJornada ?? null,
          fecha: f, dia: diaSemana(f), estado: esFeriado ? 'FERIADO' : 'FALTA', esFaltaGenerada: true,
          horaIngreso: '', horaInicioBreak: '', horaFinBreak: '', horaSalida: '',
          justificada: false, justificacion: '',
          minutosBrutos: 0, minutosBreak: 0, minutosTrabajados: 0,
          minutosEsperados: esFeriado ? 0 : minutosEsperados(emp), saldoMinutos: esFeriado ? 0 : -minutosEsperados(emp),
          observacion: esFeriado ? ('Feriado: ' + feriadoPorFecha[f]) : 'Sin registro de asistencia'
        });
      }
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
  }
  const registros = [...reales, ...generados].sort((a, b) =>
    a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 :
    ((a.horaIngreso ? 0 : 1) - (b.horaIngreso ? 0 : 1)) ||
    (a.horaIngreso < b.horaIngreso ? -1 : a.horaIngreso > b.horaIngreso ? 1 : 0) ||
    String(a.nombre).localeCompare(String(b.nombre)));
  // Resumen por empleado para calcular el pago: trabajadas, esperadas, extras y debe (incompletos aparte)
  const resumenMap = new Map();
  for (const reg of registros) {
    if (!resumenMap.has(reg.idEmpleado)) resumenMap.set(reg.idEmpleado, { idEmpleado: reg.idEmpleado, nombre: reg.nombre, minNetos: 0, minEsperados: 0, minExtras: 0, minDebe: 0, saldo: 0, incompletos: 0 });
    const s = resumenMap.get(reg.idEmpleado);
    if (reg.minutosTrabajados == null || reg.saldoMinutos == null) { s.incompletos++; continue; }
    s.minNetos += reg.minutosTrabajados;
    s.minEsperados += reg.minutosEsperados || 0;
    if (reg.saldoMinutos > 0) s.minExtras += reg.saldoMinutos; else if (reg.saldoMinutos < 0) s.minDebe += -reg.saldoMinutos;
    s.saldo += reg.saldoMinutos;
  }
  const resumenPorEmpleado = [...resumenMap.values()].sort((a, b) => String(a.nombre).localeCompare(String(b.nombre)));
  return { ok: true, desde, hasta, total: registros.length, faltasGeneradas: generados.filter(x => x.estado === 'FALTA').length, feriadosGenerados: generados.filter(x => x.estado === 'FERIADO').length, resumenPorEmpleado, registros };
}

// Borra registros de asistencia reales en un rango de fechas (los empleados y feriados no se tocan).
// Solo quien puede ver Asistencias + PIN de confirmacion (mismo criterio que eliminar movimientos).
export async function asistenciasEliminarRegistros(params) {
  const user = await requireAuth(params);
  const pool = await getPool();
  await assertPuedeAsistencias(pool, user);
  const confirmPin = cleanStr(params.confirmPin ?? params.password ?? params.contrasena, 50);
  if (!confirmPin) throw new Error('Ingresa tu contraseña para eliminar registros.');
  const pr = await pool.request().input('id', sql.NVarChar(50), user.id).query('SELECT TOP 1 PIN FROM dbo.USUARIOS WHERE ID_USUARIO=@id AND ACTIVO=1');
  if (!pr.recordset[0] || !pinCoincide(pr.recordset[0].PIN, confirmPin)) throw new Error('Contraseña incorrecta. No se eliminó nada.');
  const desde = fechaValida(params.desde);
  const hasta = fechaValida(params.hasta || params.desde);
  if (hasta < desde) throw new Error('La fecha hasta no puede ser anterior a la fecha desde.');
  const txDelR = new sql.Transaction(pool);
  await txDelR.begin();
  let eliminados = 0;
  try {
    const del = await new sql.Request(txDelR).input('desde', sql.Date, desde).input('hasta', sql.Date, hasta)
      .query('DELETE FROM dbo.REGISTROS_ASISTENCIA WHERE FECHA >= @desde AND FECHA <= @hasta');
    eliminados = Number(del.rowsAffected?.[0] || 0);
    await auditarAsistenciaTx(txDelR, user, 'ASISTENCIA_ELIMINADA', 'REGISTROS_ELIMINADOS', `Registros de asistencia eliminados por rango (${desde} a ${hasta}): ${eliminados} registro(s). Los empleados y feriados no se tocaron.`);
    await txDelR.commit();
  } catch (e) {
    try { await txDelR.rollback(); } catch (_) {}
    throw e;
  }
  return { ok: true, eliminados, desde, hasta };
}

// Auto-carga de feriados: cualquier año 2020-2035 sin ningun feriado cargado se completa solo (pasado y futuro)
async function asegurarFeriadosAuto(pool) {
  for (let y = 2020; y <= 2035; y++) {
    const cnt = await pool.request().input('y0', sql.Date, `${y}-01-01`).input('y1', sql.Date, `${y + 1}-01-01`)
      .query('SELECT COUNT(*) AS n FROM dbo.FERIADOS_ASISTENCIA WHERE FECHA >= @y0 AND FECHA < @y1');
    if (Number(cnt.recordset[0]?.n || 0) === 0) {
      for (const f of feriadosPeru(y)) {
        await pool.request().input('fecha', sql.Date, f.fecha).input('nombre', sql.NVarChar(150), f.nombre)
          .query('INSERT INTO dbo.FERIADOS_ASISTENCIA (FECHA,NOMBRE) VALUES (@fecha,@nombre)');
      }
    }
  }
}

export async function asistenciasFeriados(params) {
  const user = await requireAuth(params);
  const pool = await getPool();
  await assertPuedeAsistencias(pool, user);
  await asegurarFeriadosAuto(pool);
  const r = await pool.request().query('SELECT FECHA, NOMBRE, OBSERVACION FROM dbo.FERIADOS_ASISTENCIA ORDER BY FECHA ASC');
  return { ok: true, feriados: r.recordset.map(f => ({ fecha: toDateStr(f.FECHA), nombre: f.NOMBRE || '', observacion: f.OBSERVACION || '' })) };
}

export async function asistenciasGuardarFeriado(params) {
  const user = await requireAuth(params);
  const pool = await getPool();
  await assertPuedeAsistencias(pool, user);
  const fecha = fechaValida(params.fecha);
  const nombre = cleanStr(params.nombre, 150);
  if (!nombre) throw new Error('El nombre del feriado es obligatorio (ej.: Navidad).');
  const observacion = cleanStr(params.observacion, 300);
  const txFer = new sql.Transaction(pool);
  await txFer.begin();
  try {
    const ex = await new sql.Request(txFer).input('fecha', sql.Date, fecha).query('SELECT TOP 1 FECHA FROM dbo.FERIADOS_ASISTENCIA WHERE FECHA=@fecha');
    const reqF = new sql.Request(txFer).input('fecha', sql.Date, fecha).input('nombre', sql.NVarChar(150), nombre).input('obs', sql.NVarChar(300), observacion || null);
    if (ex.recordset[0]) {
      await reqF.query('UPDATE dbo.FERIADOS_ASISTENCIA SET NOMBRE=@nombre, OBSERVACION=@obs WHERE FECHA=@fecha');
    } else {
      await reqF.query('INSERT INTO dbo.FERIADOS_ASISTENCIA (FECHA,NOMBRE,OBSERVACION) VALUES (@fecha,@nombre,@obs)');
    }
    await auditarAsistenciaTx(txFer, user, 'FERIADO_ASISTENCIA', 'FERIADO_GUARDADO', `Feriado ${ex.recordset[0] ? 'actualizado' : 'registrado'}: ${fecha} (${nombre})`);
    await txFer.commit();
  } catch (e) {
    try { await txFer.rollback(); } catch (_) {}
    throw e;
  }
  return { ok: true, fecha, nombre };
}

export async function asistenciasEliminarFeriado(params) {
  const user = await requireAuth(params);
  const pool = await getPool();
  await assertPuedeAsistencias(pool, user);
  const fecha = fechaValida(params.fecha);
  const ferRow = (await pool.request().input('fecha', sql.Date, fecha).query('SELECT TOP 1 NOMBRE FROM dbo.FERIADOS_ASISTENCIA WHERE FECHA=@fecha')).recordset[0];
  const txDelF = new sql.Transaction(pool);
  await txDelF.begin();
  try {
    await new sql.Request(txDelF).input('fecha', sql.Date, fecha).query('DELETE FROM dbo.FERIADOS_ASISTENCIA WHERE FECHA=@fecha');
    await auditarAsistenciaTx(txDelF, user, 'FERIADO_ASISTENCIA', 'FERIADO_ELIMINADO', `Feriado eliminado: ${fecha} (${ferRow?.NOMBRE || '-'})`);
    await txDelF.commit();
  } catch (e) {
    try { await txDelF.rollback(); } catch (_) {}
    throw e;
  }
  return { ok: true, fecha };
}
