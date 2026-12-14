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

export function calcAgregadosTotals(baseBultos, baseMonto, agregados) {
  const items = Array.isArray(agregados?.items) ? agregados.items : (Array.isArray(agregados) ? agregados : []);
  const addB = round2(items.reduce((a,it)=>a+toNum(it.bultos),0));
  const addM = round2(items.reduce((a,it)=>a+toNum(it.monto),0));
  const bB = round2(toNum(baseBultos));
  const bM = round2(toNum(baseMonto));
  return { baseBultos:bB, baseMonto:bM, addBultos:addB, addMonto:addM, totalBultos: round2(bB+addB), totalMonto: round2(bM+addM), items };
}
