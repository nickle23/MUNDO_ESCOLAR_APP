import { getPool, sql } from '../db.js';
import { requireAuth, pinCoincide } from './auth.js';
import { toNum, round2, toDateStr, todayISO } from '../utils.js';
import { clienteEsDelRepartidor, clienteTieneCobroAsignadoAbierto } from './debts.js';

// ===== PRE VENTAS: multiples eventos comerciales independientes, cada uno con sus clientes,
// creditos por marca, cronograma general, pagos, despachos, permisos y auditoria.
// Todo calculo financiero se hace aqui en el servidor; el frontend solo muestra.

const ESTADOS_PREVENTA = ['PLANIFICADA', 'ACTIVA', 'FINALIZADA', 'CERRADA'];
const METODOS_PAGO = ['EFECTIVO', 'YAPE', 'TRANSFERENCIA', 'DEPOSITO', 'OTRO'];
const ACCESO_MSG = 'No tienes permiso para la sección PRE VENTAS. Solo el admin maestro (o un administrador autorizado) puede entrar.';

function cleanStr(v, max = 200) { return String(v ?? '').trim().slice(0, max); }
function nid(pre) { return pre + '_' + Date.now().toString(36).toUpperCase() + '_' + Math.random().toString(36).slice(2, 8).toUpperCase(); }
function esAdmin(user) { return String(user.rol || '').toUpperCase() === 'ADMIN'; }
function fechaValida(v, campo) {
  const f = toDateStr(v || '');
  if (v && !/^\d{4}-\d{2}-\d{2}$/.test(f)) throw new Error(`Fecha inválida en ${campo}.`);
  return f || null;
}
function montoVal(v, campo) {
  const n = round2(toNum(v));
  if (!Number.isFinite(n) || n < 0) throw new Error(`Monto inválido en ${campo}.`);
  return n;
}

// Contexto base: ADMIN por PIN válido + acceso general al modulo (maestro siempre puede)
async function ctxBase(params) {
  const user = await requireAuth(params);
  if (!esAdmin(user)) throw new Error('No autorizado: se requiere rol ADMIN.');
  const pool = await getPool();
  const r = await pool.request().input('id', sql.NVarChar(50), String(user.id || ''))
    .query('SELECT TOP 1 ES_ADMIN_MAESTRO, PUEDE_VER_PREVENTAS FROM dbo.USUARIOS WHERE ID_USUARIO=@id');
  const row = r.recordset[0];
  if (!row) throw new Error(ACCESO_MSG);
  const maestro = Number(row.ES_ADMIN_MAESTRO || 0) === 1;
  if (!maestro && Number(row.PUEDE_VER_PREVENTAS || 0) !== 1) throw new Error(ACCESO_MSG);
  return { user, pool, maestro };
}

// Acceso a UNA preventa: el maestro entra siempre; los demas solo con permiso otorgado en esa preventa
async function ctxPreventa(params, { escribir = false } = {}) {
  const base = await ctxBase(params);
  const idPreventa = cleanStr(params.idPreventa, 50);
  if (!idPreventa) throw new Error('Falta la preventa.');
  const pr = await base.pool.request().input('id', sql.NVarChar(50), idPreventa).query('SELECT * FROM dbo.PREVENTAS WHERE ID_PREVENTA=@id');
  const pv = pr.recordset[0];
  if (!pv) throw new Error('Preventa no encontrada.');
  let perm = null;
  if (!base.maestro) {
    const pe = await base.pool.request().input('id', sql.NVarChar(50), idPreventa).input('u', sql.NVarChar(50), String(base.user.id))
      .query('SELECT TOP 1 PUEDE_VER, PUEDE_ADMINISTRAR FROM dbo.PERMISOS_PREVENTA WHERE ID_PREVENTA=@id AND ID_USUARIO=@u');
    perm = pe.recordset[0];
    // Sin fila de permiso: entra con el permiso del módulo (igual que el resto del sistema). Solo una fila con Ver desmarcado bloquea.
    if (perm && Number(perm.PUEDE_VER || 0) !== 1) throw new Error('No tienes acceso a esta preventa. El admin maestro debe otorgártelo.');
    // Administrar (crear/editar/cobrar) sí requiere autorización explícita de la preventa
    if (escribir && Number(perm?.PUEDE_ADMINISTRAR || 0) !== 1) throw new Error('Tienes acceso de solo lectura a esta preventa.');
  }
  const cerrada = ['CERRADA', 'FINALIZADA'].includes(String(pv.ESTADO || '').toUpperCase());
  if (escribir && cerrada) throw new Error(`La preventa está ${String(pv.ESTADO).toUpperCase()}: solo se puede consultar. El admin maestro puede reabrirla.`);
  const puedeAdministrar = base.maestro || Number(perm?.PUEDE_ADMINISTRAR || 0) === 1;
  return { ...base, pv, idPreventa, cerrada, puedeAdministrar };
}

async function auditar(pool, user, idPreventa, accion, detalle, antes = null, despues = null) {
  try {
    await pool.request()
      .input('id', sql.NVarChar(50), nid('AUD'))
      .input('pv', sql.NVarChar(50), idPreventa || null)
      .input('acc', sql.NVarChar(60), String(accion || '').slice(0, 60))
      .input('det', sql.NVarChar(sql.MAX), detalle || null)
      .input('ant', sql.NVarChar(sql.MAX), antes ? JSON.stringify(antes).slice(0, 100000) : null)
      .input('des', sql.NVarChar(sql.MAX), despues ? JSON.stringify(despues).slice(0, 100000) : null)
      .input('usr', sql.NVarChar(150), user?.nombre || user?.id || null)
      .query('INSERT INTO dbo.AUDITORIA_PREVENTA (ID_AUDITORIA,ID_PREVENTA,ACCION,DETALLE,DATOS_ANTES,DATOS_DESPUES,USUARIO) VALUES (@id,@pv,@acc,@det,@ant,@des,@usr)');
  } catch (e) { console.warn('[preventas] auditoria:', e.message); }
}

export async function auditarPreventa(pool, user, idPreventa, accion, detalle, antes = null, despues = null) {
  return auditar(pool, user, idPreventa, accion, detalle, antes, despues);
}

// Acceso de lectura a una preventa para usuarios ADMIN (maestro siempre; el resto con permiso PUEDE_VER en esa preventa)
export async function usuarioPuedeVerPreventa(pool, user, idPreventa) {
  if (!user || String(user.rol || '').toUpperCase() !== 'ADMIN') return false;
  const row = (await pool.request().input('id', sql.NVarChar(50), String(user.id || '')).query('SELECT TOP 1 ES_ADMIN_MAESTRO, PUEDE_VER_PREVENTAS FROM dbo.USUARIOS WHERE ID_USUARIO=@id')).recordset[0];
  if (!row) return false;
  if (Number(row.ES_ADMIN_MAESTRO || 0) === 1) return true;
  if (Number(row.PUEDE_VER_PREVENTAS || 0) !== 1) return false;
  const pe = await pool.request().input('pv', sql.NVarChar(50), idPreventa).input('u', sql.NVarChar(50), String(user.id))
    .query('SELECT TOP 1 PUEDE_VER FROM dbo.PERMISOS_PREVENTA WHERE ID_PREVENTA=@pv AND ID_USUARIO=@u');
  // Misma regla que ctxPreventa/lista/saldos: sin fila manda el permiso del modulo; con fila, solo bloquea Ver desmarcado
  if (!pe.recordset[0]) return true;
  return Number(pe.recordset[0].PUEDE_VER || 0) === 1;
}

// Inserta un pago de cuota PRE VENTAS dentro de una transacción ajena (p. ej. el cobro en la visita de una ruta)
export async function registrarPagoPreventaTx(tx, { idPreventa, idCuota, idCliente, monto, metodo, fechaPago, numOperacion, observacion, registradoPor }) {
  const id = nid('PAG');
  await new sql.Request(tx)
    .input('id', sql.NVarChar(50), id).input('pv', sql.NVarChar(50), idPreventa).input('cuo', sql.NVarChar(50), idCuota).input('cli', sql.NVarChar(50), idCliente)
    .input('f', sql.Date, fechaPago || todayISO()).input('imp', sql.Decimal(18, 2), monto).input('met', sql.NVarChar(20), metodo).input('nop', sql.NVarChar(60), numOperacion || null)
    .input('obs', sql.NVarChar(500), observacion || null).input('usr', sql.NVarChar(150), registradoPor || null)
    .query('INSERT INTO dbo.PAGOS_PREVENTA (ID_PAGO,ID_PREVENTA,ID_CUOTA,ID_CLIENTE,FECHA_PAGO,IMPORTE,METODO,NUM_OPERACION,OBSERVACION,REGISTRADO_POR) VALUES (@id,@pv,@cuo,@cli,@f,@imp,@met,@nop,@obs,@usr)');
  return id;
}

// Cuotas vigentes (saldo > 0) del cliente, agrupadas por preventa cobrable (no finalizadas ni cerradas)
async function cuotasVigentesCliente(pool, idCliente) {
  const pvs = (await pool.request().input('cli', sql.NVarChar(50), idCliente).query(`
    SELECT p.ID_PREVENTA, p.CODIGO, p.NOMBRE, p.ESTADO, pc.VENDEDOR
    FROM dbo.PREVENTAS p INNER JOIN dbo.PREVENTA_CLIENTES pc ON pc.ID_PREVENTA = p.ID_PREVENTA
    WHERE pc.ID_CLIENTE=@cli AND pc.ACTIVO=1 AND UPPER(p.ESTADO) NOT IN ('FINALIZADA','CERRADA')
    ORDER BY p.FECHA_INICIO ASC`)).recordset;
  const out = [];
  for (const pv of pvs) {
    const cuotas = (await cuotasDePreventa(pool, pv.ID_PREVENTA, idCliente)).filter(c => c.saldo > 0.009);
    if (!cuotas.length) continue;
    out.push({ idPreventa: pv.ID_PREVENTA, codigo: pv.CODIGO || '', nombre: pv.NOMBRE || '', estado: pv.ESTADO || '', vendedor: pv.VENDEDOR || '', cuotas, total: round2(cuotas.reduce((a, c) => a + c.saldo, 0)) });
  }
  return out;
}

// Saldo PRE VENTAS por cliente (cuotas pendientes de preventas abiertas), respetando la visibilidad
// del admin (maestro todo; los demas solo preventas no denegadas) y el permiso del modulo.
export async function saldosPreventaPorCliente(pool, user) {
  if (!user || String(user.rol || '').toUpperCase() !== 'ADMIN') return {};
  const row = (await pool.request().input('id', sql.NVarChar(50), String(user.id || '')).query('SELECT TOP 1 ES_ADMIN_MAESTRO, PUEDE_VER_PREVENTAS FROM dbo.USUARIOS WHERE ID_USUARIO=@id')).recordset[0];
  if (!row) return {};
  const maestro = Number(row.ES_ADMIN_MAESTRO || 0) === 1;
  if (!maestro && Number(row.PUEDE_VER_PREVENTAS || 0) !== 1) return {};
  const req = pool.request();
  let filtro = '';
  if (!maestro) { req.input('u', sql.NVarChar(50), String(user.id)); filtro = "AND NOT EXISTS (SELECT 1 FROM dbo.PERMISOS_PREVENTA pe WHERE pe.ID_PREVENTA=pv.ID_PREVENTA AND pe.ID_USUARIO=@u AND ISNULL(pe.PUEDE_VER,0)=0)"; }
  const r = await req.query(`
    SELECT c.ID_CLIENTE,
           SUM(CASE WHEN c.MONTO_PROGRAMADO - ISNULL(pp.PAG,0) > 0.009 THEN c.MONTO_PROGRAMADO - ISNULL(pp.PAG,0) ELSE 0 END) AS SALDO_PV,
           COUNT(CASE WHEN c.MONTO_PROGRAMADO - ISNULL(pp.PAG,0) > 0.009 THEN 1 END) AS N_PV
    FROM dbo.CRONOGRAMA_PREVENTA c
    INNER JOIN dbo.PREVENTAS pv ON pv.ID_PREVENTA=c.ID_PREVENTA AND UPPER(ISNULL(pv.ESTADO,'')) NOT IN ('FINALIZADA','CERRADA')
    INNER JOIN dbo.PREVENTA_CLIENTES pc ON pc.ID_PREVENTA=c.ID_PREVENTA AND pc.ID_PVC=c.ID_PVC AND pc.ACTIVO=1
    LEFT JOIN (SELECT ID_CUOTA, SUM(CASE WHEN ESTADO='ACTIVO' THEN IMPORTE ELSE 0 END) AS PAG FROM dbo.PAGOS_PREVENTA GROUP BY ID_CUOTA) pp ON pp.ID_CUOTA=c.ID_CUOTA
    WHERE 1=1 ${filtro}
    GROUP BY c.ID_CLIENTE
    HAVING SUM(CASE WHEN c.MONTO_PROGRAMADO - ISNULL(pp.PAG,0) > 0.009 THEN c.MONTO_PROGRAMADO - ISNULL(pp.PAG,0) ELSE 0 END) > 0.009`);
  const map = {};
  for (const x of r.recordset) map[String(x.ID_CLIENTE)] = { saldo: round2(toNum(x.SALDO_PV)), n: Number(x.N_PV || 0) };
  return map;
}

