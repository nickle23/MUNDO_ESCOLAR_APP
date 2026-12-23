import { getPool, sql } from '../db.js';
import { requireAuth } from './auth.js';
import { toNum, round2, toDateStr, todayISO } from '../utils.js';

function fmtISO(v) {
  if (!v) return '';
  const d = v instanceof Date ? v : new Date(v);
  return isNaN(d) ? String(v) : d.toISOString();
}

export async function crearDeudaTx(tx, { idCliente, clienteNombre, monto, vencimiento, fechaOrigen, idRutaOrigen, idEntregaOrigen, observacion, creadoPor, idVendedor, vendedor }) {
  const id = 'DEU_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7).toUpperCase();
  const r = new sql.Request(tx);
  r.input('id', sql.NVarChar(100), id)
   .input('idCliente', sql.NVarChar(50), idCliente)
   .input('clienteNombre', sql.NVarChar(200), clienteNombre || '')
   .input('fechaOrigen', sql.Date, fechaOrigen ? new Date(fechaOrigen) : new Date())
   .input('idRuta', sql.NVarChar(100), idRutaOrigen || null)
   .input('idEntrega', sql.NVarChar(100), idEntregaOrigen || null)
   .input('monto', sql.Decimal(12,2), monto)
   .input('venc', sql.Date, vencimiento ? new Date(vencimiento) : null)
   .input('obs', sql.NVarChar(sql.MAX), observacion || null)
   .input('creadoPor', sql.NVarChar(150), creadoPor || null)
   .input('idVend', sql.NVarChar(50), idVendedor || null)
   .input('vend', sql.NVarChar(200), vendedor || null);
  // CREADO_EN/ACTUALIZADO_EN en UTC real: son instantes que se muestran en pantalla (estado de cuenta) y la BD del VPS esta en hora de Europa
  await r.query(`INSERT INTO dbo.DEUDAS (ID_DEUDA,ID_CLIENTE,CLIENTE_NOMBRE,FECHA_ORIGEN,ID_RUTA_ORIGEN,ID_ENTREGA_ORIGEN,MONTO_ORIGINAL,SALDO_PENDIENTE,FECHA_VENCIMIENTO,ESTADO,OBSERVACION,CREADO_POR,CREADO_EN,ACTUALIZADO_EN,ID_VENDEDOR,VENDEDOR)
    VALUES (@id,@idCliente,@clienteNombre,@fechaOrigen,@idRuta,@idEntrega,@monto,@monto,@venc,'PENDIENTE',@obs,@creadoPor,SYSUTCDATETIME(),SYSUTCDATETIME(),@idVend,@vend)`);
  return id;
}

export async function clienteEsDelRepartidor(pool, user, idCliente) {
  if (!idCliente) return false;
  const r = await pool.request()
    .input('idCliente', sql.NVarChar(50), idCliente)
    .input('idUsuario', sql.NVarChar(50), user.id)
    .input('conductor', sql.NVarChar(150), user.conductorHoja || user.nombre || '')
    .query(`SELECT TOP 1 1 AS ok FROM dbo.ENTREGAS e JOIN dbo.INDICE_RUTAS r ON r.ID_RUTA = e.ID_RUTA
            WHERE e.ID_CLIENTE=@idCliente AND (
              (r.ID_USUARIO IS NOT NULL AND LTRIM(RTRIM(r.ID_USUARIO)) <> '' AND r.ID_USUARIO=@idUsuario)
              OR ((r.ID_USUARIO IS NULL OR LTRIM(RTRIM(r.ID_USUARIO))='') AND UPPER(LTRIM(RTRIM(r.CONDUCTOR)))=UPPER(LTRIM(RTRIM(@conductor))))
            )`);
  return r.recordset.length > 0;
}

// Acceso de lectura a una preventa para un ADMIN que cobra desde Deudores/ruta: misma regla que el
// modulo PRE VENTAS (maestro siempre; sin el modulo no; sin fila por preventa si con modulo; fila con Ver=0 no).
// El repartidor no pasa por aqui: su acceso es tener al cliente en sus rutas (ya verificado en cada accion).
async function adminPuedeVerPreventaCobro(pool, user, idPreventa) {
  if (!user || String(user.rol || '').toUpperCase() !== 'ADMIN') return false;
  const row = (await pool.request().input('id', sql.NVarChar(50), String(user.id || '')).query('SELECT TOP 1 ES_ADMIN_MAESTRO, PUEDE_VER_PREVENTAS FROM dbo.USUARIOS WHERE ID_USUARIO=@id')).recordset[0];
  if (!row) return false;
  if (Number(row.ES_ADMIN_MAESTRO || 0) === 1) return true;
  if (Number(row.PUEDE_VER_PREVENTAS || 0) !== 1) return false;
  const pe = await pool.request().input('pv', sql.NVarChar(50), idPreventa).input('u', sql.NVarChar(50), String(user.id))
    .query('SELECT TOP 1 PUEDE_VER FROM dbo.PERMISOS_PREVENTA WHERE ID_PREVENTA=@pv AND ID_USUARIO=@u');
  if (!pe.recordset[0]) return true;
  return Number(pe.recordset[0].PUEDE_VER || 0) === 1;
}

// El repartidor tiene un cobro asignado y abierto de este cliente (para la excepcion momentanea a "ver deudas")
export async function clienteTieneCobroAsignadoAbierto(pool, user, idCliente) {
  if (!idCliente || !user) return false;
  try {
    const rc = await pool.request()
      .input('cli', sql.NVarChar(50), idCliente)
      .input('u', sql.NVarChar(50), String(user.id || ''))
      .input('cond', sql.NVarChar(150), user.conductorHoja || user.nombre || '')
      .query(`SELECT TOP 1 1 AS ok FROM dbo.ENTREGAS e INNER JOIN dbo.INDICE_RUTAS r ON r.ID_RUTA=e.ID_RUTA
              WHERE e.ID_CLIENTE=@cli AND ISNULL(e.ES_SOLO_COBRO,0)=1 AND UPPER(ISNULL(r.ESTADO,'')) NOT IN ('FINALIZADA','CERRADA','ANULADA')
                AND ((r.ID_USUARIO IS NOT NULL AND LTRIM(RTRIM(r.ID_USUARIO)) <> '' AND r.ID_USUARIO=@u)
                  OR ((r.ID_USUARIO IS NULL OR LTRIM(RTRIM(r.ID_USUARIO))='') AND UPPER(LTRIM(RTRIM(r.CONDUCTOR)))=UPPER(LTRIM(RTRIM(@cond)))))`);
    return !!rc.recordset[0];
  } catch (e) { return false; }
}

