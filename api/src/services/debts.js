import { getPool, sql } from '../db.js';
import { requireAuth } from './auth.js';
import { toNum, round2, toDateStr } from '../utils.js';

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

export async function getDebtsForClients(pool, ids) {
  const result = {};
  ids.forEach(id => { result[id] = { saldoTotal: 0, items: [] }; });
  if (!ids.length) return result;
  const req = pool.request();
  const params = ids.map((id, i) => { req.input(`id${i}`, sql.NVarChar(50), id); return `@id${i}`; });
  // Vendedor responsable del pedido de origen (ENTREGAS.VEND); si no hay, el vendedor asignado al cliente
  const hasVendEnt = (await pool.request().query("SELECT COL_LENGTH('dbo.ENTREGAS','VEND') AS c")).recordset[0]?.c != null;
  const hasVendCli = (await pool.request().query("SELECT COL_LENGTH('dbo.CLIENTES','ID_VENDEDOR') AS c")).recordset[0]?.c != null;
  const q = await req.query(`
    SELECT d.ID_DEUDA, d.ID_CLIENTE, d.CLIENTE_NOMBRE, d.FECHA_ORIGEN, d.ID_RUTA_ORIGEN, d.ID_ENTREGA_ORIGEN,
           d.MONTO_ORIGINAL, d.SALDO_PENDIENTE, d.FECHA_VENCIMIENTO, d.ESTADO, d.OBSERVACION,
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
      vendedorNombre: String(r.VENDEDOR_ENTREGA || '').trim() || String(r.VENDEDOR_CLIENTE || '').trim() || ''
    };
    result[idCliente].items.push(item);
    if (estado !== 'ANULADA' && saldo > 0) result[idCliente].saldoTotal = round2(result[idCliente].saldoTotal + saldo);
  }
  return result;
}

export async function getClientDebts(params) {
  const user = await requireAuth(params);
  const idCliente = String(params.idCliente || '').trim();
  if (user.puedeVerDeudas === false) return { ok: true, idCliente, saldoTotal: 0, deudas: [], sinPermiso: true };
  if (!idCliente) throw new Error('Falta el identificador del cliente.');
  const pool = await getPool();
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
  return { ok: true, puedeCobrarDeudas: !!user.puedeCobrarDeudas, deudores: list };
}

export async function cobrarDeudas(payload) {
  const user = await requireAuth(payload);
  if (!user.puedeCobrarDeudas) throw new Error('No tienes autorización para cobrar deudas. Solicita autorización al administrador.');
  const idCliente = String(payload.idCliente || '').trim();
  const clienteNombre = String(payload.clienteNombre || '').trim();
  const cobros = Array.isArray(payload.cobroDeudas) ? payload.cobroDeudas : [];
  const met = payload.cobroDeudasMetodos || {};
  const cobroEf = round2(toNum(met.efectivo)), cobroYa = round2(toNum(met.yape)), cobroTr = round2(toNum(met.transferencia));
  const totalMet = round2(cobroEf + cobroYa + cobroTr);
  const totalSel = round2(cobros.reduce((a,b)=>a+toNum(b.monto),0));
  if (!idCliente) throw new Error('Falta el identificador del cliente.');
  if (totalSel <= 0) throw new Error('Selecciona al menos una deuda para abonar.');
  if (Math.abs(totalMet - totalSel) > 0.011) throw new Error('El desglose del cobro no coincide con el total a abonar.');

  const pool = await getPool();
  if (String(user.rol || '').toUpperCase() !== 'ADMIN' && !(await clienteEsDelRepartidor(pool, user, idCliente))) {
    throw new Error('Este cliente no está asignado a tus rutas.');
  }
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const detalle = await aplicarAbonosDeudaTx(tx, idCliente, clienteNombre, cobros, { efectivo:cobroEf,yape:cobroYa,transferencia:cobroTr }, {
      idRuta: String(payload.idRuta || ''), idEntrega: '', usuario: user.nombre || user.id
    });
    await actualizarSaldoClienteTx(tx, idCliente);
    await tx.commit();
    return { ok: true, idCliente, totalCobrado: totalSel, detalle };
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
  for (const c of cobros) if (c?.idDeuda) map.set(String(c.idDeuda).trim(), round2(toNum(c.monto)));
  const ids = [...map.keys()];
  if (!ids.length) return [];
  const req = new sql.Request(tx);
  ids.forEach((id,i)=>req.input(`d${i}`, sql.NVarChar(100), id));
  req.input('idCliente', sql.NVarChar(50), idCliente);
  const q = await req.query(`SELECT ID_DEUDA, ID_CLIENTE, SALDO_PENDIENTE, ESTADO FROM dbo.DEUDAS WHERE ID_CLIENTE=@idCliente AND ID_DEUDA IN (${ids.map((_,i)=>`@d${i}`).join(',')})`);
  const byId = new Map(q.recordset.map(r => [String(r.ID_DEUDA).trim(), r]));
  const detalle = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) throw new Error('La deuda ' + id + ' no pertenece al cliente.');
    const saldo = round2(toNum(row.SALDO_PENDIENTE));
    const solicitado = round2(map.get(id));
    if (solicitado > round2(saldo + 0.011)) throw new Error(`El abono S/ ${solicitado.toFixed(2)} supera el saldo pendiente S/ ${saldo.toFixed(2)} de la deuda ${id}.`);
    const abono = round2(Math.min(solicitado, saldo));
    if (abono <= 0) continue;
    const nuevoSaldo = round2(Math.max(0, saldo - abono));
    const nuevoEstado = nuevoSaldo <= 0.009 ? 'PAGADA' : 'PARCIAL';
    const u = new sql.Request(tx);
    u.input('id', sql.NVarChar(100), id).input('saldo', sql.Decimal(12,2), nuevoSaldo).input('est', sql.NVarChar(30), nuevoEstado);
    await u.query(`UPDATE dbo.DEUDAS SET SALDO_PENDIENTE=@saldo, ESTADO=@est, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_DEUDA=@id`);
    detalle.push({ idDeuda: id, monto: abono, saldoRestante: nuevoSaldo, estado: nuevoEstado });
  }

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
  await r.query(`INSERT INTO dbo.MOVIMIENTOS (ID_MOVIMIENTO,TIPO,ID_CLIENTE,CLIENTE_NOMBRE,ID_RUTA,ID_ENTREGA,ID_DEUDA,MONTO_APLICADO,EFECTIVO,YAPE,TRANSFERENCIA,RESULTADO,VENCIMIENTO_NUEVO,USUARIO,OBSERVACION)
    VALUES (@id,@tipo,@idCliente,@clienteNombre,@idRuta,@idEntrega,@idDeuda,@monto,@ef,@ya,@tr,@res,@venc,@usr,@obs)`);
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