// Deudas vigentes de un cliente: de pedidos (tabla DEUDAS) + cuotas por cobrar de PRE VENTAS.
// Lo usan el cobro de ruta (crear ruta / visita) y el detalle del pedido. Permisos: el admin ve solo las
// preventas con acceso; el repartidor, solo clientes de sus rutas asignadas.
export async function deudasVigentesCliente(params) {
  const user = await requireAuth(params);
  const pool = await getPool();
  const idCliente = cleanStr(params.idCliente, 50);
  if (!idCliente) throw new Error('Selecciona un cliente.');
  const esAdmin = String(user.rol || '').toUpperCase() === 'ADMIN';
  let idsDenegadas = null; // null = todas las preventas del cliente; 'ALL' = ninguna (sin permiso del modulo)
  if (esAdmin) {
    const row = (await pool.request().input('id', sql.NVarChar(50), String(user.id || '')).query('SELECT TOP 1 ES_ADMIN_MAESTRO, PUEDE_VER_PREVENTAS FROM dbo.USUARIOS WHERE ID_USUARIO=@id')).recordset[0];
    const maestro = row && Number(row.ES_ADMIN_MAESTRO || 0) === 1;
    if (!maestro) {
      // Misma regla que el modulo PRE VENTAS: sin fila por preventa se ve (manda el modulo);
      // solo oculta la fila explicita con "Ver" desmarcado. Sin modulo, ninguna.
      if (!row || Number(row.PUEDE_VER_PREVENTAS || 0) !== 1) idsDenegadas = 'ALL';
      else idsDenegadas = new Set((await pool.request().input('u', sql.NVarChar(50), String(user.id)).query('SELECT ID_PREVENTA FROM dbo.PERMISOS_PREVENTA WHERE ID_USUARIO=@u AND ISNULL(PUEDE_VER,0)=0')).recordset.map(x => String(x.ID_PREVENTA)));
    }
  } else {
    if (!(await clienteEsDelRepartidor(pool, user, idCliente))) throw new Error('Este cliente no está asignado a tus rutas.');
  }
  // "Puede ver deudas" apagado: tampoco se entregan deudas/cuotas por esta via, SALVO el cobro
  // asignado y abierto de ese cliente (misma excepcion momentanea que getClientDebts).
  let asignadoCobro = false;
  if (!esAdmin && user.puedeVerDeudas === false) {
    asignadoCobro = await clienteTieneCobroAsignadoAbierto(pool, user, idCliente);
    if (!asignadoCobro) return { ok: true, idCliente, pedidos: [], totalPedidos: 0, preventas: [], totalPreventa: 0, sinPermiso: true };
  }
  const verPedidos = !!user.esAdminMaestro || user.puedeVerDeudas !== false || asignadoCobro;
  const hasVendDPed = (await pool.request().query("SELECT COL_LENGTH('dbo.DEUDAS','VENDEDOR') AS c")).recordset[0]?.c != null;
  const pedR = verPedidos ? await pool.request().input('cli', sql.NVarChar(50), idCliente).query(`
    SELECT ID_DEUDA, MONTO_ORIGINAL, SALDO_PENDIENTE, FECHA_VENCIMIENTO, FECHA_ORIGEN, ID_RUTA_ORIGEN, ESTADO${hasVendDPed ? ', VENDEDOR' : ", '' AS VENDEDOR"}
    FROM dbo.DEUDAS WHERE ID_CLIENTE=@cli AND SALDO_PENDIENTE > 0.009
    ORDER BY FECHA_VENCIMIENTO ASC, CREADO_EN ASC`) : { recordset: [] };
  const pedidos = pedR.recordset.map(x => ({ idDeuda: x.ID_DEUDA, montoOriginal: round2(toNum(x.MONTO_ORIGINAL)), saldo: round2(toNum(x.SALDO_PENDIENTE)), fechaVencimiento: toDateStr(x.FECHA_VENCIMIENTO), fechaOrigen: toDateStr(x.FECHA_ORIGEN), idRutaOrigen: x.ID_RUTA_ORIGEN || '', estado: x.ESTADO || '', vendedorNombre: x.VENDEDOR || '' }));
  let preventas = await cuotasVigentesCliente(pool, idCliente);
  if (idsDenegadas === 'ALL') preventas = [];
  else if (idsDenegadas) preventas = preventas.filter(p => !idsDenegadas.has(String(p.idPreventa)));
  const totalPedidos = round2(pedidos.reduce((a, d) => a + d.saldo, 0));
  const totalPreventa = round2(preventas.reduce((a, p) => a + p.total, 0));
  return { ok: true, idCliente, pedidos, totalPedidos, preventas, totalPreventa };
}

async function verificarPin(pool, user, pin) {
  const confirmPin = cleanStr(pin, 50);
  if (!confirmPin) throw new Error('Ingresa tu contraseña para confirmar.');
  const pr = await pool.request().input('id', sql.NVarChar(50), String(user.id)).query('SELECT TOP 1 PIN FROM dbo.USUARIOS WHERE ID_USUARIO=@id AND ACTIVO=1');
  if (!pr.recordset[0] || !pinCoincide(pr.recordset[0].PIN, confirmPin)) throw new Error('Contraseña incorrecta. No se hizo ningún cambio.');
}

// Cuotas con sus abonos activos y estado calculado (regla unica para todo el modulo)
function estadoCuota(c, hoy = todayISO()) {
  const prog = round2(toNum(c.MONTO_PROGRAMADO));
  const pag = round2(toNum(c.PAGADO));
  const saldo = round2(prog - pag);
  const venc = toDateStr(c.FECHA_VENCIMIENTO);
  let estado;
  if (pag > prog + 0.009) estado = 'SOBREPAGO';
  else if (prog > 0 && saldo <= 0.009) estado = 'PAGADO';
  else if (!venc) estado = pag > 0 ? 'FALTA MONTO' : 'SIN FECHA';
  else if (venc < hoy) estado = pag > 0 ? 'FALTA MONTO' : 'VENCIDO';
  else estado = pag > 0 ? 'FALTA MONTO' : 'PENDIENTE';
  return { programado: prog, pagado: pag, saldo, estado, vencida: !!venc && venc < hoy && saldo > 0.009 };
}

async function cuotasDePreventa(pool, idPreventa, idCliente = '') {
  const req = pool.request().input('id', sql.NVarChar(50), idPreventa);
  if (idCliente) req.input('cli', sql.NVarChar(50), idCliente);
  const r = await req.query(`
    SELECT c.*, cli.NOMBRE AS CLIENTE_NOMBRE,
           ISNULL(SUM(CASE WHEN p.ESTADO='ACTIVO' THEN p.IMPORTE ELSE 0 END),0) AS PAGADO,
           COUNT(CASE WHEN p.ESTADO='ACTIVO' THEN 1 END) AS N_PAGOS
    FROM dbo.CRONOGRAMA_PREVENTA c
    INNER JOIN dbo.CLIENTES cli ON cli.ID_CLIENTE = c.ID_CLIENTE
    LEFT JOIN dbo.PAGOS_PREVENTA p ON p.ID_CUOTA = c.ID_CUOTA
    WHERE c.ID_PREVENTA=@id${idCliente ? ' AND c.ID_CLIENTE=@cli' : ''}
    GROUP BY c.ID_CUOTA, c.ID_PREVENTA, c.ID_PVC, c.ID_CLIENTE, c.NUM_CUOTA, c.FECHA_VENCIMIENTO, c.MONTO_PROGRAMADO, c.OBSERVACION, c.CREADO_POR, c.CREADO_EN, c.ACTUALIZADO_EN, cli.NOMBRE
    ORDER BY cli.NOMBRE ASC, c.NUM_CUOTA ASC`);
  return r.recordset.map(c => {
    const st = estadoCuota(c);
    return { idCuota: c.ID_CUOTA, idPreventa: c.ID_PREVENTA, idPvc: c.ID_PVC, idCliente: c.ID_CLIENTE, clienteNombre: c.CLIENTE_NOMBRE || '', numCuota: Number(c.NUM_CUOTA || 0), fechaVencimiento: toDateStr(c.FECHA_VENCIMIENTO), montoProgramado: st.programado, pagado: st.pagado, saldo: st.saldo, estado: st.estado, vencida: st.vencida, nPagos: Number(c.N_PAGOS || 0), observacion: c.OBSERVACION || '', creadoPor: c.CREADO_POR || '', creadoEn: c.CREADO_EN || null };
  });
}

async function totalesPreventa(pool, idPreventa) {
  const r = await pool.request().input('id', sql.NVarChar(50), idPreventa).query(`
    SELECT
      (SELECT COUNT(*) FROM dbo.PREVENTA_CLIENTES c WHERE c.ID_PREVENTA=@id AND c.ACTIVO=1) AS CLIENTES,
      (SELECT ISNULL(SUM(MONTO_SOLICITADO),0) FROM dbo.CREDITOS_PREVENTA WHERE ID_PREVENTA=@id AND ESTADO<>'ANULADO') AS SOLICITADO,
      (SELECT ISNULL(SUM(MONTO_APROBADO),0) FROM dbo.CREDITOS_PREVENTA WHERE ID_PREVENTA=@id AND ESTADO<>'ANULADO') AS APROBADO,
      (SELECT ISNULL(SUM(IMPORTE),0) FROM dbo.PAGOS_PREVENTA WHERE ID_PREVENTA=@id AND ESTADO='ACTIVO') AS COBRADO,
      (SELECT ISNULL(SUM(MONTO),0) FROM dbo.DESPACHOS_PREVENTA WHERE ID_PREVENTA=@id AND ESTADO='ACTIVO') AS DESPACHADO,
      (SELECT ISNULL(SUM(MONTO_PROGRAMADO),0) FROM dbo.CRONOGRAMA_PREVENTA WHERE ID_PREVENTA=@id) AS PROGRAMADO`);
  const x = r.recordset[0] || {};
  const aprobado = round2(toNum(x.APROBADO)), cobrado = round2(toNum(x.COBRADO));
  return {
    clientes: Number(x.CLIENTES || 0), solicitado: round2(toNum(x.SOLICITADO)), aprobado, cobrado,
    despachado: round2(toNum(x.DESPACHADO)), programado: round2(toNum(x.PROGRAMADO)),
    saldo: round2(aprobado - cobrado), saldoAFavor: round2(Math.max(0, cobrado - aprobado))
  };
}

// ===== LISTA Y ADMINISTRACION DE PREVENTAS =====
export async function preventasListar(params) {
  const { pool, maestro, user } = await ctxBase(params);
  const req = pool.request();
  let filtro = '';
  // Sin fila de permiso = visible (manda el permiso del módulo PUEDE_VER_PREVENTAS); una fila con Ver desmarcado la oculta
  if (!maestro) { req.input('u', sql.NVarChar(50), String(user.id)); filtro = 'WHERE NOT EXISTS (SELECT 1 FROM dbo.PERMISOS_PREVENTA pe WHERE pe.ID_PREVENTA = p.ID_PREVENTA AND pe.ID_USUARIO=@u AND ISNULL(pe.PUEDE_VER,0)=0)'; }
  const r = await req.query(`
    SELECT p.*,
      (SELECT COUNT(*) FROM dbo.PREVENTA_CLIENTES c WHERE c.ID_PREVENTA=p.ID_PREVENTA AND c.ACTIVO=1) AS CLIENTES,
      (SELECT ISNULL(SUM(MONTO_SOLICITADO),0) FROM dbo.CREDITOS_PREVENTA WHERE ID_PREVENTA=p.ID_PREVENTA AND ESTADO<>'ANULADO') AS SOLICITADO,
      (SELECT ISNULL(SUM(MONTO_APROBADO),0) FROM dbo.CREDITOS_PREVENTA WHERE ID_PREVENTA=p.ID_PREVENTA AND ESTADO<>'ANULADO') AS APROBADO,
      (SELECT ISNULL(SUM(IMPORTE),0) FROM dbo.PAGOS_PREVENTA WHERE ID_PREVENTA=p.ID_PREVENTA AND ESTADO='ACTIVO') AS COBRADO,
      (SELECT ISNULL(SUM(MONTO),0) FROM dbo.DESPACHOS_PREVENTA WHERE ID_PREVENTA=p.ID_PREVENTA AND ESTADO='ACTIVO') AS DESPACHADO
    FROM dbo.PREVENTAS p ${filtro}
    ORDER BY CASE p.ESTADO WHEN 'ACTIVA' THEN 0 WHEN 'PLANIFICADA' THEN 1 WHEN 'FINALIZADA' THEN 2 ELSE 3 END, p.FECHA_INICIO DESC, p.CREADO_EN DESC`);
  const preventas = r.recordset.map(p => {
    const aprobado = round2(toNum(p.APROBADO)), cobrado = round2(toNum(p.COBRADO));
    return { idPreventa: p.ID_PREVENTA, codigo: p.CODIGO, nombre: p.NOMBRE, descripcion: p.DESCRIPCION || '', fechaInicio: toDateStr(p.FECHA_INICIO), fechaFin: toDateStr(p.FECHA_FIN), estado: p.ESTADO, observaciones: p.OBSERVACIONES || '', creadoPor: p.CREADO_POR || '', creadoEn: p.CREADO_EN || null, clientes: Number(p.CLIENTES || 0), solicitado: round2(toNum(p.SOLICITADO)), aprobado, cobrado, saldo: round2(aprobado - cobrado), despachado: round2(toNum(p.DESPACHADO)) };
  });
  const totalPreventas = Number((await pool.request().query('SELECT COUNT(*) AS n FROM dbo.PREVENTAS')).recordset[0]?.n || 0);
  return { ok: true, maestro, preventas, totalPreventas };
}

export async function preventaGuardar(params) {
  const { user, pool, maestro } = await ctxBase(params);
  if (!maestro) throw new Error('Solo el admin maestro puede crear o editar preventas.');
  let idPreventa = cleanStr(params.idPreventa, 50);
  const nombre = cleanStr(params.nombre, 200);
  if (!nombre) throw new Error('El nombre de la preventa es obligatorio.');
  const descripcion = cleanStr(params.descripcion, 500);
  const observaciones = cleanStr(params.observaciones, 500);
  const fechaInicio = fechaValida(params.fechaInicio, 'fecha de inicio');
  const fechaFin = fechaValida(params.fechaFin, 'fecha de finalización');
  if (fechaInicio && fechaFin && fechaFin < fechaInicio) throw new Error('La fecha de finalización no puede ser anterior a la de inicio.');
  let estado = cleanStr(params.estado, 20).toUpperCase() || 'PLANIFICADA';
  if (!ESTADOS_PREVENTA.includes(estado)) throw new Error('Estado inválido: usa PLANIFICADA, ACTIVA, FINALIZADA o CERRADA.');
  const ex = idPreventa ? (await pool.request().input('id', sql.NVarChar(50), idPreventa).query('SELECT TOP 1 * FROM dbo.PREVENTAS WHERE ID_PREVENTA=@id')).recordset[0] : null;
  if (idPreventa && !ex) throw new Error('Preventa no encontrada.');
  // Una preventa cerrada es solo consulta: se edita únicamente después de reabrirla (proceso controlado con PIN)
  if (ex && ['CERRADA', 'FINALIZADA'].includes(String(ex.ESTADO || '').toUpperCase())) throw new Error(`La preventa está ${ex.ESTADO}: solo consulta. Reábrela con PIN desde "Reabrir preventa" antes de editarla.`);
  // El cierre es un proceso controlado (PIN + auditoría): nunca se cambia el estado a CERRADA/FINALIZADA desde este formulario
  if (['CERRADA', 'FINALIZADA'].includes(estado)) throw new Error('Para cerrar una preventa usa el botón "Cerrar preventa" (controlado, con PIN y auditoría).');
  let codigo = ex?.CODIGO || '';
  if (!codigo) {
    const anio = (fechaInicio || todayISO()).slice(0, 4);
    const cs = await pool.request().query(`SELECT CODIGO FROM dbo.PREVENTAS WHERE CODIGO LIKE 'PV-${anio}-%'`);
    let maxN = 0;
    for (const row of cs.recordset) { const m = String(row.CODIGO || '').match(/-(\d+)$/); if (m) maxN = Math.max(maxN, parseInt(m[1], 10)); }
    codigo = `PV-${anio}-${String(maxN + 1).padStart(3, '0')}`;
  }
  if (!idPreventa) idPreventa = nid('PV');
  const req = pool.request()
    .input('id', sql.NVarChar(50), idPreventa).input('cod', sql.NVarChar(30), codigo).input('nom', sql.NVarChar(200), nombre)
    .input('desc', sql.NVarChar(500), descripcion || null).input('fi', sql.Date, fechaInicio).input('ff', sql.Date, fechaFin)
    .input('est', sql.NVarChar(20), estado).input('obs', sql.NVarChar(500), observaciones || null).input('usr', sql.NVarChar(150), user.nombre || user.id);
  if (ex) {
    await req.query("UPDATE dbo.PREVENTAS SET NOMBRE=@nom, DESCRIPCION=@desc, FECHA_INICIO=@fi, FECHA_FIN=@ff, ESTADO=@est, OBSERVACIONES=@obs, ACTUALIZADO_EN=SYSUTCDATETIME() WHERE ID_PREVENTA=@id");
    await auditar(pool, user, idPreventa, 'PREVENTA_EDITADA', `Preventa ${codigo} editada`, { nombre: ex.NOMBRE, fechaInicio: toDateStr(ex.FECHA_INICIO), fechaFin: toDateStr(ex.FECHA_FIN), estado: ex.ESTADO }, { nombre, fechaInicio, fechaFin, estado });
  } else {
    await req.query("INSERT INTO dbo.PREVENTAS (ID_PREVENTA,CODIGO,NOMBRE,DESCRIPCION,FECHA_INICIO,FECHA_FIN,ESTADO,OBSERVACIONES,CREADO_POR) VALUES (@id,@cod,@nom,@desc,@fi,@ff,@est,@obs,@usr)");
    await auditar(pool, user, idPreventa, 'PREVENTA_CREADA', `Preventa ${codigo} (${nombre}) creada para ${fechaInicio || '-'} al ${fechaFin || '-'}`, null, { nombre, fechaInicio, fechaFin, estado });
  }
  return { ok: true, idPreventa, codigo };
}