export async function getDebtsForClients(pool, ids) {
  const result = {};
  ids.forEach(id => { result[id] = { saldoTotal: 0, items: [] }; });
  if (!ids.length) return result;
  const req = pool.request();
  const params = ids.map((id, i) => { req.input(`id${i}`, sql.NVarChar(50), id); return `@id${i}`; });
  // Vendedor responsable del pedido de origen (ENTREGAS.VEND); si no hay, el vendedor asignado al cliente
  const hasVendEnt = (await pool.request().query("SELECT COL_LENGTH('dbo.ENTREGAS','VEND') AS c")).recordset[0]?.c != null;
  const hasVendCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ID_VENDEDOR') AS c")).recordset[0]?.c != null;
  const hasVendDeuda = (await pool.request().query("SELECT COL_LENGTH('dbo.DEUDAS','VENDEDOR') AS c")).recordset[0]?.c != null;
  const q = await req.query(`
    SELECT d.ID_DEUDA, d.ID_CLIENTE, d.CLIENTE_NOMBRE, d.FECHA_ORIGEN, d.ID_RUTA_ORIGEN, d.ID_ENTREGA_ORIGEN,
           d.MONTO_ORIGINAL, d.SALDO_PENDIENTE, d.FECHA_VENCIMIENTO, d.ESTADO, d.OBSERVACION,
           ${hasVendDeuda ? 'd.VENDEDOR AS VENDEDOR_DEUDA' : "'' AS VENDEDOR_DEUDA"},
           ${hasVendEnt ? 'eo.VEND AS VENDEDOR_ENTREGA' : "'' AS VENDEDOR_ENTREGA"},
           ${hasVendCli ? 'vc.NOMBRE AS VENDEDOR_CLIENTE' : "'' AS VENDEDOR_CLIENTE"}
    FROM dbo.DEUDAS d
    ${hasVendEnt ? 'LEFT JOIN dbo.ENTREGAS eo ON eo.ID_ENTREGA = d.ID_ENTREGA_ORIGEN' : ''}
    ${hasVendCli ? 'LEFT JOIN dbo.CLIENTES c2 ON c2.ID_CLIENTE = d.ID_CLIENTE LEFT JOIN dbo.VENDEDORES vc ON vc.ID_VENDEDOR = c2.ID_VENDEDOR' : ''}
    WHERE d.ID_CLIENTE IN (${params.join(',')})
    ORDER BY d.FECHA_VENCIMIENTO ASC, d.CREADO_EN ASC
  `);
  for (const r of q.recordset) {
    const idCliente = String(r.ID_CLIENTE || '').trim();
    if (!result[idCliente]) continue;
    const saldo = round2(toNum(r.SALDO_PENDIENTE));
    const estado = String(r.ESTADO || '').toUpperCase();
    if (saldo <= 0.009 && estado === 'PAGADA') continue;
    const item = {
      idDeuda: String(r.ID_DEUDA), idCliente, clienteNombre: r.CLIENTE_NOMBRE || '',
      fechaOrigen: toDateStr(r.FECHA_ORIGEN), idRutaOrigen: r.ID_RUTA_ORIGEN || '', idEntregaOrigen: r.ID_ENTREGA_ORIGEN || '',
      montoOriginal: round2(toNum(r.MONTO_ORIGINAL)), saldoPendiente: saldo,
      fechaVencimiento: toDateStr(r.FECHA_VENCIMIENTO), estado, observacion: r.OBSERVACION || '',
      vendedorNombre: String(r.VENDEDOR_DEUDA || '').trim() || String(r.VENDEDOR_ENTREGA || '').trim() || String(r.VENDEDOR_CLIENTE || '').trim() || ''
    };
    result[idCliente].items.push(item);
    if (estado !== 'ANULADA' && saldo > 0) result[idCliente].saldoTotal = round2(result[idCliente].saldoTotal + saldo);
  }
  return result;
}

export async function getClientDebts(params) {
  const user = await requireAuth(params);
  const idCliente = String(params.idCliente || '').trim();
  const pool = await getPool();
  // "Puede ver deudas" apagado: se respeta, SALVO que sea un repartidor con un cobro asignado de este cliente:
  // en esa visita necesita ver exactamente las deudas que va a cobrar (de lo contrario la tarjeta de cobro queda vacía).
  if (user.puedeVerDeudas === false) {
    let asignadoACobro = false;
    if (idCliente && String(user.rol || '').toUpperCase() !== 'ADMIN') {
      // Momentaneo: solo mientras la ruta del cobro siga ABIERTA (al finalizarla/cerrarla se acaba el acceso)
      asignadoACobro = await clienteTieneCobroAsignadoAbierto(pool, user, idCliente);
    }
    if (!asignadoACobro) return { ok: true, idCliente, saldoTotal: 0, deudas: [], sinPermiso: true };
  }
  if (!idCliente) throw new Error('Falta el identificador del cliente.');
  if (String(user.rol || '').toUpperCase() !== 'ADMIN' && !(await clienteEsDelRepartidor(pool, user, idCliente))) {
    throw new Error('Este cliente no está asignado a tus rutas.');
  }
  const data = await getDebtsForClients(pool, [idCliente]);
  const entry = data[idCliente] || { saldoTotal: 0, items: [] };
  return { ok: true, idCliente, saldoTotal: entry.saldoTotal, deudas: entry.items };
}

