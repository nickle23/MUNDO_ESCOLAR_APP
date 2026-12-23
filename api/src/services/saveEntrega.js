import { getPool, sql } from '../db.js';
import { requireAuth } from './auth.js';
import { toNum, round2, norm, toDateStr, todayISO, parseAgregados, calcAgregadosTotals } from '../utils.js';
import { aplicarAbonosDeudaTx, registrarMovimientoTx, actualizarSaldoClienteTx } from './debts.js';
import { registrarPagoPreventaTx, auditarPreventa, usuarioPuedeVerPreventa } from './preventas.js';

// Medios con los que se puede entregar el vuelto (todos los metodos de pago del sistema + oficina).
// REPARTIDOR_EFECTIVO es el valor legado y se conserva para leer datos antiguos.
export const VUELTO_VIAS = ['EFECTIVO', 'YAPE', 'TRANSFERENCIA', 'OFICINA_YAPE', 'OFICINA_EFECTIVO', 'OFICINA_TRANSFERENCIA', 'REPARTIDOR_EFECTIVO'];
export const VUELTO_VIA_LABEL = { EFECTIVO: 'en efectivo por el repartidor', REPARTIDOR_EFECTIVO: 'en efectivo por el repartidor', YAPE: 'por Yape del repartidor', TRANSFERENCIA: 'por transferencia del repartidor', OFICINA_YAPE: 'vía Yape de oficina', OFICINA_EFECTIVO: 'en efectivo de oficina', OFICINA_TRANSFERENCIA: 'por transferencia de oficina' };

function ensureAssigned(route, user, { adminEdit=false } = {}) {
  const estado = norm(route.ESTADO);
  if (estado === 'ANULADA') throw new Error('Esta ruta está anulada y no permite modificaciones.');
  if (adminEdit && String(user.rol||'').toUpperCase()==='ADMIN') return;
  if (estado === 'FINALIZADA' || estado === 'CERRADA') throw new Error('Esta ruta ya fue finalizada. No se pueden modificar cobros de entregas.');
  const fRutaG = toDateStr(route.FECHA);
  if (fRutaG && fRutaG > todayISO()) throw new Error('Esta es una ruta de una fecha futura: aún no se puede editar.');
  // Ruta ABIERTA de un dia anterior (no finalizada): sigue siendo trabajo pendiente de su repartidor
  // asignado y se puede seguir editando hasta finalizarla. Las FINALIZADA/CERRADA ya se rechazaron arriba.
  const userId = String(user.id||'').trim();
  const routeUserId = String(route.ID_USUARIO||'').trim();
  const matchUser = userId && routeUserId && userId===routeUserId;
  const matchCond = !routeUserId && norm(user.conductorHoja||user.nombre) && norm(route.CONDUCTOR)===norm(user.conductorHoja||user.nombre);
  if (!(matchUser||matchCond)) throw new Error('No autorizado: esta ruta no está asignada a tu usuario.');
}

async function crearOActualizarDeudaEntregaTx(tx, existingId, info) {
  const nowMonto = round2(info.monto);
  if (existingId) {
    const old = await new sql.Request(tx).input('id', sql.NVarChar(100), existingId)
      .query('SELECT MONTO_ORIGINAL, SALDO_PENDIENTE FROM dbo.DEUDAS WHERE ID_DEUDA=@id');
    const orow = old.recordset[0];
    if (orow) {
      const pagado = round2(Math.max(0, toNum(orow.MONTO_ORIGINAL) - toNum(orow.SALDO_PENDIENTE)));
      const nuevoSaldo = round2(Math.max(0, nowMonto - pagado));
      const nuevoEstado = nowMonto <= 0.009
        ? (pagado > 0.009 ? 'PAGADA' : 'ANULADA')
        : (nuevoSaldo <= 0.009 ? 'PAGADA' : (pagado > 0.009 ? 'PARCIAL' : 'PENDIENTE'));
      const r = new sql.Request(tx);
      r.input('id', sql.NVarChar(100), existingId)
       .input('monto', sql.Decimal(12,2), nowMonto)
       .input('saldo', sql.Decimal(12,2), nuevoSaldo)
       .input('venc', sql.Date, info.vencimiento ? new Date(info.vencimiento) : null)
       .input('obs', sql.NVarChar(sql.MAX), info.observacion || null)
       .input('est', sql.NVarChar(30), nuevoEstado);
      const u = await r.query(`UPDATE dbo.DEUDAS SET MONTO_ORIGINAL=@monto, SALDO_PENDIENTE=@saldo, FECHA_VENCIMIENTO=COALESCE(@venc, FECHA_VENCIMIENTO), OBSERVACION=COALESCE(@obs, OBSERVACION), ESTADO=@est, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_DEUDA=@id`);
      if (u.rowsAffected[0] > 0) return existingId;
    }
  }
  const id = existingId || ('DEU_' + Date.now() + '_' + Math.random().toString(36).slice(2,7).toUpperCase());
  const r = new sql.Request(tx);
  r.input('id', sql.NVarChar(100), id)
   .input('idCliente', sql.NVarChar(50), info.idCliente)
   .input('clienteNombre', sql.NVarChar(200), info.clienteNombre || '')
   .input('fechaOrigen', sql.Date, info.fechaOrigen ? new Date(info.fechaOrigen) : new Date())
   .input('idRuta', sql.NVarChar(100), info.idRutaOrigen || null)
   .input('idEntrega', sql.NVarChar(100), info.idEntregaOrigen || null)
   .input('monto', sql.Decimal(12,2), nowMonto)
   .input('saldo', sql.Decimal(12,2), nowMonto)
   .input('venc', sql.Date, info.vencimiento ? new Date(info.vencimiento) : null)
   .input('est', sql.NVarChar(30), nowMonto > 0 ? 'PENDIENTE' : 'ANULADA')
   .input('obs', sql.NVarChar(sql.MAX), info.observacion || null)
   .input('creadoPor', sql.NVarChar(150), info.creadoPor || null);
  await r.query(`INSERT INTO dbo.DEUDAS (ID_DEUDA,ID_CLIENTE,CLIENTE_NOMBRE,FECHA_ORIGEN,ID_RUTA_ORIGEN,ID_ENTREGA_ORIGEN,MONTO_ORIGINAL,SALDO_PENDIENTE,FECHA_VENCIMIENTO,ESTADO,OBSERVACION,CREADO_POR)
    VALUES (@id,@idCliente,@clienteNombre,@fechaOrigen,@idRuta,@idEntrega,@monto,@saldo,@venc,@est,@obs,@creadoPor)`);
  return id;
}

async function liquidarDeudaGeneradaTx(tx, idDeuda, { pagada = false, obs = '' } = {}) {
  if (!idDeuda) return;
  const u = new sql.Request(tx);
  u.input('id', sql.NVarChar(100), idDeuda)
    .input('est', sql.NVarChar(30), pagada ? 'PAGADA' : 'ANULADA')
    .input('obs', sql.NVarChar(200), ' | ' + (obs || (pagada ? 'Pagada con el pedido' : 'Anulada por corrección en entrega')));
  await u.query(`UPDATE dbo.DEUDAS SET SALDO_PENDIENTE=0, ESTADO=@est, OBSERVACION=ISNULL(OBSERVACION,'') + @obs, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_DEUDA=@id`);
}