// Pendientes de una preventa: cuotas por cobrar, saldo de crédito y saldo por despachar
async function pendientesPreventa(pool, idPreventa) {
  const r = (await pool.request().input('id', sql.NVarChar(50), idPreventa).query(`
    SELECT
      (SELECT COUNT(*) FROM dbo.CRONOGRAMA_PREVENTA c WHERE c.ID_PREVENTA=@id AND c.MONTO_PROGRAMADO > ISNULL((SELECT SUM(CASE WHEN p.ESTADO='ACTIVO' THEN p.IMPORTE ELSE 0 END) FROM dbo.PAGOS_PREVENTA p WHERE p.ID_CUOTA=c.ID_CUOTA),0) + 0.009) AS CUOTAS,
      (SELECT ISNULL(SUM(CASE WHEN c.MONTO_PROGRAMADO > ISNULL(x.pag,0) + 0.009 THEN c.MONTO_PROGRAMADO - ISNULL(x.pag,0) ELSE 0 END),0) FROM dbo.CRONOGRAMA_PREVENTA c OUTER APPLY (SELECT SUM(CASE WHEN p.ESTADO='ACTIVO' THEN p.IMPORTE ELSE 0 END) AS pag FROM dbo.PAGOS_PREVENTA p WHERE p.ID_CUOTA=c.ID_CUOTA) x WHERE c.ID_PREVENTA=@id) AS SALDO_CUOTAS,
      (SELECT ISNULL(SUM(MONTO_APROBADO),0) FROM dbo.CREDITOS_PREVENTA WHERE ID_PREVENTA=@id AND ESTADO<>'ANULADO') AS APROBADO,
      (SELECT ISNULL(SUM(IMPORTE),0) FROM dbo.PAGOS_PREVENTA WHERE ID_PREVENTA=@id AND ESTADO='ACTIVO') AS COBRADO,
      (SELECT ISNULL(SUM(MONTO),0) FROM dbo.DESPACHOS_PREVENTA WHERE ID_PREVENTA=@id AND ESTADO='ACTIVO') AS DESPACHADO`)).recordset[0] || {};
  const aprobado = round2(toNum(r.APROBADO)), cobrado = round2(toNum(r.COBRADO)), despachado = round2(toNum(r.DESPACHADO));
  return { cuotas: Number(r.CUOTAS || 0), saldoCuotas: round2(toNum(r.SALDO_CUOTAS)), porCobrar: round2(Math.max(0, aprobado - cobrado)), porDespachar: round2(Math.max(0, aprobado - despachado)) };
}
function resumenPendientes(p) {
  const partes = [];
  if (p.cuotas > 0) partes.push(`${p.cuotas} cuota(s) por cobrar (S/ ${p.saldoCuotas.toFixed(2)})`);
  if (p.porCobrar > 0.009) partes.push(`S/ ${p.porCobrar.toFixed(2)} de crédito aprobado sin cobrar`);
  if (p.porDespachar > 0.009) partes.push(`S/ ${p.porDespachar.toFixed(2)} aprobado sin despachar`);
  return partes.join(" · ");
}

export async function preventaCerrar(params) {
  const { user, pool, maestro, pv, idPreventa } = await ctxPreventa(params, { escribir: false });
  if (!maestro) throw new Error('Solo el admin maestro puede cerrar una preventa.');
  await verificarPin(pool, user, params.confirmPin ?? params.password);
  const nuevo = cleanStr(params.estado, 20).toUpperCase() || 'CERRADA';
  if (!['CERRADA', 'FINALIZADA'].includes(nuevo)) throw new Error('Para cerrar usa CERRADA o FINALIZADA.');
  if (['CERRADA', 'FINALIZADA'].includes(String(pv.ESTADO || '').toUpperCase())) throw new Error(`La preventa ya está ${pv.ESTADO}.`);
  const pend = await pendientesPreventa(pool, idPreventa);
  const forzar = params.forzar === true || String(params.forzar) === '1' || String(params.forzar).toLowerCase() === 'true';
  const txtPend = resumenPendientes(pend);
  if (txtPend && !forzar) throw new Error(`La preventa todavía tiene pendientes: ${txtPend}. Si de verdad deseas cerrarla, confirma "Cerrar de todas formas" (queda auditado).`);
  await pool.request().input('id', sql.NVarChar(50), idPreventa).input('est', sql.NVarChar(20), nuevo)
    .query('UPDATE dbo.PREVENTAS SET ESTADO=@est, ACTUALIZADO_EN=SYSUTCDATETIME() WHERE ID_PREVENTA=@id');
  await auditar(pool, user, idPreventa, 'PREVENTA_CERRADA', `Preventa ${pv.CODIGO} pasó de ${pv.ESTADO} a ${nuevo}${txtPend ? ` CON PENDIENTES (forzado): ${txtPend}` : ' sin pendientes'}`, { estado: pv.ESTADO }, { estado: nuevo, pendientes: pend });
  return { ok: true, estado: nuevo, pendientes: pend };
}

export async function preventaReabrir(params) {
  const { user, pool, maestro, pv, idPreventa } = await ctxPreventa(params, { escribir: false });
  if (!maestro) throw new Error('Solo el admin maestro puede reabrir una preventa.');
  if (!['CERRADA', 'FINALIZADA'].includes(String(pv.ESTADO || '').toUpperCase())) return { ok: true, estado: pv.ESTADO, yaAbierta: true };
  await verificarPin(pool, user, params.confirmPin ?? params.password);
  await pool.request().input('id', sql.NVarChar(50), idPreventa)
    .query("UPDATE dbo.PREVENTAS SET ESTADO='ACTIVA', ACTUALIZADO_EN=SYSUTCDATETIME() WHERE ID_PREVENTA=@id");
  await auditar(pool, user, idPreventa, 'PREVENTA_REABIERTA', `Preventa ${pv.CODIGO} reabierta (antes ${pv.ESTADO})`, { estado: pv.ESTADO }, { estado: 'ACTIVA' });
  return { ok: true, estado: 'ACTIVA' };
}

// ===== DETALLE / DASHBOARD DE UNA PREVENTA =====
export async function preventaDetalle(params) {
  const { pool, maestro, user, pv, idPreventa, cerrada, puedeAdministrar } = await ctxPreventa(params);
  const tot = await totalesPreventa(pool, idPreventa);
  // Control por cliente (como la hoja de Excel): aprobado, programado, cobrado, despachado, saldo y cuotas vencidas
  const ctrlR = await pool.request().input('id', sql.NVarChar(50), idPreventa).input('hoy', sql.Date, todayISO()).query(`
    SELECT pc.ID_CLIENTE, cli.NOMBRE, cli.DNI, pc.LINEA_CREDITO, pc.ACTIVO,
      ISNULL((SELECT SUM(cr.MONTO_APROBADO) FROM dbo.CREDITOS_PREVENTA cr WHERE cr.ID_PVC=pc.ID_PVC AND cr.ESTADO<>'ANULADO'),0) AS APROBADO,
      ISNULL((SELECT SUM(c.MONTO_PROGRAMADO) FROM dbo.CRONOGRAMA_PREVENTA c WHERE c.ID_PVC=pc.ID_PVC),0) AS PROGRAMADO,
      ISNULL((SELECT SUM(pg.IMPORTE) FROM dbo.PAGOS_PREVENTA pg WHERE pg.ID_PREVENTA=pc.ID_PREVENTA AND pg.ID_CLIENTE=pc.ID_CLIENTE AND pg.ESTADO='ACTIVO'),0) AS PAGADO,
      ISNULL((SELECT SUM(d.MONTO) FROM dbo.DESPACHOS_PREVENTA d WHERE d.ID_PREVENTA=pc.ID_PREVENTA AND d.ID_CLIENTE=pc.ID_CLIENTE AND d.ESTADO='ACTIVO'),0) AS DESPACHADO,
      ISNULL((SELECT COUNT(*) FROM dbo.CRONOGRAMA_PREVENTA c WHERE c.ID_PVC=pc.ID_PVC AND c.FECHA_VENCIMIENTO IS NOT NULL AND c.FECHA_VENCIMIENTO < @hoy
        AND (SELECT ISNULL(SUM(CASE WHEN p2.ESTADO='ACTIVO' THEN p2.IMPORTE ELSE 0 END),0) FROM dbo.PAGOS_PREVENTA p2 WHERE p2.ID_CUOTA=c.ID_CUOTA) < c.MONTO_PROGRAMADO - 0.009),0) AS VENCIDAS
    FROM dbo.PREVENTA_CLIENTES pc INNER JOIN dbo.CLIENTES cli ON cli.ID_CLIENTE=pc.ID_CLIENTE
    WHERE pc.ID_PREVENTA=@id ORDER BY pc.ACTIVO DESC, cli.NOMBRE ASC`);
  const controlPorCliente = ctrlR.recordset.map(x => {
    const aprobado = round2(toNum(x.APROBADO)), programado = round2(toNum(x.PROGRAMADO)), pagado = round2(toNum(x.PAGADO)), despachado = round2(toNum(x.DESPACHADO));
    return { idCliente: x.ID_CLIENTE, nombre: x.NOMBRE || '', dni: x.DNI || '', activo: !!x.ACTIVO, lineaCredito: round2(toNum(x.LINEA_CREDITO)), aprobado, programado, pagado, despachado, saldo: round2(aprobado - pagado), vencidas: Number(x.VENCIDAS || 0) };
  });
  const cuotas = await cuotasDePreventa(pool, idPreventa);
  const cuotasPend = cuotas.filter(c => c.estado !== 'PAGADO' && c.estado !== 'SOBREPAGO').length;
  const cuotasVenc = cuotas.filter(c => c.vencida).length;
  const porMarca = (await pool.request().input('id', sql.NVarChar(50), idPreventa).query("SELECT MARCA, ISNULL(SUM(MONTO_APROBADO),0) AS APROBADO, ISNULL(SUM(MONTO_SOLICITADO),0) AS SOLICITADO FROM dbo.CREDITOS_PREVENTA WHERE ID_PREVENTA=@id AND ESTADO<>'ANULADO' GROUP BY MARCA ORDER BY APROBADO DESC")).recordset.map(x => ({ marca: x.MARCA || '', aprobado: round2(toNum(x.APROBADO)), solicitado: round2(toNum(x.SOLICITADO)) }));
  const porMetodo = (await pool.request().input('id', sql.NVarChar(50), idPreventa).query("SELECT METODO, ISNULL(SUM(IMPORTE),0) AS TOTAL FROM dbo.PAGOS_PREVENTA WHERE ID_PREVENTA=@id AND ESTADO='ACTIVO' GROUP BY METODO ORDER BY TOTAL DESC")).recordset.map(x => ({ metodo: x.METODO || '', total: round2(toNum(x.TOTAL)) }));
  const estadosCuotas = {};
  for (const c of cuotas) estadosCuotas[c.estado] = (estadosCuotas[c.estado] || 0) + 1;
  const info = { idPreventa: pv.ID_PREVENTA, codigo: pv.CODIGO, nombre: pv.NOMBRE, descripcion: pv.DESCRIPCION || '', fechaInicio: toDateStr(pv.FECHA_INICIO), fechaFin: toDateStr(pv.FECHA_FIN), estado: pv.ESTADO, observaciones: pv.OBSERVACIONES || '', creadoPor: pv.CREADO_POR || '', creadoEn: pv.CREADO_EN || null };
  return { ok: true, maestro, cerrada, preventa: info, totales: tot, controlPorCliente, cuotasPendientes: cuotasPend, cuotasVencidas: cuotasVenc, porMarca, porMetodo, estadosCuotas, puedeAdministrar };
}