export async function listDeudores(params) {
  const user = await requireAuth(params);
  if (user.puedeVerDeudas === false) return { ok: true, puedeCobrarDeudas: false, deudores: [], sinPermisoDeudas: true };
  const pool = await getPool();
  const reqL = pool.request();
  let whereExtra = '';
  if (String(user.rol || '').toUpperCase() !== 'ADMIN') {
    reqL.input('idUsuario', sql.NVarChar(50), user.id)
        .input('conductorF', sql.NVarChar(150), user.conductorHoja || user.nombre || '');
    whereExtra = `WHERE d.ID_CLIENTE IN (
      SELECT DISTINCT e2.ID_CLIENTE FROM dbo.ENTREGAS e2 JOIN dbo.INDICE_RUTAS r2 ON r2.ID_RUTA = e2.ID_RUTA
      WHERE e2.ID_CLIENTE IS NOT NULL AND (
        (r2.ID_USUARIO IS NOT NULL AND LTRIM(RTRIM(r2.ID_USUARIO)) <> '' AND r2.ID_USUARIO=@idUsuario)
        OR ((r2.ID_USUARIO IS NULL OR LTRIM(RTRIM(r2.ID_USUARIO))='') AND UPPER(LTRIM(RTRIM(r2.CONDUCTOR)))=UPPER(LTRIM(RTRIM(@conductorF))))
      ))`;
  }
  const q = await reqL.query(`
    SELECT d.ID_CLIENTE, MAX(d.CLIENTE_NOMBRE) AS CLIENTE_NOMBRE,
           SUM(CASE WHEN UPPER(d.ESTADO) <> 'ANULADA' AND d.SALDO_PENDIENTE > 0.009 THEN d.SALDO_PENDIENTE ELSE 0 END) AS SALDO_TOTAL
    FROM dbo.DEUDAS d
    ${whereExtra}
    GROUP BY d.ID_CLIENTE
    HAVING SUM(CASE WHEN UPPER(d.ESTADO) <> 'ANULADA' AND d.SALDO_PENDIENTE > 0.009 THEN d.SALDO_PENDIENTE ELSE 0 END) > 0.009
    ORDER BY SALDO_TOTAL DESC
  `);
  const ids = q.recordset.map(r => String(r.ID_CLIENTE));
  const byClient = await getDebtsForClients(pool, ids);
  const cmap = {};
  if (ids.length) {
    const req = pool.request();
    ids.forEach((id,i)=>req.input(`c${i}`, sql.NVarChar(50), id));
    const cr = await req.query(`SELECT ID_CLIENTE,NOMBRE,DIRECCION,ZONA,TELEFONO FROM dbo.CLIENTES WHERE ID_CLIENTE IN (${ids.map((_,i)=>`@c${i}`).join(',')})`);
    cr.recordset.forEach(c => { cmap[String(c.ID_CLIENTE)] = c; });
  }
  const list = ids.map(id => {
    const d = byClient[id] || { saldoTotal: 0, items: [] };
    const c = cmap[id] || {};
    return {
      idCliente: id,
      clienteNombre: d.items[0]?.clienteNombre || c.NOMBRE || id,
      direccion: c.DIRECCION || '', zona: c.ZONA || '', telefono: c.TELEFONO || '',
      vendedorNombre: (d.items || []).map(x => x.vendedorNombre).find(Boolean) || '',
      saldoTotal: round2(d.saldoTotal), deudas: d.items
    };
  }).filter(x => x.saldoTotal > 0.009);
  // Control completo tambien aqui: el saldo PRE VENTAS se suma por cliente y un cliente que SOLO
  // debe cuotas PRE VENTAS (sin deuda de ruta) tambien aparece en Deudores.
  try {
    const esAdminL = String(user.rol || '').toUpperCase() === 'ADMIN';
    const reqPv = pool.request();
    let filtroPv = '';
    let pvOk = true;
    if (esAdminL) {
      const urow = (await pool.request().input('id', sql.NVarChar(50), String(user.id || '')).query('SELECT TOP 1 ES_ADMIN_MAESTRO, PUEDE_VER_PREVENTAS FROM dbo.USUARIOS WHERE ID_USUARIO=@id')).recordset[0];
      const maestroL = urow && Number(urow.ES_ADMIN_MAESTRO || 0) === 1;
      if (!maestroL && (!urow || Number(urow.PUEDE_VER_PREVENTAS || 0) !== 1)) pvOk = false;
      else if (!maestroL) { reqPv.input('uPv', sql.NVarChar(50), String(user.id)); filtroPv = "AND NOT EXISTS (SELECT 1 FROM dbo.PERMISOS_PREVENTA pe WHERE pe.ID_PREVENTA=pv.ID_PREVENTA AND pe.ID_USUARIO=@uPv AND ISNULL(pe.PUEDE_VER,0)=0)"; }
    } else {
      reqPv.input('idUsuarioPv', sql.NVarChar(50), user.id).input('conductorPv', sql.NVarChar(150), user.conductorHoja || user.nombre || '');
      filtroPv = `AND EXISTS (SELECT 1 FROM dbo.ENTREGAS e3 JOIN dbo.INDICE_RUTAS r3 ON r3.ID_RUTA=e3.ID_RUTA WHERE e3.ID_CLIENTE=c.ID_CLIENTE AND ((r3.ID_USUARIO IS NOT NULL AND LTRIM(RTRIM(r3.ID_USUARIO)) <> '' AND r3.ID_USUARIO=@idUsuarioPv) OR ((r3.ID_USUARIO IS NULL OR LTRIM(RTRIM(r3.ID_USUARIO))='') AND UPPER(LTRIM(RTRIM(r3.CONDUCTOR)))=UPPER(LTRIM(RTRIM(@conductorPv))))))`;
    }
    if (pvOk) {
      const rp = await reqPv.query(`
        SELECT c.ID_CLIENTE,
               SUM(CASE WHEN c.MONTO_PROGRAMADO - ISNULL(pp.PAG,0) > 0.009 THEN c.MONTO_PROGRAMADO - ISNULL(pp.PAG,0) ELSE 0 END) AS SALDO_PV,
               COUNT(CASE WHEN c.MONTO_PROGRAMADO - ISNULL(pp.PAG,0) > 0.009 THEN 1 END) AS N_PV
        FROM dbo.CRONOGRAMA_PREVENTA c
        INNER JOIN dbo.PREVENTAS pv ON pv.ID_PREVENTA=c.ID_PREVENTA AND UPPER(ISNULL(pv.ESTADO,'')) NOT IN ('FINALIZADA','CERRADA')
        INNER JOIN dbo.PREVENTA_CLIENTES pc ON pc.ID_PREVENTA=c.ID_PREVENTA AND pc.ID_PVC=c.ID_PVC AND pc.ACTIVO=1
        LEFT JOIN (SELECT ID_CUOTA, SUM(CASE WHEN ESTADO='ACTIVO' THEN IMPORTE ELSE 0 END) AS PAG FROM dbo.PAGOS_PREVENTA GROUP BY ID_CUOTA) pp ON pp.ID_CUOTA=c.ID_CUOTA
        WHERE 1=1 ${filtroPv}
        GROUP BY c.ID_CLIENTE
        HAVING SUM(CASE WHEN c.MONTO_PROGRAMADO - ISNULL(pp.PAG,0) > 0.009 THEN c.MONTO_PROGRAMADO - ISNULL(pp.PAG,0) ELSE 0 END) > 0.009`);
      const pvMapL = {};
      for (const x of rp.recordset) pvMapL[String(x.ID_CLIENTE)] = { saldo: round2(toNum(x.SALDO_PV)), n: Number(x.N_PV || 0) };
      const enLista = new Set(list.map(x => String(x.idCliente)));
      for (const x of list) { const pv = pvMapL[String(x.idCliente)]; x.saldoPreventa = pv?.saldo || 0; x.nPreventa = pv?.n || 0; }
      const soloPvIds = Object.keys(pvMapL).filter(id => id && !enLista.has(id));
      if (soloPvIds.length) {
        const reqC = pool.request();
        soloPvIds.forEach((id, i) => reqC.input('p' + i, sql.NVarChar(50), id));
        const cr2 = await reqC.query(`SELECT ID_CLIENTE,NOMBRE,DIRECCION,ZONA,TELEFONO FROM dbo.CLIENTES WHERE ID_CLIENTE IN (${soloPvIds.map((_, i) => '@p' + i).join(',')})`);
        const cmap2 = {}; cr2.recordset.forEach(c => { cmap2[String(c.ID_CLIENTE)] = c; });
        for (const idPv2 of soloPvIds) {
          const c2 = cmap2[idPv2] || {};
          list.push({ idCliente: idPv2, clienteNombre: c2.NOMBRE || idPv2, direccion: c2.DIRECCION || '', zona: c2.ZONA || '', telefono: c2.TELEFONO || '', vendedorNombre: '', saldoTotal: 0, saldoPreventa: pvMapL[idPv2].saldo, nPreventa: pvMapL[idPv2].n, deudas: [] });
        }
      }
      list.sort((a, b) => round2(toNum(b.saldoTotal) + toNum(b.saldoPreventa)) - round2(toNum(a.saldoTotal) + toNum(a.saldoPreventa)));
    }
  } catch (e) { console.warn('[deudores] saldo PRE VENTAS no disponible:', e.message); }
  return { ok: true, puedeCobrarDeudas: !!user.puedeCobrarDeudas || !!user.esAdminMaestro, deudores: list };
}

// ===== Registrar una deuda anterior que aun no esta en el sistema (papel, saldo heredado, etc.) =====
export async function registrarDeudaManual(params) {
  const user = await requireAuth(params);
  const esAdmin = String(user.rol || '').toUpperCase() === 'ADMIN';
  if (!esAdmin && !user.puedeCobrarDeudas) throw new Error('No tienes autorización para registrar deudas. Solicita autorización al administrador.');
  if (user.puedeVerDeudas === false) throw new Error('No tienes permiso para ver deudas.');
  const idCliente = String(params.idCliente || '').trim();
  if (!idCliente) throw new Error('Selecciona un cliente.');
  const monto = round2(toNum(params.monto));
  if (!(monto > 0) || monto > 1000000) throw new Error('Ingresa un monto válido mayor que cero.');
  const pool = await getPool();
  const cr = await pool.request().input('id', sql.NVarChar(50), idCliente).query('SELECT TOP 1 ID_CLIENTE, NOMBRE FROM dbo.CLIENTES WHERE ID_CLIENTE=@id');
  const cli = cr.recordset[0];
  if (!cli) throw new Error('Cliente no encontrado.');
  if (!esAdmin && !(await clienteEsDelRepartidor(pool, user, idCliente))) throw new Error('Este cliente no está asignado a tus rutas.');
  const hoy = todayISO();
  const fechaOrigen = toDateStr(params.fechaOrigen) || hoy;
  let vencimiento = toDateStr(params.vencimiento) || '';
  if (!vencimiento) { const d = new Date(hoy + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 7); vencimiento = d.toISOString().slice(0, 10); }
  const obsBase = String(params.observacion || '').trim().slice(0, 500);
  const observacion = 'Deuda anterior registrada manualmente' + (obsBase ? ': ' + obsBase : '');
  const idRutaOrigen = String(params.idRutaOrigen || '').trim();
  // Vendedor responsable de la deuda: queda guardado CON la deuda (ligado a su fecha de origen),
  // no solo con el cliente, para que un cambio posterior del vendedor no altere el historial.
  const idVendedor = String(params.idVendedor || '').trim().slice(0, 50);
  let vendedorNombre = String(params.vendedor || params.vendedorNombre || '').trim().slice(0, 200);
  if (idVendedor) {
    const vr = await pool.request().input('id', sql.NVarChar(50), idVendedor).query('SELECT TOP 1 NOMBRE FROM dbo.VENDEDORES WHERE ID_VENDEDOR=@id');
    if (!vr.recordset[0]) throw new Error('El vendedor responsable indicado no existe.');
    vendedorNombre = String(vr.recordset[0].NOMBRE || vendedorNombre);
  }
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const idDeuda = await crearDeudaTx(tx, { idCliente, clienteNombre: cli.NOMBRE || '', monto, vencimiento, fechaOrigen, idRutaOrigen: idRutaOrigen || null, observacion, creadoPor: user.nombre || user.id, idVendedor: idVendedor || null, vendedor: vendedorNombre || null });
    await registrarMovimientoTx(tx, { tipo: 'DEUDA_MANUAL', idCliente, clienteNombre: cli.NOMBRE || '', idRuta: idRutaOrigen, idEntrega: '', idDeuda, montoAplicado: monto, efectivo: 0, yape: 0, transferencia: 0, resultado: 'DEUDA_REGISTRADA', vencimientoNuevo: vencimiento, usuario: user.nombre || user.id, observacion: observacion + (vendedorNombre ? ` · Vendedor responsable: ${vendedorNombre}` : '') });
    await actualizarSaldoClienteTx(tx, idCliente);
    await tx.commit();
    return { ok: true, idDeuda, idCliente, monto, saldoPendiente: monto, vendedor: vendedorNombre || '' };
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
}