export async function saveEntrega(payload) {
  const user = await requireAuth(payload);
  const idRuta = String(payload.ruta?.idRuta || payload.idRuta || '').trim();
  if (!idRuta) throw new Error('Falta el identificador de la ruta.');
  const pool = await getPool();
  const rr = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).query(`SELECT TOP 1 * FROM dbo.INDICE_RUTAS WHERE ID_RUTA=@idRuta`);
  const route = rr.recordset[0];
  if (!route) throw new Error('Ruta no encontrada.');
  ensureAssigned(route, user, { adminEdit: !!payload.adminEdit || String(user.rol||"").toUpperCase()==="ADMIN" });

  const entIn = payload.entrega || {};
  const idEntrega = String(entIn.idEntrega || '').trim();
  if (!idEntrega) throw new Error('Falta el identificador del pedido.');
  const er = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).input('idEntrega', sql.NVarChar(100), idEntrega)
    .query(`SELECT TOP 1 * FROM dbo.ENTREGAS WHERE ID_RUTA=@idRuta AND ID_ENTREGA=@idEntrega`);
  const ent = er.recordset[0];
  if (!ent) throw new Error('No se encontró el pedido en la ruta.');

  const esAdminUser = String(user.rol || '').toUpperCase() === 'ADMIN';
  const idCliente = esAdminUser ? String(entIn.idCliente || ent.ID_CLIENTE || '').trim() : String(ent.ID_CLIENTE || '').trim();
  const clienteNombre = esAdminUser ? String(entIn.cliente || ent.CLIENTE || '').trim() : String(ent.CLIENTE || '').trim();
  const vend = String(entIn.vend ?? ent.VEND ?? '').trim().slice(0,100);
  const agIn = entIn.agregados ?? entIn.AGREGADOS_JSON ?? payload.agregados;
  const agParsed = parseAgregados(agIn ?? ent.AGREGADOS_JSON);
  const baseB = round2(toNum(entIn.baseBultos ?? agParsed.base?.bultos ?? ent.TOT_B));
  const baseM = round2(toNum(entIn.baseMonto ?? agParsed.base?.monto ?? ent.TOT_MONT ?? ent.MONTO_COBRAR));
  const agTotals = calcAgregadosTotals(baseB, baseM, agParsed.items);
  const montoSinAjuste = round2(toNum(entIn.montoCobrar ?? agTotals.totalMonto ?? ent.MONTO_COBRAR ?? ent.TOT_MONT));
  let totBFinal = round2(toNum(entIn.totB ?? agTotals.totalBultos ?? ent.TOT_B));
  let agregadosJson = (agTotals.items.length || agIn !== undefined) ? JSON.stringify({ base: { bultos: agTotals.baseBultos, monto: agTotals.baseMonto }, items: agTotals.items }) : (ent.AGREGADOS_JSON || null);

  const estadoEntrada = norm(payload.estadoEntrega);
  const esNoEntrega = estadoEntrada === 'REPROGRAMADO' || estadoEntrada === 'RECHAZADO';
  const obsIn = String(payload.observacion || '').trim();
  const fechaReprog = estadoEntrada === 'REPROGRAMADO' ? toDateStr(payload.fechaReprogramacion || payload.reprogramarFecha || '') : '';
  if (estadoEntrada === 'REPROGRAMADO') {
    if (!obsIn) throw new Error('Indica el motivo de la reprogramación.');
    if (!fechaReprog) throw new Error('Selecciona la fecha a la que se reprogramará el pedido.');
    if (fechaReprog < todayISO()) throw new Error('La fecha de reprogramación no puede ser anterior a hoy.');
  }
  if (estadoEntrada === 'RECHAZADO' && !obsIn) throw new Error('Indica el motivo por el que el cliente rechazó el pedido.');
  if (ent.ES_SOLO_COBRO && (estadoEntrada === 'REPROGRAMADO' || estadoEntrada === 'RECHAZADO')) {
    throw new Error('Un pedido solo de cobro no se puede reprogramar ni rechazar; registra el cobro o déjalo pendiente.');
  }

  // Ajuste de entrega: descuento/reclamo (resta del monto a cobrar) o correccion de precio (suma), siempre con motivo obligatorio
  const ajusteIn = (entIn.ajuste !== undefined ? entIn.ajuste : (payload.ajuste !== undefined ? payload.ajuste : undefined));
  const ajustePresente = ajusteIn !== undefined && ajusteIn !== null;
  let ajusteMonto = ajustePresente ? 0 : round2(toNum(ent.AJUSTE_MONTO || 0));
  let ajusteTipoOut = ajustePresente ? null : (ent.AJUSTE_TIPO || null);
  let ajusteMotivo = ajustePresente ? '' : String(ent.AJUSTE_MOTIVO || '');
  if (ajustePresente) {
    const tipoA = norm(ajusteIn.tipo || '');
    const montoA = round2(toNum(ajusteIn.monto));
    const motivoA = String(ajusteIn.motivo || '').trim().slice(0, 300);
    if (tipoA || montoA > 0) {
      if (ent.ES_SOLO_COBRO) throw new Error('Un pedido solo de cobro no puede tener descuento ni corrección de precio.');
      if (esNoEntrega) throw new Error('Un pedido reprogramado o rechazado no puede tener descuento ni corrección de precio.');
      if (!['DESCUENTO', 'CORRECCION'].includes(tipoA)) throw new Error('Indica el tipo de ajuste: descuento (reclamo) o corrección de precio.');
      if (!(montoA > 0)) throw new Error('Ingresa el monto del ajuste mayor que cero, o déjalo en 0 para quitarlo.');
      if (!motivoA) throw new Error('Indica el motivo del ' + (tipoA === 'DESCUENTO' ? 'descuento' : 'la corrección de precio') + ', por ejemplo: el cliente no aceptó un producto o el precio estaba mal cobrado.');
      ajusteMonto = tipoA === 'CORRECCION' ? montoA : -montoA;
      ajusteTipoOut = tipoA; ajusteMotivo = motivoA;
    }
  }
  if (esNoEntrega) { ajusteMonto = 0; ajusteTipoOut = null; ajusteMotivo = ''; }
  let montoCobrar = round2(montoSinAjuste + ajusteMonto);
  // Una cobranza (solo cobro) nunca lleva productos ni monto de pedido, edítela quien la edite
  if (ent.ES_SOLO_COBRO) { montoCobrar = 0; totBFinal = 0; agregadosJson = null; }
  if (montoCobrar < -0.001) throw new Error(`El descuento (S/ ${round2(Math.abs(ajusteMonto)).toFixed(2)}) no puede superar el monto del pedido (S/ ${montoSinAjuste.toFixed(2)}).`);
  const obsAjuste = ajusteMonto !== 0 ? ` · ${ajusteTipoOut === 'CORRECCION' ? 'Corrección de precio' : 'Descuento/reclamo'} ${ajusteMonto > 0 ? '+' : '-'}S/ ${round2(Math.abs(ajusteMonto)).toFixed(2)}: ${ajusteMotivo}` : '';

  const pago = payload.pagoHoy || {};
  // Vuelto evidenciado: el cliente pago con billete mayor y el vuelto se entrego por cualquier medio de pago.
  // El efectivo registrado sigue siendo el monto APLICADO (la caja cuadra); el vuelto y el "pago con" quedan como evidencia.
  const vueltoIn = pago.vuelto && typeof pago.vuelto === 'object' ? pago.vuelto : {};
  const vueltoMonto = esNoEntrega ? 0 : round2(toNum(vueltoIn.monto));
  const vueltoVia = VUELTO_VIAS.includes(norm(vueltoIn.via)) ? norm(vueltoIn.via) : null;
  const vueltoNota = String(vueltoIn.nota || '').trim().slice(0, 300);
  const recibidoEf = (!esNoEntrega && pago.recibido != null && String(pago.recibido).trim() !== '') ? round2(toNum(pago.recibido)) : null;
  if (vueltoMonto < 0) throw new Error('El vuelto no puede ser negativo.');
  if (recibidoEf != null && recibidoEf < 0) throw new Error('El monto con el que pagó el cliente no puede ser negativo.');
  if (vueltoMonto > 0 && !vueltoVia) throw new Error('Indica por qué medio se entregó el vuelto (efectivo, Yape, transferencia u oficina).');
  const obsVuelto = vueltoMonto > 0 ? ` · Pagó con S/ ${recibidoEf != null ? recibidoEf.toFixed(2) : '—'} · Vuelto S/ ${vueltoMonto.toFixed(2)}${vueltoVia ? ' ' + (VUELTO_VIA_LABEL[vueltoVia] || '') : ''}${vueltoNota ? `: ${vueltoNota}` : ''}` : '';
  const efectivo = esNoEntrega ? 0 : round2(toNum(pago.efectivo));
  const yape = esNoEntrega ? 0 : round2(toNum(pago.yape));
  const transferencia = esNoEntrega ? 0 : round2(toNum(pago.transferencia));
  const totalPagadoHoy = round2(efectivo + yape + transferencia);
  if (!esNoEntrega && totalPagadoHoy > round2(montoCobrar + 0.011)) {
    throw new Error(`El total pagado (S/ ${totalPagadoHoy.toFixed(2)}) no puede superar el monto a cobrar (S/ ${round2(montoCobrar).toFixed(2)}). Registra en Efectivo solo el monto aplicado y usa "Cliente paga con" para calcular el vuelto.`);
  }
  const saldoEntrega = esNoEntrega ? 0 : round2(Math.max(0, montoCobrar - totalPagadoHoy));

  const generaDeuda = !esNoEntrega && !!payload.generaDeuda && saldoEntrega > 0.009;
  const deudaNueva = payload.deudaNueva || {};
  const vencimientoNuevo = generaDeuda ? toDateStr(deudaNueva.vencimiento) : '';
  if (generaDeuda && !vencimientoNuevo && !String(ent.ID_DEUDA_GENERADA || '').trim()) {
    throw new Error('Indica la fecha de vencimiento de la deuda.');
  }
  if (!esNoEntrega && saldoEntrega > 0.009 && !generaDeuda && ['PAGADO','ENTREGADO','PARCIAL','CREDITO'].includes(estadoEntrada)) {
    throw new Error(`Queda un saldo pendiente de S/ ${saldoEntrega.toFixed(2)}. Activa "Generar deuda" con fecha de vencimiento o registra el pago completo.`);
  }
  if (!esNoEntrega && saldoEntrega > 0.009 && !generaDeuda && String(ent.ID_DEUDA_GENERADA || '').trim()) {
    throw new Error(`Este pedido tiene una deuda generada con saldo pendiente de S/ ${saldoEntrega.toFixed(2)}. Mantén activa la opción "Generar deuda" o registra el pago completo.`);
  }
  // Pago parcial YA aplicado sin credito: tampoco puede quedar suelto en PENDIENTE. Si se cobra solo
  // una parte y queda saldo, ese saldo debe nacer como deuda (con vencimiento) o completarse el pago;
  // dejarlo solo en la entrega lo invisibiliza para Deudores y para el saldo del cliente.
  if (!esNoEntrega && !ent.ES_SOLO_COBRO && saldoEntrega > 0.009 && totalPagadoHoy > 0.009 && !generaDeuda) {
    throw new Error(`Registraste un pago parcial de S/ ${totalPagadoHoy.toFixed(2)} y queda un saldo de S/ ${saldoEntrega.toFixed(2)}. Activa "Crédito" para dejar ese saldo como deuda con vencimiento, o registra el pago completo.`);
  }
  if (!esNoEntrega && (efectivo < 0 || yape < 0 || transferencia < 0)) {
    throw new Error('Los montos de pago no pueden ser negativos.');
  }
  const montoDeudaNueva = generaDeuda ? saldoEntrega : 0;

  const cobrosRaw = Array.isArray(payload.cobroDeudas) ? payload.cobroDeudas : [];
  const cobros = esNoEntrega ? [] : cobrosRaw;
  for (const c of cobros) {
    if (!String(c?.idDeuda || '').trim() || !(round2(toNum(c?.monto)) > 0)) throw new Error('Cada deuda a abonar debe indicar la deuda y un monto mayor que cero.');
  }
  const cobroMet = payload.cobroDeudasMetodos || {};
  const cobroEf = round2(toNum(cobroMet.efectivo)), cobroYa = round2(toNum(cobroMet.yape)), cobroTr = round2(toNum(cobroMet.transferencia));
  const totalCobroMet = round2(cobroEf + cobroYa + cobroTr);
  const totalCobroSel = round2(cobros.reduce((a,b)=>a+toNum(b.monto),0));
  const sinDeudaIn = payload.cobroSinDeuda || {};
  const montoSinDeudaRaw = round2(toNum(sinDeudaIn.monto));
  const montoSinDeuda = esNoEntrega ? 0 : montoSinDeudaRaw;
  if (montoSinDeudaRaw < 0 || montoSinDeudaRaw > 1000000) throw new Error('Monto de cobro sin deuda inválido.');
  const totalCobroConSinDeuda = round2(totalCobroSel + montoSinDeuda);
  // Cobro de cuotas PRE VENTAS en la misma visita: comparte el mismo desglose (efectivo/Yape/transferencia) que las deudas de pedidos
  const pvRaw = (Array.isArray(payload.cobroPreventaPagos) ? payload.cobroPreventaPagos : []).map(p => ({ idPreventa: String(p?.idPreventa || '').trim().slice(0, 50), idCuota: String(p?.idCuota || '').trim().slice(0, 50), monto: round2(toNum(p?.monto)) })).filter(p => p.idPreventa && p.idCuota && p.monto > 0);
  const pvPagosIn = esNoEntrega ? [] : pvRaw;
  const totalPv = round2(pvPagosIn.reduce((a, p) => a + p.monto, 0));
  const totalCobroTodo = round2(totalCobroConSinDeuda + totalPv);
  // Una entrega reprogramada/rechazada NO registra cobro de deudas/cuotas: si viene cobro, se rechaza
  // (antes las deudas de ruta si se aplicaban y las cuotas se ignoraban en silencio: resultado incoherente).
  if (esNoEntrega && (cobrosRaw.some(c => round2(toNum(c?.monto)) > 0) || montoSinDeudaRaw > 0 || pvRaw.length)) {
    throw new Error('Un pedido reprogramado o rechazado no registra cobro de deudas. Quita el cobro o cambia el estado a pendiente/entregado.');
  }
  // Sin cliente registrado no hay deuda/cuota valida que aplicar: nunca contar un cobro fantasma en caja.
  if (totalCobroTodo > 0.009 && !idCliente) throw new Error('Este pedido no tiene un cliente registrado: no se puede registrar cobro de deudas ni de cuotas PRE VENTAS.');
  // Un ADMIN sin acceso a una preventa tampoco puede pagar sus cuotas editando la visita (el repartidor asignado si puede cobrar lo asignado en su ruta).
  if (pvPagosIn.length && esAdminUser) {
    for (const idPv of [...new Set(pvPagosIn.map(p => p.idPreventa))]) {
      if (!(await usuarioPuedeVerPreventa(pool, user, idPv))) throw new Error('No tienes acceso a una de las preventas indicadas. El admin maestro debe autorizarla en PRE VENTAS.');
    }
  }
  if (totalCobroTodo > 0 && !user.puedeCobrarDeudas && !user.esAdminMaestro && Number(route?.COBROS_TEMPORALES_ACTIVOS || 0) !== 1) throw new Error('No tienes autorización para cobrar deudas. Solicita autorización al administrador.');
  if (totalCobroTodo > 0 && Math.abs(totalCobroMet - totalCobroTodo) > 0.011) throw new Error('El desglose del cobro de deudas no coincide con el total abonado (incluye cuotas PRE VENTAS).');
  // Reparto FIFO del desglose: primero las deudas de pedidos, el resto va a las cuotas PRE VENTAS
  const parteMetodos = (poolMet, montoPrimero) => {
    let resto = round2(montoPrimero);
    const toma = (disp) => { const v = round2(Math.min(Math.max(0, round2(toNum(disp))), resto)); resto = round2(resto - v); return v; };
    const ef = toma(poolMet.efectivo), ya = toma(poolMet.yape), tr = toma(poolMet.transferencia);
    return { primero: { efectivo: ef, yape: ya, transferencia: tr }, restoPool: { efectivo: round2(toNum(poolMet.efectivo) - ef), yape: round2(toNum(poolMet.yape) - ya), transferencia: round2(toNum(poolMet.transferencia) - tr) } };
  };
  const metSplit = parteMetodos({ efectivo: cobroEf, yape: cobroYa, transferencia: cobroTr }, totalCobroConSinDeuda);
  const metRuta = metSplit.primero;
  // Lo ya cobrado en esta entrega se conserva y lo nuevo se SUMA: re-guardar nunca borra ni duplica el cobro registrado
  const prevCobro = round2(toNum(ent.COBRO_DEUDA_ANTERIOR));
  const prevCde = round2(toNum(ent.COBRO_DEUDA_EFECTIVO)), prevCdy = round2(toNum(ent.COBRO_DEUDA_YAPE)), prevCdt = round2(toNum(ent.COBRO_DEUDA_TRANSFERENCIA));
  const cdaFinal = round2(prevCobro + totalCobroTodo);
  const cdeFinal = round2(prevCde + cobroEf), cdyFinal = round2(prevCdy + cobroYa), cdtFinal = round2(prevCdt + cobroTr);

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    let detalleCobro = [];
    const cobrosEfectivos = [...cobros];
    if (montoSinDeuda > 0 && idCliente) {
      const idSinDeuda = await crearOActualizarDeudaEntregaTx(tx, '', {
        idCliente, clienteNombre, fechaOrigen: toDateStr(route.FECHA) || todayISO(), idRutaOrigen: idRuta, idEntregaOrigen: idEntrega,
        monto: montoSinDeuda, vencimiento: toDateStr(sinDeudaIn.vencimiento) || todayISO(), creadoPor: user.nombre || user.id,
        observacion: 'Cobro sin deuda registrada previamente' + (String(sinDeudaIn.observacion || '').trim() ? ': ' + String(sinDeudaIn.observacion).trim().slice(0, 400) : '')
      });
      cobrosEfectivos.push({ idDeuda: idSinDeuda, monto: montoSinDeuda });
    }
    if (cobrosEfectivos.length && idCliente) {
      detalleCobro = await aplicarAbonosDeudaTx(tx, idCliente, clienteNombre, cobrosEfectivos, { efectivo: metRuta.efectivo, yape: metRuta.yape, transferencia: metRuta.transferencia }, {
        idRuta, idEntrega, usuario: user.nombre || user.id
      });
    }
    // Cobro de cuotas PRE VENTAS en la visita: pago(s) en PAGOS_PREVENTA (uno por medio) + movimiento COBRO_DEUDA, todo en esta transacción
    const detallePv = [];
    const pvRestantePorCuota = new Map();
    const pvParaAuditar = [];
    if (pvPagosIn.length && idCliente) {
      const porCuota = new Map();
      for (const p of pvPagosIn) { const k = p.idPreventa + '|' + p.idCuota; porCuota.set(k, round2((porCuota.get(k) || 0) + p.monto)); }
      let poolPv = { ...metSplit.restoPool };
      const fechaPagoPv = toDateStr(route.FECHA) || todayISO();
      for (const [k, montoCuota] of porCuota) {
        const [idPvPreventa, idCuotaPv] = k.split('|');
        const cr = await new sql.Request(tx).input('idCuota', sql.NVarChar(50), idCuotaPv).input('idPv', sql.NVarChar(50), idPvPreventa).input('idCli', sql.NVarChar(50), idCliente)
          .query(`SELECT TOP 1 c.NUM_CUOTA, c.MONTO_PROGRAMADO, pv.CODIGO, pv.ESTADO, ISNULL((SELECT SUM(p.IMPORTE) FROM dbo.PAGOS_PREVENTA p WHERE p.ID_CUOTA=c.ID_CUOTA AND p.ESTADO='ACTIVO'),0) AS PAGADO
                  FROM dbo.CRONOGRAMA_PREVENTA c WITH (UPDLOCK, ROWLOCK) INNER JOIN dbo.PREVENTAS pv ON pv.ID_PREVENTA=c.ID_PREVENTA
                  WHERE c.ID_CUOTA=@idCuota AND c.ID_PREVENTA=@idPv AND c.ID_CLIENTE=@idCli`);
        const crow = cr.recordset[0];
        if (!crow) throw new Error('Una cuota PRE VENTAS indicada no existe o no pertenece a este cliente.');
        if (['FINALIZADA', 'CERRADA'].includes(String(crow.ESTADO || '').toUpperCase())) throw new Error(`La preventa ${crow.CODIGO || ''} está ${String(crow.ESTADO).toUpperCase()}: solo se puede consultar.`);
        const saldoCuota = round2(toNum(crow.MONTO_PROGRAMADO) - toNum(crow.PAGADO));
        if (montoCuota > saldoCuota + 0.011) throw new Error(`El cobro de la cuota PRE VENTAS #${crow.NUM_CUOTA} (S/ ${montoCuota.toFixed(2)}) supera su saldo (S/ ${saldoCuota.toFixed(2)}).`);
        let restoCuota = montoCuota;
        const tramos = [];
        for (const [metodo, campo] of [['EFECTIVO', 'efectivo'], ['YAPE', 'yape'], ['TRANSFERENCIA', 'transferencia']]) {
          const disp = round2(poolPv[campo] || 0);
          if (!(disp > 0) || restoCuota <= 0.009) continue;
          const tramo = round2(Math.min(disp, restoCuota));
          tramos.push({ metodo, campo, monto: tramo });
          poolPv[campo] = round2(disp - tramo);
          restoCuota = round2(restoCuota - tramo);
        }
        if (restoCuota > 0.011) throw new Error('El desglose del cobro de deudas no alcanza para cubrir la cuota PRE VENTAS.');
        for (const t of tramos) {
          await registrarPagoPreventaTx(tx, { idPreventa: idPvPreventa, idCuota: idCuotaPv, idCliente, monto: t.monto, metodo: t.metodo, fechaPago: fechaPagoPv, observacion: `Cobro en visita de ruta ${idRuta}${ent.ES_SOLO_COBRO ? ' (solo cobro)' : ''}`, registradoPor: user.nombre || user.id });
          await registrarMovimientoTx(tx, { tipo: 'COBRO_DEUDA', idCliente, clienteNombre, idRuta, idEntrega, idDeuda: `PV|${idPvPreventa}|${idCuotaPv}`, montoAplicado: t.monto, efectivo: t.campo === 'efectivo' ? t.monto : 0, yape: t.campo === 'yape' ? t.monto : 0, transferencia: t.campo === 'transferencia' ? t.monto : 0, resultado: 'COBRO_CUOTA_PREVENTA', vencimientoNuevo: '', usuario: user.nombre || user.id, observacion: `Cobro cuota PRE VENTAS ${crow.CODIGO || idPvPreventa} #${crow.NUM_CUOTA} en visita de ruta ${idRuta} · ${t.metodo}` });
        }
        const restante = round2(saldoCuota - montoCuota);
        pvRestantePorCuota.set(idCuotaPv, restante);
        detallePv.push({ tipo: 'PREVENTA', idPreventa: idPvPreventa, idCuota: idCuotaPv, numCuota: Number(crow.NUM_CUOTA || 0), monto: montoCuota, saldoRestante: restante });
        pvParaAuditar.push({ idPreventa: idPvPreventa, numCuota: Number(crow.NUM_CUOTA || 0), monto: montoCuota, restante });
      }
    }
    // El detalle de cobros se ACUMULA: el historial previo de la entrega nunca se pierde al re-guardar
    let detalleFinal = ent.DETALLE_COBRO_DEUDA || null;
    if (detalleCobro.length || detallePv.length) {
      let prevDet = [];
      try { prevDet = JSON.parse(ent.DETALLE_COBRO_DEUDA || '[]'); } catch (e) { prevDet = []; }
      if (!Array.isArray(prevDet)) prevDet = [];
      detalleFinal = JSON.stringify([...prevDet, ...detalleCobro, ...detallePv]);
    }

    let idDeudaGenerada = String(ent.ID_DEUDA_GENERADA || '').trim();
    if (generaDeuda && idCliente) {
      idDeudaGenerada = await crearOActualizarDeudaEntregaTx(tx, idDeudaGenerada, {
        idCliente, clienteNombre, fechaOrigen: toDateStr(route.FECHA) || todayISO(), idRutaOrigen: idRuta, idEntregaOrigen: idEntrega,
        monto: montoDeudaNueva, vencimiento: vencimientoNuevo, creadoPor: user.nombre || user.id, observacion: obsIn
      });
    } else if (!generaDeuda && idDeudaGenerada) {
      const pagada = !esNoEntrega && totalPagadoHoy > 0.009;
      await liquidarDeudaGeneradaTx(tx, idDeudaGenerada, { pagada, obs: pagada ? 'Pagada con el pedido' : 'Anulada por corrección en entrega' });
      idDeudaGenerada = '';
    }

    // Caja exacta: se registra solo la DIFERENCIA contra lo ya guardado en esta entrega, no el acumulado otra vez.
    // Re-guardar la misma entrega (p. ej. tras reabrir la ruta) ya no duplica el monto en la caja del dia.
    const prevPagado = round2(toNum(ent.TOTAL_PAGADO_HOY));
    const deltaPago = round2(totalPagadoHoy - prevPagado);
    const deltaEf = round2(efectivo - toNum(ent.EFECTIVO));
    const deltaYa = round2(yape - toNum(ent.YAPE));
    const deltaTr = round2(transferencia - toNum(ent.TRANSFERENCIA));
    const primerDeuda = generaDeuda && !String(ent.ID_DEUDA_GENERADA || '').trim();
    if (Math.abs(deltaPago) > 0.009 || primerDeuda) {
      const notaDelta = Math.abs(deltaPago - totalPagadoHoy) > 0.009 ? `Ajuste de pago: antes S/ ${prevPagado.toFixed(2)} → ahora S/ ${totalPagadoHoy.toFixed(2)} · ` : '';
      await registrarMovimientoTx(tx, {
        tipo:'PAGO_ENTREGA', idCliente, clienteNombre, idRuta, idEntrega, idDeuda: idDeudaGenerada,
        montoAplicado: deltaPago, efectivo: deltaEf, yape: deltaYa, transferencia: deltaTr,
        resultado: saldoEntrega <= 0.009 ? 'PAGO_COMPLETO' : 'PAGO_PARCIAL_GENERA_DEUDA',
        vencimientoNuevo, usuario: user.nombre || user.id, observacion: notaDelta + (obsIn + obsAjuste + obsVuelto).trim()
      });
    } else if (esNoEntrega) {
      await registrarMovimientoTx(tx, {
        tipo: 'ENTREGA_ESTADO', idCliente, clienteNombre, idRuta, idEntrega, idDeuda: '',
        montoAplicado: 0, efectivo: 0, yape: 0, transferencia: 0,
        resultado: estadoEntrada, vencimientoNuevo: fechaReprog || '', usuario: user.nombre || user.id,
        observacion: (obsIn + obsAjuste).trim() || estadoEntrada
      });
    } else {
      await registrarMovimientoTx(tx, {
        tipo: 'ENTREGA_GUARDADA', idCliente, clienteNombre, idRuta, idEntrega, idDeuda: '',
        montoAplicado: 0, efectivo: 0, yape: 0, transferencia: 0,
        resultado: estadoEntrada || 'PENDIENTE', vencimientoNuevo: '', usuario: user.nombre || user.id,
        observacion: (obsIn + obsAjuste + obsVuelto).trim() || 'Pedido guardado sin pago registrado'
      });
    }

    if (idCliente) await actualizarSaldoClienteTx(tx, idCliente);

    let estadoEntrega = estadoEntrada;
    if (esNoEntrega) estadoEntrega = estadoEntrada;
    else if (ent.ES_SOLO_COBRO) {
      // Deudas/cuotas planificadas: si hay varias, la cobranza se cierra solo cuando TODAS quedan saldadas
      let plan = [];
      try { const a = JSON.parse(ent.IDS_COBRO || '[]'); if (Array.isArray(a)) plan = a.map(x => String(x || '')).filter(Boolean); } catch (e) { plan = []; }
      const idEsp = String(ent.ID_DEUDA_COBRO || '').trim();
      if (!plan.length && idEsp) plan = [idEsp.startsWith('PV|') ? idEsp : 'DEU|' + idEsp];
      let saldada = true;
      if (!plan.length) {
        // Sin plan guardado manda lo cobrado en ESTA visita (deudas de pedidos Y cuotas PRE VENTAS):
        // cierra solo si todo lo tocado quedo saldado. Sin cobro nuevo, conserva el estado previo
        // (un re-guardado sin cobro nunca regresa un PAGADO ya cerrado a SOLO_COBRO).
        const tocoDeuda = detalleCobro.length > 0;
        const tocoPv = detallePv.length > 0;
        if (!tocoDeuda && !tocoPv) saldada = norm(ent.ESTADO_ENTREGA) === 'PAGADO';
        else saldada = (!tocoDeuda || detalleCobro.every(d => d.saldoRestante <= 0.009)) && (!tocoPv || detallePv.every(d => d.saldoRestante <= 0.009));
      } else {
        for (const lk of plan) {
          if (lk.startsWith('PV|')) {
            const idCuotaEsp = lk.split('|')[2] || '';
            let rest = pvRestantePorCuota.has(idCuotaEsp) ? pvRestantePorCuota.get(idCuotaEsp) : null;
            if (rest == null) {
              const cr2 = await new sql.Request(tx).input('idCuota', sql.NVarChar(50), idCuotaEsp)
                .query("SELECT TOP 1 c.MONTO_PROGRAMADO, ISNULL((SELECT SUM(p.IMPORTE) FROM dbo.PAGOS_PREVENTA p WHERE p.ID_CUOTA=c.ID_CUOTA AND p.ESTADO='ACTIVO'),0) AS PAGADO FROM dbo.CRONOGRAMA_PREVENTA c WHERE c.ID_CUOTA=@idCuota");
              const r2 = cr2.recordset[0];
              rest = r2 ? round2(toNum(r2.MONTO_PROGRAMADO) - toNum(r2.PAGADO)) : 0;
            }
            if (rest > 0.009) { saldada = false; break; }
          } else {
            const idD = lk.replace(/^DEU\|/, '');
            const det = detalleCobro.find(d => String(d.idDeuda) === idD);
            let rest = det ? det.saldoRestante : null;
            if (rest == null) {
              const r2 = (await new sql.Request(tx).input('id', sql.NVarChar(100), idD).query('SELECT TOP 1 SALDO_PENDIENTE FROM dbo.DEUDAS WHERE ID_DEUDA=@id')).recordset[0];
              rest = r2 ? round2(toNum(r2.SALDO_PENDIENTE)) : 0;
            }
            if (rest > 0.009) { saldada = false; break; }
          }
        }
      }
      estadoEntrega = saldada ? 'PAGADO' : 'SOLO_COBRO';
    }
    else if (generaDeuda) {
      estadoEntrega = totalPagadoHoy > 0.009 ? 'PARCIAL' : 'CREDITO';
    } else if (!estadoEntrega || estadoEntrega === 'PENDIENTE') {
      if (saldoEntrega <= 0.009 && montoCobrar > 0) estadoEntrega = 'PAGADO';
      else if (generaDeuda) estadoEntrega = 'CREDITO';
      else if (totalPagadoHoy > 0) estadoEntrega = 'PARCIAL';
      else estadoEntrega = 'PENDIENTE';
    }

    const hasZonaEntrega = (await new sql.Request(tx).query("SELECT COL_LENGTH('dbo.ENTREGAS','ZONA') AS c")).recordset[0]?.c != null;
    const hasAjusteCols = (await new sql.Request(tx).query("SELECT COL_LENGTH('dbo.ENTREGAS','AJUSTE_MONTO') AS c")).recordset[0]?.c != null;
    const hasVueltoCols = (await new sql.Request(tx).query("SELECT COL_LENGTH('dbo.ENTREGAS','VUELTO_MONTO') AS c")).recordset[0]?.c != null;
    const u = new sql.Request(tx);
    u.input('idRuta', sql.NVarChar(100), idRuta).input('idEntrega', sql.NVarChar(100), idEntrega).input('idCliente', sql.NVarChar(50), idCliente || null);
    u.input('totB', sql.Decimal(12,2), totBFinal);
     u.input('montoCobrar', sql.Decimal(12,2), montoCobrar).input('ef', sql.Decimal(12,2), efectivo).input('ya', sql.Decimal(12,2), yape).input('tr', sql.Decimal(12,2), transferencia)
     .input('tph', sql.Decimal(12,2), totalPagadoHoy).input('saldo', sql.Decimal(12,2), saldoEntrega).input('dgh', sql.Decimal(12,2), montoDeudaNueva)
     .input('venc', sql.Date, vencimientoNuevo ? new Date(vencimientoNuevo) : null)
     .input('cda', sql.Decimal(12,2), cdaFinal).input('cde', sql.Decimal(12,2), cdeFinal).input('cdy', sql.Decimal(12,2), cdyFinal).input('cdt', sql.Decimal(12,2), cdtFinal)
     .input('det', sql.NVarChar(sql.MAX), detalleFinal)
     .input('est', sql.NVarChar(30), estadoEntrega)
     .input('usr', sql.NVarChar(150), user.nombre || user.id)
     .input('idDeuda', sql.NVarChar(100), idDeudaGenerada || null)
     .input('obs', sql.NVarChar(sql.MAX), obsIn)
     .input('vend', sql.NVarChar(100), vend || null)
     .input('clienteNombre', sql.NVarChar(200), clienteNombre || null)
     .input('direccion', sql.NVarChar(300), String(entIn.direccion || ent.DIRECCION || '').trim() || null)
     .input('zona', sql.NVarChar(150), String(entIn.zona || ent.ZONA || '').trim() || null)
     .input('agregados', sql.NVarChar(sql.MAX), agregadosJson)
     .input('ajM', sql.Decimal(12,2), ajusteMonto).input('ajT', sql.NVarChar(20), ajusteTipoOut).input('ajMo', sql.NVarChar(300), ajusteMotivo || null)
     .input('vuM', sql.Decimal(12,2), vueltoMonto).input('vuV', sql.NVarChar(30), vueltoVia).input('vuN', sql.NVarChar(300), vueltoNota || null).input('recEf', sql.Decimal(12,2), recibidoEf);
    const zonaSet = hasZonaEntrega ? ', ZONA=COALESCE(@zona, ZONA)' : '';
    await u.query(`
      UPDATE dbo.ENTREGAS SET
        ID_CLIENTE=@idCliente, CLIENTE=COALESCE(@clienteNombre, CLIENTE), DIRECCION=COALESCE(@direccion, DIRECCION)${zonaSet},
        TOT_B=@totB, TOT_MONT=@montoCobrar, MONTO_COBRAR=@montoCobrar, AGREGADOS_JSON=@agregados, EFECTIVO=@ef, YAPE=@ya, TRANSFERENCIA=@tr,
        TOTAL_PAGADO_HOY=@tph, SALDO_ENTREGA_HOY=@saldo, DEUDA_GENERADA_HOY=@dgh, VENCE_DEUDA=@venc,
        COBRO_DEUDA_ANTERIOR=@cda, COBRO_DEUDA_EFECTIVO=@cde, COBRO_DEUDA_YAPE=@cdy, COBRO_DEUDA_TRANSFERENCIA=@cdt,
        DETALLE_COBRO_DEUDA=@det, ESTADO_ENTREGA=@est, ID_DEUDA_GENERADA=@idDeuda, OBSERVACION=@obs, VEND=@vend${hasAjusteCols ? ', AJUSTE_MONTO=@ajM, AJUSTE_TIPO=@ajT, AJUSTE_MOTIVO=@ajMo' : ''}${hasVueltoCols ? ', VUELTO_MONTO=@vuM, VUELTO_VIA=@vuV, VUELTO_NOTA=@vuN, RECIBIDO_EFECTIVO=@recEf' : ''},
        ULTIMA_EDICION=SYSUTCDATETIME(), EDITADO_POR=@usr, ACTUALIZADO_EN=SYSDATETIME()
      WHERE ID_RUTA=@idRuta AND ID_ENTREGA=@idEntrega
    `);
    // Si se editó dirección/zona del pedido, persistir tambión en el cliente (sin pisar con vacóo)
    if (idCliente && (String(entIn.direccion || '').trim() || String(entIn.zona || '').trim())) {
      const hasZonaCli = (await new sql.Request(tx).query("SELECT COL_LENGTH('dbo.CLIENTES','ZONA') AS c")).recordset[0]?.c != null;
      const rc = new sql.Request(tx)
        .input('idCliente', sql.NVarChar(50), idCliente)
        .input('dir', sql.NVarChar(300), String(entIn.direccion || '').trim() || null)
        .input('zona', sql.NVarChar(150), String(entIn.zona || '').trim() || null);
      await rc.query(`UPDATE dbo.CLIENTES SET DIRECCION = COALESCE(NULLIF(@dir,''), DIRECCION)${hasZonaCli ? ", ZONA = COALESCE(NULLIF(@zona,''), ZONA)" : ""}, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_CLIENTE=@idCliente`);
    }
    await new sql.Request(tx).input('idRuta', sql.NVarChar(100), idRuta).query(`UPDATE dbo.INDICE_RUTAS SET ACTUALIZADO_EN=SYSDATETIME() WHERE ID_RUTA=@idRuta`);

    let reprogramacion = null;
    if (estadoEntrega === 'REPROGRAMADO' && fechaReprog) {
      reprogramacion = await moverEntregaAFecha({ pool, tx, ent, route, idRuta, idEntrega, fechaDestino: fechaReprog, usuario: user.nombre || user.id, observacion: obsIn });
    }

    await tx.commit();

    for (const pa of pvParaAuditar) {
      await auditarPreventa(pool, user, pa.idPreventa, 'PAGO_REGISTRADO', `Pago S/ ${pa.monto.toFixed(2)} (cobro en visita de ruta ${idRuta}) cuota #${pa.numCuota} de ${idCliente}. Saldo restante: S/ ${pa.restante.toFixed(2)}`, null, { importe: pa.monto, ruta: idRuta, idEntrega, saldoRestante: pa.restante });
    }

    return { ok: true, entrega: { idEntrega, totalPagadoHoy, saldoEntregaHoy: saldoEntrega, deudaGeneradaHoy: montoDeudaNueva, venceDeuda: vencimientoNuevo, estadoEntrega, idDeudaGenerada, cobroDeudaAnterior: cdaFinal, cobroPreventaTotal: totalPv, fechaReprogramacion: fechaReprog || null, montoCobrar, ajusteMonto, ajusteTipo: ajusteTipoOut, ajusteMotivo }, reprogramacion };
  } catch (e) {
    try { await tx.rollback(); } catch (_) { /* la transacción ya pudo haberse cerrado */ }
    throw e;
  }
}