// ===== CLIENTES DE LA PREVENTA =====
export async function preventaClientes(params) {
  const { pool, idPreventa } = await ctxPreventa(params);
  const r = await pool.request().input('id', sql.NVarChar(50), idPreventa).query(`
    SELECT pc.*, c.NOMBRE, c.DNI, c.TELEFONO, c.DIRECCION, c.ZONA, c.ACTIVO AS CLI_ACTIVO,
      (SELECT ISNULL(SUM(MONTO_SOLICITADO),0) FROM dbo.CREDITOS_PREVENTA cr WHERE cr.ID_PVC=pc.ID_PVC AND cr.ESTADO<>'ANULADO') AS SOLICITADO,
      (SELECT ISNULL(SUM(MONTO_APROBADO),0) FROM dbo.CREDITOS_PREVENTA cr WHERE cr.ID_PVC=pc.ID_PVC AND cr.ESTADO<>'ANULADO') AS APROBADO,
      (SELECT ISNULL(SUM(p.IMPORTE),0) FROM dbo.PAGOS_PREVENTA p WHERE p.ID_PREVENTA=pc.ID_PREVENTA AND p.ID_CLIENTE=pc.ID_CLIENTE AND p.ESTADO='ACTIVO') AS PAGADO,
      (SELECT ISNULL(SUM(d.MONTO),0) FROM dbo.DESPACHOS_PREVENTA d WHERE d.ID_PREVENTA=pc.ID_PREVENTA AND d.ID_CLIENTE=pc.ID_CLIENTE AND d.ESTADO='ACTIVO') AS DESPACHADO
    FROM dbo.PREVENTA_CLIENTES pc INNER JOIN dbo.CLIENTES c ON c.ID_CLIENTE = pc.ID_CLIENTE
    WHERE pc.ID_PREVENTA=@id ORDER BY pc.ACTIVO DESC, c.NOMBRE ASC`);
  return { ok: true, clientes: r.recordset.map(x => {
    const aprobado = round2(toNum(x.APROBADO)), pagado = round2(toNum(x.PAGADO));
    return { idPvc: x.ID_PVC, idCliente: x.ID_CLIENTE, nombre: x.NOMBRE || '', dni: x.DNI || '', telefono: x.TELEFONO || '', direccion: x.DIRECCION || '', zona: x.ZONA || '', vendedor: x.VENDEDOR || '', lineaCredito: round2(toNum(x.LINEA_CREDITO)), solicitado: round2(toNum(x.SOLICITADO)), aprobado, pagado, despachado: round2(toNum(x.DESPACHADO)), saldo: round2(aprobado - pagado), activo: !!x.ACTIVO, clienteActivo: !!x.CLI_ACTIVO, observacion: x.OBSERVACION || '' };
  }) };
}

export async function preventaClienteAgregar(params) {
  const { user, pool, idPreventa } = await ctxPreventa(params, { escribir: true });
  const idCliente = cleanStr(params.idCliente, 50);
  if (!idCliente) throw new Error('Selecciona un cliente.');
  const cli = (await pool.request().input('id', sql.NVarChar(50), idCliente).query('SELECT TOP 1 ID_CLIENTE, NOMBRE FROM dbo.CLIENTES WHERE ID_CLIENTE=@id')).recordset[0];
  if (!cli) throw new Error('Cliente no encontrado.');
  const linea = montoVal(params.lineaCredito, 'línea de crédito');
  const vendedor = cleanStr(params.vendedor, 100);
  const existe = (await pool.request().input('pv', sql.NVarChar(50), idPreventa).input('cli', sql.NVarChar(50), idCliente).query('SELECT TOP 1 ID_PVC, ACTIVO, LINEA_CREDITO FROM dbo.PREVENTA_CLIENTES WHERE ID_PREVENTA=@pv AND ID_CLIENTE=@cli')).recordset[0];
  if (existe) {
    if (Number(existe.ACTIVO || 0) === 1) throw new Error('Ese cliente ya está en esta preventa: edítalo en la lista si deseas cambiar su línea de crédito o vendedor.');
    // Reactivar conservando su línea si no se indica una nueva (nunca se borra sin querer)
    const lineaFinal = linea > 0 ? linea : round2(toNum(existe.LINEA_CREDITO));
    await pool.request().input('id', sql.NVarChar(50), existe.ID_PVC).input('linea', sql.Decimal(18, 2), lineaFinal).input('vend', sql.NVarChar(100), vendedor || null)
      .query('UPDATE dbo.PREVENTA_CLIENTES SET ACTIVO=1, LINEA_CREDITO=@linea, VENDEDOR=COALESCE(NULLIF(@vend,\'\'),VENDEDOR), ACTUALIZADO_EN=SYSUTCDATETIME() WHERE ID_PVC=@id');
    await auditar(pool, user, idPreventa, 'CLIENTE_REACTIVADO', `Cliente ${cli.NOMBRE} (${idCliente}) reactivado en la preventa con línea S/ ${lineaFinal.toFixed(2)}`);
    return { ok: true, idPvc: existe.ID_PVC, reactivado: true };
  }
  const idPvc = nid('PVC');
  await pool.request().input('id', sql.NVarChar(50), idPvc).input('pv', sql.NVarChar(50), idPreventa).input('cli', sql.NVarChar(50), idCliente)
    .input('linea', sql.Decimal(18, 2), linea).input('vend', sql.NVarChar(100), vendedor || null).input('usr', sql.NVarChar(150), user.nombre || user.id)
    .query('INSERT INTO dbo.PREVENTA_CLIENTES (ID_PVC,ID_PREVENTA,ID_CLIENTE,LINEA_CREDITO,VENDEDOR,CREADO_POR) VALUES (@id,@pv,@cli,@linea,@vend,@usr)');
  await auditar(pool, user, idPreventa, 'CLIENTE_AGREGADO', `Cliente ${cli.NOMBRE} (${idCliente}) agregado a la preventa con línea S/ ${linea.toFixed(2)}`);
  return { ok: true, idPvc };
}

export async function preventaClienteGuardar(params) {
  const { user, pool, idPreventa } = await ctxPreventa(params, { escribir: true });
  const idPvc = cleanStr(params.idPvc, 50);
  if (!idPvc) throw new Error('Falta el cliente de la preventa.');
  const row = (await pool.request().input('id', sql.NVarChar(50), idPvc).input('pv', sql.NVarChar(50), idPreventa).query('SELECT TOP 1 * FROM dbo.PREVENTA_CLIENTES WHERE ID_PVC=@id AND ID_PREVENTA=@pv')).recordset[0];
  if (!row) throw new Error('El cliente no pertenece a esta preventa.');
  const linea = montoVal(params.lineaCredito, 'línea de crédito');
  const vendedor = cleanStr(params.vendedor, 100);
  const obs = cleanStr(params.observacion, 500);
  const activo = params.activo === false || String(params.activo) === '0' ? 0 : 1;
  await pool.request().input('id', sql.NVarChar(50), idPvc).input('linea', sql.Decimal(18, 2), linea).input('vend', sql.NVarChar(100), vendedor || null)
    .input('obs', sql.NVarChar(500), obs || null).input('act', sql.Bit, activo)
    .query('UPDATE dbo.PREVENTA_CLIENTES SET LINEA_CREDITO=@linea, VENDEDOR=@vend, OBSERVACION=@obs, ACTIVO=@act, ACTUALIZADO_EN=SYSUTCDATETIME() WHERE ID_PVC=@id');
  await auditar(pool, user, idPreventa, 'CLIENTE_EDITADO', `Cliente ${row.ID_CLIENTE} de la preventa actualizado`, { linea: toNum(row.LINEA_CREDITO), vendedor: row.VENDEDOR, activo: !!row.ACTIVO }, { linea, vendedor, activo: !!activo });
  return { ok: true };
}

// ===== CREDITOS POR MARCA =====
export async function preventaCreditos(params) {
  const { pool, idPreventa } = await ctxPreventa(params);
  const req = pool.request().input('id', sql.NVarChar(50), idPreventa);
  const idCliente = cleanStr(params.idCliente, 50);
  if (idCliente) req.input('cli', sql.NVarChar(50), idCliente);
  const r = await req.query(`
    SELECT cr.*, cli.NOMBRE AS CLIENTE_NOMBRE,
      (SELECT ISNULL(SUM(d.MONTO),0) FROM dbo.DESPACHOS_PREVENTA d WHERE d.ID_CREDITO=cr.ID_CREDITO AND d.ESTADO='ACTIVO') AS DESPACHADO
    FROM dbo.CREDITOS_PREVENTA cr INNER JOIN dbo.CLIENTES cli ON cli.ID_CLIENTE=cr.ID_CLIENTE
    WHERE cr.ID_PREVENTA=@id${idCliente ? ' AND cr.ID_CLIENTE=@cli' : ''} ORDER BY cli.NOMBRE ASC, cr.MARCA ASC`);
  return { ok: true, creditos: r.recordset.map(x => { const aprob = round2(toNum(x.MONTO_APROBADO)), desp = round2(toNum(x.DESPACHADO)); return { idCredito: x.ID_CREDITO, idPvc: x.ID_PVC, idCliente: x.ID_CLIENTE, clienteNombre: x.CLIENTE_NOMBRE || '', marca: x.MARCA || '', numPedido: x.NUM_PEDIDO || '', montoSolicitado: round2(toNum(x.MONTO_SOLICITADO)), montoAprobado: aprob, diferencia: round2(aprob - round2(toNum(x.MONTO_SOLICITADO))), fechaPedido: toDateStr(x.FECHA_PEDIDO), fechaEntrega: toDateStr(x.FECHA_ENTREGA), estado: x.ESTADO || '', observacion: x.OBSERVACION || '', despachado: desp, saldoDespacho: round2(aprob - desp) }; }) };
}

export async function preventaCreditoGuardar(params) {
  const { user, pool, idPreventa } = await ctxPreventa(params, { escribir: true });
  const idCredito = cleanStr(params.idCredito, 50);
  const idPvc = cleanStr(params.idPvc, 50);
  const marca = cleanStr(params.marca, 150);
  if (!marca) throw new Error('La marca es obligatoria.');
  const pvc = (await pool.request().input('id', sql.NVarChar(50), idPvc).input('pv', sql.NVarChar(50), idPreventa).query('SELECT TOP 1 * FROM dbo.PREVENTA_CLIENTES WHERE ID_PVC=@id AND ID_PREVENTA=@pv')).recordset[0];
  if (!pvc) throw new Error('El cliente no pertenece a esta preventa.');
  const sol = montoVal(params.montoSolicitado, 'monto solicitado');
  const apr = montoVal(params.montoAprobado, 'monto aprobado');
  const numPedido = cleanStr(params.numPedido, 50);
  const fechaPedido = fechaValida(params.fechaPedido, 'fecha de pedido');
  const fechaEntrega = fechaValida(params.fechaEntrega, 'fecha de entrega');
  const obs = cleanStr(params.observacion, 500);
  let estado = cleanStr(params.estado, 20).toUpperCase() || 'REGISTRADO';
  if (!['REGISTRADO', 'APROBADO', 'ENTREGADO'].includes(estado)) estado = 'REGISTRADO';
  const ex = idCredito ? (await pool.request().input('id', sql.NVarChar(50), idCredito).input('pv', sql.NVarChar(50), idPreventa).query('SELECT TOP 1 * FROM dbo.CREDITOS_PREVENTA WHERE ID_CREDITO=@id AND ID_PREVENTA=@pv')).recordset[0] : null;
  if (idCredito && !ex) throw new Error('Crédito no encontrado en esta preventa.');
  if (ex && String(ex.ESTADO).toUpperCase() === 'ANULADO') throw new Error('El crédito está anulado y no se puede editar.');
  if (ex) {
    // El crédito no puede quedar aprobado por menos de lo que ya se despachó
    const desp = round2(toNum((await pool.request().input('id', sql.NVarChar(50), idCredito).query("SELECT ISNULL(SUM(MONTO),0) AS t FROM dbo.DESPACHOS_PREVENTA WHERE ID_CREDITO=@id AND ESTADO='ACTIVO'")).recordset[0]?.t));
    if (apr < round2(desp - 0.011)) throw new Error(`El monto aprobado (S/ ${apr.toFixed(2)}) no puede ser menor a lo ya despachado (S/ ${desp.toFixed(2)}).`);
    await pool.request().input('id', sql.NVarChar(50), idCredito).input('marca', sql.NVarChar(150), marca).input('np', sql.NVarChar(50), numPedido || null)
      .input('sol', sql.Decimal(18, 2), sol).input('apr', sql.Decimal(18, 2), apr).input('fp', sql.Date, fechaPedido).input('fe', sql.Date, fechaEntrega)
      .input('est', sql.NVarChar(20), estado).input('obs', sql.NVarChar(500), obs || null)
      .query('UPDATE dbo.CREDITOS_PREVENTA SET MARCA=@marca, NUM_PEDIDO=@np, MONTO_SOLICITADO=@sol, MONTO_APROBADO=@apr, FECHA_PEDIDO=@fp, FECHA_ENTREGA=@fe, ESTADO=@est, OBSERVACION=@obs, ACTUALIZADO_EN=SYSUTCDATETIME() WHERE ID_CREDITO=@id');
    await auditar(pool, user, idPreventa, 'CREDITO_EDITADO', `Crédito ${marca} de ${pvc.ID_CLIENTE} editado`, { solicitado: toNum(ex.MONTO_SOLICITADO), aprobado: toNum(ex.MONTO_APROBADO), estado: ex.ESTADO }, { solicitado: sol, aprobado: apr, estado });
    return { ok: true, idCredito };
  }
  const id = nid('CRE');
  await pool.request().input('id', sql.NVarChar(50), id).input('pv', sql.NVarChar(50), idPreventa).input('pvc', sql.NVarChar(50), idPvc).input('cli', sql.NVarChar(50), pvc.ID_CLIENTE)
    .input('marca', sql.NVarChar(150), marca).input('np', sql.NVarChar(50), numPedido || null).input('sol', sql.Decimal(18, 2), sol).input('apr', sql.Decimal(18, 2), apr)
    .input('fp', sql.Date, fechaPedido).input('fe', sql.Date, fechaEntrega).input('est', sql.NVarChar(20), estado).input('obs', sql.NVarChar(500), obs || null).input('usr', sql.NVarChar(150), user.nombre || user.id)
    .query('INSERT INTO dbo.CREDITOS_PREVENTA (ID_CREDITO,ID_PREVENTA,ID_PVC,ID_CLIENTE,MARCA,NUM_PEDIDO,MONTO_SOLICITADO,MONTO_APROBADO,FECHA_PEDIDO,FECHA_ENTREGA,ESTADO,OBSERVACION,CREADO_POR) VALUES (@id,@pv,@pvc,@cli,@marca,@np,@sol,@apr,@fp,@fe,@est,@obs,@usr)');
  await auditar(pool, user, idPreventa, 'CREDITO_CREADO', `Crédito ${marca} para ${pvc.ID_CLIENTE}: solicitado S/ ${sol.toFixed(2)}, aprobado S/ ${apr.toFixed(2)}`, null, { marca, solicitado: sol, aprobado: apr, estado });
  return { ok: true, idCredito: id };
}

