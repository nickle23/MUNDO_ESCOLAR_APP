import { getPool, sql } from '../db.js';
import { requireAuth } from './auth.js';
import { registrarMovimientoTx } from './debts.js';
import { toNum, round2, toDateStr, todayISO } from '../utils.js';

function fmtFechaISO(v) {
  if (!v) return '';
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d)) return String(v);
  return d.toISOString();
}

// ===== AUTOVENTA: carga de productos que el admin envia con el repartidor para vender en la ruta =====
// El repartidor registra ventas (descuentan stock y dejan movimiento auditado); al finalizar se rinde vendido vs devuelto.
function cleanStr(v, max = 200) { return String(v ?? '').trim().slice(0, max); }
function makeId(prefix) { return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8).toUpperCase()}`; }
function esAdmin(user) { return String(user.rol || '').toUpperCase() === 'ADMIN'; }
function rutaFinalizada(route) { return ['FINALIZADA', 'CERRADA'].includes(String(route.ESTADO || '').toUpperCase()); }

async function assertRutaAsignada(pool, route, user) {
  if (esAdmin(user)) return;
  const idU = String(route.ID_USUARIO || '').trim();
  const conductor = String(user.conductorHoja || user.nombre || '');
  const ok = idU ? idU === String(user.id)
    : String(route.CONDUCTOR || '').trim().toUpperCase() === conductor.trim().toUpperCase();
  if (!ok) throw new Error('Esta ruta no está asignada a ti.');
  // Solo la ruta del día es editable; las rutas de otras fechas (visibles con permiso) son solo lectura
  if (toDateStr(route.FECHA) !== todayISO()) throw new Error('Solo puedes modificar la ruta del día actual. Las rutas de otras fechas son solo de consulta.');
}

export async function getAutoventaRuta(pool, idRuta) {
  const vacio = { carga: [], ventas: [], totales: { totalVendido: 0, efectivo: 0, yape: 0, transferencia: 0, nVentas: 0 } };
  try {
    const has = (await pool.request().query("SELECT OBJECT_ID('dbo.CARGA_AUTOVENTA','U') AS o")).recordset[0]?.o != null;
    if (!has) return vacio;
    const cr = await pool.request().input('idRuta', sql.NVarChar(100), idRuta)
      .query('SELECT ID_CARGA, PRODUCTO, CANTIDAD, PRECIO_UNITARIO, CANTIDAD_VENDIDA FROM dbo.CARGA_AUTOVENTA WHERE ID_RUTA=@idRuta ORDER BY CREADO_EN ASC, ID_CARGA ASC');
    const cv = (await pool.request().query("SELECT COL_LENGTH('dbo.VENTAS_AUTOVENTA','DIRECCION') AS d, COL_LENGTH('dbo.VENTAS_AUTOVENTA','ZONA') AS z, COL_LENGTH('dbo.VENTAS_AUTOVENTA','TELEFONO') AS t")).recordset[0] || {};
    const vr = await pool.request().input('idRuta', sql.NVarChar(100), idRuta)
      .query(`SELECT ID_VENTA, ID_CARGA, PRODUCTO, ID_CLIENTE, CLIENTE_NOMBRE, ${cv.d != null ? 'DIRECCION' : 'NULL AS DIRECCION'}, ${cv.z != null ? 'ZONA' : 'NULL AS ZONA'}, ${cv.t != null ? 'TELEFONO' : 'NULL AS TELEFONO'}, CANTIDAD, PRECIO_UNITARIO, MONTO, EFECTIVO, YAPE, TRANSFERENCIA, ESTADO, USUARIO, ID_USUARIO, OBSERVACION, FECHA_HORA FROM dbo.VENTAS_AUTOVENTA WHERE ID_RUTA=@idRuta ORDER BY FECHA_HORA ASC, ID_VENTA ASC`);
    const carga = cr.recordset.map(r => ({
      idCarga: r.ID_CARGA,
      producto: r.PRODUCTO || '',
      cantidad: round2(toNum(r.CANTIDAD)),
      precioUnitario: round2(toNum(r.PRECIO_UNITARIO)),
      cantidadVendida: round2(toNum(r.CANTIDAD_VENDIDA)),
      quedan: round2(toNum(r.CANTIDAD) - toNum(r.CANTIDAD_VENDIDA))
    }));
    const ventas = vr.recordset.map(r => ({
      idVenta: r.ID_VENTA, idCarga: r.ID_CARGA, producto: r.PRODUCTO || '',
      idCliente: r.ID_CLIENTE || '', clienteNombre: r.CLIENTE_NOMBRE || '',
      direccion: r.DIRECCION || '', zona: r.ZONA || '', telefono: r.TELEFONO || '',
      cantidad: round2(toNum(r.CANTIDAD)), precioUnitario: round2(toNum(r.PRECIO_UNITARIO)), monto: round2(toNum(r.MONTO)),
      efectivo: round2(toNum(r.EFECTIVO)), yape: round2(toNum(r.YAPE)), transferencia: round2(toNum(r.TRANSFERENCIA)),
      estado: r.ESTADO || 'VENDIDA', usuario: r.USUARIO || '', idUsuario: r.ID_USUARIO || '',
      observacion: r.OBSERVACION || '', fechaHora: fmtFechaISO(r.FECHA_HORA)
    }));
    const activas = ventas.filter(v => v.estado !== 'ANULADA');
    const totales = {
      totalVendido: round2(activas.reduce((a, v) => a + v.monto, 0)),
      efectivo: round2(activas.reduce((a, v) => a + v.efectivo, 0)),
      yape: round2(activas.reduce((a, v) => a + v.yape, 0)),
      transferencia: round2(activas.reduce((a, v) => a + v.transferencia, 0)),
      nVentas: activas.length
    };
    return { carga, ventas, totales };
  } catch (e) {
    return vacio;
  }
}

// Admin: define/edita la carga de una ruta (guardar la lista completa; los items con ventas no se pueden quitar ni bajar de lo vendido)
export async function adminSaveCargaAutoventa(params) {
  const user = await requireAuth(params);
  if (!esAdmin(user)) throw new Error('No autorizado: se requiere rol ADMIN.');
  const idRuta = cleanStr(params.idRuta, 100);
  if (!idRuta) throw new Error('Falta el identificador de la ruta.');
  const items = Array.isArray(params.items) ? params.items : [];
  if (items.length > 50) throw new Error('Máximo 50 productos de autoventa por ruta.');
  const pool = await getPool();
  const rr = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).query('SELECT TOP 1 ID_RUTA, ESTADO FROM dbo.INDICE_RUTAS WHERE ID_RUTA=@idRuta');
  const route = rr.recordset[0];
  if (!route) throw new Error('Ruta no encontrada.');
  if (rutaFinalizada(route)) throw new Error('La ruta está finalizada: ya no se puede modificar la carga de autoventa.');
  const actuales = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).query('SELECT ID_CARGA, PRODUCTO, CANTIDAD_VENDIDA FROM dbo.CARGA_AUTOVENTA WHERE ID_RUTA=@idRuta');
  const porId = new Map(actuales.recordset.map(r => [String(r.ID_CARGA), r]));

  const preparados = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i] || {};
    const producto = cleanStr(it.producto, 200);
    const cantidad = round2(toNum(it.cantidad));
    const precio = round2(toNum(it.precioUnitario ?? it.precio));
    if (!producto && !(cantidad > 0) && !(precio > 0)) continue;
    if (!producto) throw new Error(`Producto #${i + 1}: falta el nombre del producto.`);
    if (!(cantidad > 0)) throw new Error(`Producto "${producto}": la cantidad debe ser mayor que cero.`);
    if (precio < 0) throw new Error(`Producto "${producto}": el precio no puede ser negativo.`);
    const idCarga = cleanStr(it.idCarga, 100);
    const existe = idCarga ? porId.get(idCarga) : null;
    if (idCarga && !existe) throw new Error(`Producto "${producto}": la carga indicada no pertenece a esta ruta.`);
    const vendida = existe ? round2(toNum(existe.CANTIDAD_VENDIDA)) : 0;
    if (cantidad < vendida - 0.001) throw new Error(`Producto "${producto}": ya se vendieron ${vendida} y no puedes llevar menos que eso.`);
    preparados.push({ idCarga: existe ? idCarga : null, producto, cantidad, precio });
  }
  const idsGuardados = new Set(preparados.filter(p => p.idCarga).map(p => p.idCarga));
  for (const r of actuales.recordset) {
    if (!idsGuardados.has(String(r.ID_CARGA))) {
      const cntV = await pool.request().input('idCarga', sql.NVarChar(100), String(r.ID_CARGA)).query('SELECT COUNT(*) AS n FROM dbo.VENTAS_AUTOVENTA WHERE ID_CARGA=@idCarga');
      if (Number(cntV.recordset[0]?.n || 0) > 0) {
        throw new Error(`El producto "${r.PRODUCTO}" ya tiene ventas registradas: no se puede quitar de la carga (el historial de ventas, incluidas las anuladas, se conserva).`);
      }
    }
  }

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    for (const r of actuales.recordset) {
      if (!idsGuardados.has(String(r.ID_CARGA))) {
        const rq = new sql.Request(tx);
        rq.input('idCarga', sql.NVarChar(100), String(r.ID_CARGA));
        await rq.query('DELETE FROM dbo.CARGA_AUTOVENTA WHERE ID_CARGA=@idCarga');
      }
    }
    for (const p of preparados) {
      const rq = new sql.Request(tx);
      rq.input('producto', sql.NVarChar(200), p.producto)
        .input('cantidad', sql.Decimal(12, 2), p.cantidad)
        .input('precio', sql.Decimal(12, 2), p.precio);
      if (p.idCarga) {
        rq.input('idCarga', sql.NVarChar(100), p.idCarga);
        await rq.query('UPDATE dbo.CARGA_AUTOVENTA SET PRODUCTO=@producto, CANTIDAD=@cantidad, PRECIO_UNITARIO=@precio, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_CARGA=@idCarga');
      } else {
        rq.input('idCarga', sql.NVarChar(100), makeId('CAV')).input('idRuta', sql.NVarChar(100), idRuta);
        await rq.query('INSERT INTO dbo.CARGA_AUTOVENTA (ID_CARGA,ID_RUTA,PRODUCTO,CANTIDAD,PRECIO_UNITARIO,CANTIDAD_VENDIDA) VALUES (@idCarga,@idRuta,@producto,@cantidad,@precio,0)');
      }
    }
    await registrarMovimientoTx(tx, { tipo: 'CARGA_AUTOVENTA', idCliente: null, clienteNombre: '', idRuta, idEntrega: '', idDeuda: '', montoAplicado: 0, efectivo: 0, yape: 0, transferencia: 0, resultado: 'CARGA_GUARDADA', vencimientoNuevo: '', usuario: user.nombre || user.id, observacion: 'Carga de autoventa guardada: ' + preparados.map(p => `${p.producto} x${p.cantidad}@S/${p.precio.toFixed(2)}`).join(' · ') });
    await tx.commit();
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
  return { ok: true, idRuta, autoventa: await getAutoventaRuta(pool, idRuta) };
}