async function nextId(pool, table, col, prefix, pad = 3, tx = null) {
  const safeTable = ['INDICE_RUTAS','ENTREGAS'].includes(table) ? table : null;
  const safeCol = ['ID_RUTA','ID_ENTREGA'].includes(col) ? col : null;
  if (!safeTable || !safeCol) throw new Error('Configuración de ID invílida.');
  const req = tx ? new sql.Request(tx) : pool.request();
  const r = await req.input('p', sql.NVarChar(30), prefix + '%').query(`SELECT ${safeCol} AS id FROM dbo.${safeTable} WHERE ${safeCol} LIKE @p`);
  let maxN = 0;
  for (const row of r.recordset) {
    const m = String(row.id || '').match(/(\d+)$/);
    if (m) maxN = Math.max(maxN, parseInt(m[1], 10));
  }
  return prefix + String(maxN + 1).padStart(pad, '0');
}

async function moverEntregaAFecha({ pool, tx = null, ent, route, idRuta, idEntrega, fechaDestino, usuario, observacion }) {
  const fecha = toDateStr(fechaDestino);
  if (!fecha) throw new Error('Fecha de reprogramación invílida.');
  if (fecha === toDateStr(route.FECHA)) return { moved: false, reason: 'MISMA_FECHA', fechaDestino: fecha, idRutaDestino: idRuta, idEntregaDestino: idEntrega };
  const req = () => tx ? new sql.Request(tx) : pool.request();

  // Evitar duplicados si ya se movió antes a esa fecha/cliente
  const existing = await req()
    .input('fecha', sql.Date, fecha)
    .input('idUsuario', sql.NVarChar(50), String(route.ID_USUARIO || '').trim())
    .input('conductor', sql.NVarChar(150), String(route.CONDUCTOR || '').trim())
    .input('idCliente', sql.NVarChar(50), String(ent.ID_CLIENTE || '').trim())
    .input('obsLike', sql.NVarChar(300), `%Reprogramado desde ${idEntrega}%`)
    .query(`SELECT TOP 1 e.ID_ENTREGA, e.ID_RUTA
            FROM dbo.ENTREGAS e INNER JOIN dbo.INDICE_RUTAS r ON r.ID_RUTA=e.ID_RUTA
            WHERE r.FECHA=@fecha AND UPPER(ISNULL(r.ESTADO,''))<>'ANULADA'
              AND ((@idUsuario<>'' AND r.ID_USUARIO=@idUsuario) OR (@idUsuario='' AND UPPER(LTRIM(RTRIM(r.CONDUCTOR)))=UPPER(LTRIM(RTRIM(@conductor)))))
              AND (@idCliente<>'' AND e.ID_CLIENTE=@idCliente)
              AND ISNULL(e.OBSERVACION,'') LIKE @obsLike
            ORDER BY e.CREADO_EN DESC, e.ID_ENTREGA DESC`);
  if (existing.recordset[0]) {
    return { moved: false, duplicated: true, fechaDestino: fecha, idRutaDestino: existing.recordset[0].ID_RUTA, idEntregaDestino: existing.recordset[0].ID_ENTREGA };
  }

  let idRutaDestino = null;
  const rr = await req()
    .input('fecha', sql.Date, fecha)
    .input('idUsuario', sql.NVarChar(50), String(route.ID_USUARIO || '').trim())
    .input('conductor', sql.NVarChar(150), String(route.CONDUCTOR || '').trim())
    .query(`SELECT TOP 1 ID_RUTA, ESTADO FROM dbo.INDICE_RUTAS
            WHERE FECHA=@fecha AND UPPER(ISNULL(ESTADO,'')) NOT IN ('ANULADA','FINALIZADA','CERRADA')
              AND ((@idUsuario<>'' AND ID_USUARIO=@idUsuario) OR (@idUsuario='' AND UPPER(LTRIM(RTRIM(CONDUCTOR)))=UPPER(LTRIM(RTRIM(@conductor)))))
            ORDER BY CREADO_EN DESC, ID_RUTA DESC`);
  if (rr.recordset[0]) idRutaDestino = String(rr.recordset[0].ID_RUTA);

  if (!idRutaDestino) {
    idRutaDestino = await nextId(pool, 'INDICE_RUTAS', 'ID_RUTA', 'RUTA', 4, tx);
    await req()
      .input('idRuta', sql.NVarChar(100), idRutaDestino)
      .input('fecha', sql.Date, fecha)
      .input('conductor', sql.NVarChar(150), String(route.CONDUCTOR || '').trim() || null)
      .input('idUsuario', sql.NVarChar(50), String(route.ID_USUARIO || '').trim() || null)
      .input('hoja', sql.NVarChar(200), `REPROGRAMACIONES ${fecha}`.slice(0, 200))
      .input('estado', sql.NVarChar(50), 'ABIERTA')
      .input('totalEntregas', sql.Int, 0)
      .query(`INSERT INTO dbo.INDICE_RUTAS (ID_RUTA,FECHA,CONDUCTOR,ID_USUARIO,HOJA,ESTADO,TOTAL_ENTREGAS,CREADO_EN,ACTUALIZADO_EN)
              VALUES (@idRuta,@fecha,@conductor,@idUsuario,@hoja,@estado,@totalEntregas,SYSDATETIME(),SYSDATETIME())`);
  }

  const mr = await req().input('idRuta', sql.NVarChar(100), idRutaDestino).query('SELECT ISNULL(MAX(ROW_NUM),0) AS mx, COUNT(*) AS c FROM dbo.ENTREGAS WHERE ID_RUTA=@idRuta');
  const rowNum = Number(mr.recordset[0]?.mx || 0) + 1;
  let idEntregaNueva = `${idRutaDestino}_E${String(rowNum).padStart(3,'0')}`;
  const ex = await req().input('idRuta', sql.NVarChar(100), idRutaDestino).input('idEntrega', sql.NVarChar(100), idEntregaNueva)
    .query('SELECT TOP 1 ID_ENTREGA FROM dbo.ENTREGAS WHERE ID_RUTA=@idRuta AND ID_ENTREGA=@idEntrega');
  if (ex.recordset[0]) idEntregaNueva = `${idRutaDestino}_E${Date.now().toString().slice(-6)}`;

  const obsNueva = `Reprogramado desde ${idEntrega} (${toDateStr(route.FECHA) || ''}). Motivo: ${String(observacion || '').trim()}`.slice(0, 500);
  const ag = parseAgregados(ent.AGREGADOS_JSON);
  const agregadosJson = (ag.items?.length || ag.base) ? JSON.stringify({ base: ag.base || { bultos: toNum(ent.TOT_B), monto: toNum(ent.TOT_MONT || ent.MONTO_COBRAR) }, items: ag.items || [] }) : ent.AGREGADOS_JSON;

  await req()
    .input('idEntrega', sql.NVarChar(100), idEntregaNueva)
    .input('idRuta', sql.NVarChar(100), idRutaDestino)
    .input('rowNum', sql.Int, rowNum)
    .input('direccion', sql.NVarChar(300), String(ent.DIRECCION || ''))
    .input('cliente', sql.NVarChar(200), String(ent.CLIENTE || ''))
    .input('idCliente', sql.NVarChar(50), ent.ID_CLIENTE || null)
    .input('totB', sql.Decimal(12,2), round2(toNum(ent.TOT_B)))
    .input('totMont', sql.Decimal(12,2), round2(toNum(ent.TOT_MONT || ent.MONTO_COBRAR)))
    .input('montoCobrar', sql.Decimal(12,2), round2(toNum(ent.MONTO_COBRAR || ent.TOT_MONT)))
    .input('vend', sql.NVarChar(100), ent.VEND || null)
    .input('obs', sql.NVarChar(sql.MAX), obsNueva)
    .input('agregados', sql.NVarChar(sql.MAX), agregadosJson)
    .query(`INSERT INTO dbo.ENTREGAS (ID_ENTREGA,ID_RUTA,ROW_NUM,DIRECCION,CLIENTE,ID_CLIENTE,TOT_B,TOT_MONT,MONTO_COBRAR,VEND,OBSERVACION,AGREGADOS_JSON,ESTADO_ENTREGA,ACTUALIZADO_EN)
            VALUES (@idEntrega,@idRuta,@rowNum,@direccion,@cliente,@idCliente,@totB,@totMont,@montoCobrar,@vend,@obs,@agregados,'PENDIENTE',SYSDATETIME())`);

  await req().input('idRuta', sql.NVarChar(100), idRutaDestino)
    .query('UPDATE dbo.INDICE_RUTAS SET TOTAL_ENTREGAS=(SELECT COUNT(*) FROM dbo.ENTREGAS WHERE ID_RUTA=@idRuta), ACTUALIZADO_EN=SYSDATETIME() WHERE ID_RUTA=@idRuta');

  // Marcar original como movido (queda en historial de la ruta original)
  await req().input('idRuta', sql.NVarChar(100), idRuta).input('idEntrega', sql.NVarChar(100), idEntrega)
    .input('obs', sql.NVarChar(sql.MAX), `${String(ent.OBSERVACION || '').trim()} | Reprogramado a ${fecha} (ruta ${idRutaDestino}, entrega ${idEntregaNueva})`.trim().slice(0, 1000))
    .query(`UPDATE dbo.ENTREGAS SET OBSERVACION=@obs, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_RUTA=@idRuta AND ID_ENTREGA=@idEntrega`);

  return { moved: true, fechaDestino: fecha, idRutaDestino, idEntregaDestino: idEntregaNueva };
}