export async function preventaCreditoAnular(params) {
  const { user, pool, idPreventa } = await ctxPreventa(params, { escribir: true });
  const idCredito = cleanStr(params.idCredito, 50);
  const motivo = cleanStr(params.motivo, 300);
  if (!motivo) throw new Error('Indica el motivo de la anulación.');
  const ex = (await pool.request().input('id', sql.NVarChar(50), idCredito).input('pv', sql.NVarChar(50), idPreventa).query('SELECT TOP 1 * FROM dbo.CREDITOS_PREVENTA WHERE ID_CREDITO=@id AND ID_PREVENTA=@pv')).recordset[0];
  if (!ex) throw new Error('Crédito no encontrado en esta preventa.');
  if (String(ex.ESTADO).toUpperCase() === 'ANULADO') throw new Error('El crédito ya está anulado.');
  const d = (await pool.request().input('id', sql.NVarChar(50), idCredito).query("SELECT COUNT(*) AS n FROM dbo.DESPACHOS_PREVENTA WHERE ID_CREDITO=@id AND ESTADO='ACTIVO'")).recordset[0];
  if (Number(d?.n || 0) > 0) throw new Error('Este crédito tiene despachos activos: anúlalos primero.');
  await pool.request().input('id', sql.NVarChar(50), idCredito).input('motivo', sql.NVarChar(300), motivo).input('usr', sql.NVarChar(150), user.nombre || user.id)
    .query("UPDATE dbo.CREDITOS_PREVENTA SET ESTADO='ANULADO', OBSERVACION=ISNULL(OBSERVACION,'') + ' | ANULADO: ' + @motivo, ACTUALIZADO_EN=SYSUTCDATETIME() WHERE ID_CREDITO=@id");
  await auditar(pool, user, idPreventa, 'CREDITO_ANULADO', `Crédito ${ex.MARCA} de ${ex.ID_CLIENTE} anulado: ${motivo}`, { estado: ex.ESTADO, aprobado: toNum(ex.MONTO_APROBADO) }, { estado: 'ANULADO' });
  return { ok: true };
}

// ===== CRONOGRAMA GENERAL POR CLIENTE =====
export async function preventaCronograma(params) {
  const { pool, idPreventa } = await ctxPreventa(params);
  const cuotas = await cuotasDePreventa(pool, idPreventa, cleanStr(params.idCliente, 50));
  return { ok: true, cuotas };
}

// Resumen financiero de un cliente dentro de la preventa: de donde sale y como se descarga cada pago.
// aprobado = suma de creditos por marca; programado = cronograma; pagado = abonos activos; saldo = aprobado - pagado.
export async function preventaClienteResumen(params) {
  const { pool, idPreventa } = await ctxPreventa(params);
  const idCliente = cleanStr(params.idCliente, 50);
  if (!idCliente) throw new Error('Selecciona un cliente.');
  const pvc = (await pool.request().input('pv', sql.NVarChar(50), idPreventa).input('cli', sql.NVarChar(50), idCliente).query('SELECT TOP 1 * FROM dbo.PREVENTA_CLIENTES WHERE ID_PREVENTA=@pv AND ID_CLIENTE=@cli')).recordset[0];
  if (!pvc) throw new Error('El cliente no participa en esta preventa.');
  const cli = (await pool.request().input('id', sql.NVarChar(50), idCliente).query('SELECT TOP 1 NOMBRE, DNI FROM dbo.CLIENTES WHERE ID_CLIENTE=@id')).recordset[0] || {};
  const creditos = (await pool.request().input('pv', sql.NVarChar(50), idPreventa).input('pvc', sql.NVarChar(50), pvc.ID_PVC).query("SELECT MARCA, MONTO_SOLICITADO, MONTO_APROBADO FROM dbo.CREDITOS_PREVENTA WHERE ID_PREVENTA=@pv AND ID_PVC=@pvc AND ESTADO<>'ANULADO' ORDER BY MARCA")).recordset.map(x => ({ marca: x.MARCA || '', solicitado: round2(toNum(x.MONTO_SOLICITADO)), aprobado: round2(toNum(x.MONTO_APROBADO)) }));
  const aprobado = round2(creditos.reduce((a, c) => a + c.aprobado, 0));
  const solicitado = round2(creditos.reduce((a, c) => a + c.solicitado, 0));
  const cuotas = await cuotasDePreventa(pool, idPreventa, idCliente);
  const programado = round2(cuotas.reduce((a, c) => a + c.montoProgramado, 0));
  const pagado = round2(cuotas.reduce((a, c) => a + c.pagado, 0));
  const saldoCuotas = round2(cuotas.reduce((a, c) => a + Math.max(0, c.saldo), 0));
  const nextCuota = cuotas.length ? Math.max(...cuotas.map(c => c.numCuota)) + 1 : 1;
  return {
    ok: true,
    cliente: { idCliente, nombre: cli.NOMBRE || '', dni: cli.DNI || '', lineaCredito: round2(toNum(pvc.LINEA_CREDITO)), vendedor: pvc.VENDEDOR || '' },
    aprobado, solicitado, programado, pagado,
    saldo: round2(aprobado - pagado),
    aFavor: round2(Math.max(0, pagado - aprobado)),
    porProgramar: round2(Math.max(0, aprobado - programado)),
    sobreProgramado: round2(Math.max(0, programado - aprobado)),
    saldoCuotas,
    nextCuota,
    creditos,
    cuotas: cuotas.map(c => ({ idCuota: c.idCuota, numCuota: c.numCuota, fechaVencimiento: c.fechaVencimiento, montoProgramado: c.montoProgramado, pagado: c.pagado, saldo: c.saldo, estado: c.estado }))
  };
}

export async function preventaCuotaGuardar(params) {
  const { user, pool, idPreventa } = await ctxPreventa(params, { escribir: true });
  const idCuota = cleanStr(params.idCuota, 50);
  const idPvc = cleanStr(params.idPvc, 50);
  const num = Math.round(toNum(params.numCuota));
  if (!(num > 0)) throw new Error('El número de cuota debe ser mayor que cero.');
  const monto = montoVal(params.montoProgramado, 'monto programado');
  const fecha = fechaValida(params.fechaVencimiento, 'vencimiento');
  const obs = cleanStr(params.observacion, 500);
  const pvc = (await pool.request().input('id', sql.NVarChar(50), idPvc).input('pv', sql.NVarChar(50), idPreventa).query('SELECT TOP 1 * FROM dbo.PREVENTA_CLIENTES WHERE ID_PVC=@id AND ID_PREVENTA=@pv')).recordset[0];
  if (!pvc) throw new Error('El cliente no pertenece a esta preventa.');
  const ex = idCuota ? (await pool.request().input('id', sql.NVarChar(50), idCuota).input('pv', sql.NVarChar(50), idPreventa).query('SELECT TOP 1 * FROM dbo.CRONOGRAMA_PREVENTA WHERE ID_CUOTA=@id AND ID_PREVENTA=@pv')).recordset[0] : null;
  if (idCuota && !ex) throw new Error('Cuota no encontrada en esta preventa.');
  const dup = await pool.request().input('pvc', sql.NVarChar(50), idPvc).input('num', sql.Int, num).input('id', sql.NVarChar(50), idCuota || '')
    .query('SELECT TOP 1 ID_CUOTA FROM dbo.CRONOGRAMA_PREVENTA WHERE ID_PVC=@pvc AND NUM_CUOTA=@num AND ID_CUOTA<>@id');
  if (dup.recordset[0]) throw new Error(`Ese cliente ya tiene la cuota #${num}. Usa otro número.`);
  if (ex) {
    await pool.request().input('id', sql.NVarChar(50), idCuota).input('num', sql.Int, num).input('monto', sql.Decimal(18, 2), monto).input('f', sql.Date, fecha).input('obs', sql.NVarChar(500), obs || null)
      .query('UPDATE dbo.CRONOGRAMA_PREVENTA SET NUM_CUOTA=@num, MONTO_PROGRAMADO=@monto, FECHA_VENCIMIENTO=@f, OBSERVACION=@obs, ACTUALIZADO_EN=SYSUTCDATETIME() WHERE ID_CUOTA=@id');
    await auditar(pool, user, idPreventa, 'CUOTA_EDITADA', `Cuota #${num} de ${pvc.ID_CLIENTE} editada`, { num: ex.NUM_CUOTA, monto: toNum(ex.MONTO_PROGRAMADO), fecha: toDateStr(ex.FECHA_VENCIMIENTO) }, { num, monto, fecha });
    return { ok: true, idCuota };
  }
  const id = nid('CUO');
  await pool.request().input('id', sql.NVarChar(50), id).input('pv', sql.NVarChar(50), idPreventa).input('pvc', sql.NVarChar(50), idPvc).input('cli', sql.NVarChar(50), pvc.ID_CLIENTE)
    .input('num', sql.Int, num).input('monto', sql.Decimal(18, 2), monto).input('f', sql.Date, fecha).input('obs', sql.NVarChar(500), obs || null).input('usr', sql.NVarChar(150), user.nombre || user.id)
    .query('INSERT INTO dbo.CRONOGRAMA_PREVENTA (ID_CUOTA,ID_PREVENTA,ID_PVC,ID_CLIENTE,NUM_CUOTA,FECHA_VENCIMIENTO,MONTO_PROGRAMADO,OBSERVACION,CREADO_POR) VALUES (@id,@pv,@pvc,@cli,@num,@f,@monto,@obs,@usr)');
  await auditar(pool, user, idPreventa, 'CUOTA_CREADA', `Cuota #${num} de ${pvc.ID_CLIENTE}: S/ ${monto.toFixed(2)} vence ${fecha || 'sin fecha'}`);
  return { ok: true, idCuota: id };
}

export async function preventaCuotaEliminar(params) {
  const { user, pool, idPreventa } = await ctxPreventa(params, { escribir: true });
  const idCuota = cleanStr(params.idCuota, 50);
  const ex = (await pool.request().input('id', sql.NVarChar(50), idCuota).input('pv', sql.NVarChar(50), idPreventa).query('SELECT TOP 1 * FROM dbo.CRONOGRAMA_PREVENTA WHERE ID_CUOTA=@id AND ID_PREVENTA=@pv')).recordset[0];
  if (!ex) throw new Error('Cuota no encontrada en esta preventa.');
  const n = (await pool.request().input('id', sql.NVarChar(50), idCuota).query('SELECT COUNT(*) AS n FROM dbo.PAGOS_PREVENTA WHERE ID_CUOTA=@id')).recordset[0];
  if (Number(n?.n || 0) > 0) throw new Error('Esta cuota ya tiene pagos (aunque estén anulados): no se elimina. Puedes editarla o dejar su saldo en cero.');
  await pool.request().input('id', sql.NVarChar(50), idCuota).query('DELETE FROM dbo.CRONOGRAMA_PREVENTA WHERE ID_CUOTA=@id');
  await auditar(pool, user, idPreventa, 'CUOTA_ELIMINADA', `Cuota #${ex.NUM_CUOTA} de ${ex.ID_CLIENTE} eliminada (sin pagos)`, { num: ex.NUM_CUOTA, monto: toNum(ex.MONTO_PROGRAMADO), fecha: toDateStr(ex.FECHA_VENCIMIENTO) });
  return { ok: true };
}

// ===== PAGOS Y COBRANZAS =====
export async function preventaPagos(params) {
  const { pool, idPreventa } = await ctxPreventa(params);
  const req = pool.request().input('id', sql.NVarChar(50), idPreventa);
  const idCliente = cleanStr(params.idCliente, 50);
  if (idCliente) req.input('cli', sql.NVarChar(50), idCliente);
  const r = await req.query(`
    SELECT p.*, cli.NOMBRE AS CLIENTE_NOMBRE, c.NUM_CUOTA
    FROM dbo.PAGOS_PREVENTA p INNER JOIN dbo.CLIENTES cli ON cli.ID_CLIENTE=p.ID_CLIENTE INNER JOIN dbo.CRONOGRAMA_PREVENTA c ON c.ID_CUOTA=p.ID_CUOTA
    WHERE p.ID_PREVENTA=@id${idCliente ? ' AND p.ID_CLIENTE=@cli' : ''} ORDER BY p.FECHA_PAGO DESC, p.CREADO_EN DESC`);
  return { ok: true, pagos: r.recordset.map(x => ({ idPago: x.ID_PAGO, idCuota: x.ID_CUOTA, numCuota: Number(x.NUM_CUOTA || 0), idCliente: x.ID_CLIENTE, clienteNombre: x.CLIENTE_NOMBRE || '', fechaPago: toDateStr(x.FECHA_PAGO), importe: round2(toNum(x.IMPORTE)), metodo: x.METODO || '', numOperacion: x.NUM_OPERACION || '', observacion: x.OBSERVACION || '', estado: x.ESTADO || 'ACTIVO', motivoAnulacion: x.MOTIVO_ANULACION || '', registradoPor: x.REGISTRADO_POR || '', creadoEn: x.CREADO_EN || null })) };
}