// ===== Estado de cuenta del cliente: deudas y abonos en orden cronologico con saldo corrido + todos sus movimientos =====
export async function clienteEstadoCuenta(params) {
  const user = await requireAuth(params);
  if (user.puedeVerDeudas === false) return { ok: true, sinPermiso: true, cliente: null, saldoActual: 0, saldoCalculado: 0, eventos: [], movimientos: [], totales: { generado: 0, abonado: 0 } };
  const idCliente = String(params.idCliente || '').trim();
  if (!idCliente) throw new Error('Falta el identificador del cliente.');
  const pool = await getPool();
  const esAdmin = String(user.rol || '').toUpperCase() === 'ADMIN';
  if (!esAdmin && !(await clienteEsDelRepartidor(pool, user, idCliente))) throw new Error('Este cliente no está asignado a tus rutas.');
  const hasVendCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ID_VENDEDOR') AS c")).recordset[0]?.c != null;
  const hasZonaCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ZONA') AS c")).recordset[0]?.c != null;
  const cr = await pool.request().input('id', sql.NVarChar(50), idCliente).query(`SELECT TOP 1 c.ID_CLIENTE, c.NOMBRE, c.DIRECCION, ${hasZonaCli ? 'c.ZONA' : "''"} AS ZONA, c.TELEFONO, c.SALDO_PENDIENTE ${hasVendCli ? ', v.NOMBRE AS VENDEDOR_NOMBRE' : ", '' AS VENDEDOR_NOMBRE"} FROM dbo.CLIENTES c ${hasVendCli ? 'LEFT JOIN dbo.VENDEDORES v ON v.ID_VENDEDOR = c.ID_VENDEDOR' : ''} WHERE c.ID_CLIENTE=@id`);
  const cli = cr.recordset[0];
  if (!cli) throw new Error('Cliente no encontrado.');
  const hasVendD = (await pool.request().query("SELECT COL_LENGTH('dbo.DEUDAS','VENDEDOR') AS c")).recordset[0]?.c != null;
  const dr = await pool.request().input('id', sql.NVarChar(50), idCliente).query(`SELECT ID_DEUDA, CREADO_EN, ID_RUTA_ORIGEN, ID_ENTREGA_ORIGEN, MONTO_ORIGINAL, SALDO_PENDIENTE, FECHA_VENCIMIENTO, ESTADO, OBSERVACION, CREADO_POR${hasVendD ? ', VENDEDOR' : ", '' AS VENDEDOR"} FROM dbo.DEUDAS WHERE ID_CLIENTE=@id ORDER BY CREADO_EN ASC, ID_DEUDA ASC`);
  const mr = await pool.request().input('id', sql.NVarChar(50), idCliente).query(`SELECT ID_MOVIMIENTO, FECHA_HORA, TIPO, ID_RUTA, ID_ENTREGA, ID_DEUDA, MONTO_APLICADO, EFECTIVO, YAPE, TRANSFERENCIA, RESULTADO, USUARIO, OBSERVACION FROM dbo.MOVIMIENTOS WHERE ID_CLIENTE=@id${user.esAdminMaestro ? '' : ` AND TIPO NOT IN ('MOVIMIENTO_ELIMINADO','SISTEMA_REINICIADO','RESPALDO_CREADO','RESPALDO_DESCARGADO','RESPALDO_RESTAURADO','SEGURIDAD','DESCARGA')`} ORDER BY FECHA_HORA DESC, ID_MOVIMIENTO DESC`);
  const movimientos = mr.recordset.map(m => ({ idMovimiento: m.ID_MOVIMIENTO, fechaHora: fmtISO(m.FECHA_HORA), tipo: m.TIPO || '', idRuta: m.ID_RUTA || '', idEntrega: m.ID_ENTREGA || '', idDeuda: m.ID_DEUDA || '', montoAplicado: round2(toNum(m.MONTO_APLICADO)), efectivo: round2(toNum(m.EFECTIVO)), yape: round2(toNum(m.YAPE)), transferencia: round2(toNum(m.TRANSFERENCIA)), resultado: m.RESULTADO || '', usuario: m.USUARIO || '', observacion: m.OBSERVACION || '' }));
  const vendPorDeuda = {};
  for (const d of dr.recordset) vendPorDeuda[String(d.ID_DEUDA)] = d.VENDEDOR || '';
  const eventos = [];
  for (const d of dr.recordset) {
    if (String(d.ESTADO || '').toUpperCase() === 'ANULADA') continue;
    eventos.push({ tipo: 'DEUDA', fechaHora: fmtISO(d.CREADO_EN), idDeuda: d.ID_DEUDA, idRuta: d.ID_RUTA_ORIGEN || '', idEntrega: d.ID_ENTREGA_ORIGEN || '', monto: round2(toNum(d.MONTO_ORIGINAL)), efectivo: 0, yape: 0, transferencia: 0, usuario: d.CREADO_POR || 'Sistema', observacion: d.OBSERVACION || '', vencimiento: toDateStr(d.FECHA_VENCIMIENTO), vendedor: d.VENDEDOR || '', saldoActual: round2(toNum(d.SALDO_PENDIENTE)), montoOriginal: round2(toNum(d.MONTO_ORIGINAL)), estadoDeuda: d.ESTADO || '' });
  }
  for (const m of movimientos) {
    if (String(m.tipo || '').toUpperCase() !== 'COBRO_DEUDA') continue;
    // Los abonos a cuotas PRE VENTAS (PV|...) NO son abonos de la deuda de ruta: quedan en el
    // listado de movimientos y en su bloque PRE VENTAS, pero no descuentan del saldo corrido de ruta.
    if (String(m.idDeuda || '').startsWith('PV|')) continue;
    eventos.push({ tipo: 'ABONO', fechaHora: m.fechaHora, idDeuda: m.idDeuda, idRuta: m.idRuta, idEntrega: m.idEntrega, monto: -round2(toNum(m.montoAplicado)), efectivo: m.efectivo, yape: m.yape, transferencia: m.transferencia, usuario: m.usuario || 'Sistema', observacion: m.observacion || '', vencimiento: '', vendedor: vendPorDeuda[String(m.idDeuda)] || cli.VENDEDOR_NOMBRE || '' });
  }
  eventos.sort((a, b) => (a.fechaHora < b.fechaHora ? -1 : a.fechaHora > b.fechaHora ? 1 : (a.tipo === b.tipo ? 0 : a.tipo === 'DEUDA' ? -1 : 1)));
  let saldo = 0, generado = 0, abonado = 0;
  for (const e of eventos) {
    saldo = round2(saldo + e.monto);
    e.saldoResultante = saldo;
    if (e.tipo === 'DEUDA') generado = round2(generado + e.monto);
    else abonado = round2(abonado - e.monto);
  }
  return {
    ok: true,
    cliente: { idCliente: cli.ID_CLIENTE, nombre: cli.NOMBRE || '', direccion: cli.DIRECCION || '', zona: cli.ZONA || '', telefono: cli.TELEFONO || '', vendedorNombre: cli.VENDEDOR_NOMBRE || '' },
    saldoActual: round2(toNum(cli.SALDO_PENDIENTE)),
    saldoCalculado: saldo,
    eventos,
    movimientos,
    totales: { generado, abonado }
  };
}

