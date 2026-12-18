export function ok(data = {}) { return { ok: true, ...data }; }
export function fail(error, extra = {}) { return { ok: false, error: String(error?.message || error), ...extra }; }

export function todayISO() {
  // "Hoy" del negocio en Peru (America/Lima), sin depender de la zona horaria del servidor (UTC)
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
    const g = t => (parts.find(p => p.type === t) || {}).value || '';
    const iso = `${g('year')}-${g('month')}-${g('day')}`;
    if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  } catch (e) {}
  const d = new Date();
  const off = d.getTimezoneOffset();
  const local = new Date(d.getTime() - off * 60000);
  return local.toISOString().slice(0, 10);
}

export function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
export function round2(n) { return Math.round((toNum(n) + Number.EPSILON) * 100) / 100; }
export function norm(s) { return String(s || '').trim().toUpperCase().replace(/\s+/g, ' '); }
export function toDateStr(v) {
  if (!v) return '';
  if (v instanceof Date && !isNaN(v)) return v.toISOString().slice(0, 10);
  const s = String(v).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  const d = new Date(s);
  return isNaN(d) ? '' : d.toISOString().slice(0, 10);
}

export function pick(obj, keys) {
  for (const k of keys) if (obj && obj[k] !== undefined) return obj[k];
  return undefined;
}

export function parseAgregados(raw) {
  let v = raw;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = null; } }
  const obj = (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
  const itemsRaw = Array.isArray(obj.items) ? obj.items : (Array.isArray(v) ? v : []);
  const items = itemsRaw.map((it, i) => ({
    desc: String(it?.desc ?? it?.descripcion ?? it?.concepto ?? 'Agregado').trim().slice(0,120),
    bultos: round2(toNum(it?.bultos ?? it?.totB ?? 0)),
    monto: round2(toNum(it?.monto ?? it?.totMont ?? it?.valor ?? 0)),
  })).filter(it => it.desc || it.bultos > 0 || it.monto > 0);
  const base = obj.base && typeof obj.base === 'object' ? {
    bultos: round2(toNum(obj.base.bultos ?? obj.base.totB ?? 0)),
    monto: round2(toNum(obj.base.monto ?? obj.base.montoCobrar ?? obj.base.totMont ?? 0)),
  } : null;
  return { base, items };
}

// Feriados nacionales del Peru para cualquier año (fijos + Jueves/Viernes Santo por computus de Pascua).
// Los feriados declarados por decreto en un año concreto se pueden agregar a mano en la seccion Feriados.
export function feriadosPeru(anio) {
  const y = Number(anio);
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mesPascua = Math.floor((h + l - 7 * m + 114) / 31);
  const diaPascua = ((h + l - 7 * m + 114) % 31) + 1;
  const pascua = new Date(Date.UTC(y, mesPascua - 1, diaPascua));
  const menosDias = (n) => { const dd = new Date(pascua); dd.setUTCDate(dd.getUTCDate() - n); return dd.toISOString().slice(0, 10); };
  const fijo = (mes, dia, nombre) => ({ fecha: `${y}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`, nombre });
  return [
    fijo(1, 1, 'Año Nuevo'),
    { fecha: menosDias(3), nombre: 'Jueves Santo' },
    { fecha: menosDias(2), nombre: 'Viernes Santo' },
    fijo(5, 1, 'Día del Trabajo'),
    fijo(6, 29, 'San Pedro y San Pablo'),
    fijo(7, 28, 'Fiestas Patrias'),
    fijo(7, 29, 'Fiestas Patrias'),
    fijo(8, 30, 'Santa Rosa de Lima'),
    fijo(10, 8, 'Combate Naval de Angamos'),
    fijo(11, 1, 'Todos los Santos'),
    fijo(12, 8, 'Inmaculada Concepción'),
    fijo(12, 25, 'Navidad')
  ].sort((x, z) => x.fecha < z.fecha ? -1 : 1);
}

export function calcAgregadosTotals(baseBultos, baseMonto, agregados) {
  const items = Array.isArray(agregados?.items) ? agregados.items : (Array.isArray(agregados) ? agregados : []);
  const addB = round2(items.reduce((a,it)=>a+toNum(it.bultos),0));
  const addM = round2(items.reduce((a,it)=>a+toNum(it.monto),0));
  const bB = round2(toNum(baseBultos));
  const bM = round2(toNum(baseMonto));
  return { baseBultos:bB, baseMonto:bM, addBultos:addB, addMonto:addM, totalBultos: round2(bB+addB), totalMonto: round2(bM+addM), items };
}