export async function preventaPagoRegistrar(params) {
  const { user, pool, idPreventa } = await ctxPreventa(params, { escribir: true });
  const importe = round2(toNum(params.importe));
  if (!(importe > 0)) throw new Error('El importe del pago debe ser mayor que cero.');
  const metodo = cleanStr(params.metodo, 20).toUpperCase();
  if (!METODOS_PAGO.includes(metodo)) throw new Error('Método de pago inválido: usa EFECTIVO, YAPE, TRANSFERENCIA, DEPOSITO u OTRO.');
  const fecha = fechaValida(params.fechaPago, 'fecha de pago') || todayISO();
  const numOp = cleanStr(params.numOperacion, 60);
  const obs = cleanStr(params.observacion, 500);
  const distribuir = params.distribuir === true || String(params.distribuir) === '1' || String(params.distribuir).toLowerCase() === 'true';
  const insertar = async (idCuota, monto, idCliente, numCuota, esReparto) => {
    const id = nid('PAG');
    await pool.request().input('id', sql.NVarChar(50), id).input('pv', sql.NVarChar(50), idPreventa).input('cuo', sql.NVarChar(50), idCuota).input('cli', sql.NVarChar(50), idCliente)
      .input('f', sql.Date, fecha).input('imp', sql.Decimal(18, 2), monto).input('met', sql.NVarChar(20), metodo).input('nop', sql.NVarChar(60), numOp || null)
      .input('obs', sql.NVarChar(500), ((obs || '') + (esReparto ? ` · reparto automático cuota #${numCuota}` : '')).trim() || null).input('usr', sql.NVarChar(150), user.nombre || user.id)
      .query('INSERT INTO dbo.PAGOS_PREVENTA (ID_PAGO,ID_PREVENTA,ID_CUOTA,ID_CLIENTE,FECHA_PAGO,IMPORTE,METODO,NUM_OPERACION,OBSERVACION,REGISTRADO_POR) VALUES (@id,@pv,@cuo,@cli,@f,@imp,@met,@nop,@obs,@usr)');
    return id;
  };

  // Reparto automatico: un solo pago que se descuenta de las cuotas mas antiguas pendientes (sin sobrepagar de gusto)
  if (distribuir) {
    const idCliente = cleanStr(params.idCliente, 50);
    if (!idCliente) throw new Error('Elige el cliente para repartir el pago.');
    const rr = await pool.request().input('pv', sql.NVarChar(50), idPreventa).input('cli', sql.NVarChar(50), idCliente).query(`
      SELECT c.ID_CUOTA, c.NUM_CUOTA, c.MONTO_PROGRAMADO, ISNULL(SUM(CASE WHEN p.ESTADO='ACTIVO' THEN p.IMPORTE ELSE 0 END),0) AS PAGADO
      FROM dbo.CRONOGRAMA_PREVENTA c LEFT JOIN dbo.PAGOS_PREVENTA p ON p.ID_CUOTA=c.ID_CUOTA
      WHERE c.ID_PREVENTA=@pv AND c.ID_CLIENTE=@cli
      GROUP BY c.ID_CUOTA, c.NUM_CUOTA, c.MONTO_PROGRAMADO ORDER BY c.NUM_CUOTA ASC`);
    const pend = rr.recordset.map(c => ({ idCuota: c.ID_CUOTA, num: Number(c.NUM_CUOTA), saldo: round2(toNum(c.MONTO_PROGRAMADO) - toNum(c.PAGADO)) })).filter(c => c.saldo > 0.009);
    if (!pend.length) throw new Error('Ese cliente no tiene cuotas pendientes de pago: registra una cuota o revisa el cronograma.');
    let resto = importe; const partes = [];
    for (const c of pend) {
      if (resto <= 0.009) break;
      const m = round2(Math.min(resto, c.saldo));
      partes.push({ idCuota: c.idCuota, num: c.num, monto: m });
      resto = round2(resto - m);
    }
    if (resto > 0.009) { const ult = pend[pend.length - 1]; partes.push({ idCuota: ult.idCuota, num: ult.num, monto: resto, sobrepago: true }); }
    for (const p of partes) p.idPago = await insertar(p.idCuota, p.monto, idCliente, p.num, true);
    await auditar(pool, user, idPreventa, 'PAGO_REGISTRADO', `Pago S/ ${importe.toFixed(2)} (${metodo}) repartido automáticamente en cuotas pendientes de ${idCliente}: ${partes.map(p => `#${p.num} S/ ${p.monto.toFixed(2)}${p.sobrepago ? " (sobrepago)" : ""}`).join(" · ")}`, null, { importe, metodo, numOp, fecha, partes });
    return { ok: true, distribuido: partes, total: importe };
  }

  const idCuota = cleanStr(params.idCuota, 50);
  const cuota = (await pool.request().input('id', sql.NVarChar(50), idCuota).input('pv', sql.NVarChar(50), idPreventa).query('SELECT TOP 1 * FROM dbo.CRONOGRAMA_PREVENTA WHERE ID_CUOTA=@id AND ID_PREVENTA=@pv')).recordset[0];
  if (!cuota) throw new Error('La cuota no pertenece a esta preventa.');
  const id = await insertar(idCuota, importe, cuota.ID_CLIENTE, cuota.NUM_CUOTA, false);
  const st = estadoCuota((await pool.request().input('id', sql.NVarChar(50), idCuota).query("SELECT c.MONTO_PROGRAMADO, c.FECHA_VENCIMIENTO, ISNULL(SUM(CASE WHEN p.ESTADO='ACTIVO' THEN p.IMPORTE ELSE 0 END),0) AS PAGADO FROM dbo.CRONOGRAMA_PREVENTA c LEFT JOIN dbo.PAGOS_PREVENTA p ON p.ID_CUOTA=c.ID_CUOTA WHERE c.ID_CUOTA=@id GROUP BY c.MONTO_PROGRAMADO, c.FECHA_VENCIMIENTO")).recordset[0] || {});
  await auditar(pool, user, idPreventa, 'PAGO_REGISTRADO', `Pago S/ ${importe.toFixed(2)} (${metodo}) cuota #${cuota.NUM_CUOTA} de ${cuota.ID_CLIENTE}. Estado de la cuota: ${st.estado}`, null, { importe, metodo, numOp, fecha });
  return { ok: true, idPago: id, estadoCuota: st.estado, saldoCuota: st.saldo, sobrepago: st.pagado > st.programado + 0.009 ? round2(st.pagado - st.programado) : 0 };
}

export async function preventaPagoAnular(params) {
  const { user, pool, idPreventa } = await ctxPreventa(params, { escribir: true });
  const idPago = cleanStr(params.idPago, 50);
  const motivo = cleanStr(params.motivo, 300);
  if (!motivo) throw new Error('Indica el motivo de la anulación.');
  const ex = (await pool.request().input('id', sql.NVarChar(50), idPago).input('pv', sql.NVarChar(50), idPreventa).query('SELECT TOP 1 * FROM dbo.PAGOS_PREVENTA WHERE ID_PAGO=@id AND ID_PREVENTA=@pv')).recordset[0];
  if (!ex) throw new Error('Pago no encontrado en esta preventa.');
  if (String(ex.ESTADO).toUpperCase() === 'ANULADO') throw new Error('El pago ya está anulado.');
  await pool.request().input('id', sql.NVarChar(50), idPago).input('motivo', sql.NVarChar(300), motivo).input('usr', sql.NVarChar(150), user.nombre || user.id)
    .query("UPDATE dbo.PAGOS_PREVENTA SET ESTADO='ANULADO', MOTIVO_ANULACION=@motivo, ANULADO_POR=@usr, ANULADO_EN=SYSUTCDATETIME() WHERE ID_PAGO=@id");
  await auditar(pool, user, idPreventa, 'PAGO_ANULADO', `Pago ${idPago} de S/ ${toNum(ex.IMPORTE).toFixed(2)} anulado: ${motivo}`, { estado: ex.ESTADO, importe: toNum(ex.IMPORTE) }, { estado: 'ANULADO' });
  return { ok: true };
}

// ===== DESPACHOS (por crédito/marca, independientes de las cobranzas) =====
// Número visible de despacho: grupo por FECHA dentro del cliente (misma fecha = mismo DESPACHO N, correlativo por fecha ascendente).
// Se calcula desde las fechas reales en cada lectura, para que ningún dato antiguo desordenado vuelva a mostrar 2 1 4 5 3.
function agruparDespachosPorFecha(rows, porCliente = true) {
  const orden = [...rows].sort((a, b) => {
    if (porCliente && String(a.idCliente || '') !== String(b.idCliente || '')) return String(a.idCliente || '').localeCompare(String(b.idCliente || ''));
    const fa = String(a.fecha || ''), fb = String(b.fecha || '');
    if (fa !== fb) return fa < fb ? -1 : 1;
    return String(a.idDespacho || '').localeCompare(String(b.idDespacho || ''));
  });
  let n = 0, cliAnt = null, fechaAnt = null;
  for (const r of orden) {
    const cli = porCliente ? String(r.idCliente || '') : '';
    if (cli !== cliAnt) { cliAnt = cli; n = 0; fechaAnt = null; }
    if (String(r.fecha || '') !== fechaAnt) { n++; fechaAnt = String(r.fecha || ''); }
    r.numeroGrupo = n;
  }
  return rows;
}

export async function preventaDespachos(params) {
  const { pool, idPreventa } = await ctxPreventa(params);
  const r = await pool.request().input('id', sql.NVarChar(50), idPreventa).query(`
    SELECT d.*, cr.MARCA, cr.MONTO_APROBADO, cli.NOMBRE AS CLIENTE_NOMBRE
    FROM dbo.DESPACHOS_PREVENTA d INNER JOIN dbo.CREDITOS_PREVENTA cr ON cr.ID_CREDITO=d.ID_CREDITO INNER JOIN dbo.CLIENTES cli ON cli.ID_CLIENTE=d.ID_CLIENTE
    WHERE d.ID_PREVENTA=@id ORDER BY d.FECHA_DESPACHO DESC, d.NUMERO_CORRELATIVO DESC`);
  const lista = r.recordset.map(x => ({ idDespacho: x.ID_DESPACHO, idCredito: x.ID_CREDITO, marca: x.MARCA || '', montoAprobado: round2(toNum(x.MONTO_APROBADO)), idCliente: x.ID_CLIENTE, clienteNombre: x.CLIENTE_NOMBRE || '', numeroPreventa: Number(x.NUMERO_CORRELATIVO || 0), numero: Number(x.NUMERO_CORRELATIVO || 0), fecha: toDateStr(x.FECHA_DESPACHO), monto: round2(toNum(x.MONTO)), observacion: x.OBSERVACION || '', estado: x.ESTADO || 'ACTIVO', motivoAnulacion: x.MOTIVO_ANULACION || '', registradoPor: x.REGISTRADO_POR || '' }));
  agruparDespachosPorFecha(lista, true);
  for (const d of lista) d.numero = d.numeroGrupo;
  return { ok: true, despachos: lista };
}

export async function preventaDespachoRegistrar(params) {
  const { user, pool, idPreventa } = await ctxPreventa(params, { escribir: true });
  const idCredito = cleanStr(params.idCredito, 50);
  const cr = (await pool.request().input('id', sql.NVarChar(50), idCredito).input('pv', sql.NVarChar(50), idPreventa).query("SELECT TOP 1 * FROM dbo.CREDITOS_PREVENTA WHERE ID_CREDITO=@id AND ID_PREVENTA=@pv AND ESTADO<>'ANULADO'")).recordset[0];
  if (!cr) throw new Error('Crédito no encontrado en esta preventa (o está anulado).');
  const monto = round2(toNum(params.monto));
  if (!(monto > 0)) throw new Error('El monto del despacho debe ser mayor que cero.');
  if (monto > round2(toNum(cr.MONTO_APROBADO) + 0.011)) throw new Error(`El despacho (S/ ${monto.toFixed(2)}) supera el monto aprobado del crédito (S/ ${round2(toNum(cr.MONTO_APROBADO)).toFixed(2)}).`);
  const despachado = round2(toNum((await pool.request().input('id', sql.NVarChar(50), idCredito).query("SELECT ISNULL(SUM(MONTO),0) AS t FROM dbo.DESPACHOS_PREVENTA WHERE ID_CREDITO=@id AND ESTADO='ACTIVO'")).recordset[0]?.t));
  if (round2(despachado + monto) > round2(toNum(cr.MONTO_APROBADO) + 0.011)) throw new Error(`Ya se despachó S/ ${despachado.toFixed(2)}; el saldo pendiente de despacho es S/ ${round2(toNum(cr.MONTO_APROBADO) - despachado).toFixed(2)}.`);
  const fecha = fechaValida(params.fecha, 'fecha de despacho') || todayISO();
  const obs = cleanStr(params.observacion, 500);
  // Un despacho es por FECHA: si ese día ya hubo despachos, se agrupa con el mismo número
  const numDia = Number((await pool.request().input('pv', sql.NVarChar(50), idPreventa).input('f', sql.Date, fecha).query('SELECT TOP 1 NUMERO_CORRELATIVO AS n FROM dbo.DESPACHOS_PREVENTA WHERE ID_PREVENTA=@pv AND FECHA_DESPACHO=@f ORDER BY NUMERO_CORRELATIVO')).recordset[0]?.n || 0);
  const num = numDia || Number((await pool.request().input('pv', sql.NVarChar(50), idPreventa).query('SELECT ISNULL(MAX(NUMERO_CORRELATIVO),0)+1 AS n FROM dbo.DESPACHOS_PREVENTA WHERE ID_PREVENTA=@pv')).recordset[0]?.n || 1);
  const id = nid('DES');
  await pool.request().input('id', sql.NVarChar(50), id).input('pv', sql.NVarChar(50), idPreventa).input('cr', sql.NVarChar(50), idCredito).input('cli', sql.NVarChar(50), cr.ID_CLIENTE)
    .input('num', sql.Int, num).input('f', sql.Date, fecha).input('m', sql.Decimal(18, 2), monto).input('obs', sql.NVarChar(500), obs || null).input('usr', sql.NVarChar(150), user.nombre || user.id)
    .query('INSERT INTO dbo.DESPACHOS_PREVENTA (ID_DESPACHO,ID_PREVENTA,ID_CREDITO,ID_CLIENTE,NUMERO_CORRELATIVO,FECHA_DESPACHO,MONTO,OBSERVACION,REGISTRADO_POR) VALUES (@id,@pv,@cr,@cli,@num,@f,@m,@obs,@usr)');
  await renumerarDespachos(pool, idPreventa);
  // El número visible es el grupo por fecha del cliente (1 = su primera fecha de despacho)
  const fechasCli = (await pool.request().input('pv', sql.NVarChar(50), idPreventa).input('cli', sql.NVarChar(50), cr.ID_CLIENTE)
    .query('SELECT DISTINCT FECHA_DESPACHO AS f FROM dbo.DESPACHOS_PREVENTA WHERE ID_PREVENTA=@pv AND ID_CLIENTE=@cli ORDER BY FECHA_DESPACHO ASC')).recordset.map(x => toDateStr(x.f));
  const grupoCliente = fechasCli.indexOf(fecha) + 1 || num;
  await auditar(pool, user, idPreventa, 'DESPACHO_REGISTRADO', `Despacho #${grupoCliente} (por fecha, del cliente) S/ ${monto.toFixed(2)} · ${cr.MARCA} · ${cr.ID_CLIENTE}`, null, { monto, fecha, numero: grupoCliente });
  return { ok: true, idDespacho: id, numero: grupoCliente, saldoDespacho: round2(toNum(cr.MONTO_APROBADO) - despachado - monto) };
}

// Editar un despacho activo (p. ej. se despacho menos): validado contra el credito y auditado con antes/despues
export async function preventaDespachoEditar(params) {
  const { user, pool, idPreventa } = await ctxPreventa(params, { escribir: true });
  const idDespacho = cleanStr(params.idDespacho, 50);
  const ex = (await pool.request().input('id', sql.NVarChar(50), idDespacho).input('pv', sql.NVarChar(50), idPreventa).query('SELECT TOP 1 * FROM dbo.DESPACHOS_PREVENTA WHERE ID_DESPACHO=@id AND ID_PREVENTA=@pv')).recordset[0];
  if (!ex) throw new Error('Despacho no encontrado en esta preventa.');
  if (String(ex.ESTADO).toUpperCase() === 'ANULADO') throw new Error('El despacho está anulado: no se puede editar.');
  const monto = round2(toNum(params.monto));
  if (!(monto > 0)) throw new Error('El monto del despacho debe ser mayor que cero.');
  const fecha = fechaValida(params.fecha, 'fecha de despacho') || toDateStr(ex.FECHA_DESPACHO);
  const obs = cleanStr(params.observacion, 500);
  const cr = (await pool.request().input('id', sql.NVarChar(50), ex.ID_CREDITO).query('SELECT TOP 1 MARCA, MONTO_APROBADO FROM dbo.CREDITOS_PREVENTA WHERE ID_CREDITO=@id')).recordset[0] || {};
  const otros = round2(toNum((await pool.request().input('id', sql.NVarChar(50), ex.ID_CREDITO).input('des', sql.NVarChar(50), idDespacho).query("SELECT ISNULL(SUM(MONTO),0) AS t FROM dbo.DESPACHOS_PREVENTA WHERE ID_CREDITO=@id AND ESTADO='ACTIVO' AND ID_DESPACHO<>@des")).recordset[0]?.t));
  const aprobado = round2(toNum(cr.MONTO_APROBADO));
  if (round2(otros + monto) > round2(aprobado + 0.011)) throw new Error(`Los despachos superarían el monto aprobado del crédito (S/ ${aprobado.toFixed(2)}). Otros despachos: S/ ${otros.toFixed(2)}.`);
  await pool.request().input('id', sql.NVarChar(50), idDespacho).input('m', sql.Decimal(18, 2), monto).input('f', sql.Date, fecha).input('obs', sql.NVarChar(500), obs || null)
    .query('UPDATE dbo.DESPACHOS_PREVENTA SET MONTO=@m, FECHA_DESPACHO=@f, OBSERVACION=@obs WHERE ID_DESPACHO=@id');
  await renumerarDespachos(pool, idPreventa);
  await auditar(pool, user, idPreventa, 'DESPACHO_EDITADO', `Despacho del ${toDateStr(ex.FECHA_DESPACHO)} (${cr.MARCA || ''}) editado`, { monto: toNum(ex.MONTO), fecha: toDateStr(ex.FECHA_DESPACHO), observacion: ex.OBSERVACION }, { monto, fecha, observacion: obs });
  return { ok: true };
}

// Numera los despachos por FECHA dentro de la preventa: mismo día = mismo número (1er despacho, 2do despacho...)
async function renumerarDespachos(pool, idPreventa) {
  await pool.request().input('pv', sql.NVarChar(50), idPreventa).query(`
    ;WITH g AS (SELECT ID_DESPACHO, DENSE_RANK() OVER (ORDER BY FECHA_DESPACHO ASC) AS rn FROM dbo.DESPACHOS_PREVENTA WHERE ID_PREVENTA=@pv)
    UPDATE d SET d.NUMERO_CORRELATIVO = g.rn
    FROM dbo.DESPACHOS_PREVENTA d INNER JOIN g ON g.ID_DESPACHO = d.ID_DESPACHO
    WHERE d.ID_PREVENTA = @pv`);
}

export async function preventaDespachoAnular(params) {
  const { user, pool, idPreventa } = await ctxPreventa(params, { escribir: true });
  const idDespacho = cleanStr(params.idDespacho, 50);
  const motivo = cleanStr(params.motivo, 300);
  if (!motivo) throw new Error('Indica el motivo de la anulación.');
  const ex = (await pool.request().input('id', sql.NVarChar(50), idDespacho).input('pv', sql.NVarChar(50), idPreventa).query('SELECT TOP 1 * FROM dbo.DESPACHOS_PREVENTA WHERE ID_DESPACHO=@id AND ID_PREVENTA=@pv')).recordset[0];
  if (!ex) throw new Error('Despacho no encontrado en esta preventa.');
  if (String(ex.ESTADO).toUpperCase() === 'ANULADO') throw new Error('El despacho ya está anulado.');
  await pool.request().input('id', sql.NVarChar(50), idDespacho).input('motivo', sql.NVarChar(300), motivo).input('usr', sql.NVarChar(150), user.nombre || user.id)
    .query("UPDATE dbo.DESPACHOS_PREVENTA SET ESTADO='ANULADO', MOTIVO_ANULACION=@motivo, ANULADO_POR=@usr, ANULADO_EN=SYSUTCDATETIME() WHERE ID_DESPACHO=@id");
  await auditar(pool, user, idPreventa, 'DESPACHO_ANULADO', `Despacho ${idDespacho} de S/ ${toNum(ex.MONTO).toFixed(2)} anulado: ${motivo}`, { estado: ex.ESTADO, monto: toNum(ex.MONTO) }, { estado: 'ANULADO' });
  return { ok: true };
}

// ===== ESTADO DE CUENTA POR CLIENTE (todo de esa preventa) =====
export async function preventaEstadoCuenta(params) {
  const { pool, idPreventa, pv } = await ctxPreventa(params);
  const idCliente = cleanStr(params.idCliente, 50);
  if (!idCliente) throw new Error('Selecciona un cliente.');
  const pvc = (await pool.request().input('pv', sql.NVarChar(50), idPreventa).input('cli', sql.NVarChar(50), idCliente).query('SELECT TOP 1 * FROM dbo.PREVENTA_CLIENTES WHERE ID_PREVENTA=@pv AND ID_CLIENTE=@cli')).recordset[0];
  if (!pvc) throw new Error('El cliente no participa en esta preventa.');
  const cli = (await pool.request().input('id', sql.NVarChar(50), idCliente).query('SELECT TOP 1 ID_CLIENTE, NOMBRE, DNI, TELEFONO, DIRECCION, ZONA FROM dbo.CLIENTES WHERE ID_CLIENTE=@id')).recordset[0] || {};
  const creditos = (await pool.request().input('pv', sql.NVarChar(50), idPreventa).input('pvc', sql.NVarChar(50), pvc.ID_PVC).query(`
    SELECT cr.*, (SELECT ISNULL(SUM(d.MONTO),0) FROM dbo.DESPACHOS_PREVENTA d WHERE d.ID_CREDITO=cr.ID_CREDITO AND d.ESTADO='ACTIVO') AS DESPACHADO
    FROM dbo.CREDITOS_PREVENTA cr WHERE cr.ID_PREVENTA=@pv AND cr.ID_PVC=@pvc ORDER BY cr.MARCA ASC`)).recordset.map(x => ({ idCredito: x.ID_CREDITO, marca: x.MARCA, numPedido: x.NUM_PEDIDO || '', solicitado: round2(toNum(x.MONTO_SOLICITADO)), aprobado: round2(toNum(x.MONTO_APROBADO)), despachado: round2(toNum(x.DESPACHADO)), estado: x.ESTADO, fechaPedido: toDateStr(x.FECHA_PEDIDO), fechaEntrega: toDateStr(x.FECHA_ENTREGA), observacion: x.OBSERVACION || '' }));
  const cuotas = await cuotasDePreventa(pool, idPreventa, idCliente);
  const pagos = (await pool.request().input('pv', sql.NVarChar(50), idPreventa).input('cli', sql.NVarChar(50), idCliente).query('SELECT p.*, c.NUM_CUOTA FROM dbo.PAGOS_PREVENTA p INNER JOIN dbo.CRONOGRAMA_PREVENTA c ON c.ID_CUOTA=p.ID_CUOTA WHERE p.ID_PREVENTA=@pv AND p.ID_CLIENTE=@cli ORDER BY p.FECHA_PAGO ASC, p.CREADO_EN ASC')).recordset.map(x => ({ idPago: x.ID_PAGO, idCuota: x.ID_CUOTA, numCuota: Number(x.NUM_CUOTA || 0), fechaPago: toDateStr(x.FECHA_PAGO), importe: round2(toNum(x.IMPORTE)), metodo: x.METODO, numOperacion: x.NUM_OPERACION || '', observacion: x.OBSERVACION || '', estado: x.ESTADO, motivoAnulacion: x.MOTIVO_ANULACION || '', registradoPor: x.REGISTRADO_POR || '' }));
  const despachos = (await pool.request().input('pv', sql.NVarChar(50), idPreventa).input('cli', sql.NVarChar(50), idCliente).query('SELECT d.*, cr.MARCA FROM dbo.DESPACHOS_PREVENTA d INNER JOIN dbo.CREDITOS_PREVENTA cr ON cr.ID_CREDITO=d.ID_CREDITO WHERE d.ID_PREVENTA=@pv AND d.ID_CLIENTE=@cli ORDER BY d.FECHA_DESPACHO ASC, d.NUMERO_CORRELATIVO ASC')).recordset.map(x => ({ idDespacho: x.ID_DESPACHO, idCredito: x.ID_CREDITO, idCliente, marca: x.MARCA || '', numeroPreventa: Number(x.NUMERO_CORRELATIVO || 0), numero: Number(x.NUMERO_CORRELATIVO || 0), fecha: toDateStr(x.FECHA_DESPACHO), monto: round2(toNum(x.MONTO)), estado: x.ESTADO, motivoAnulacion: x.MOTIVO_ANULACION || '', observacion: x.OBSERVACION || '' }));
  agruparDespachosPorFecha(despachos, true);
  for (const d of despachos) d.numero = d.numeroGrupo;
  const sol = round2(creditos.filter(c => c.estado !== 'ANULADO').reduce((a, c) => a + c.solicitado, 0));
  const apr = round2(creditos.filter(c => c.estado !== 'ANULADO').reduce((a, c) => a + c.aprobado, 0));
  const desp = round2(despachos.filter(d => d.estado === 'ACTIVO').reduce((a, d) => a + d.monto, 0));
  const cob = round2(pagos.filter(p => p.estado === 'ACTIVO').reduce((a, p) => a + p.importe, 0));
  const prog = round2(cuotas.reduce((a, c) => a + c.montoProgramado, 0));
  const porCobrar = round2(cuotas.reduce((a, c) => a + Math.max(0, c.saldo), 0));
  return {
    ok: true,
    preventa: { idPreventa: pv.ID_PREVENTA, codigo: pv.CODIGO, nombre: pv.NOMBRE, fechaInicio: toDateStr(pv.FECHA_INICIO), fechaFin: toDateStr(pv.FECHA_FIN), estado: pv.ESTADO },
    cliente: { idCliente, nombre: cli.NOMBRE || '', dni: cli.DNI || '', telefono: cli.TELEFONO || '', direccion: cli.DIRECCION || '', zona: cli.ZONA || '', vendedor: pvc.VENDEDOR || '', lineaCredito: round2(toNum(pvc.LINEA_CREDITO)) },
    creditos, cuotas, pagos, despachos,
    totales: { solicitado: sol, aprobado: apr, cobrado: cob, despachado: desp, saldo: round2(apr - cob), saldoAFavor: round2(Math.max(0, cob - apr)), saldoDespacho: round2(Math.max(0, apr - desp)), programado: prog, porProgramar: round2(Math.max(0, apr - prog)), porCobrar }
  };
}

// ===== REPORTES: datos completos de la preventa (el frontend arma cada reporte) =====
export async function preventaReporteGeneral(params) {
  const { pool, idPreventa, pv } = await ctxPreventa(params);
  const clientes = (await preventaClientes({ ...params, idPreventa })).clientes;
  const creditos = (await preventaCreditos({ ...params, idPreventa })).creditos;
  const cuotas = await cuotasDePreventa(pool, idPreventa);
  const pagos = (await preventaPagos({ ...params, idPreventa })).pagos;
  const despachos = (await preventaDespachos({ ...params, idPreventa })).despachos;
  const tot = await totalesPreventa(pool, idPreventa);
  return {
    ok: true,
    preventa: { idPreventa: pv.ID_PREVENTA, codigo: pv.CODIGO, nombre: pv.NOMBRE, fechaInicio: toDateStr(pv.FECHA_INICIO), fechaFin: toDateStr(pv.FECHA_FIN), estado: pv.ESTADO },
    clientes, creditos, cuotas, pagos, despachos, totales: tot
  };
}

// ===== PERMISOS Y AUDITORIA (solo maestro) =====
export async function preventaPermisos(params) {
  const { pool, maestro, idPreventa } = await ctxPreventa(params, { escribir: false });
  if (!maestro) throw new Error('Solo el admin maestro administra los permisos de la preventa.');
  const r = await pool.request().input('id', sql.NVarChar(50), idPreventa).query(`
    SELECT u.ID_USUARIO, u.NOMBRE, u.ROL, u.ACTIVO, u.PUEDE_VER_PREVENTAS, pp.PUEDE_VER, pp.PUEDE_ADMINISTRAR
    FROM dbo.USUARIOS u
    LEFT JOIN dbo.PERMISOS_PREVENTA pp ON pp.ID_USUARIO = u.ID_USUARIO AND pp.ID_PREVENTA=@id
    WHERE u.ROL='ADMIN' AND u.ACTIVO=1 ORDER BY u.NOMBRE ASC`);
  // Valor EFECTIVO: sin fila, el administrador con permiso del módulo ya puede ver (marcado por defecto);
  // así, guardar el diálogo sin cambios no le quita el acceso a nadie.
  return { ok: true, usuarios: r.recordset.map(x => ({ idUsuario: x.ID_USUARIO, nombre: x.NOMBRE, rol: x.ROL, puedeVerModulo: Number(x.PUEDE_VER_PREVENTAS || 0) === 1, puedeVer: Number(x.PUEDE_VER_PREVENTAS || 0) === 1 && (x.PUEDE_VER == null ? true : Number(x.PUEDE_VER) === 1), puedeAdministrar: Number(x.PUEDE_ADMINISTRAR || 0) === 1 })) };
}

export async function preventaPermisoGuardar(params) {
  const { user, pool, maestro, idPreventa } = await ctxPreventa(params, { escribir: false });
  if (!maestro) throw new Error('Solo el admin maestro administra los permisos de la preventa.');
  const idUsuario = cleanStr(params.idUsuario, 50);
  if (!idUsuario) throw new Error('Falta el usuario.');
  const t = (await pool.request().input('id', sql.NVarChar(50), idUsuario).query("SELECT TOP 1 ID_USUARIO, NOMBRE FROM dbo.USUARIOS WHERE ID_USUARIO=@id AND ROL='ADMIN' AND ACTIVO=1")).recordset[0];
  if (!t) throw new Error('Usuario administrador no encontrado.');
  const ver = params.puedeVer === true || String(params.puedeVer) === '1' ? 1 : 0;
  const adm = ver && (params.puedeAdministrar === true || String(params.puedeAdministrar) === '1') ? 1 : 0;
  const ex = (await pool.request().input('pv', sql.NVarChar(50), idPreventa).input('u', sql.NVarChar(50), idUsuario).query('SELECT TOP 1 * FROM dbo.PERMISOS_PREVENTA WHERE ID_PREVENTA=@pv AND ID_USUARIO=@u')).recordset[0];
  if (ex) {
    await pool.request().input('id', sql.NVarChar(50), ex.ID_PERMISO).input('ver', sql.Bit, ver).input('adm', sql.Bit, adm).input('usr', sql.NVarChar(150), user.nombre || user.id)
      .query('UPDATE dbo.PERMISOS_PREVENTA SET PUEDE_VER=@ver, PUEDE_ADMINISTRAR=@adm, OTORGADO_POR=@usr, ACTUALIZADO_EN=SYSUTCDATETIME() WHERE ID_PERMISO=@id');
  } else {
    await pool.request().input('id', sql.NVarChar(50), nid('PER')).input('pv', sql.NVarChar(50), idPreventa).input('u', sql.NVarChar(50), idUsuario).input('ver', sql.Bit, ver).input('adm', sql.Bit, adm).input('usr', sql.NVarChar(150), user.nombre || user.id)
      .query('INSERT INTO dbo.PERMISOS_PREVENTA (ID_PERMISO,ID_PREVENTA,ID_USUARIO,PUEDE_VER,PUEDE_ADMINISTRAR,OTORGADO_POR) VALUES (@id,@pv,@u,@ver,@adm,@usr)');
  }
  await auditar(pool, user, idPreventa, 'PERMISO_CAMBIADO', `Permiso de ${t.NOMBRE} (${idUsuario}): ver=${ver}, administrar=${adm}`, ex ? { ver: !!ex.PUEDE_VER, adm: !!ex.PUEDE_ADMINISTRAR } : null, { ver: !!ver, adm: !!adm });
  return { ok: true };
}

export async function preventaAuditoria(params) {
  const { pool, maestro, idPreventa } = await ctxPreventa(params, { escribir: false });
  if (!maestro) throw new Error('Solo el admin maestro puede ver la auditoría de la preventa.');
  const r = await pool.request().input('id', sql.NVarChar(50), idPreventa).query('SELECT TOP 300 ID_AUDITORIA, ACCION, DETALLE, USUARIO, FECHA_HORA FROM dbo.AUDITORIA_PREVENTA WHERE ID_PREVENTA=@id ORDER BY FECHA_HORA DESC, ID_AUDITORIA DESC');
  return { ok: true, auditoria: r.recordset.map(x => ({ id: x.ID_AUDITORIA, accion: x.ACCION, detalle: x.DETALLE || '', usuario: x.USUARIO || '', fechaHora: x.FECHA_HORA || null })) };
}

// ===== REGISTRAR CLIENTE NUEVO Y AGREGARLO A LA PREVENTA (en un solo paso, sin salir del modal) =====
// Si el cliente ya existe por nombre exacto se reutiliza su ficha (no se duplica); si no, se crea en el padron
// con DNI obligatorio (00000000 si aun no se tiene) y recien entonces se vincula a la preventa. Todo en una transaccion.
function dniVal(v) {
  const dni = cleanStr(v, 15);
  if (!dni) throw new Error('El DNI/RUC es obligatorio. Si aún no lo tienes, usa 00000000 y actualízalo después.');
  if (!/^\d{8}$|^\d{11}$/.test(dni)) throw new Error('El DNI/RUC debe tener 8 dígitos (DNI) u 11 (RUC); si aún no lo tienes, usa 00000000.');
  return dni;
}
async function nextClienteId(tx) {
  const r = await new sql.Request(tx).query("SELECT ID_CLIENTE AS id FROM dbo.CLIENTES WHERE ID_CLIENTE LIKE 'CLI%'");
  let maxN = 0;
  for (const row of r.recordset) { const m = String(row.id || '').match(/(\d+)$/); if (m) maxN = Math.max(maxN, parseInt(m[1], 10)); }
  return 'CLI' + String(maxN + 1).padStart(4, '0');
}
export async function preventaClienteCrearAgregar(params) {
  const { user, pool, idPreventa } = await ctxPreventa(params, { escribir: true });
  const nombre = cleanStr(params.nombre, 200);
  if (!nombre) throw new Error('El nombre del cliente es obligatorio.');
  const dni = dniVal(params.dni);
  const telefono = cleanStr(params.telefono, 50);
  const direccion = cleanStr(params.direccion, 300);
  const zona = cleanStr(params.zona, 150);
  const linea = montoVal(params.lineaCredito, 'línea de crédito');
  const vendedor = cleanStr(params.vendedor, 100);
  const tx = new sql.Transaction(pool);
  await tx.begin();
  let idCliente = '', idPvc = '', duplicado = false;
  try {
    const ex = await new sql.Request(tx).input('nombre', sql.NVarChar(200), nombre)
      .query('SELECT TOP 1 ID_CLIENTE FROM dbo.CLIENTES WHERE UPPER(LTRIM(RTRIM(NOMBRE))) = UPPER(LTRIM(RTRIM(@nombre)))');
    idCliente = String(ex.recordset[0]?.ID_CLIENTE || '');
    duplicado = !!idCliente;
    if (!idCliente) {
      idCliente = await nextClienteId(tx);
      await new sql.Request(tx)
        .input('id', sql.NVarChar(50), idCliente).input('nombre', sql.NVarChar(200), nombre).input('dni', sql.NVarChar(15), dni)
        .input('dir', sql.NVarChar(300), direccion || null).input('zona', sql.NVarChar(150), zona || null).input('tel', sql.NVarChar(50), telefono || null)
        .query('INSERT INTO dbo.CLIENTES (ID_CLIENTE,NOMBRE,DNI,DIRECCION,ZONA,TELEFONO,ACTIVO,FECHA_ALTA,SALDO_PENDIENTE) VALUES (@id,@nombre,@dni,@dir,@zona,@tel,1,CAST(DATEADD(hour,-5,SYSUTCDATETIME()) AS DATE),0)');
    } else {
      // Cliente existente: solo se completan los datos que le falten (nunca se sobrescribe lo que ya tiene)
      await new sql.Request(tx).input('id', sql.NVarChar(50), idCliente).input('dni', sql.NVarChar(15), dni)
        .input('dir', sql.NVarChar(300), direccion || null).input('zona', sql.NVarChar(150), zona || null).input('tel', sql.NVarChar(50), telefono || null)
        .query("UPDATE dbo.CLIENTES SET DNI=CASE WHEN ISNULL(DNI,'')='' THEN @dni ELSE DNI END, DIRECCION=COALESCE(NULLIF(DIRECCION,''),@dir), ZONA=COALESCE(NULLIF(ZONA,''),@zona), TELEFONO=COALESCE(NULLIF(TELEFONO,''),@tel), ACTUALIZADO_EN=SYSDATETIME() WHERE ID_CLIENTE=@id");
    }
    const pvEx = await new sql.Request(tx).input('pv', sql.NVarChar(50), idPreventa).input('cli', sql.NVarChar(50), idCliente)
      .query('SELECT TOP 1 ID_PVC FROM dbo.PREVENTA_CLIENTES WHERE ID_PREVENTA=@pv AND ID_CLIENTE=@cli');
    if (pvEx.recordset[0]) {
      idPvc = String(pvEx.recordset[0].ID_PVC);
      await new sql.Request(tx).input('id', sql.NVarChar(50), idPvc).input('linea', sql.Decimal(18, 2), linea).input('vend', sql.NVarChar(100), vendedor || null)
        .query("UPDATE dbo.PREVENTA_CLIENTES SET ACTIVO=1, LINEA_CREDITO=@linea, VENDEDOR=COALESCE(NULLIF(@vend,''),VENDEDOR), ACTUALIZADO_EN=SYSUTCDATETIME() WHERE ID_PVC=@id");
    } else {
      idPvc = nid('PVC');
      await new sql.Request(tx).input('id', sql.NVarChar(50), idPvc).input('pv', sql.NVarChar(50), idPreventa).input('cli', sql.NVarChar(50), idCliente)
        .input('linea', sql.Decimal(18, 2), linea).input('vend', sql.NVarChar(100), vendedor || null).input('usr', sql.NVarChar(150), user.nombre || user.id)
        .query('INSERT INTO dbo.PREVENTA_CLIENTES (ID_PVC,ID_PREVENTA,ID_CLIENTE,LINEA_CREDITO,VENDEDOR,CREADO_POR) VALUES (@id,@pv,@cli,@linea,@vend,@usr)');
    }
    await tx.commit();
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
  await auditar(pool, user, idPreventa, 'CLIENTE_CREADO_AGREGADO', `Cliente ${nombre} (${idCliente}) ${duplicado ? 'ya existía y se agregó' : 'registrado'} en la preventa · DNI ${dni} · línea S/ ${linea.toFixed(2)}`, null, { idCliente, duplicado, dni, linea, vendedor });
  return { ok: true, idCliente, idPvc, duplicado };
}

// ===== ELIMINAR (editable de verdad) con reglas que protegen el historial financiero =====
// Una preventa solo se elimina si no tiene pagos ni despachos; de lo contrario se conserva (se puede cerrar).
export async function preventaEliminar(params) {
  const { user, pool, maestro, pv, idPreventa } = await ctxPreventa(params, { escribir: false });
  if (!maestro) throw new Error('Solo el admin maestro puede eliminar una preventa.');
  await verificarPin(pool, user, params.confirmPin ?? params.password);
  const dep = (await pool.request().input('id', sql.NVarChar(50), idPreventa).query(`SELECT (SELECT COUNT(*) FROM dbo.PAGOS_PREVENTA WHERE ID_PREVENTA=@id) AS PAGOS, (SELECT COUNT(*) FROM dbo.DESPACHOS_PREVENTA WHERE ID_PREVENTA=@id) AS DESPACHOS`)).recordset[0] || {};
  if (Number(dep.PAGOS || 0) > 0 || Number(dep.DESPACHOS || 0) > 0) throw new Error('Esta preventa ya tiene pagos o despachos registrados: no se elimina para no perder historial financiero. Puedes cerrarla y consultarla siempre.');
  const tot = await totalesPreventa(pool, idPreventa);
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    for (const q of ['DELETE FROM dbo.CRONOGRAMA_PREVENTA WHERE ID_PREVENTA=@id', 'DELETE FROM dbo.CREDITOS_PREVENTA WHERE ID_PREVENTA=@id', 'DELETE FROM dbo.PREVENTA_CLIENTES WHERE ID_PREVENTA=@id', 'DELETE FROM dbo.PERMISOS_PREVENTA WHERE ID_PREVENTA=@id', 'DELETE FROM dbo.PREVENTAS WHERE ID_PREVENTA=@id']) {
      await new sql.Request(tx).input('id', sql.NVarChar(50), idPreventa).query(q);
    }
    await tx.commit();
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
  await auditar(pool, user, idPreventa, 'PREVENTA_ELIMINADA', `Preventa ${pv.CODIGO} (${pv.NOMBRE}) eliminada sin movimientos financieros · clientes ${tot.clientes} · aprobado S/ ${tot.aprobado.toFixed(2)}`, { codigo: pv.CODIGO, nombre: pv.NOMBRE, estado: pv.ESTADO, totales: tot });
  return { ok: true };
}

// Quita un cliente de la preventa solo si no tiene créditos, cuotas, pagos ni despachos (si tiene, se desactiva)
export async function preventaClienteQuitar(params) {
  const { user, pool, idPreventa } = await ctxPreventa(params, { escribir: true });
  const idPvc = cleanStr(params.idPvc, 50);
  const row = (await pool.request().input('id', sql.NVarChar(50), idPvc).input('pv', sql.NVarChar(50), idPreventa).query('SELECT TOP 1 * FROM dbo.PREVENTA_CLIENTES WHERE ID_PVC=@id AND ID_PREVENTA=@pv')).recordset[0];
  if (!row) throw new Error('El cliente no pertenece a esta preventa.');
  const dep = (await pool.request().input('pvc', sql.NVarChar(50), idPvc).input('pv', sql.NVarChar(50), idPreventa).input('cli', sql.NVarChar(50), row.ID_CLIENTE)
    .query(`SELECT (SELECT COUNT(*) FROM dbo.CREDITOS_PREVENTA WHERE ID_PVC=@pvc) AS CRE, (SELECT COUNT(*) FROM dbo.CRONOGRAMA_PREVENTA WHERE ID_PVC=@pvc) AS CUO, (SELECT COUNT(*) FROM dbo.PAGOS_PREVENTA WHERE ID_PREVENTA=@pv AND ID_CLIENTE=@cli) AS PAG, (SELECT COUNT(*) FROM dbo.DESPACHOS_PREVENTA WHERE ID_PREVENTA=@pv AND ID_CLIENTE=@cli) AS DES`)).recordset[0] || {};
  if ([dep.CRE, dep.CUO, dep.PAG, dep.DES].some(n => Number(n || 0) > 0)) throw new Error('Este cliente ya tiene créditos, cuotas, pagos o despachos en la preventa: no se puede quitar. Puedes desactivarlo desde Editar.');
  await pool.request().input('id', sql.NVarChar(50), idPvc).query('DELETE FROM dbo.PREVENTA_CLIENTES WHERE ID_PVC=@id');
  await auditar(pool, user, idPreventa, 'CLIENTE_QUITADO', `Cliente ${row.ID_CLIENTE} quitado de la preventa (sin movimientos)`);
  return { ok: true };
}

// Elimina un crédito por marca solo si no tiene despachos (ni activos ni anulados); si los tiene, se anula
export async function preventaCreditoEliminar(params) {
  const { user, pool, idPreventa } = await ctxPreventa(params, { escribir: true });
  const idCredito = cleanStr(params.idCredito, 50);
  const ex = (await pool.request().input('id', sql.NVarChar(50), idCredito).input('pv', sql.NVarChar(50), idPreventa).query('SELECT TOP 1 * FROM dbo.CREDITOS_PREVENTA WHERE ID_CREDITO=@id AND ID_PREVENTA=@pv')).recordset[0];
  if (!ex) throw new Error('Crédito no encontrado en esta preventa.');
  const n = (await pool.request().input('id', sql.NVarChar(50), idCredito).query("SELECT COUNT(*) AS n FROM dbo.DESPACHOS_PREVENTA WHERE ID_CREDITO=@id")).recordset[0];
  if (Number(n?.n || 0) > 0) throw new Error('Este crédito tiene despachos registrados: no se elimina. Anúlalo para conservar el historial.');
  await pool.request().input('id', sql.NVarChar(50), idCredito).query('DELETE FROM dbo.CREDITOS_PREVENTA WHERE ID_CREDITO=@id');
  await auditar(pool, user, idPreventa, 'CREDITO_ELIMINADO', `Crédito ${ex.MARCA} de ${ex.ID_CLIENTE} eliminado (sin despachos)`, { marca: ex.MARCA, solicitado: toNum(ex.MONTO_SOLICITADO), aprobado: toNum(ex.MONTO_APROBADO) });
  return { ok: true };
}