// Repartidor (o admin): registra una venta de autoventa contra la carga de la ruta; descuenta stock y deja movimiento
export async function registrarVentaAutoventa(params) {
  const user = await requireAuth(params);
  const idRuta = cleanStr(params.idRuta, 100);
  const idCarga = cleanStr(params.idCarga, 100);
  if (!idRuta || !idCarga) throw new Error('Faltan la ruta o el producto.');
  const cantidad = round2(toNum(params.cantidad));
  if (!(cantidad > 0)) throw new Error('Ingresa una cantidad mayor que cero.');
  const pago = params.pagoHoy || params.pago || {};
  const efectivo = round2(toNum(pago.efectivo)), yape = round2(toNum(pago.yape)), transferencia = round2(toNum(pago.transferencia));
  if (efectivo < 0 || yape < 0 || transferencia < 0) throw new Error('Los montos de pago no pueden ser negativos.');
  const idCliente = cleanStr(params.idCliente, 50);
  let clienteNombre = cleanStr(params.clienteNombre || params.cliente, 200);
  const direccion = cleanStr(params.direccion, 300);
  const zona = cleanStr(params.zona, 150);
  const telefono = cleanStr(params.telefono, 50);
  const observacion = cleanStr(params.observacion, 500);
  if (!clienteNombre && !idCliente) throw new Error('El nombre del cliente es obligatorio para registrar la venta de autoventa.');
  const pool = await getPool();
  const rr = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).query('SELECT TOP 1 * FROM dbo.INDICE_RUTAS WHERE ID_RUTA=@idRuta');
  const route = rr.recordset[0];
  if (!route) throw new Error('Ruta no encontrada.');
  await assertRutaAsignada(pool, route, user);
  if (rutaFinalizada(route) || String(route.ESTADO || '').toUpperCase() === 'ANULADA') throw new Error('La ruta está cerrada: ya no se pueden registrar ventas de autoventa.');
  if (idCliente) {
    const cr = await pool.request().input('id', sql.NVarChar(50), idCliente).query('SELECT TOP 1 NOMBRE FROM dbo.CLIENTES WHERE ID_CLIENTE=@id');
    if (!cr.recordset[0]) throw new Error('El cliente indicado no existe.');
    if (!clienteNombre) clienteNombre = cr.recordset[0].NOMBRE || '';
  }
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const cr2 = await new sql.Request(tx).input('idCarga', sql.NVarChar(100), idCarga).input('idRuta', sql.NVarChar(100), idRuta)
      .query('SELECT ID_CARGA, PRODUCTO, CANTIDAD, PRECIO_UNITARIO, CANTIDAD_VENDIDA FROM dbo.CARGA_AUTOVENTA WHERE ID_CARGA=@idCarga AND ID_RUTA=@idRuta');
    const carga = cr2.recordset[0];
    if (!carga) throw new Error('El producto no pertenece a la carga de esta ruta.');
    const quedan = round2(toNum(carga.CANTIDAD) - toNum(carga.CANTIDAD_VENDIDA));
    if (cantidad > quedan + 0.001) throw new Error(`Solo quedan ${quedan} unidades de "${carga.PRODUCTO}".`);
    const precio = round2(toNum(carga.PRECIO_UNITARIO));
    const monto = round2(cantidad * precio);
    const totalPago = round2(efectivo + yape + transferencia);
    if (Math.abs(totalPago - monto) > 0.011) throw new Error(`El pago (${'S/ ' + totalPago.toFixed(2)}) debe cubrir el total de la venta (${'S/ ' + monto.toFixed(2)}). Si el cliente paga con un billete mayor, registra solo el monto aplicado.`);
    const idVenta = makeId('VAV');
    const rq = new sql.Request(tx);
    rq.input('idVenta', sql.NVarChar(100), idVenta)
      .input('idCarga', sql.NVarChar(100), idCarga)
      .input('idRuta', sql.NVarChar(100), idRuta)
      .input('idCliente', sql.NVarChar(50), idCliente || null)
      .input('clienteNombre', sql.NVarChar(200), clienteNombre || null)
      .input('producto', sql.NVarChar(200), carga.PRODUCTO)
      .input('cantidad', sql.Decimal(12, 2), cantidad)
      .input('precio', sql.Decimal(12, 2), precio)
      .input('monto', sql.Decimal(12, 2), monto)
      .input('ef', sql.Decimal(12, 2), efectivo)
      .input('ya', sql.Decimal(12, 2), yape)
      .input('tr', sql.Decimal(12, 2), transferencia)
      .input('usuario', sql.NVarChar(150), user.nombre || user.id)
      .input('idUsuario', sql.NVarChar(50), user.id)
      .input('obs', sql.NVarChar(500), observacion || null);
    const cvI = (await new sql.Request(tx).query("SELECT COL_LENGTH('dbo.VENTAS_AUTOVENTA','DIRECCION') AS d, COL_LENGTH('dbo.VENTAS_AUTOVENTA','ZONA') AS z, COL_LENGTH('dbo.VENTAS_AUTOVENTA','TELEFONO') AS t")).recordset[0] || {};
    if (cvI.d != null) rq.input('dir', sql.NVarChar(300), direccion || null);
    if (cvI.z != null) rq.input('zon', sql.NVarChar(150), zona || null);
    if (cvI.t != null) rq.input('tel', sql.NVarChar(50), telefono || null);
    const extraCols = (cvI.d != null ? ',DIRECCION' : '') + (cvI.z != null ? ',ZONA' : '') + (cvI.t != null ? ',TELEFONO' : '');
    const extraVals = (cvI.d != null ? ',@dir' : '') + (cvI.z != null ? ',@zon' : '') + (cvI.t != null ? ',@tel' : '');
    await rq.query(`INSERT INTO dbo.VENTAS_AUTOVENTA (ID_VENTA,ID_CARGA,ID_RUTA,ID_CLIENTE,CLIENTE_NOMBRE,PRODUCTO,CANTIDAD,PRECIO_UNITARIO,MONTO,EFECTIVO,YAPE,TRANSFERENCIA,ESTADO,USUARIO,ID_USUARIO,OBSERVACION,FECHA_HORA${extraCols})
      VALUES (@idVenta,@idCarga,@idRuta,@idCliente,@clienteNombre,@producto,@cantidad,@precio,@monto,@ef,@ya,@tr,'VENDIDA',@usuario,@idUsuario,@obs,SYSUTCDATETIME()${extraVals})`);
    const uq = new sql.Request(tx);
    uq.input('idCarga', sql.NVarChar(100), idCarga).input('cant', sql.Decimal(12, 2), cantidad);
    await uq.query('UPDATE dbo.CARGA_AUTOVENTA SET CANTIDAD_VENDIDA=CANTIDAD_VENDIDA+@cant, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_CARGA=@idCarga');
    await registrarMovimientoTx(tx, {
      tipo: 'AUTOVENTA', idCliente: idCliente || null, clienteNombre: clienteNombre || '', idRuta, idEntrega: '', idDeuda: '',
      montoAplicado: monto, efectivo, yape, transferencia,
      resultado: 'VENTA_AUTOVENTA', vencimientoNuevo: '', usuario: user.nombre || user.id,
      observacion: `Autoventa: ${carga.PRODUCTO} x${cantidad}${observacion ? ' · ' + observacion : ''}`
    });
    await tx.commit();
    return { ok: true, idVenta, monto, autoventa: await getAutoventaRuta(pool, idRuta) };
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
}