// ===== CSV del estado de cuenta de UN cliente (para Excel): eventos con saldo corrido + todos sus movimientos =====
function csvEscV(v) {
  const s = String(v ?? '');
  return /[";\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function fmtFechaHoraLimaV(v) {
  if (!v) return '';
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d)) return String(v);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(d);
  const g = t => (parts.find(p => p.type === t) || {}).value || '';
  return `${g('day')}-${g('month')}-${g('year')} ${g('hour')}:${g('minute')}:${g('second')}`;
}
function fmtDMY(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : String(iso || '-');
}
export async function clienteEstadoCuentaCSV(params) {
  const data = await clienteEstadoCuenta(params);
  if (data.sinPermiso) throw new Error('No tienes permiso para ver deudas.');
  if (!data.cliente) throw new Error('Cliente no encontrado.');
  const cli = data.cliente;
  const dinero = (v) => round2(toNum(v)).toFixed(2).replace('.', ',');
  const tipoLbl = (t) => ({ PAGO_ENTREGA: 'Pago de pedido', COBRO_DEUDA: 'Abono de deuda', DEUDA_MANUAL: 'Deuda registrada', RUTA_CREADA: 'Ruta creada', RUTA_EDITADA: 'Ruta editada', RUTA_FINALIZADA: 'Ruta finalizada', RUTA_REABRIDA: 'Ruta reabierta', RUTA_ELIMINADA: 'Ruta eliminada', PEDIDO_AGREGADO: 'Pedido agregado', PEDIDO_ELIMINADO: 'Pedido eliminado', CARGA_AUTOVENTA: 'Carga de autoventa', AUTOVENTA: 'Venta de autoventa', USUARIO_GUARDADO: 'Usuario guardado', USUARIO_DESCONECTADO: 'Usuario desconectado', CLIENTE_GUARDADO: 'Cliente guardado', CLIENTE_ELIMINADO: 'Cliente eliminado', VENDEDOR_GUARDADO: 'Vendedor guardado', SISTEMA_REINICIADO: 'Sistema reiniciado', SESION: 'Sesión', ENTREGA_GUARDADA: 'Pedido guardado', ENTREGA_ESTADO: 'Estado del pedido', RUTA_ORDEN: 'Orden de ruta', RESPALDO_CREADO: 'Respaldo creado', RESPALDO_DESCARGADO: 'Respaldo descargado', RESPALDO_RESTAURADO: 'Respaldo restaurado', DESCARGA: 'Descarga', MOVIMIENTO_ELIMINADO: 'Registro eliminado', SEGURIDAD: 'Seguridad', USUARIO_ELIMINADO: 'Usuario eliminado', VENDEDOR_ELIMINADO: 'Vendedor eliminado', COBROS_TEMPORALES: 'Cobros temporales de ruta', ASISTENCIA_DIA: 'Registro diario de asistencia', EMPLEADO_ASISTENCIA: 'Empleado de asistencia', ASISTENCIA_ELIMINADA: 'Registros de asistencia eliminados', FERIADO_ASISTENCIA: 'Feriado' }[String(t || '').toUpperCase()] || String(t || ''));
  const resLbl = (r) => ({ PAGO_COMPLETO: 'Pago completo', PAGO_PARCIAL_GENERA_DEUDA: 'Pago parcial (genera deuda)', CANCELA_DEUDA: 'Deuda cancelada', ABONO_DEUDA: 'Abono a deuda', DEUDA_REGISTRADA: 'Deuda registrada', DEUDA_ELIMINADA: 'Deuda eliminada', VENTA_AUTOVENTA: 'Venta registrada', VENTA_ANULADA: 'Venta anulada', CARGA_GUARDADA: 'Carga guardada', RUTA_CREADA: 'Ruta creada', RUTA_EDITADA: 'Ruta editada', RUTA_FINALIZADA: 'Ruta finalizada', RUTA_REABRIDA: 'Ruta reabierta', RUTA_ELIMINADA: 'Ruta eliminada', PEDIDO_AGREGADO: 'Pedido agregado', PEDIDO_ELIMINADO: 'Pedido eliminado', USUARIO_CREADO: 'Usuario creado', USUARIO_ACTUALIZADO: 'Usuario actualizado', DESCONEXION_FORZADA: 'Desconexión forzada', CLIENTE_CREADO: 'Cliente creado', CLIENTE_ACTUALIZADO: 'Cliente actualizado', CLIENTE_ELIMINADO: 'Cliente eliminado', VENDEDOR_CREADO: 'Vendedor creado', VENDEDOR_ACTUALIZADO: 'Vendedor actualizado', SESION_INICIADA: 'Sesión iniciada', SESION_CERRADA: 'Sesión cerrada', ORDEN_GUARDADO: 'Orden guardado', RESPALDO_CREADO: 'Respaldo creado', RESPALDO_RESTAURADO: 'Respaldo restaurado', SISTEMA_COMPLETO: 'Sistema completo', EXCEL_MOVIMIENTOS: 'Excel de movimientos', EXCEL_ESTADO_CUENTA: 'Excel de estado de cuenta', MOVIMIENTO_ELIMINADO: 'Registro eliminado', SEGURIDAD: 'Seguridad', USUARIO_ELIMINADO: 'Usuario eliminado', VENDEDOR_ELIMINADO: 'Vendedor eliminado', COBROS_TEMPORALES: 'Cobros temporales de ruta', ASISTENCIA_GUARDADA: 'Asistencia guardada', EMPLEADO_CREADO: 'Empleado registrado', EMPLEADO_ACTUALIZADO: 'Empleado actualizado', EMPLEADO_ELIMINADO: 'Empleado eliminado', REGISTROS_ELIMINADOS: 'Registros eliminados', FERIADO_GUARDADO: 'Feriado guardado', FERIADO_ELIMINADO: 'Feriado eliminado' }[String(r || '').toUpperCase()] || String(r || ''));
  const L = [];
  const fila = (arr) => L.push(arr.map(csvEscV).join(';'));
  fila(['ESTADO DE CUENTA DEL CLIENTE', '', '', '', '', '', '', '', '', '']);
  fila(['Cliente', cli.nombre || '', '', '', '', '', '', '', '', '']);
  fila(['ID Cliente', cli.idCliente || '', '', '', '', '', '', '', '', '']);
  fila(['Dirección', cli.direccion || '', '', '', '', '', '', '', '', '']);
  fila(['Zona', cli.zona || '', '', '', '', '', '', '', '', '']);
  fila(['Teléfono', cli.telefono || '', '', '', '', '', '', '', '', '']);
  fila(['Vendedor', cli.vendedorNombre || '', '', '', '', '', '', '', '', '']);
  fila(['Saldo pendiente actual (S/)', dinero(data.saldoActual), '', '', '', '', '', '', '', '']);
  fila(['', '', '', '', '', '', '', '', '', '']);
  fila(['N°', 'Fecha y hora', 'Concepto', 'Deuda', 'Ruta', 'Detalle', 'Monto (S/)', 'Saldo (S/)', 'Usuario', 'Observación']);
  (data.eventos || []).forEach((e, i) => {
    const detalle = e.tipo === 'ABONO' ? `Ef ${dinero(e.efectivo)} · Ya ${dinero(e.yape)} · Tr ${dinero(e.transferencia)}${e.vendedor ? ` · Vend: ${e.vendedor}` : ''}` : ((e.vencimiento ? `Vence: ${fmtDMY(e.vencimiento)}` : '-') + (e.vendedor ? ` · Vend: ${e.vendedor}` : ''));
    fila([i + 1, fmtFechaHoraLimaV(e.fechaHora), e.tipo === 'DEUDA' ? 'Deuda generada' : 'Abono de deuda', e.idDeuda || '', e.idRuta || '', detalle, dinero(e.monto), dinero(e.saldoResultante), e.usuario || '', e.observacion || '']);
  });
  fila(['', '', 'TOTALES DEL PERIODO', '', '', '', '', '', '', '']);
  fila(['', '', 'Total generado', '', '', '', dinero(data.totales?.generado), '', '', '']);
  fila(['', '', 'Total abonado', '', '', '', dinero(data.totales?.abonado), '', '', '']);
  fila(['', '', 'Saldo pendiente actual', '', '', '', dinero(data.saldoActual), '', '', '']);
  fila(['', '', '', '', '', '', '', '', '', '']);
  fila(['MOVIMIENTOS DEL CLIENTE', '', '', '', '', '', '', '', '', '']);
  fila(['N°', 'Fecha y hora', 'Tipo', 'Resultado', 'Ruta', 'Entrega', 'Deuda', 'Monto aplicado (S/)', 'Usuario', 'Observación']);
  const movs = (data.movimientos || []).slice(0, 5000);
  movs.forEach((m, i) => {
    fila([i + 1, fmtFechaHoraLimaV(m.fechaHora), tipoLbl(m.tipo), resLbl(m.resultado), m.idRuta || '', m.idEntrega || '', m.idDeuda || '', dinero(m.montoAplicado), m.usuario || '', m.observacion || '']);
  });
  try {
    const poolD = await getPool();
    const txD = new sql.Transaction(poolD);
    await txD.begin();
    await registrarMovimientoTx(txD, { tipo: 'DESCARGA', idCliente: cli.idCliente || null, clienteNombre: cli.nombre || '', idRuta: '', idEntrega: '', idDeuda: '', montoAplicado: 0, efectivo: 0, yape: 0, transferencia: 0, resultado: 'EXCEL_ESTADO_CUENTA', vencimientoNuevo: '', usuario: data.usuario?.nombre || data.usuario?.id || '', observacion: `Excel de estado de cuenta descargado: ${cli.nombre || ''} (${cli.idCliente || ''})` });
    await txD.commit();
  } catch (e) {}
  return { csv: '﻿' + L.join('\r\n'), nombre: `estado-cuenta-${cli.idCliente || 'cliente'}-${todayISO()}.csv`, filas: (data.eventos || []).length };
}