export async function finalizarRuta(payload) {
  const user = await requireAuth(payload);
  const idRuta = String(payload.ruta?.idRuta || payload.idRuta || '').trim();
  if (!idRuta) throw new Error('Falta el identificador de la ruta.');
  const pool = await getPool();
  const rr = await pool.request().input('idRuta', sql.NVarChar(100), idRuta).query(`SELECT TOP 1 * FROM dbo.INDICE_RUTAS WHERE ID_RUTA=@idRuta`);
  const route = rr.recordset[0];
  if (!route) throw new Error('Ruta no encontrada.');
  ensureAssigned(route, user);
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
    await new sql.Request(txFin).input('idRuta', sql.NVarChar(100), idRuta).query(`UPDATE dbo.INDICE_RUTAS SET ESTADO='FINALIZADA', COBROS_TEMPORALES_ACTIVOS=0, ACTUALIZADO_EN=SYSDATETIME() WHERE ID_RUTA=@idRuta`);
    await registrarMovimientoTx(txFin, {
      tipo: 'RUTA_FINALIZADA', idCliente: null, clienteNombre: '', idRuta, idEntrega: '', idDeuda: '',
      montoAplicado: montoFinal,
      efectivo: round2(toNum(tF.EF) + toNum(tF.CEF) + toNum(avTot.EF)), yape: round2(toNum(tF.YA) + toNum(tF.CYA) + toNum(avTot.YA)), transferencia: round2(toNum(tF.TR) + toNum(tF.CTR) + toNum(avTot.TR)),
      resultado: 'RUTA_FINALIZADA', vencimientoNuevo: '', usuario: user.nombre || user.id,
      observacion: `Ruta finalizada por el repartidor: ${tF.N || 0} pedidos · Autoventa S/ ${round2(toNum(avTot.TOT)).toFixed(2)}${Number(route.COBROS_TEMPORALES_ACTIVOS || 0) === 1 ? ' · Cobros temporales desactivados al finalizar' : ''}`
    });
    await txFin.commit();
  } catch (e) {
    try { await txFin.rollback(); } catch (_) {}
    throw e;
  }
  return { ok: true, ruta: { idRuta, estado: 'FINALIZADA' }, totalRecaudado: montoFinal };
}