// Anula una venta de autoventa (devuelve el stock; queda en el historial como ANULADA y con su movimiento inverso)
export async function anularVentaAutoventa(params) {
  const user = await requireAuth(params);
  const idVenta = cleanStr(params.idVenta, 100);
  if (!idVenta) throw new Error('Falta la venta.');
  const pool = await getPool();
  const vr = await pool.request().input('idVenta', sql.NVarChar(100), idVenta)
    .query(`SELECT v.*, r.ESTADO AS RUTA_ESTADO, r.ID_USUARIO AS RUTA_ID_USUARIO, r.CONDUCTOR AS RUTA_CONDUCTOR, r.FECHA AS RUTA_FECHA
            FROM dbo.VENTAS_AUTOVENTA v INNER JOIN dbo.INDICE_RUTAS r ON r.ID_RUTA = v.ID_RUTA WHERE v.ID_VENTA=@idVenta`);
  const venta = vr.recordset[0];
  if (!venta) throw new Error('Venta no encontrada.');
  if (String(venta.ESTADO || '').toUpperCase() === 'ANULADA') throw new Error('Esta venta ya está anulada.');
  const esAdmin = esAdminUser(user);
  const esDueno = String(venta.ID_USUARIO || '') === String(user.id || '');
  if (!esAdmin && !esDueno) throw new Error('Solo el administrador o quien registró la venta puede anularla.');
  if (!esAdmin && toDateStr(venta.RUTA_FECHA) !== todayISO()) throw new Error('Solo puedes anular ventas en la ruta del día actual. Las rutas de otras fechas son solo de consulta.');
  if (!esAdmin && ['FINALIZADA', 'CERRADA'].includes(String(venta.RUTA_ESTADO || '').toUpperCase())) throw new Error('La ruta está finalizada: pide al administrador que anule la venta si corresponde.');
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const uq = new sql.Request(tx);
    uq.input('idVenta', sql.NVarChar(100), idVenta);
    await uq.query("UPDATE dbo.VENTAS_AUTOVENTA SET ESTADO='ANULADA' WHERE ID_VENTA=@idVenta");
    const cq = new sql.Request(tx);
    cq.input('idCarga', sql.NVarChar(100), String(venta.ID_CARGA)).input('cant', sql.Decimal(12, 2), round2(toNum(venta.CANTIDAD)));
    await cq.query('UPDATE dbo.CARGA_AUTOVENTA SET CANTIDAD_VENDIDA=CANTIDAD_VENDIDA-@cant, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_CARGA=@idCarga');
    await registrarMovimientoTx(tx, {
      tipo: 'AUTOVENTA', idCliente: String(venta.ID_CLIENTE || '') || null, clienteNombre: String(venta.CLIENTE_NOMBRE || ''), idRuta: String(venta.ID_RUTA), idEntrega: '', idDeuda: '',
      montoAplicado: -round2(toNum(venta.MONTO)), efectivo: -round2(toNum(venta.EFECTIVO)), yape: -round2(toNum(venta.YAPE)), transferencia: -round2(toNum(venta.TRANSFERENCIA)),
      resultado: 'VENTA_ANULADA', vencimientoNuevo: '', usuario: user.nombre || user.id,
      observacion: `Anulación autoventa: ${venta.PRODUCTO} x${venta.CANTIDAD}`
    });
    await tx.commit();
    return { ok: true, idVenta, autoventa: await getAutoventaRuta(pool, String(venta.ID_RUTA)) };
  } catch (e) {
    try { await tx.rollback(); } catch (_) {}
    throw e;
  }
}