export async function cobrarDeudas(payload) {
  const user = await requireAuth(payload);
  if (!user.puedeCobrarDeudas && !user.esAdminMaestro) {
    // El permiso temporal SOLO habilita a cobrar en esa ruta: debe ser la ruta asignada al usuario,
    // de hoy, no finalizada, con el cliente presente en ella y con cobros temporales activos.
    let tempOk = false;
    const idRutaCobro = String(payload.idRuta || '').trim();
    const idClienteCobro = String(payload.idCliente || '').trim();
    if (idRutaCobro && idClienteCobro) {
      try {
        const pool0 = await getPool();
        const rr0 = await pool0.request()
          .input('idRuta', sql.NVarChar(100), idRutaCobro)
          .input('idCliente', sql.NVarChar(50), idClienteCobro)
          .input('idUsuario', sql.NVarChar(50), String(user.id || ''))
          .input('conductor', sql.NVarChar(150), user.conductorHoja || user.nombre || '')
          .input('hoy', sql.Date, todayISO())
          .query(`SELECT TOP 1 1 AS ok FROM dbo.INDICE_RUTAS r INNER JOIN dbo.ENTREGAS e ON e.ID_RUTA=r.ID_RUTA
                  WHERE r.ID_RUTA=@idRuta AND e.ID_CLIENTE=@idCliente AND ISNULL(r.COBROS_TEMPORALES_ACTIVOS,0)=1
                    AND CAST(r.FECHA AS DATE)=@hoy AND UPPER(ISNULL(r.ESTADO,'')) NOT IN ('FINALIZADA','CERRADA','ANULADA')
                    AND ((r.ID_USUARIO IS NOT NULL AND LTRIM(RTRIM(r.ID_USUARIO)) <> '' AND r.ID_USUARIO=@idUsuario)
                      OR ((r.ID_USUARIO IS NULL OR LTRIM(RTRIM(r.ID_USUARIO))='') AND UPPER(LTRIM(RTRIM(r.CONDUCTOR)))=UPPER(LTRIM(RTRIM(@conductor)))))`);
        tempOk = !!rr0.recordset[0];
      } catch (e) {}
    }
    if (!tempOk) throw new Error('No tienes autorización para cobrar deudas. Solicita autorización al administrador.');
  }
  const idCliente = String(payload.idCliente || '').trim();
  const clienteNombre = String(payload.clienteNombre || '').trim();
  const cobros = Array.isArray(payload.cobroDeudas) ? payload.cobroDeudas : [];
  for (const c of cobros) {
    if (!String(c?.idDeuda || '').trim() || !(round2(toNum(c?.monto)) > 0)) throw new Error('Cada deuda a abonar debe indicar la deuda y un monto mayor que cero.');
  }
  const met = payload.cobroDeudasMetodos || {};
  const cobroEf = round2(toNum(met.efectivo)), cobroYa = round2(toNum(met.yape)), cobroTr = round2(toNum(met.transferencia));
  const totalMet = round2(cobroEf + cobroYa + cobroTr);
  const sinDeudaIn = payload.cobroSinDeuda || {};
  const montoSinDeuda = round2(toNum(sinDeudaIn.monto));
  if (montoSinDeuda < 0 || montoSinDeuda > 1000000) throw new Error('Monto de cobro sin deuda inválido.');
  const totalSel = round2(cobros.reduce((a,b)=>a+toNum(b.monto),0) + montoSinDeuda);
  // Cuotas de PRE VENTAS cobradas en el mismo abono (comparte el desglose de métodos)
  const pvPagos = (Array.isArray(payload.cobroPreventaPagos) ? payload.cobroPreventaPagos : [])
    .map(p => ({ idPreventa: String(p?.idPreventa || '').trim().slice(0, 50), idCuota: String(p?.idCuota || '').trim().slice(0, 50), monto: round2(toNum(p?.monto)) }))
    .filter(p => p.idPreventa && p.idCuota && p.monto > 0);
  const totalPv = round2(pvPagos.reduce((a, p) => a + p.monto, 0));
  const totalTodo = round2(totalSel + totalPv);
  if (!idCliente) throw new Error('Falta el identificador del cliente.');
  if (totalTodo <= 0) throw new Error('Selecciona al menos una deuda para abonar.');
  if (Math.abs(totalMet - totalTodo) > 0.011) throw new Error('El desglose del cobro no coincide con el total a abonar (incluye cuotas PRE VENTAS).');
  // Reparto FIFO de métodos: primero las deudas de pedidos, el resto a las cuotas PRE VENTAS
  let restoMet = totalSel;
  const tomaMet = (disp) => { const v = round2(Math.min(Math.max(0, round2(toNum(disp))), restoMet)); restoMet = round2(restoMet - v); return v; };
  const metDeudas = { efectivo: tomaMet(cobroEf), yape: tomaMet(cobroYa), transferencia: tomaMet(cobroTr) };
  const metPv = { efectivo: round2(cobroEf - metDeudas.efectivo), yape: round2(cobroYa - metDeudas.yape), transferencia: round2(cobroTr - metDeudas.transferencia) };

  const pool = await getPool();
  // Un ADMIN sin acceso a una preventa (sin modulo o con Ver desmarcado) no puede cobrar sus cuotas
  // ni siquiera por esta via: el acceso se verifica antes de abrir la transaccion.
  if (pvPagos.length && String(user.rol || '').toUpperCase() === 'ADMIN') {
    for (const idPv of [...new Set(pvPagos.map(p => p.idPreventa))]) {
      if (!(await adminPuedeVerPreventaCobro(pool, user, idPv))) throw new Error('No tienes acceso a una de las preventas indicadas. El admin maestro debe autorizarla en PRE VENTAS.');
    }
  }
  if (String(user.rol || '').toUpperCase() !== 'ADMIN' && !(await clienteEsDelRepartidor(pool, user, idCliente))) {
    throw new Error('Este cliente no está asignado a tus rutas.');
  }
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    let idDeudaSinDeuda = null;
    const cobrosEfectivos = [...cobros];
    if (montoSinDeuda > 0) {
      idDeudaSinDeuda = await crearDeudaTx(tx, { idCliente, clienteNombre, monto: montoSinDeuda, vencimiento: toDateStr(sinDeudaIn.vencimiento) || todayISO(), fechaOrigen: todayISO(), observacion: 'Cobro sin deuda registrada previamente' + (String(sinDeudaIn.observacion || '').trim() ? ': ' + String(sinDeudaIn.observacion).trim().slice(0, 400) : ''), creadoPor: user.nombre || user.id });
      cobrosEfectivos.push({ idDeuda: idDeudaSinDeuda, monto: montoSinDeuda });
    }
    const detalle = await aplicarAbonosDeudaTx(tx, idCliente, clienteNombre, cobrosEfectivos, metDeudas, {
      idRuta: String(payload.idRuta || ''), idEntrega: '', usuario: user.nombre || user.id
    });
    // Cuotas PRE VENTAS: pago por método en PAGOS_PREVENTA + movimiento COBRO_DEUDA (evidencia total)
    let poolPvMet = { ...metPv };
    for (const p of pvPagos) {
      const cr = await new sql.Request(tx).input('idCuota', sql.NVarChar(50), p.idCuota).input('idPv', sql.NVarChar(50), p.idPreventa).input('idCli', sql.NVarChar(50), idCliente)
        .query(`SELECT TOP 1 c.NUM_CUOTA, c.MONTO_PROGRAMADO, pv.CODIGO, pv.ESTADO, ISNULL((SELECT SUM(x.IMPORTE) FROM dbo.PAGOS_PREVENTA x WHERE x.ID_CUOTA=c.ID_CUOTA AND x.ESTADO='ACTIVO'),0) AS PAGADO
                FROM dbo.CRONOGRAMA_PREVENTA c WITH (UPDLOCK, ROWLOCK) INNER JOIN dbo.PREVENTAS pv ON pv.ID_PREVENTA=c.ID_PREVENTA
                WHERE c.ID_CUOTA=@idCuota AND c.ID_PREVENTA=@idPv AND c.ID_CLIENTE=@idCli`);
      const crow = cr.recordset[0];
      if (!crow) throw new Error('Una cuota PRE VENTAS indicada no existe o no pertenece a este cliente.');
      if (['FINALIZADA', 'CERRADA'].includes(String(crow.ESTADO || '').toUpperCase())) throw new Error(`La preventa ${crow.CODIGO || ''} está ${String(crow.ESTADO).toUpperCase()}: solo se puede consultar.`);
      const saldoCuota = round2(toNum(crow.MONTO_PROGRAMADO) - toNum(crow.PAGADO));
      if (p.monto > saldoCuota + 0.011) throw new Error(`El abono de la cuota PRE VENTAS #${crow.NUM_CUOTA} (S/ ${p.monto.toFixed(2)}) supera su saldo (S/ ${saldoCuota.toFixed(2)}).`);
      let restoCuota = p.monto;
      for (const [metodo, campo] of [['EFECTIVO', 'efectivo'], ['YAPE', 'yape'], ['TRANSFERENCIA', 'transferencia']]) {
        const disp = round2(poolPvMet[campo] || 0);
        if (!(disp > 0) || restoCuota <= 0.009) continue;
        const tramo = round2(Math.min(disp, restoCuota));
        await new sql.Request(tx).input('id', sql.NVarChar(50), 'PAG_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7).toUpperCase())
          .input('pv', sql.NVarChar(50), p.idPreventa).input('cuo', sql.NVarChar(50), p.idCuota).input('cli', sql.NVarChar(50), idCliente)
          .input('f', sql.Date, todayISO()).input('imp', sql.Decimal(18, 2), tramo).input('met', sql.NVarChar(20), metodo)
          .input('obs', sql.NVarChar(500), `Abono en cobranza${payload.idRuta ? ' · ruta ' + String(payload.idRuta) : ''}`).input('usr', sql.NVarChar(150), user.nombre || user.id)
          .query('INSERT INTO dbo.PAGOS_PREVENTA (ID_PAGO,ID_PREVENTA,ID_CUOTA,ID_CLIENTE,FECHA_PAGO,IMPORTE,METODO,OBSERVACION,REGISTRADO_POR) VALUES (@id,@pv,@cuo,@cli,@f,@imp,@met,@obs,@usr)');
        await registrarMovimientoTx(tx, { tipo: 'COBRO_DEUDA', idCliente, clienteNombre, idRuta: String(payload.idRuta || ''), idEntrega: '', idDeuda: `PV|${p.idPreventa}|${p.idCuota}`, montoAplicado: tramo, efectivo: campo === 'efectivo' ? tramo : 0, yape: campo === 'yape' ? tramo : 0, transferencia: campo === 'transferencia' ? tramo : 0, resultado: 'COBRO_CUOTA_PREVENTA', vencimientoNuevo: '', usuario: user.nombre || user.id, observacion: `Cobro cuota PRE VENTAS ${crow.CODIGO || p.idPreventa} #${crow.NUM_CUOTA} · ${metodo}` });
        poolPvMet[campo] = round2(disp - tramo);
        restoCuota = round2(restoCuota - tramo);
      }
      if (restoCuota > 0.011) throw new Error('El desglose del cobro no alcanza para cubrir la cuota PRE VENTAS.');
      try {
        await new sql.Request(tx).input('id', sql.NVarChar(50), 'AUD_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6).toUpperCase())
          .input('pv', sql.NVarChar(50), p.idPreventa).input('det', sql.NVarChar(sql.MAX), `Abono S/ ${p.monto.toFixed(2)} cuota #${crow.NUM_CUOTA} de ${idCliente} (cobranza${payload.idRuta ? ', ruta ' + String(payload.idRuta) : ''})`)
          .input('usr', sql.NVarChar(150), user.nombre || user.id)
          .query("INSERT INTO dbo.AUDITORIA_PREVENTA (ID_AUDITORIA,ID_PREVENTA,ACCION,DETALLE,USUARIO) VALUES (@id,@pv,'PAGO_REGISTRADO',@det,@usr)");
      } catch (e) {}
    }
    await actualizarSaldoClienteTx(tx, idCliente);
    await tx.commit();
    return { ok: true, idCliente, totalCobrado: totalTodo, detalle, idDeudaSinDeuda };
  } catch (e) {
    await tx.rollback();
    throw e;
  }
}

function splitAmount(amount, metodos, metTotal, isLast, assigned) {
  if (metTotal <= 0) return { efectivo:0,yape:0,transferencia:0 };
  if (isLast) return { efectivo: round2(toNum(metodos.efectivo)-assigned.efectivo), yape: round2(toNum(metodos.yape)-assigned.yape), transferencia: round2(toNum(metodos.transferencia)-assigned.transferencia) };
  const ratio = amount / metTotal;
  const e = round2(toNum(metodos.efectivo)*ratio);
  const y = round2(toNum(metodos.yape)*ratio);
  const t = round2(amount-e-y);
  assigned.efectivo=round2(assigned.efectivo+e); assigned.yape=round2(assigned.yape+y); assigned.transferencia=round2(assigned.transferencia+t);
  return { efectivo:e,yape:y,transferencia:t };
}

export async function aplicarAbonosDeudaTx(tx, idCliente, clienteNombre, cobros, metodos, ctx) {
  const map = new Map();
  for (const c of cobros) {
    if (!c?.idDeuda) continue;
    const montoC = round2(toNum(c.monto));
    if (!(montoC > 0)) throw new Error('Cada abono debe ser mayor que cero.');
    const idC = String(c.idDeuda).trim();
    // Si una misma deuda viene repetida, sus montos se SUMAN (antes el ultimo pisaba al primero
    // y el total cobrado no calzaba con metodos ni con el saldo aplicado).
    map.set(idC, round2((map.get(idC) || 0) + montoC));
  }
  const ids = [...map.keys()];
  if (!ids.length) return [];
  const req = new sql.Request(tx);
  ids.forEach((id,i)=>req.input(`d${i}`, sql.NVarChar(100), id));
  req.input('idCliente', sql.NVarChar(50), idCliente);
  const q = await req.query(`SELECT d.ID_DEUDA, d.ID_CLIENTE, d.SALDO_PENDIENTE, d.ESTADO FROM dbo.DEUDAS d WITH (UPDLOCK, ROWLOCK) WHERE d.ID_CLIENTE=@idCliente AND d.ID_DEUDA IN (${ids.map((_,i)=>`@d${i}`).join(',')})`);
  const byId = new Map(q.recordset.map(r => [String(r.ID_DEUDA).trim(), r]));
  const detalle = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) throw new Error('La deuda ' + id + ' no pertenece al cliente.');
    if (String(row.ESTADO || '').toUpperCase() === 'ANULADA') throw new Error('La deuda ' + id + ' está anulada y no puede recibir abonos.');
    const saldo = round2(toNum(row.SALDO_PENDIENTE));
    const solicitado = round2(map.get(id));
    if (solicitado > round2(saldo + 0.011)) throw new Error(`El abono S/ ${solicitado.toFixed(2)} supera el saldo pendiente S/ ${saldo.toFixed(2)} de la deuda ${id}.`);
    const abono = round2(Math.min(solicitado, saldo));
    if (abono <= 0) continue;
    const nuevoSaldo = round2(Math.max(0, saldo - abono));
    const nuevoEstado = nuevoSaldo <= 0.009 ? 'PAGADA' : 'PARCIAL';
    const u = new sql.Request(tx);
    u.input('id', sql.NVarChar(100), id).input('saldo', sql.Decimal(12,2), nuevoSaldo).input('est', sql.NVarChar(30), nuevoEstado);
    await u.query(`UPDATE dbo.DEUDAS SET SALDO_PENDIENTE=@saldo, ESTADO=@est, ACTUALIZADO_EN=SYSUTCDATETIME() WHERE ID_DEUDA=@id`);
    detalle.push({ idDeuda: id, monto: abono, saldoRestante: nuevoSaldo, estado: nuevoEstado });
  }

  if (toNum(metodos.efectivo) < 0 || toNum(metodos.yape) < 0 || toNum(metodos.transferencia) < 0) throw new Error('Los métodos de pago del cobro no pueden ser negativos.');
  const metTotal = round2(toNum(metodos.efectivo)+toNum(metodos.yape)+toNum(metodos.transferencia));
  const assigned = { efectivo:0,yape:0,transferencia:0 };
  for (let i=0;i<detalle.length;i++) {
    const d = detalle[i];
    const parts = splitAmount(d.monto, metodos, metTotal, i===detalle.length-1, assigned);
    await registrarMovimientoTx(tx, {
      tipo:'COBRO_DEUDA', idCliente, clienteNombre, idRuta: ctx.idRuta||'', idEntrega: ctx.idEntrega||'', idDeuda:d.idDeuda,
      montoAplicado:d.monto, efectivo:parts.efectivo, yape:parts.yape, transferencia:parts.transferencia,
      resultado: d.saldoRestante <= 0.009 ? 'CANCELA_DEUDA' : 'ABONO_DEUDA', vencimientoNuevo:'', usuario: ctx.usuario||'', observacion:'Abono de deuda anterior'
    });
  }
  return detalle;
}