function esAdminUser(user) { return String(user.rol || '').toUpperCase() === 'ADMIN'; }

// Buscador de clientes registrados para la venta de autoventa: el admin ve todos; el repartidor, solo los de sus rutas
export async function buscarClientes(params) {
  const user = await requireAuth(params);
  const q = cleanStr(params.q, 100);
  if (q.length < 2) return { ok: true, clientes: [] };
  const pool = await getPool();
  const hasZona = ((await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ZONA') AS c")).recordset[0]?.c != null);
  const req = pool.request();
  req.input('q', sql.NVarChar(120), `%${q}%`);
  let scope = '1=1';
  if (!esAdmin(user)) {
    req.input('uid', sql.NVarChar(50), String(user.id || '')).input('cond', sql.NVarChar(150), String(user.conductorHoja || user.nombre || ''));
    scope = `EXISTS (SELECT 1 FROM dbo.ENTREGAS e INNER JOIN dbo.INDICE_RUTAS r ON r.ID_RUTA = e.ID_RUTA WHERE e.ID_CLIENTE = c.ID_CLIENTE AND (r.ID_USUARIO = @uid OR (ISNULL(r.ID_USUARIO,'') = '' AND UPPER(LTRIM(RTRIM(r.CONDUCTOR))) = UPPER(LTRIM(RTRIM(@cond))))))`;
  }
  const r = await req.query(`SELECT TOP 8 c.ID_CLIENTE, c.NOMBRE, c.DIRECCION, ${hasZona ? 'c.ZONA' : 'NULL AS ZONA'}, c.TELEFONO FROM dbo.CLIENTES c WHERE ISNULL(c.ACTIVO,1) = 1 AND ${scope} AND (c.NOMBRE LIKE @q OR c.ID_CLIENTE LIKE @q OR c.DIRECCION LIKE @q${hasZona ? ' OR c.ZONA LIKE @q' : ''} OR c.TELEFONO LIKE @q) ORDER BY c.NOMBRE`);
  return { ok: true, clientes: r.recordset.map(c => ({ idCliente: c.ID_CLIENTE, nombre: c.NOMBRE || '', direccion: c.DIRECCION || '', zona: c.ZONA || '', telefono: c.TELEFONO || '' })) };
}