export async function registrarMovimientoTx(tx, m) {
  const id = 'MOV_' + Date.now() + '_' + Math.random().toString(36).slice(2,8).toUpperCase();
  const r = new sql.Request(tx);
  r.input('id', sql.NVarChar(100), id)
   .input('tipo', sql.NVarChar(40), m.tipo || '')
   .input('idCliente', sql.NVarChar(50), m.idCliente || null)
   .input('clienteNombre', sql.NVarChar(200), m.clienteNombre || null)
   .input('idRuta', sql.NVarChar(100), m.idRuta || null)
   .input('idEntrega', sql.NVarChar(100), m.idEntrega || null)
   .input('idDeuda', sql.NVarChar(100), m.idDeuda || null)
   .input('monto', sql.Decimal(12,2), round2(toNum(m.montoAplicado)))
   .input('ef', sql.Decimal(12,2), round2(toNum(m.efectivo)))
   .input('ya', sql.Decimal(12,2), round2(toNum(m.yape)))
   .input('tr', sql.Decimal(12,2), round2(toNum(m.transferencia)))
   .input('res', sql.NVarChar(60), m.resultado || null)
   .input('venc', sql.Date, m.vencimientoNuevo ? new Date(m.vencimientoNuevo) : null)
   .input('usr', sql.NVarChar(150), m.usuario || null)
   .input('obs', sql.NVarChar(sql.MAX), m.observacion || null);
  // FECHA_HORA se guarda en UTC real (SYSUTCDATETIME): la BD del VPS esta en hora de Europa y SYSDATETIME() guardaria esa hora local
  await r.query(`INSERT INTO dbo.MOVIMIENTOS (ID_MOVIMIENTO,FECHA_HORA,TIPO,ID_CLIENTE,CLIENTE_NOMBRE,ID_RUTA,ID_ENTREGA,ID_DEUDA,MONTO_APLICADO,EFECTIVO,YAPE,TRANSFERENCIA,RESULTADO,VENCIMIENTO_NUEVO,USUARIO,OBSERVACION)
    VALUES (@id,SYSUTCDATETIME(),@tipo,@idCliente,@clienteNombre,@idRuta,@idEntrega,@idDeuda,@monto,@ef,@ya,@tr,@res,@venc,@usr,@obs)`);
  return id;
}

export async function actualizarSaldoClienteTx(tx, idCliente) {
  const r = new sql.Request(tx);
  r.input('idCliente', sql.NVarChar(50), idCliente);
  await r.query(`
    UPDATE dbo.CLIENTES SET SALDO_PENDIENTE = ISNULL(x.SALDO,0), ACTUALIZADO_EN=SYSDATETIME()
    FROM dbo.CLIENTES c
    OUTER APPLY (
      SELECT SUM(CASE WHEN UPPER(ESTADO)<>'ANULADA' AND SALDO_PENDIENTE>0.009 THEN SALDO_PENDIENTE ELSE 0 END) AS SALDO
      FROM dbo.DEUDAS WHERE ID_CLIENTE=c.ID_CLIENTE
    ) x
    WHERE c.ID_CLIENTE=@idCliente
  `);
}