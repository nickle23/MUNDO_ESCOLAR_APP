(function () {
  const { qs, qsa, showLoading, toast, money, num, esc, badgeEstado, todayISO } = window.UI;
  const API = window.API;
  const APP_VERSION = "v264";
// Medios con los que se entrega el vuelto (todos los metodos de pago + oficina); REPARTIDOR_EFECTIVO es el valor legado
const VUELTO_VIA_LABEL = { EFECTIVO: "efectivo por el repartidor", REPARTIDOR_EFECTIVO: "efectivo por el repartidor", YAPE: "por Yape del repartidor", TRANSFERENCIA: "por transferencia del repartidor", OFICINA_YAPE: "vía Yape de oficina", OFICINA_EFECTIVO: "en efectivo de oficina", OFICINA_TRANSFERENCIA: "por transferencia de oficina" }; // Interno (desarrollo): debe coincidir con ping del API y con CACHE en sw.js; no se muestra en pantalla

  const state = {
    session: null,
    route: null,
    entregas: [],
    current: null,
    debtsByClient: {},
    deudores: [],
    puedeCobrarDeudas: false,
    returnTo: "route",
    routeHistory: [],
    viewingHistory: false,
    activeRouteId: null,
    adminRouteId: null,
    routeTotals: null,
    rutasHoy: [],
    autoventa: null,
    routeDate: "",
    isAdmin: false,
    admin: { fecha: "", dashboard: null, deudas: [], movimientos: [], section: "dashboard", usuarios: [], vendedores: [], clientes: [] },
    cal: { rep: { cursor: todayISO().slice(0, 7), map: {} }, adm: { cursor: todayISO().slice(0, 7), map: {} } },
    pv: { lista: [], maestro: false, id: null, detalle: null, seccion: "resumen", modal: null, rep: null, ec: null, filtro: { desde: "", hasta: "" }, calMes: todayISO().slice(0, 7), busq: {}, raw: {}, filtroCli: "" },
    clienteSeleccionado: null, // Contexto recordado de cliente para navegación entre secciones
    fechaEventosMap: {}, fechaEvActual: [],
  };

  function hideSplash() { const s = qs("#app-splash"); if (s) s.style.display = "none"; }

  // Ojito de contraseñas: vuelve siempre a "oculto" al abrir de nuevo el campo o cerrar sesión
  function resetPinEye(id) {
    const el = qs("#" + id); const b = qs(`[data-ver-pin="${id}"]`);
    if (el) el.type = "password";
    if (b) { b.setAttribute("aria-pressed", "false"); b.setAttribute("aria-label", "Mostrar PIN"); b.title = "Mostrar PIN"; }
  }

  // Llena cualquier <select> de vendedores con los activos del padrón (y permite dejar uno elegido)
  async function llenarSelectVendedores(selId, actual = "") {
    let vendedores = state.admin?.vendedores || [];
    if (!vendedores.length) { try { const vr = await API.adminListVendedores({ pin: state.session.pin }); vendedores = vr?.vendedores || []; state.admin.vendedores = vendedores; } catch (e) {} }
    const sel = qs("#" + selId); if (!sel) return;
    const cur = actual || sel.value || "";
    sel.innerHTML = '<option value="">Selecciona vendedor…</option>' + vendedores.filter(v => v.activo !== false).map(v => `<option value="${esc(v.idVendedor)}">${esc(v.nombre)}${v.dni ? " · DNI/RUC " + esc(v.dni) : ""}</option>`).join("");
    if (cur) sel.value = cur;
  }

  // DNI obligatorio en todo registro: si el campo esta vacio se rellena solo con 00000000 (se actualiza cuando se obtenga)
  function dniAuto(id) {
    const el = qs("#" + id);
    let v = (el?.value || "").trim();
    if (!v && el) { v = "00000000"; el.value = v; }
    if (!/^\d{8}$|^\d{11}$/.test(v)) throw new Error("El DNI/RUC debe tener 8 dígitos (DNI) u 11 (RUC). Si aún no lo tienes, pulsa Sin DNI para usar 00000000 y actualízalo después.");
    return v;
  }

  function nombreCorto(nombre) {
    const t = String(nombre || "").trim().split(/\s+/).filter(Boolean)[0] || "";
    return t ? t.charAt(0).toUpperCase() + t.slice(1).toLowerCase() : "";
  }

  function actualizarSaludo() {
    const greetEl = qs("#user-greeting");
    if (!greetEl) return;
    const nmCorto = state.session?.usuario?.nombre ? nombreCorto(state.session.usuario.nombre) : "";
    greetEl.textContent = nmCorto ? `Hola, ${nmCorto}` : "";
    greetEl.classList.toggle("hidden", !nmCorto);
    greetEl.title = state.session?.usuario?.nombre || "";
  }

  function setView(name) {
    hideSplash();
    ["login", "route", "deudores", "admin"].forEach(v => { const el = qs(`#view-${v}`); if (el) el.classList.toggle("hidden", v !== name); });
    const logged = !!state.session;
    const admin = !!state.isAdmin;
    const adminBtn = qs("#btn-admin");
    if (adminBtn) adminBtn.classList.toggle("hidden", !logged || !admin);
    qs("#btn-refresh").classList.toggle("hidden", !logged || name === "login");
    qs("#btn-cmd")?.classList.toggle("hidden", !logged || name === "login");
    qs("#btn-deudores").classList.toggle("hidden", !logged || name === "login" || admin || state.puedeVerDeudas === false);
    qs("#btn-logout").classList.toggle("hidden", !logged);
    actualizarSaludo();
    setWatermark();
  }

  // ===== Sincronizacion en vivo (sin recargar): presencia del admin + refrescos silenciosos y seguros =====
  let _liveStarted = false;
  let _presenciaIds = null;
  let _presenciaPrev = new Map();
  let _lastDashSync = 0;
  let _lastRepSync = 0;
  let _lastBackupList = 0;

  // ===== Seguridad de pantalla: marca de agua con el usuario, escudo al salir de la app y expulsion inmediata =====
  let _shieldTimer = null;
  let _segLogTs = 0;
  function setWatermark() {
    const wm = qs("#watermark"); if (!wm) return;
    const u = state.session?.usuario;
    if (!u) { wm.classList.add("hidden"); return; }
    const texto = `${u.nombre || ""} · ${fmtFechaCorta(todayISO())}`;
    const svgTxt = texto.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='460' height='190'><text x='10' y='105' font-family='Arial' font-size='17' font-weight='700' fill='%238a94a0' fill-opacity='0.22' transform='rotate(-24 230 95)'>${svgTxt}</text></svg>`;
    wm.style.backgroundImage = `url("data:image/svg+xml,${encodeURIComponent(svg).replace(/'/g, "%27")}")`;
    wm.classList.remove("hidden");
  }
  function shield(on) {
    const sh = qs("#content-shield"); if (!sh) return;
    sh.classList.toggle("hidden", !on);
  }
  async function logEventoSeguridad(evento, detalle) {
    const now = Date.now();
    if (now - _segLogTs < 60000) return;
    _segLogTs = now;
    if (!state.session) return;
    try { await API.registrarEventoSeguridad({ pin: state.session.pin, evento, detalle }); } catch (e) {}
  }
  function initScreenSecurity() {
    if (window.__screenSecInit) return; window.__screenSecInit = true;
    qs("#content-shield")?.addEventListener("click", () => shield(false));
    window.addEventListener("blur", () => { if (state.session) shield(true); });
    window.addEventListener("focus", () => { clearTimeout(_shieldTimer); _shieldTimer = setTimeout(() => shield(false), 250); });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden" && state.session) shield(true);
      else if (document.visibilityState === "visible") { clearTimeout(_shieldTimer); _shieldTimer = setTimeout(() => shield(false), 250); }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "PrintScreen" && state.session) {
        shield(true);
        clearTimeout(_shieldTimer); _shieldTimer = setTimeout(() => shield(false), 4000);
        logEventoSeguridad("CAPTURA_PANTALLA", "Tecla de captura de pantalla detectada en este dispositivo");
      }
    });
    document.addEventListener("contextmenu", (e) => {
      if (!state.session) return;
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
      e.preventDefault();
      logEventoSeguridad("MENU_CONTEXTO", "Menu contextual bloqueado en la app");
    });
    // Expulsion inmediata: chequeo de sesion cada 5s con la app visible; si el admin expulsa, esta app cierra sesion sola al instante
    setInterval(async () => {
      if (!state.session || document.visibilityState !== "visible") return;
      try { await API.sessionPing({ pin: state.session.pin }); } catch (e) {}
    }, 5000);
  }

  function startLiveSync() {
    if (_liveStarted) return;
    _liveStarted = true;
    setInterval(liveSyncTick, 10000);
    // Al volver a la pestana, refrescar al instante (sin esperar al proximo tick)
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') liveSyncTick(); });
  }

  async function pollPresencia() {
    try {
      const res = await API.adminPresencia({ pin: state.session.pin });
      if (!res || !res.ok) { console.warn('[ME presencia] respuesta no ok:', res && res.error); return; }
      const usuarios = Array.isArray(res.usuarios) ? res.usuarios : [];
      const ids = new Set(usuarios.map(u => String(u.idUsuario)));
      // Tarjeta "En linea ahora": actualizar solo el numero y el detalle (sin re-renderizar el panel)
      qsa('#admin-summary .sum-item').forEach(it => {
        const t = it.querySelector('.t');
        if (t && t.textContent.includes('En línea')) {
          const n = it.querySelector('.n');
          if (n) n.textContent = String(res.enLinea || 0);
          t.title = usuarios.filter(u => u.enLinea).map(u => (u.nombre || u.idUsuario) + (u.sesionLatitud != null && u.sesionLongitud != null ? ' (con ubicación)' : '')).join(', ') || 'Sin usuarios en línea';
        }
      });
      if (_presenciaIds) {
        usuarios.forEach(u => { if (!_presenciaIds.has(String(u.idUsuario))) toast(`${u.nombre || u.idUsuario} se conectó${u.sesionDispositivo ? ' · ' + u.sesionDispositivo : ''}`, 5000); });
        _presenciaIds.forEach(id => { if (!ids.has(id)) toast(`${_presenciaPrev.get(id)?.nombre || id} se desconectó.`, 3500); });
      }
      _presenciaIds = ids;
      _presenciaPrev = new Map(usuarios.map(u => [String(u.idUsuario), u]));
    } catch (e) { console.warn('[ME presencia]', e && e.message || e); }
  }

  function liveSyncTick() {
    try {
      if (!state.session || document.visibilityState === 'hidden') return;
      if (state.isAdmin) {
        const va = qs('#view-admin');
        if (!va || va.classList.contains('hidden')) return;
        pollPresencia();
        // Sincronización inteligente por sección - solo carga si la sección está visible y no hay modales abiertos
        if (state.admin.section === 'usuarios' && !isLayerOpen('form-modal') && !isLayerOpen('app-modal')) loadAdminUsuarios({ silent: true });
        if (state.admin.section === 'dashboard' && !isLayerOpen('app-modal') && !isLayerOpen('form-modal') && !isLayerOpen('detail-modal')) {
          const now = Date.now();
          if (now - _lastDashSync > 20000) {
            _lastDashSync = now;
            loadAdminDashboard({ silent: true });
          }
        }
        if (state.admin.section === 'clientes' && !isLayerOpen('app-modal') && !isLayerOpen('form-modal')) loadAdminClientes({ silent: true });
        if (state.admin.section === 'deudas' && !isLayerOpen('app-modal') && !isLayerOpen('form-modal')) loadAdminDeudas({ silent: true });
        if (state.admin.section === 'vendedores' && !isLayerOpen('app-modal') && !isLayerOpen('form-modal')) loadAdminVendedores({ silent: true });
        if (Date.now() - _lastBackupList > 120000) {
          _lastBackupList = Date.now();
          loadBackupList();
        }
      } else {
        const vr = qs('#view-route');
        if (vr && !vr.classList.contains('hidden') && !isLayerOpen('detail-modal') && !isLayerOpen('app-modal')) {
          const now = Date.now();
          if (now - _lastRepSync > 15000) {
            _lastRepSync = now;
            loadRoute({ silent: true, quiet: true });
          }
        }
      }
    } catch (e) {}
  }

  function routeIsFinalizada() {
    return !!(state.route && ["FINALIZADA","CERRADA"].includes(String(state.route.estado || "").toUpperCase()));
  }

  function isViewingHistory() {
    // La ruta reciente abierta (fallback de un dia anterior) NO es historial: es trabajo en vivo
    return !!state.viewingHistory && !state.rutaRecienteActiva;
  }

  function setRouteSection(sec, { skipLoad = false } = {}) {
    state.routeSection = sec === "historial" ? "historial" : "hoy";
    qsa(".route-nav-btn").forEach(b => b.classList.toggle("active", b.getAttribute("data-route-sec") === state.routeSection));
    const hoy = qs("#route-sec-hoy"); const hist = qs("#route-sec-historial");
    if (hoy) hoy.classList.toggle("hidden", state.routeSection !== "hoy");
    if (hist) hist.classList.toggle("hidden", state.routeSection !== "historial");
    if (state.routeSection === "historial" && !skipLoad) loadRouteHistory();
  }

  const ROUTE_CACHE_KEY = "me_route_cache";
  function saveSession() {
    if (state.session) localStorage.setItem("me_session", JSON.stringify(state.session));
    else localStorage.removeItem("me_session");
  }
  function loadSession() {
    try { state.session = JSON.parse(localStorage.getItem("me_session") || "null"); } catch { state.session = null; }
    // El admin maestro siempre puede cobrar (control absoluto), tenga o no la marca de "cobrar deudas"
    state.puedeCobrarDeudas = !!(state.session && state.session.usuario && (state.session.usuario.puedeCobrarDeudas || state.session.usuario.esAdminMaestro));
    state.puedeVerDeudas = !(state.session && state.session.usuario && state.session.usuario.puedeVerDeudas === false);
    state.isAdmin = !!(state.session && state.session.usuario && String(state.session.usuario.rol || "").toUpperCase() === "ADMIN");
  }
  function saveRouteCache(res) {
    try { sessionStorage.setItem(ROUTE_CACHE_KEY, JSON.stringify({ ts: Date.now(), res })); } catch(e) {}
  }
  function loadRouteCache() {
    try {
      const c = JSON.parse(sessionStorage.getItem(ROUTE_CACHE_KEY) || "null");
      if (!c || !c.res) return null;
      if (Date.now() - (c.ts || 0) > 10 * 60 * 1000) return null; // 10 min
      return c.res;
    } catch(e) { return null; }
  }

  function fmtFechaLocal(v, conSegundos = false) {
    // Las horas se muestran siempre en horario de Trujillo (America/Lima), no en la zona del dispositivo ni del servidor
    if (!v) return "";
    const d = new Date(v);
    if (isNaN(d)) return String(v).replace("T", " ").slice(0, 19);
    try {
      const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Lima', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', ...(conSegundos ? { second: '2-digit' } : {}), hourCycle: 'h23' }).formatToParts(d);
      const g = t => (parts.find(p => p.type === t) || {}).value || '';
      return `${g('day')}-${g('month')}-${g('year')} ${g('hour')}:${g('minute')}${conSegundos ? ":" + g('second') : ""}`;
    } catch (e) {}
    const p = n => String(n).padStart(2, "0");
    return `${p(d.getDate())}-${p(d.getMonth() + 1)}-${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}${conSegundos ? ":" + p(d.getSeconds()) : ""}`;
  }
  function fmtFechaCorta(v) {
    if (!v) return "";
    const s = String(v);
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[3]}-${m[2]}-${m[1]}`;
    const d = new Date(s);
    if (isNaN(d)) return s;
    const p = n => String(n).padStart(2, "0");
    return `${p(d.getDate())}-${p(d.getMonth() + 1)}-${d.getFullYear()}`;
  }

  // Etiqueta del dispositivo lo mas cercana al modelo real posible:
  // 1) User-Agent Client Hints de alta entropia (modelo en Android/ChromeOS cuando el equipo lo expone, SO con version, navegador)
  // 2) Respaldo por patrones del UA clasico (el modelo Android va embebido tras el segmento "Android <ver>")
  async function deviceLabelAsync() {
    try {
      const ua = navigator.userAgent || "";
      let modelo = "", so = "", browser = "", browserVersion = "";
      try {
        const uad = navigator.userAgentData;
        if (uad && uad.getHighEntropyValues) {
          const h = await uad.getHighEntropyValues(["model", "platform", "platformVersion", "architecture", "bitness", "fullVersionList"]);
          if (h.model) modelo = String(h.model).trim();
          if (h.platform) {
            so = h.platform;
            const pv = String(h.platformVersion || "");
            const maj = parseInt(pv.split(".")[0] || "0", 10);
            if (h.platform === "Windows") so = maj >= 13 ? "Windows 11" : maj <= 9 ? "Windows 10" : "Windows";
            else if (h.platform === "Android" && pv) so = `Android ${pv.split(".")[0]}`;
            else if (h.platform === "macOS" && pv) so = `macOS ${pv.split(".").slice(0, 2).join(".")}`;
            else if (h.platform === "Chrome OS" && pv) so = `ChromeOS ${pv.split(".")[0]}`;
          }
          const list = (h.fullVersionList && h.fullVersionList.length ? h.fullVersionList : (uad.brands || h.brands || []));
          const pref = ["Microsoft Edge", "Google Chrome", "Samsung Internet", "Opera", "Brave", "Chromium"];
          const b = list.find(x => pref.includes(x.brand)) || list.find(x => !/not/i.test(x.brand));
          if (b) {
            browser = String(b.brand || "").replace("Microsoft ", "").replace("Google ", "");
            const bv = String(b.version || "").split(".")[0];
            if (bv && bv !== "0") browserVersion = bv;
          }
          if (uad.mobile) so = so ? `${so} móvil` : "Móvil";
        } else if (uad && uad.platform) {
          so = uad.platform;
        }
      } catch (e) {}
      if (!so || !modelo) {
        const paren = (ua.match(/\(([^)]+)\)/) || [])[1] || "";
        const segs = paren.split(";").map(s => s.trim()).filter(Boolean);
        const andIdx = segs.findIndex(s => /^Android\b/i.test(s));
        if (andIdx >= 0) {
          const ver = (segs[andIdx].match(/Android\s+([\d.]+)/i) || [])[1] || "";
          if (!so) so = ver ? `Android ${ver.split(".")[0]}` : "Android";
          if (!modelo) {
            const cand = segs.slice(andIdx + 1).map(s => s.replace(/\s+Build\/.*$/i, "").trim()).find(s => s && !/^(wv|mobile|safari|chrome|version)$/i.test(s));
            if (cand) modelo = cand;
          }
        }
        if (!so) so = /iPhone/.test(ua) ? "iPhone · iOS" : /iPad/.test(ua) ? "iPad · iOS" : /Windows/.test(ua) ? "Windows 10/11" : /Macintosh|Mac OS X/.test(ua) ? "macOS" : /CrOS/.test(ua) ? "ChromeOS" : /Linux/.test(ua) ? "Linux" : "";
        if (!modelo) modelo = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : "";
      }
      if (!browser) browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /SamsungBrowser\//.test(ua) ? "Samsung Internet" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Navegador";
      const scr = (window.screen && window.screen.width) ? `${window.screen.width}x${window.screen.height}` : "";
      const browserTxt = browserVersion ? `${browser} ${browserVersion}` : browser;
      return [modelo, so, browserTxt, scr].filter(Boolean).join(" · ").slice(0, 300) || "Dispositivo";
    } catch (e) { return deviceLabel(); }
  }

  function deviceLabel() {
    try {
      const ua = navigator.userAgent || "";
      const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Navegador";
      let modelo = "";
      const m = ua.match(/\(([^)]+)\)/);
      if (m) {
        const parts = m[1].split(";").map(s => s.trim()).filter(Boolean);
        const pick = parts.find(p => /Android|iPhone|iPad|SM-|Redmi|Pixel|Linux|Windows|Macintosh/i.test(p)) || parts[0] || "";
        modelo = pick.replace(/^Linux;\s*/i, "").trim();
      }
      const scr = (window.screen && window.screen.width) ? `${window.screen.width}x${window.screen.height}` : "";
      const so = /Android/i.test(ua) ? "Android" : /iPhone|iPad/i.test(ua) ? "iOS" : /Windows/i.test(ua) ? "Windows" : /Macintosh/i.test(ua) ? "macOS" : /Linux/i.test(ua) ? "Linux" : "";
      return [modelo, so, browser, scr].filter(Boolean).join(" · ").slice(0, 300) || "Dispositivo";
    } catch (e) { return "Dispositivo"; }
  }

  let _watchId = null;
  let _ultimaGeoReportada = null;
  function distanciaMetros(lat1, lon1, lat2, lon2) {
    const R = 6371000, rad = Math.PI / 180;
    const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }
  function detenerSeguimiento() {
    if (_watchId != null && navigator.geolocation) { try { navigator.geolocation.clearWatch(_watchId); } catch (e) {} }
    _watchId = null;
    _ultimaGeoReportada = null;
  }
  // --- Permiso de ubicacion: la app NUNCA lo pide sola. Si ya fue permitido, el seguimiento
  // es silencioso para siempre; si fue denegado o aun no se decide, solo se pide cuando el
  // repartidor toca el boton "Permitir ubicacion" (una sola vez por toque explicito). ---
  function geoEstadoGuardado() { try { return localStorage.getItem("me_geo_estado") || ""; } catch (e) { return ""; } }
  function geoGuardarEstado(est) { try { if (est) localStorage.setItem("me_geo_estado", est); } catch (e) {} }
  async function geoPermisoActual() {
    try {
      if (navigator.permissions && navigator.permissions.query) {
        const st = await navigator.permissions.query({ name: "geolocation" });
        if (st && st.state) { geoGuardarEstado(st.state); return st.state; }
      }
    } catch (e) {}
    return geoEstadoGuardado() || "prompt";
  }
  function actualizarChipGeo() {
    const btn = qs("#btn-geo"); if (!btn) return;
    const visible = !!state.session && !state.isAdmin;
    if (!visible) { btn.classList.add("hidden"); return; }
    const est = geoEstadoGuardado();
    if (est === "granted" && _watchId != null) { btn.classList.add("hidden"); return; }
    btn.classList.remove("hidden");
    btn.textContent = est === "denied" ? "Ubicación desactivada" : "Permitir ubicación";
    btn.title = est === "denied"
      ? "El permiso de ubicación está denegado en el navegador. Toca para ver cómo activarlo."
      : "Toca para permitir que la oficina vea tu ubicación en ruta (solo se pide al tocar este botón).";
  }
  function iniciarSeguimientoTiempoReal() {
    detenerSeguimiento();
    if (!navigator.geolocation || !state.session || state.isAdmin) return;
    try {
      _watchId = navigator.geolocation.watchPosition(pos => {
        if (!state.session) return;
        if (geoEstadoGuardado() !== "granted") geoGuardarEstado("granted");
        const c = pos.coords || {};
        const lat = c.latitude, lon = c.longitude;
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
        const ahora = Date.now();
        let enviar = !_ultimaGeoReportada;
        if (!enviar) {
          const dist = distanciaMetros(_ultimaGeoReportada.lat, _ultimaGeoReportada.lon, lat, lon);
          enviar = dist >= 30 || (ahora - _ultimaGeoReportada.ts >= 60000);
        }
        if (enviar) {
          _ultimaGeoReportada = { lat, lon, ts: ahora };
          API.reportarUbicacion({ pin: state.session.pin, latitud: lat, longitud: lon, precision: Math.round(c.accuracy || 0) }).catch(() => {});
        }
      }, (err) => {
        // Denegado en el navegador: se detiene y NO se vuelve a insistir solo (queda el boton manual)
        if (err && err.code === 1) { geoGuardarEstado("denied"); detenerSeguimiento(); actualizarChipGeo(); }
      }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
      actualizarChipGeo();
    } catch (e) {}
  }
  // Al entrar: solo se inicia el seguimiento si el permiso YA esta concedido. En prompt/denied
  // no se llama a watchPosition (eso dispararia el aviso del navegador en cada apertura).
  async function prepararSeguimiento() {
    if (!state.session || state.isAdmin || !navigator.geolocation) { actualizarChipGeo(); return; }
    const est = await geoPermisoActual();
    if (est === "granted") iniciarSeguimientoTiempoReal();
    else actualizarChipGeo();
    try {
      if (navigator.permissions && navigator.permissions.query) {
        navigator.permissions.query({ name: "geolocation" }).then(st => {
          st.onchange = () => { geoGuardarEstado(st.state); if (st.state === "granted") iniciarSeguimientoTiempoReal(); else { detenerSeguimiento(); actualizarChipGeo(); } };
        }).catch(() => {});
      }
    } catch (e) {}
  }
  // Unico punto donde se solicita el permiso: el toque explicito del boton.
  function pedirUbicacionManual() {
    if (!navigator.geolocation) { toast("Este dispositivo no tiene geolocalización.", 4000); return; }
    navigator.geolocation.getCurrentPosition(pos => {
      geoGuardarEstado("granted");
      iniciarSeguimientoTiempoReal();
      if (state.session && Number.isFinite(pos.coords?.latitude)) {
        _ultimaGeoReportada = { lat: pos.coords.latitude, lon: pos.coords.longitude, ts: Date.now() };
        API.reportarUbicacion({ pin: state.session.pin, latitud: pos.coords.latitude, longitud: pos.coords.longitude, precision: Math.round(pos.coords.accuracy || 0) }).catch(() => {});
      }
      toast("Ubicación activada. La oficina podrá verte en ruta.", 3500);
    }, (err) => {
      if (err && err.code === 1) {
        geoGuardarEstado("denied"); actualizarChipGeo();
        toast("Permiso denegado. Para activarlo: en la barra del navegador toca el candado (o los tres puntos) → Permisos → Ubicación → Permitir, y vuelve a tocar el botón.", 6500);
      } else {
        toast("No se pudo obtener tu ubicación ahora. Toca el botón de nuevo en un lugar con señal.", 4500);
      }
    }, { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 });
  }

  async function handleLogin() {
    const pin = qs("#pin").value.trim();
    qs("#login-error").textContent = "";
    if (!pin) { qs("#login-error").textContent = "Ingresa tu PIN."; return; }
    try {
      showLoading(true);
      const res = await API.login(pin, await deviceLabelAsync());
      if (!res || !res.ok) throw new Error(res && res.error || "PIN incorrecto o usuario inactivo.");
      state.session = { usuario: res.usuario, pin }; // PIN kept locally for simple auth; for mayor seguridad usar token emitido por backend
      state.puedeCobrarDeudas = !!(res.usuario && (res.usuario.puedeCobrarDeudas || res.usuario.esAdminMaestro));
      state.puedeVerDeudas = res.usuario?.puedeVerDeudas !== false;
      state.isAdmin = String(res.usuario?.rol || "").toUpperCase() === "ADMIN";
      saveSession();
      prepararSeguimiento();
      startLiveSync();
      if (state.isAdmin) await loadAdminDashboard();
      else await loadRoute();
      if (state.session?.usuario?.nombre) toast(`Hola, ${nombreCorto(state.session.usuario.nombre)}`, 4000);
    } catch (e) {
      qs("#login-error").textContent = e.message || String(e);
    } finally {
      showLoading(false);
    }
  }

  function logout() {
    try {
      if (state.session && state.session.pin) {
        const pinSal = state.session.pin;
        API.logout({ pin: pinSal }).then(res => { if (res && res.ok) toast("Sesión cerrada en este dispositivo. Ya puedes ingresar desde otro equipo.", 3200); }).catch(() => {});
      }
    } catch (e) {}
    detenerSeguimiento();
    state.session = null; state.route = null; state.entregas = []; state.current = null; state.debtsByClient = {}; state.deudores = []; state.puedeCobrarDeudas = false; state.puedeVerDeudas = true; state.sinPermisoDeudas = false; state.sinPermisoRuta = null; state.returnTo = "route"; state.debtBackTo = "deudores"; state.routeHistory = []; state.viewingHistory = false; state.rutaRecienteActiva = false; state.rutaRecienteFecha = null; state.activeRouteId = null; state.routeTotals = null; state.rutasHoy = []; state.autoventa = null;
    state.isAdmin = false; state.admin = { fecha: "", dashboard: null, deudas: [], movimientos: [], section: "dashboard", usuarios: [], vendedores: [], clientes: [] };
    state.cal = { rep: { cursor: todayISO().slice(0, 7), map: {} }, adm: { cursor: todayISO().slice(0, 7), map: {} } };
    closeAllModals();
    try { _minimized.clear(); renderMinBar(); sessionStorage.removeItem("me_minimized_v1"); } catch (e) {}
    try { saveSession(); sessionStorage.removeItem(ROUTE_CACHE_KEY); localStorage.removeItem("me_route_date"); localStorage.removeItem("me_admin_fecha"); } catch (e) {}
    const pin = qs("#pin"); if (pin) pin.value = "";
    resetPinEye("pin");
    const hist = qs("#history-panel"); if (hist) hist.classList.add("hidden");
    const search = qs("#search"); if (search) search.value = ""; const fq=qs("#f-q"); if(fq) fq.value=""; const fe=qs("#f-estado"); if(fe) fe.value="";
    const totals = qs("#route-totals"); if (totals) { totals.classList.add("hidden"); totals.innerHTML = ""; }
    const am = qs("#admin-msg"); if (am) { am.textContent = ""; am.className = "msg"; }
    qs("#subtitle").textContent = "Rutas y Cobranza";
    setView("login");
  }

  function applyRouteResponse(res, { silent } = {}) {
    state.route = res.ruta || null;
    state.autoventa = res.autoventa || null;
    if (state.route) state.route.autoventa = state.autoventa;
    state.entregas = Array.isArray(res.entregas) ? res.entregas : [];
    state.routeTotals = res.totales || null;
    if (Array.isArray(res.rutasHoy)) state.rutasHoy = res.rutasHoy;
    else if (res.ruta) state.rutasHoy = [{ idRuta: res.ruta.idRuta, fecha: res.ruta.fecha, conductor: res.ruta.conductor, hoja: res.ruta.hoja, estado: res.ruta.estado, totalEntregas: state.entregas.length }];
    if (res.deudasPorCliente) state.debtsByClient = { ...state.debtsByClient, ...res.deudasPorCliente };
    state.activeRouteId = state.route ? state.route.idRuta : null;
    state.sinPermisoRuta = res.sinPermiso || null;
    // Ruta reciente traida por fallback (abierta de un dia anterior): es trabajo vivo, no historial
    const estRes = String(res.ruta?.estado || "").toUpperCase();
    const esFinalizadaRes = estRes === "FINALIZADA" || estRes === "CERRADA";
    if (res.rutaReciente && res.ruta) { state.rutaRecienteActiva = !esFinalizadaRes; state.rutaRecienteFecha = res.ruta.fecha || null; }
    else if (!res.ruta || esFinalizadaRes || String(res.ruta?.fecha || "") !== String(state.rutaRecienteFecha || "")) { state.rutaRecienteActiva = false; state.rutaRecienteFecha = null; }
    const fRes = res.ruta?.fecha || res.fecha || null;
    if (fRes) { state.routeDate = fRes; const de=qs("#route-date"); if(de) de.value = fRes; try { localStorage.setItem("me_route_date", fRes); } catch (e) {} }
    else if (state.route?.fecha) { state.routeDate = state.route.fecha; const de=qs("#route-date"); if(de) de.value = state.route.fecha; }
    state.viewingHistory = String(state.routeDate || state.route?.fecha || todayISO()) !== String(todayISO());
    renderRoute();
    setView("route");
    // Calendar en segundo plano: no bloquea la primera vista de la ruta (carga rapida)
    if (window.requestIdleCallback) window.requestIdleCallback(() => loadCalendar("rep"), { timeout: 2500 });
    else setTimeout(() => loadCalendar("rep"), 350);
    if (silent) toast("Ruta actualizada");
  }

  function savedRouteDateLS() {
    try { const v = localStorage.getItem("me_route_date") || ""; return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : ""; } catch (e) { return ""; }
  }

  async function loadRoute(opts = {}) {
    if (!state.session) return setView("login");
    const silent = !!opts.silent;
    const quiet = !!opts.quiet; // refresco automatico en vivo: sin toast ni "Actualizando..."
    const dateEl = qs("#route-date");
    const fechaGuardada = savedRouteDateLS();
    const fecha = opts.fecha || (dateEl && dateEl.value) || state.routeDate || fechaGuardada || ((window.APP_CONFIG.DEFAULT_DATE === "today" || !window.APP_CONFIG.DEFAULT_DATE) ? todayISO() : window.APP_CONFIG.DEFAULT_DATE);
    state.routeDate = fecha;
    try { if (/^\d{4}-\d{2}-\d{2}$/.test(fecha)) localStorage.setItem("me_route_date", fecha); } catch (e) {}
    if (dateEl && !dateEl.value) dateEl.value = fecha;

    // Carga rápida: muestra cache de sesión mientras llega la red (solo si es de la misma fecha pedida)
    if (!silent) {
      const cached = loadRouteCache();
      const cacheSirve = cached && cached.ok && cached.ruta && (!fecha || cached.ruta.fecha === fecha);
      if (cacheSirve && !opts.fecha && !opts.idRuta) {
        applyRouteResponse(cached, {});
        showLoading(false); // ocultar spinner, refrescar en segundo plano
      } else {
        showLoading(true);
      }
    } else if (!quiet) {
      qs("#subtitle").textContent = "Actualizando...";
    }

    try {
      const paramsReq = { pin: state.session.pin, fecha };
      if (opts.idRuta) paramsReq.idRuta = opts.idRuta;
      else if (state.activeRouteId && !opts.forceToday && !opts.fecha) paramsReq.idRuta = state.activeRouteId;
      // Carga inicial (sin fecha explicita): si no hay ruta hoy, el servidor trae la abierta mas reciente
      if (!opts.fecha && !opts.idRuta) paramsReq.permitirReciente = true;
      const res = await API.getRouteToday(paramsReq);
      if (!res || !res.ok) throw new Error(res && res.error || "No se pudo cargar la ruta.");
      if (res.ruta) saveRouteCache(res);
      applyRouteResponse(res, { silent: silent && !quiet });
    } catch (e) {
      const msg = e.message || String(e);
      const esErrorRed = /conexión|conectarse|tardó demasiado|Network|Failed to fetch/i.test(msg);
      if (state.route && esErrorRed) {
        toast("Sin conexión: mostrando últimos datos", 2500);
      } else {
        if (!/ruta asignada/i.test(msg)) toast(msg, 4000);
        state.route = null; state.entregas = []; state.routeTotals = null; state.rutasHoy = []; state.activeRouteId = null;
        state.viewingHistory = String(state.routeDate || todayISO()) !== String(todayISO());
        renderRoute();
        setView("route");
      }
    } finally {
      showLoading(false);
    }
  }

  function isNoEntregaEstado(est) {
    const e = String(est || "").toUpperCase();
    return e === "REPROGRAMADO" || e === "RECHAZADO";
  }

  function isDebtOnly(e) {
    return state.returnTo === "deudores" || String((e || state.current || {}).idEntrega || "").startsWith("DEUDA_");
  }

  function getRouteTotals() {
    const st = state.routeTotals || {};
    if (state.routeTotals) {
      const ef = num(st.efectivo), ya = num(st.yape), tr = num(st.transferencia);
      const cobroEf = num(st.cobroDeudaEfectivo), cobroYa = num(st.cobroDeudaYape), cobroTr = num(st.cobroDeudaTransferencia);
      const tav = state.autoventa?.totales || {};
      const avEf = st.autoventaEfectivo != null ? num(st.autoventaEfectivo) : num(tav.efectivo);
      const avYa = st.autoventaYape != null ? num(st.autoventaYape) : num(tav.yape);
      const avTr = st.autoventaTransferencia != null ? num(st.autoventaTransferencia) : num(tav.transferencia);
      const avTotal = st.autoventaTotal != null ? num(st.autoventaTotal) : num(tav.totalVendido);
      return {
        bultos: roundMoney(num(st.bultos)), monto: roundMoney(num(st.monto)),
        ef: roundMoney(ef), ya: roundMoney(ya), tr: roundMoney(tr),
        cobroEf: roundMoney(cobroEf), cobroYa: roundMoney(cobroYa), cobroTr: roundMoney(cobroTr),
        entregasTotal: roundMoney(ef+ya+tr), cobroTotal: roundMoney(cobroEf+cobroYa+cobroTr),
        avEf: roundMoney(avEf), avYa: roundMoney(avYa), avTr: roundMoney(avTr), avTotal: roundMoney(avTotal), avNVentas: Number(st.autoventaNVentas ?? tav.nVentas ?? 0),
        totalEf: roundMoney(ef+cobroEf+avEf), totalYa: roundMoney(ya+cobroYa+avYa), totalTr: roundMoney(tr+cobroTr+avTr),
        general: roundMoney(st.recaudadoTotal != null ? num(st.recaudadoTotal) : (ef+ya+tr+cobroEf+cobroYa+cobroTr+avTotal))
      };
    }
    const t = { ef:0, ya:0, tr:0, cobroEf:0, cobroYa:0, cobroTr:0, bultos:0, monto:0 };
    state.entregas.forEach(e => {
      t.bultos += num(e.totB); t.monto += num(e.montoCobrar != null ? e.montoCobrar : e.totMont);
      t.ef += num(e.efectivo); t.ya += num(e.yape); t.tr += num(e.transferencia);
      t.cobroEf += num(e.cobroDeudaEfectivo); t.cobroYa += num(e.cobroDeudaYape); t.cobroTr += num(e.cobroDeudaTransferencia);
    });
    const r = (v) => roundMoney(v);
    t.bultos=r(t.bultos); t.monto=r(t.monto);
    t.ef=r(t.ef); t.ya=r(t.ya); t.tr=r(t.tr);
    t.cobroEf=r(t.cobroEf); t.cobroYa=r(t.cobroYa); t.cobroTr=r(t.cobroTr);
    t.entregasTotal = r(t.ef+t.ya+t.tr);
    t.cobroTotal = r(t.cobroEf+t.cobroYa+t.cobroTr);
    const tav2 = state.autoventa?.totales || {};
    t.avEf = r(num(tav2.efectivo)); t.avYa = r(num(tav2.yape)); t.avTr = r(num(tav2.transferencia));
    t.avTotal = r(num(tav2.totalVendido)); t.avNVentas = Number(tav2.nVentas || 0);
    t.totalEf = r(t.ef+t.cobroEf+t.avEf); t.totalYa = r(t.ya+t.cobroYa+t.avYa); t.totalTr = r(t.tr+t.cobroTr+t.avTr);
    t.general = r(t.totalEf+t.totalYa+t.totalTr);
    return t;
  }

  // Cuadro de caja preciso de la ruta: pedidos + cobro de deudas + autoventa (con detalle por producto), con TOTAL GENERAL A RENDIR
  function cuadreCajaHtml(ped, cob, avT, avCarga) {
    const m = (n) => money(roundMoney(num(n)));
    const tot = { efectivo: num(ped.efectivo) + num(cob.efectivo) + (avT ? num(avT.efectivo) : 0), yape: num(ped.yape) + num(cob.yape) + (avT ? num(avT.yape) : 0), transferencia: num(ped.transferencia) + num(cob.transferencia) + (avT ? num(avT.transferencia) : 0) };
    tot.total = tot.efectivo + tot.yape + tot.transferencia;
    const fila = (lbl, x) => `<tr><td>${lbl}</td><td class="r" data-label="Efectivo">${m(x.efectivo)}</td><td class="r" data-label="Yape">${m(x.yape)}</td><td class="r" data-label="Transferencia">${m(x.transferencia)}</td><td class="r" data-label="Total"><strong>${m(x.total)}</strong></td></tr>`;
    const prodHtml = Array.isArray(avCarga) && avCarga.length ? `<table class="cuadre-tabla" style="margin-top:8px"><thead><tr><th>Producto de autoventa</th><th class="c">Llevados</th><th class="c">Vendidos</th><th class="c">Quedan</th><th class="r">Monto vendido</th></tr></thead><tbody>${avCarga.map(it => `<tr><td>${esc(it.producto)}</td><td class="c" data-label="Llevados">${esc(it.cantidad)}</td><td class="c" data-label="Vendidos">${esc(it.cantidadVendida)}</td><td class="c" data-label="Quedan">${esc(it.quedan)}</td><td class="r" data-label="Monto vendido">${m(num(it.precioUnitario) * num(it.cantidadVendida))}</td></tr>`).join("")}</tbody></table>` : "";
    return `<div class="cuadre-titulo">Cuadre de caja de la ruta</div><table class="cuadre-tabla"><thead><tr><th>Concepto</th><th class="r">Efectivo</th><th class="r">Yape</th><th class="r">Transferencia</th><th class="r">Total</th></tr></thead><tbody>${fila("Pedidos", ped)}${fila("Cobro de deudas", cob)}${avT ? fila(`Autoventa (${esc(avT.nVentas || 0)} ventas)`, avT) : ""}<tr class="cuadre-total"><td>TOTAL GENERAL A RENDIR</td><td class="r" data-label="Efectivo">${m(tot.efectivo)}</td><td class="r" data-label="Yape">${m(tot.yape)}</td><td class="r" data-label="Transferencia">${m(tot.transferencia)}</td><td class="r" data-label="Total">${m(tot.total)}</td></tr></tbody></table>${prodHtml}`;
  }

  function renderRouteTotals() {
    const box = qs("#route-totals");
    if (!box) return;
    if (!state.route) { box.classList.add("hidden"); box.innerHTML = ""; return; }
    const t = getRouteTotals();
    const finalizada = routeIsFinalizada();
    const viewing = isViewingHistory();
    const isOldDate = String(state.route?.fecha || state.routeDate || todayISO()) !== String(todayISO()) && !state.rutaRecienteActiva;
    const fRutaT = String(state.route?.fecha || state.routeDate || todayISO());
    const relFechaT = fRutaT < String(todayISO()) ? "anterior" : (fRutaT > String(todayISO()) ? "futura" : "hoy");
    box.classList.remove("hidden");
    box.innerHTML = `
      <div class="totals-title">${relFechaT === "anterior" ? "Resumen de lo recaudado (fecha anterior)" : relFechaT === "futura" ? "Resumen de lo recaudado (fecha futura)" : (viewing ? "Resumen de lo recaudado (ruta anterior)" : (finalizada ? "Total recaudado (ruta finalizada)" : "Recaudado hasta ahora"))}</div>
      <div class="totals-grid">
        <div class="totals-cell"><span class="k">Bultos totales</span><strong>${esc(roundMoney(t.bultos))}</strong></div>
        <div class="totals-cell"><span class="k">Efectivo</span><strong>${money(t.totalEf)}</strong></div>
        <div class="totals-cell"><span class="k">Yape</span><strong>${money(t.totalYa)}</strong></div>
        <div class="totals-cell"><span class="k">Transferencia</span><strong>${money(t.totalTr)}</strong></div>
        <div class="totals-cell total"><span class="k">TOTAL GENERAL</span><strong>${money(t.general)}</strong></div>
      </div>
      <div class="totals-sub">
        <span>Pedidos: Efectivo ${money(t.ef)} · Yape ${money(t.ya)} · Transf. ${money(t.tr)} = <strong>${money(t.entregasTotal)}</strong></span>
        <span>Cobro deudas: Efectivo ${money(t.cobroEf)} · Yape ${money(t.cobroYa)} · Transf. ${money(t.cobroTr)} = <strong>${money(t.cobroTotal)}</strong></span>
        ${num(t.avTotal) > 0 ? `<span>Autoventa (${esc(t.avNVentas || 0)} ventas): Efectivo ${money(t.avEf)} · Yape ${money(t.avYa)} · Transf. ${money(t.avTr)} = <strong>${money(t.avTotal)}</strong></span>` : ""}
      </div>
      ${state.route?.cobrosTemporales && !state.puedeCobrarDeudas ? `<div class="muted small mt">Cobros de deudas activados temporalmente solo para esta ruta (hasta finalizarla).</div>` : ""}
      <div class="item-actions mt"><button type="button" id="btn-rep-cuadre" class="btn btn-light btn-small">Ver cuadre de caja</button></div>`;
    qs("#btn-rep-cuadre")?.addEventListener("click", () => {
      const tt = getRouteTotals();
      const avT2 = (num(tt.avTotal) > 0 || (state.autoventa?.carga || []).length) ? { efectivo: tt.avEf, yape: tt.avYa, transferencia: tt.avTr, total: tt.avTotal, nVentas: tt.avNVentas } : null;
      openInfoModal("Cuadre de caja de la ruta", `${state.route?.conductor || ""} · ${state.route?.hoja || state.route?.idRuta || ""} · ${fmtFechaCorta(state.route?.fecha || todayISO())}`, cuadreCajaHtml({ efectivo: tt.ef, yape: tt.ya, transferencia: tt.tr, total: tt.entregasTotal }, { efectivo: tt.cobroEf, yape: tt.cobroYa, transferencia: tt.cobroTr, total: tt.cobroTotal }, avT2, state.autoventa?.carga || []));
    });
  }

  function renderRoute() {
    const r = state.route;
    const setText = (id, txt) => { const el = qs("#" + id); if (el) el.textContent = txt; };

    const pickerWrap = qs("#route-picker-wrap");
    const picker = qs("#route-picker");
    if (pickerWrap && picker) {
      const rutasHoy = Array.isArray(state.rutasHoy) ? state.rutasHoy : [];
      const showPicker = rutasHoy.length > 1;
      pickerWrap.classList.toggle("hidden", !showPicker);
      if (showPicker) {
        picker.innerHTML = rutasHoy.map(rt => `<option value="${esc(rt.idRuta)}">${esc(rt.hoja || rt.idRuta)} · ${esc(rt.estado || "")} · ${esc(rt.totalEntregas || 0)} pedidos</option>`).join("");
        if (r?.idRuta) picker.value = String(r.idRuta);
      }
    }

    // La sesión puede haberse cerrado mientras la ruta estaba cargando: nunca debe romper el render
    const nombreSesion = state.session?.usuario?.nombre || "-";
    setText("route-conductor", r ? (r.conductor || nombreSesion) : nombreSesion);
    setText("route-fecha", fmtFechaCorta(r ? (r.fecha || state.routeDate || todayISO()) : (state.routeDate || todayISO())));
    setText("route-hoja", r ? `${r.hoja || ""} (${r.idRuta || ""})` : (state.sinPermisoRuta === "ANTIGUAS" ? "No tienes permiso para ver rutas antiguas. Contacta a oficina." : state.sinPermisoRuta === "FUTURAS" ? "No tienes permiso para ver rutas futuras. Contacta a oficina." : "No tienes una ruta asignada para esta fecha. Si crees que es un error, contacta a oficina."));

    const finalizada = routeIsFinalizada();
    const viewingHistory = isViewingHistory();
    const isOldDate = String(r?.fecha || state.routeDate || todayISO()) !== String(todayISO()) && !state.rutaRecienteActiva;
    const fRutaR = String(r?.fecha || state.routeDate || todayISO());
    const relFecha = fRutaR < String(todayISO()) ? "anterior" : (fRutaR > String(todayISO()) ? "futura" : "hoy");
    setText("subtitle", r ? (state.rutaRecienteActiva ? "Ruta pendiente de un día anterior" : relFecha === "anterior" ? "Ruta de fecha anterior (solo lectura)" : relFecha === "futura" ? "Ruta de fecha futura (solo lectura)" : (finalizada ? "Ruta finalizada" : "Ruta del día")) : "Sin ruta para la fecha seleccionada");

    const st = qs("#route-status");
    if (st) {
      if (state.rutaRecienteActiva && r) st.textContent = `Esta ruta quedó abierta del ${fmtFechaCorta(r.fecha)}. Puedes seguir trabajando en ella y finalizarla. Para ir a la ruta de hoy usa «Rutas de hoy».`;
      else if (relFecha === "anterior") st.textContent = "Estás viendo una ruta de una fecha anterior en modo solo consulta. No se pueden hacer modificaciones.";
      else if (relFecha === "futura") st.textContent = "Estás viendo una ruta de una fecha futura en modo solo consulta. No se pueden hacer modificaciones.";
      else if (viewingHistory) st.textContent = "Estás viendo otra ruta en modo solo consulta. No se pueden hacer modificaciones.";
      else if (finalizada) st.textContent = "Ruta finalizada: ya no puedes modificar cobros de pedidos. Solo queda disponible la consulta/cobro de deudores (si estás autorizado).";
      else st.textContent = "";
    }

    const btnFin = qs("#btn-finalizar-ruta");
    if (btnFin) {
      btnFin.disabled = !r || finalizada || isOldDate || viewingHistory;
      btnFin.textContent = isOldDate || viewingHistory ? "Solo lectura" : (finalizada ? "Ruta finalizada" : "Finalizar ruta");
    }
    renderAutoventaRep();

    const total = state.entregas.length;
    const pagados = state.entregas.filter(e => ["PAGADO", "ENTREGADO"].includes((e.estadoEntrega || "").toUpperCase())).length;
    const creditos = state.entregas.filter(e => ["CREDITO", "PARCIAL"].includes((e.estadoEntrega || "").toUpperCase())).length;
    const reprogramados = state.entregas.filter(e => String(e.estadoEntrega || "").toUpperCase() === "REPROGRAMADO").length;
    const rechazados = state.entregas.filter(e => String(e.estadoEntrega || "").toUpperCase() === "RECHAZADO").length;
    const pendientes = Math.max(0, total - pagados - creditos - reprogramados - rechazados);
    const rs = qs("#route-summary");
    if (rs) rs.innerHTML = `
      <span class="pill">Pedidos: ${total}</span>
      <span class="pill">Pagadas: ${pagados}</span>
      <span class="pill">Crédito/Parcial: ${creditos}</span>
      <span class="pill">Reprogramadas: ${reprogramados}</span>
      <span class="pill">Rechazadas: ${rechazados}</span>
      <span class="pill">Pendientes: ${pendientes}</span>`;

    // Franja inteligente: proxima parada, total por cobrar y deuda vencida de los clientes de la ruta
    const smartEl = qs("#route-smart");
    if (smartEl) {
      if (!r) { smartEl.classList.add("hidden"); smartEl.innerHTML = ""; }
      else {
        const pend = state.entregas.filter(e => !["PAGADO", "ENTREGADO", "RECHAZADO"].includes(String(e.estadoEntrega || "PENDIENTE").toUpperCase()));
        const prox = pend[0] || null;
        const porCobrar = roundMoney(pend.reduce((a, e) => a + Math.max(0, num(e.montoCobrar ?? e.totMont) - num(e.totalPagadoHoy)), 0));
        let deudaVenc = 0;
        for (const dc of Object.values(state.debtsByClient || {})) for (const it of (dc.items || [])) { if (it.fechaVencimiento && String(it.fechaVencimiento) < todayISO() && num(it.saldoPendiente) > 0) deudaVenc = roundMoney(deudaVenc + num(it.saldoPendiente)); }
        smartEl.classList.remove("hidden");
        smartEl.classList.toggle("warn", deudaVenc > 0);
        smartEl.innerHTML = prox
          ? `Siguiente parada: <strong>${esc(prox.cliente || "")}</strong>${prox.zona ? ` · Zona: ${esc(prox.zona)}` : ""} · Por cobrar en pendientes: <strong>${money(porCobrar)}</strong>${deudaVenc > 0 ? ` · <strong>Deuda vencida en tus clientes: ${money(deudaVenc)}</strong>` : ""}`
          : `Ruta al día: no quedan pendientes por cobrar.${deudaVenc > 0 ? ` Ojo: tus clientes tienen <strong>${money(deudaVenc)}</strong> en deuda vencida (revísala en Deudores).` : ""}`;
      }
    }
    renderRouteTotals();
    actualizarChipGeo();
    renderList();
  }

  function renderList() {
    const finalizada = routeIsFinalizada();
    const viewingHistory = isViewingHistory();
    const isOldDate = String(state.route?.fecha || state.routeDate || todayISO()) !== String(todayISO()) && !state.rutaRecienteActiva;
    const qEl = qs("#f-q") || qs("#search");
    const estEl = qs("#f-estado");
    const q = ((qEl && qEl.value) || "").toLowerCase().trim();
    const fEst = ((estEl && estEl.value) || "").toUpperCase().trim();
    const items = state.entregas.filter(e => {
      const est = String(e.estadoEntrega||"PENDIENTE").toUpperCase();
      if (fEst && est !== fEst) return false;
      if (!q) return true;
      return `${e.cliente||""} ${e.direccion||""}`.toLowerCase().includes(q);
    });
    const list = qs("#list");
    const empty = qs("#route-empty");
    if (empty) {
      if (items.length === 0) {
        empty.textContent = state.entregas.length === 0 ? "No se te asignaron pedidos para esta fecha. Si tu ruta fue otro día y quedó abierta, aparecerá sola al recargar." : "No hay resultados para tu búsqueda.";
        empty.classList.remove("hidden");
      } else {
        empty.classList.add("hidden");
      }
    }
    if(!list){return;} list.innerHTML = items.map(e => {
      const monto = e.montoCobrar != null ? e.montoCobrar : e.totMont;
      const pagado = e.totalPagadoHoy != null ? e.totalPagadoHoy : 0;
      const saldoCliente = (state.debtsByClient[e.idCliente] && state.debtsByClient[e.idCliente].saldoTotal) || e.saldoPendienteCliente || 0;
      const bultos = e.totB != null && e.totB !== "" ? roundMoney(num(e.totB)) : null;
            const orden = (e.row != null && e.row !== "") ? Number(e.row) : (items.indexOf(e) + 1);
        return `<div class="item" data-id="${esc(e.idEntrega || e.row)}">
        <div class="item-head">
          <div style="display:flex;gap:10px;align-items:flex-start">
            <div class="route-order-badge">${esc(orden)}</div>
            <div>
              <div class="item-name">${esc(e.cliente || "(Sin cliente)")}</div>
              <div class="item-addr">${esc([e.direccion, e.zona ? ('Zona: ' + e.zona) : '', e.telefono ? ('Tel: ' + e.telefono) : ''].filter(Boolean).join(' · ') || "Sin dirección")}</div>
            </div>
          </div>
          ${badgeEstado(e.estadoEntrega || "PENDIENTE")}
        </div>
        <div class="item-meta">
          ${e.esSoloCobro ? `<div><span class="label">Tipo:</span> <strong>SOLO COBRO</strong></div>` : `<div><span class="label">Cobrar:</span> <strong>${money(monto)}</strong></div>`}
          ${bultos !== null ? `<div><span class="label">Bultos:</span> <strong>${esc(bultos)}</strong></div>` : ""}
          <div><span class="label">Pagado hoy:</span> <strong>${money(pagado)}</strong></div>
          ${saldoCliente > 0 ? `<div><span class="label">Deuda cliente:</span> <strong>${money(saldoCliente)}</strong></div>` : ""}
        </div>
        <div class="item-actions"><button class="btn btn-primary" data-open="${esc(e.idEntrega || e.row)}">${finalizada || viewingHistory || isOldDate ? "Ver detalle" : "Abrir pedido"}</button></div>
      </div>`;
    }).join("");

    qsa("[data-open]", list).forEach(btn => btn.addEventListener("click", () => openDetail(btn.getAttribute("data-open"), "route")));
    list.querySelectorAll(".item[data-id]").forEach(it => it.addEventListener("click", (ev) => {
      if (ev.target.closest("button,a,input,select,textarea")) return;
      openDetail(it.getAttribute("data-id"), "route");
    }));
  }

  function findEntrega(id) {
    return state.entregas.find(e => String(e.idEntrega || e.row) === String(id));
  }


  // Pago: al tocar un campo en 0 se limpia para escribir comodo; si queda vacio al salir, vuelve el 0
  function bindZeroClear(el) {
    if (!el || el.dataset.zeroBound) return;
    el.dataset.zeroBound = "1";
    const onFocusZero = () => { const v = String(el.value || "").trim(); if (v === "0" || v === "0.0" || v === "0.00") el.value = ""; };
    el.addEventListener("focus", onFocusZero);
    el.addEventListener("focusin", onFocusZero);
    el.addEventListener("blur", () => { if (!String(el.value || "").trim()) el.value = "0"; });
  }

  function applyDetailMode() {
    const isDebtMode = state.returnTo === "deudores";
    const isAdminEdit = state.returnTo === "admin" && !!state.isAdmin;
    const routeDate = String(state.route?.fecha || state.routeDate || todayISO());
    const isNotTodayRoute = routeDate !== String(todayISO());
    const routeReadOnly = (isViewingHistory() || (isNotTodayRoute && !isAdminEdit)) && !isDebtMode;
    const locked = (routeIsFinalizada() || routeReadOnly) && !isDebtMode;
    const canDebt = (state.returnTo === "deudores" ? !!state.puedeCobrarDeudas : puedeCobrarEnRuta()) && !routeReadOnly;
    const est = String(qs("#estado-entrega")?.value || "PENDIENTE").toUpperCase();
    const noEntrega = isNoEntregaEstado(est);
    const tog = (id, hide) => { const el = qs("#"+id); if (el) el.classList.toggle("hidden", !!hide); };
    const setDis = (id, dis) => { const el = qs("#"+id); if (el) el.disabled = !!dis; };
    const setTxt = (id, txt) => { const el = qs("#"+id); if (el) el.textContent = txt; };

    tog("pago-card", isDebtMode || !!state.current?.esSoloCobro || noEntrega);
    // El detalle del pedido (original + agregados) solo existe en un pedido normal: en solo cobro y en Deudores no hay pedido que desglosar
    tog("btn-toggle-detalle-pedido", isDebtMode || !!state.current?.esSoloCobro);
    if (isDebtMode || state.current?.esSoloCobro) qs("#detalle-pedido-top")?.classList.add("hidden");
    // Crédito y descuento son opcionales: solo se ocultan cuando no aplican; se abren desde su chip/botón
    if (isDebtMode || noEntrega || state.current?.esSoloCobro) qs("#credito-card")?.classList.add("hidden");
    tog("obs-card", isDebtMode);
    tog("debts-card", true); // La informacion de deudas vive en "Cobro de deudas anteriores" (sin duplicados)
    // En un cobro SÍ se muestra el monto (la deuda total del cliente), no se oculta
    tog("detail-monto-wrap", isDebtMode);
    tog("detail-bultos-wrap", isDebtMode || !!state.current?.esSoloCobro);
    const montoLbl = qs("#detail-monto-label"); if (montoLbl) montoLbl.textContent = state.current?.esSoloCobro ? "Deuda total del cliente" : "Monto a cobrar";
    tog("detail-estado-wrap", isDebtMode);
    const agCard = qs("#agregados-card"); if (agCard) agCard.classList.toggle("hidden", isDebtMode || !!state.current?.esSoloCobro || !state.isAdmin);
    const agRead = qs("#detail-agregados-readonly");
    // El desglose vive arriba, en su botón desglosable (esta tarjeta antigua ya no se usa)
    if (agRead) agRead.classList.add("hidden");
    if (isDebtMode || state.current?.esSoloCobro || noEntrega) qs("#ajuste-wrap")?.classList.add("hidden");
    tog("reprogramacion-wrap", isDebtMode || est !== "REPROGRAMADO");
    const fr = qs("#fecha-reprogramacion");
    if (fr) { if (!fr.value) { const d=new Date(todayISO()+"T12:00:00Z"); d.setUTCDate(d.getUTCDate()+1); fr.value = d.toISOString().slice(0,10); } fr.min = todayISO(); }

    // Deshabilitar/habilitar campos
    const pagoDis = locked || isDebtMode || noEntrega;
    setDis("p-efectivo", pagoDis); setDis("p-yape", pagoDis); setDis("p-transferencia", pagoDis); setDis("p-recibido", pagoDis);
    ["p-efectivo", "p-yape", "p-transferencia"].forEach(id => bindZeroClear(qs("#" + id)));
    setDis("genera-deuda", locked || isDebtMode || noEntrega); setDis("vence-deuda", locked || isDebtMode || noEntrega);
    setDis("adj-tipo", pagoDis); setDis("adj-monto", pagoDis); setDis("adj-motivo", pagoDis);
    setDis("p-vuelto", pagoDis); setDis("p-vuelto-via", pagoDis); setDis("p-vuelto-nota", pagoDis);
    const pvEl = qs("#p-vuelto"); if (pvEl && !pvEl.dataset.vBound) { pvEl.dataset.vBound = "1"; pvEl.addEventListener("input", () => { pvEl.dataset.manual = "1"; }); }
    ["adj-tipo", "adj-monto", "adj-motivo"].forEach(id => { const el = qs("#" + id); if (el && !el.dataset.adjBound) { el.dataset.adjBound = "1"; el.addEventListener("input", updateCalcs); el.addEventListener("change", updateCalcs); } });
    setDis("estado-entrega", locked || isDebtMode || !!state.current?.esSoloCobro); setDis("observacion", locked || isDebtMode); setDis("fecha-reprogramacion", locked || isDebtMode);
    // Observacion con texto: negrita + acento lateral para que resalte en el detalle
    const obEl = qs("#observacion");
    if (obEl) {
      obEl.classList.toggle("obs-filled", !!String(obEl.value || "").trim());
      if (!obEl.dataset.boldBound) { obEl.dataset.boldBound = "1"; obEl.addEventListener("input", () => obEl.classList.toggle("obs-filled", !!String(obEl.value || "").trim())); }
    }

    // Botón guardar
    const btn = qs("#btn-save");
    if (btn) {
      const soloCobro = !!state.current?.esSoloCobro && !isDebtMode;
      btn.disabled = soloCobro ? (locked || !canDebt) : (isDebtMode ? (!canDebt || routeReadOnly) : locked);
      btn.textContent = soloCobro ? (canDebt ? "Registrar cobro de deuda" : "Sin permiso para cobrar deudas") : (isDebtMode ? (canDebt ? "Registrar abono de deuda" : "Sin permiso para cobrar deudas") : (locked ? "Ruta bloqueada" : "Guardar y sincronizar"));
    }

    // Mensaje informativo
    const box = qs("#debt-permission-msg");
    if (box) {
      if (isDebtMode) {
        box.classList.toggle("hidden", !!canDebt);
        box.textContent = canDebt ? "" : "Solo el administrador puede autorizar el cobro de deudas.";
      } else if (noEntrega) {
        box.classList.remove("hidden");
        box.textContent = est === "REPROGRAMADO"
          ? "Pedido reprogramado: no registra cobro ni deuda nueva. Indica el motivo y la nueva fecha; al guardar se moverá automáticamente a esa ruta/fecha."
          : "Pedido rechazado: no registra cobro ni deuda nueva. Indica el motivo.";
      } else if (routeReadOnly) {
        box.classList.remove("hidden");
        box.textContent = routeIsFinalizada() ? "Esta ruta está finalizada. Solo lectura." : "Solo puedes registrar/editar rutas del día actual. Esta ruta está en modo consulta.";
      } else {
        box.classList.add("hidden");
        box.textContent = "";
      }
    }

    // En reprogramado/rechazado no hay cobro: la tarjeta se oculta y los montos digitados se limpian
    if (noEntrega && !isDebtMode) {
      qs("#cobro-deuda-card")?.classList.add("hidden");
      ["cd-efectivo","cd-yape","cd-transferencia","cd-recibido","cd-sindeuda-monto","cd-vuelto-via","cd-vuelto-nota"].forEach(id => { const el = qs("#" + id); if (el) el.value = ""; });
      qsa(".cd-monto, .cdpv-monto").forEach(i => { i.value = ""; i.dataset.manual = ""; });
      qsa(".cd-sel, .cdpv-sel").forEach(ch => { ch.checked = false; });
    }
    // Campos de cobro deudas
    const cdDis = !canDebt || noEntrega;
    qsa(".cd-monto").forEach(i => i.disabled = cdDis);
    qsa(".cdpv-monto, .cdpv-sel").forEach(i => i.disabled = cdDis);
    setDis("btn-ajuste-toggle", pagoDis || !!state.current?.esSoloCobro);
    setDis("cd-sindeuda-monto", cdDis);
    const sdEl = qs("#cd-sindeuda-monto");
    if (sdEl && !sdEl.dataset.calcBound) { sdEl.dataset.calcBound = "1"; sdEl.addEventListener("input", () => updateCalcs()); }
    setDis("cd-efectivo", cdDis); setDis("cd-yape", cdDis); setDis("cd-transferencia", cdDis); setDis("cd-recibido", cdDis);

    // Admin agregados
    // Un cobro no lleva agregados: su botón del pie no se muestra (antes quedaba visible y no hacía nada)
    const adminAgDis = !(state.isAdmin && !locked && !isDebtMode && !state.current?.esSoloCobro);
    ["ag-base-bultos","ag-base-monto","btn-add-agregado"].forEach(id=>setDis(id, adminAgDis));
    const agBottom = qs("#btn-add-agregado-bottom"); if (agBottom) agBottom.classList.toggle("hidden", adminAgDis);
    qsa(".ag-desc,.ag-bultos,.ag-monto,.ag-remove").forEach(i=>i.disabled = adminAgDis);

    updateCalcs();
    if (!noEntrega) actualizarVisibilidadCobro();
  }

  // Reset unico de la visita al abrir (detalle de ruta y Deudores): ningun resto del cliente anterior
  function resetDetailChrome() {
    const destSel = qs("#cd-destino-abono"); if (destSel) destSel.value = "AUTO";
    const otrasChk = qs("#cd-incluir-otras"); if (otrasChk) otrasChk.checked = false;
    resetMetodoChips();
    resetOpcionesPago();
    const detTop = qs("#detalle-pedido-top"); if (detTop) detTop.classList.add("hidden");
    const bDet = qs("#btn-toggle-detalle-pedido");
    if (bDet) { bDet.setAttribute("aria-expanded", "false"); bDet.classList.remove("abierto"); const s = bDet.querySelector("span"); if (s) s.textContent = "Ver detalle del pedido"; }
    qs("#cobro-deuda-card")?.classList.add("hidden");
    const pvBlock = qs("#cobro-pv-block"); if (pvBlock) pvBlock.classList.add("hidden");
    const pvList = qs("#cobro-pv-detail-list"); if (pvList) pvList.innerHTML = "";
    const cobSub = qs("#cobro-subtitle");
    if (cobSub) cobSub.textContent = "Ingresa el pago (Efectivo/Yape/Transferencia). La app lo reparte automáticamente a las deudas más antiguas; si quieres, ajusta el monto de una deuda o de una cuota PRE VENTAS.";
    ["cd-efectivo","cd-yape","cd-transferencia","cd-recibido","cd-sindeuda-monto","p-recibido","p-vuelto","p-vuelto-via","p-vuelto-nota","cd-vuelto-via","cd-vuelto-nota"].forEach(id => { const el = qs("#" + id); if (el) el.value = ""; });
    const cdl = qs("#cobro-deudas-list"); if (cdl) cdl.textContent = "Sin deudas pendientes.";
  }

  async function openDetail(id, from = "route") {
    const e = findEntrega(id);
    if (!e) { toast("No se encontró la entrega seleccionada.", 3500); return; }
    state.current = e;
    if (e.idCliente) delete _dvCache[String(e.idCliente)];
    // Cada visita arranca limpia: destino automático, detalle plegado y cobro oculto hasta saber si hay algo que cobrar
    resetDetailChrome();
    state.returnTo = from;
    const dc=qs("#detail-cliente"); if(dc) dc.textContent = e.cliente || "(Sin cliente)";
    const dm=qs("#detail-meta"); if(dm) {
      const parts = [e.direccion || "", e.zona ? `Zona: ${e.zona}` : "", e.telefono ? `Tel: ${e.telefono}` : "", e.vend ? `Vend: ${e.vend}` : "", `ID Cliente: ${e.idCliente || "-"}`].filter(Boolean);
      if (e.esSoloCobro) parts.push(`SOLO COBRO${e.idDeudaCobro ? ": " + etiquetaCobroEntrega(e) : ""}`);
      dm.textContent = parts.join(" · ");
    }
    const monto = e.montoCobrar != null ? e.montoCobrar : e.totMont;
    const dmo=qs("#detail-monto"); if(dmo) dmo.textContent = money(monto);
    const bultosWrap = qs("#detail-bultos-wrap");
    if (bultosWrap) bultosWrap.classList.toggle("hidden", state.returnTo === "deudores");
    const bultosEl = qs("#detail-bultos");
    if (bultosEl) bultosEl.textContent = (e.totB != null && e.totB !== "") ? String(roundMoney(num(e.totB))) : "-";
    const de=qs("#detail-estado"); if(de) de.innerHTML = badgeEstado(e.estadoEntrega || "PENDIENTE");

    const pe=qs("#p-efectivo"); if(pe) pe.value = e.efectivo != null ? e.efectivo : "";
    const py=qs("#p-yape"); if(py) py.value = e.yape != null ? e.yape : "";
    const pt=qs("#p-transferencia"); if(pt) pt.value = e.transferencia != null ? e.transferencia : "";
    // Los chips reflejan lo YA pagado (si pagó Yape, su chip viene activo y visible; nada queda en inputs ocultos)
    {
      let algunoPago = false;
      [["efectivo", e.efectivo], ["yape", e.yape], ["transferencia", e.transferencia]].forEach(([m, v]) => {
        const ch = qs(`#p-metodos-chips [data-metodo="${m}"]`);
        const on = num(v) > 0;
        if (on) algunoPago = true;
        if (ch) ch.classList.toggle("active", on);
      });
      if (!algunoPago) qs('#p-metodos-chips [data-metodo="efectivo"]')?.classList.add("active");
      _syncMetodosPago?.();
    }
    const pr=qs("#p-recibido"); if(pr) pr.value = "";
    const ob=qs("#observacion"); if(ob) ob.value = e.observacion || "";
    const ee=qs("#estado-entrega");
    if(ee) {
      // Opciones segun el tipo de visita: un pedido normal no ofrece "Solo cobro" y un solo cobro no ofrece estados de pedido
      ee.innerHTML = e.esSoloCobro
        ? `<option value="SOLO_COBRO">Solo cobro</option>`
        : `<option value="PENDIENTE">Pendiente</option><option value="ENTREGADO">Entregado (pagado)</option><option value="CREDITO">Crédito / Deuda</option><option value="REPROGRAMADO">Reprogramado (otro día / cliente ausente)</option><option value="RECHAZADO">Rechazó pedido (ya no quiere)</option>`;
      const mapEst = { PAGADO: "ENTREGADO", PARCIAL: "CREDITO", NO_ENTREGADO: "PENDIENTE" };
      const estRaw = e.esSoloCobro ? "SOLO_COBRO" : (e.estadoEntrega || "PENDIENTE").toUpperCase();
      ee.value = mapEst[estRaw] || estRaw;
    }
    const vd=qs("#vence-deuda"); if(vd) vd.value = e.venceDeuda || "";
    const frp=qs("#fecha-reprogramacion"); if(frp){ const d=new Date(todayISO()+"T12:00:00Z"); d.setUTCDate(d.getUTCDate()+1); frp.value = (e.fechaReprogramacion || d.toISOString().slice(0,10)); }
    const gd=qs("#genera-deuda"); if(gd) gd.checked = !!String(e.idDeudaGenerada || "").trim() || !!(e.deudaGeneradaHoy && Number(e.deudaGeneradaHoy) > 0) || (e.estadoEntrega || "").toUpperCase() === "CREDITO";
    // El chip Crédito refleja si esta entrega ya tiene saldo como deuda
    const chipCredito = qs('#p-metodos-chips [data-metodo="credito"]'); if (chipCredito) chipCredito.classList.toggle("active", !!gd?.checked);
    qs("#credito-card")?.classList.toggle("hidden", !gd?.checked);
    // Ya cobrado en esta entrega se muestra como aviso: los campos de cobro quedan vacios y lo nuevo se SUMA (no se duplica)
    const yaCobrado = roundMoney(num(e.cobroDeudaAnterior));
    const cde=qs("#cd-efectivo"); if(cde) cde.value = "";
    const cdy=qs("#cd-yape"); if(cdy) cdy.value = "";
    const cdt=qs("#cd-transferencia"); if(cdt) cdt.value = "";
    const cdr=qs("#cd-recibido"); if(cdr) cdr.value = "";
    const cdsd=qs("#cd-sindeuda-monto"); if(cdsd) cdsd.value = "";
    const cobSub=qs("#cobro-subtitle");
    if (cobSub) cobSub.innerHTML = yaCobrado > 0
      ? `Ya cobrado en esta entrega: <strong>${money(yaCobrado)}</strong> (Ef ${money(num(e.cobroDeudaEfectivo))} · Yape ${money(num(e.cobroDeudaYape))} · Transf. ${money(num(e.cobroDeudaTransferencia))}). Si el cliente paga MÁS, ingrésalo abajo: se suma a lo registrado, nunca se duplica.`
      : "Ingresa el pago (Efectivo/Yape/Transferencia). La app lo reparte automáticamente a las deudas más antiguas; si quieres, ajusta el monto de una deuda.";
    const adjT=qs("#adj-tipo"); if(adjT) adjT.value = e.ajusteTipo || (num(e.ajusteMonto) > 0 ? "CORRECCION" : num(e.ajusteMonto) < 0 ? "DESCUENTO" : "");
    const adjM=qs("#adj-monto"); if(adjM) adjM.value = num(e.ajusteMonto) ? Math.abs(num(e.ajusteMonto)) : "";
    const adjMo=qs("#adj-motivo"); if(adjMo) adjMo.value = e.ajusteMotivo || "";
    // Si este pedido YA tiene ajuste guardado, su bloque viene abierto y visible (y al cerrarlo se restaura, no se borra)
    {
      const wAj = qs("#ajuste-wrap");
      const hayAj = !!adjT?.value || num(e.ajusteMonto) !== 0;
      if (wAj) {
        if (hayAj) wAj.dataset.guardado = JSON.stringify({ tipo: adjT?.value || "", monto: adjM?.value || "", motivo: adjMo?.value || "" });
        else delete wAj.dataset.guardado;
        wAj.classList.toggle("hidden", !hayAj);
        const bAj = qs("#btn-ajuste-toggle"); if (bAj) bAj.textContent = hayAj ? "− Descuento / corrección de precio" : "+ Descuento / corrección de precio";
      }
    }
    const pv2=qs("#p-vuelto"); if(pv2){ pv2.value = num(e.vueltoMonto) ? num(e.vueltoMonto) : ""; delete pv2.dataset.manual; }
    const pvv=qs("#p-vuelto-via"); if(pvv) pvv.value = e.vueltoVia === "REPARTIDOR_EFECTIVO" ? "EFECTIVO" : (e.vueltoVia || "");
    const pvn=qs("#p-vuelto-nota"); if(pvn) pvn.value = e.vueltoNota || "";
    const prr=qs("#p-recibido"); if(prr && e.recibidoEfectivo != null) prr.value = e.recibidoEfectivo;
    const sm=qs("#save-msg"); if(sm){sm.textContent=""; sm.className="msg";}

    const agData = { baseBultos: num(e.baseBultos ?? e.totB ?? 0), baseMonto: num(e.baseMonto ?? e.montoCobrar ?? e.totMont ?? 0), items: Array.isArray(e.agregados)?e.agregados:[], totB: e.totB, montoCobrar: e.montoCobrar, totMont: e.totMont };
    if (typeof renderAgregadosUI === "function") renderAgregadosUI(agData);
    renderAgregadosBreakdown({ baseBultos: agData.baseBultos, baseMonto: agData.baseMonto, items: agData.items, totalBultos: num(e.totB), totalMonto: num(e.montoCobrar ?? e.totMont), ajusteMonto: num(e.ajusteMonto || 0), ajusteTipo: e.ajusteTipo || '', ajusteMotivo: e.ajusteMotivo || '' });

    applyDetailMode();
    updateCalcs();
    openDetailModal();
    await loadDebtsForCurrent();
  }

  async function finalizarRutaActual() {
    if (!state.route) return;
    const t = getRouteTotals();
    const tav = state.autoventa?.totales || {};
    const montoAv = roundMoney(num(tav.totalVendido));
    const resumen = `Pedidos: Efectivo ${money(t.ef)} · Yape ${money(t.ya)} · Transf. ${money(t.tr)} = ${money(t.entregasTotal)}\nCobro de deudas: Efectivo ${money(t.cobroEf)} · Yape ${money(t.cobroYa)} · Transf. ${money(t.cobroTr)} = ${money(t.cobroTotal)}${montoAv > 0 ? `\nAutoventa (${tav.nVentas || 0} ventas): Efectivo ${money(t.avEf)} · Yape ${money(t.avYa)} · Transf. ${money(t.avTr)} = ${money(montoAv)}` : ""}\nTOTAL GENERAL A RENDIR: ${money(t.general)}`;
    if (!confirm(`¿Finalizar la ruta?\n\nTotal recaudado:\n${resumen}\n\nDespués de finalizar no podrás modificar cobros de entregas.`)) return;
    try {
      showLoading(true);
      const res = await API.finalizarRuta({ pin: state.session.pin, ruta: { idRuta: state.route.idRuta } });
      if (!res || !res.ok) throw new Error(res && res.error || "No se pudo finalizar la ruta.");
      toast(`Ruta finalizada. Total a rendir: ${money(t.general)}`, 4000);
      await loadRoute();
      loadCalendar("rep", { force: true });
    } catch (e) {
      toast(e.message || String(e), 4000);
    } finally { showLoading(false); }
  }

  async function loadDeudores() {
    if (!state.session) return;
    const msg = qs("#deudores-status");
    msg.textContent = "Cargando deudores..."; msg.className = "msg muted";
    setView("deudores");
    try {
      const res = await API.listDeudores({ pin: state.session.pin });
      if (!res || !res.ok) throw new Error(res && res.error || "No se pudieron cargar los deudores.");
      state.deudores = Array.isArray(res.deudores) ? res.deudores : [];
      state.puedeCobrarDeudas = !!res.puedeCobrarDeudas || !!state.session?.usuario?.esAdminMaestro;
      state.sinPermisoDeudas = !!res.sinPermisoDeudas;
      if (res.sinPermisoDeudas) state.puedeVerDeudas = false;
      renderDeudores();
    } catch (e) {
      msg.textContent = e.message || String(e); msg.className = "msg err";
      toast(e.message || String(e), 4000);
    }
  }

  function renderDeudores() {
    const q = ((qs("#search-deudores")?.value || "") || "").toLowerCase().trim();
    const items = state.deudores.filter(d => !q || `${d.clienteNombre||""} ${d.idCliente||""} ${d.direccion||""}`.toLowerCase().includes(q));
    qs("#deudores-empty").classList.toggle("hidden", items.length !== 0);
    const can = state.puedeCobrarDeudas;
    qs("#deudores-status").textContent = state.sinPermisoDeudas ? "No tienes permiso para ver deudas. Contacta al administrador." : (can ? "Autorizado para cobrar deudas." : "Solo consulta: no tienes autorización para cobrar deudas.");
    qs("#deudores-status").className = "msg " + (can ? "ok" : "err");
    qs("#deudores-list").innerHTML = items.map(d => `
      <div class="item">
        <div class="item-head">
          <div>
            <div class="item-name">${esc(d.clienteNombre || d.idCliente)}</div>
            <div class="item-addr">${esc(d.direccion || d.zona || "")} - ID: ${esc(d.idCliente || "-")}${d.telefono ? ` - Tel: ${esc(d.telefono)}` : ""}</div>
          </div>
          <span class="badge st-CREDITO" title="Total del cliente: deuda de ruta + PRE VENTA">${money(roundMoney(num(d.saldoTotal) + num(d.saldoPreventa)))}</span>
        </div>
        <div class="item-meta"><div><span class="label">Deudas de ruta:</span> <strong>${(d.deudas||[]).length}</strong></div>${num(d.saldoPreventa) > 0 ? `<div><span class="label">PRE VENTA:</span> <strong>${money(d.saldoPreventa)}</strong> · ${esc(d.nPreventa || 0)} cuota(s)</div>` : ""}${d.vendedorNombre ? `<div><span class="label">Vendedor:</span> <strong>${esc(d.vendedorNombre)}</strong></div>` : ""}</div>
        <div class="item-actions"><button class="btn ${can ? "btn-primary":"btn-light"}" data-deudor="${esc(d.idCliente)}">${can ? "Cobrar" : "Ver"}</button><button class="btn btn-light" data-cuenta="${esc(d.idCliente)}">Ver deudas</button>${can ? `<button class="btn btn-light" data-deuda-manual="${esc(d.idCliente)}">+ Deuda anterior</button>` : ""}</div>
      </div>`).join("");
    qsa("[data-deudor]").forEach(btn => btn.addEventListener("click", () => openDeudor(btn.getAttribute("data-deudor"))));
  }

  // Deudas se precargan en getRouteToday (deudasPorCliente); no se hace prefetch extra por cliente.

  async function openDeudor(idCliente, from = "deudores") {
    const d = state.deudores.find(x => String(x.idCliente) === String(idCliente));
    if (!d) return;
    state.current = { idEntrega: "DEUDA_"+idCliente, row: 0, idCliente: d.idCliente, cliente: d.clienteNombre, direccion: d.direccion || d.zona || "", telefono: d.telefono || "", montoCobrar: 0, estadoEntrega: "PENDIENTE", observacion: "" };
    state.returnTo = "deudores";
    state.debtBackTo = from === "admin" ? "admin" : "deudores";
    if (d.idCliente) delete _dvCache[String(d.idCliente)];
    resetDetailChrome();
    qs("#cobro-deuda-card")?.classList.add("hidden");
    qs("#detail-cliente").textContent = d.clienteNombre || d.idCliente;
    qs("#detail-meta").textContent = `${d.direccion || d.zona || ""}${(d.direccion || d.zona) ? " · " : ""}ID: ${d.idCliente}${d.telefono ? " · Tel: "+d.telefono : ""} · Saldo de ruta: ${money(d.saldoTotal)}${num(d.saldoPreventa) > 0 ? ` · Saldo PRE VENTA: ${money(d.saldoPreventa)}` : ""}`;
    qs("#detail-monto").textContent = money(0);
    qs("#detail-estado").innerHTML = badgeEstado("CREDITO");
    ["p-efectivo","p-yape","p-transferencia","p-efectivo-recibido","cd-efectivo","cd-yape","cd-transferencia","cd-sindeuda-monto","cd-efectivo-recibido"].forEach(id => { const el = qs("#"+id); if (el) el.value = ""; });
    qs("#observacion").value = ""; qs("#estado-entrega").value = "PENDIENTE"; qs("#vence-deuda").value = ""; qs("#genera-deuda").checked = false;
    const sm=qs("#save-msg"); if(sm){sm.textContent=""; sm.className="msg";}
    state.debtsByClient[d.idCliente] = { saldoTotal: d.saldoTotal, items: d.deudas || [] };
    if (typeof renderAgregadosUI === "function") renderAgregadosUI({ baseBultos:0, baseMonto:0, items:[], totB:0, montoCobrar:0 });
    applyDetailMode();
    renderDebts(state.debtsByClient[d.idCliente]);
    updateCalcs();
    openDetailModal();
    // Deudas de PRE VENTAS del mismo cliente (también se cobran desde aquí)
    try { await loadPvCobrosDetalle(d.idCliente); } catch (e) { console.warn("cuotas PV deudores", e); }
  }

  async function loadDebtsForCurrent() {
    const e = state.current;
    if (!e || !e.idCliente) {
      const dl=qs("#debts-list"); if(dl) dl.textContent="Cliente sin ID_CLIENTE; no se pueden asociar deudas.";
      const cdl=qs("#cobro-deudas-list"); if(cdl) cdl.textContent="Sin deudas pendientes.";
      return;
    }
    // Sin rastro del cliente anterior mientras carga este (ni cuotas PV ajenas por un instante)
    { const pvB = qs("#cobro-pv-block"); if (pvB) pvB.classList.add("hidden"); const pvL = qs("#cobro-pv-detail-list"); if (pvL) pvL.innerHTML = ""; qs("#cobro-deuda-card")?.classList.add("hidden"); }
    let data = state.debtsByClient[e.idCliente];
    if (data && data.items) {
      renderDebts(data); // muestra cache inmediato, sin spinner
      try { await loadPvCobrosDetalle(e.idCliente); } catch (errPv) { console.warn("cuotas PV detalle", errPv); }
      return;
    }
    {const dl=qs("#debts-list"); if(dl) dl.textContent="Cargando...";}
    {const cdl=qs("#cobro-deudas-list"); if(cdl) cdl.textContent="Cargando...";}
    try {
      const res = await API.getClientDebts({ pin: state.session.pin, idCliente: e.idCliente });
      data = (res && res.ok) ? { saldoTotal: res.saldoTotal || 0, items: res.deudas || [], sinPermiso: !!res.sinPermiso } : { saldoTotal: 0, items: [] };
      state.debtsByClient[e.idCliente] = data;
      renderDebts(data);
      try { await loadPvCobrosDetalle(e.idCliente); } catch (errPv) { console.warn("cuotas PV detalle", errPv); }
    } catch (err) {
      {const dl=qs("#debts-list"); if(dl) dl.textContent="No se pudieron cargar las deudas.";}
      {const cdl=qs("#cobro-deudas-list"); if(cdl) cdl.textContent="No se pudieron cargar las deudas.";}
    }
  }

  function roundMoney(v){ return Math.round((num(v) + Number.EPSILON) * 100) / 100; }

  // Un solo criterio de cobro en la visita: permiso global del usuario O permiso temporal activo en ESTA ruta
  function puedeCobrarEnRuta() { return !!state.puedeCobrarDeudas || !!state.route?.cobrosTemporales; }

  // Cambio a devolver en un cobro: lo que el cliente entregó menos lo realmente aplicado a deudas/cuotas
  function vueltoCalculado() {
    const recibido = num(qs("#cd-recibido")?.value);
    const cobro = roundMoney(num(qs("#cd-efectivo")?.value) + num(qs("#cd-yape")?.value) + num(qs("#cd-transferencia")?.value));
    const abonar = roundMoney(
      qsa(".cd-monto").reduce((a, x) => a + roundMoney(num(x.value)), 0) +
      qsa(".cdpv-monto").reduce((a, x) => a + roundMoney(num(x.value)), 0) +
      roundMoney(num(qs("#cd-sindeuda-monto")?.value)));
    const base = recibido > 0 ? recibido : cobro;
    return roundMoney(base - (abonar > 0 ? abonar : cobro));
  }

  // Cuotas PRE VENTAS vigentes del cliente en la tarjeta de cobro del detalle (abono por cuota)
  async function loadPvCobrosDetalle(idCliente) {
    const block = qs("#cobro-pv-block"); const list = qs("#cobro-pv-detail-list");
    if (!block || !list || !idCliente) return;
    const dv = await cargarDeudasVigentesCliente(idCliente);
    const prevs = dv?.preventas || [];
    if (!prevs.length) { block.classList.add("hidden"); list.innerHTML = ""; actualizarVisibilidadCobro(); return; }
    block.classList.remove("hidden");
    // El bloque PV vive dentro del body de la tarjeta: si no hay deudas de pedidos, renderDebts lo oculto;
    // al haber cuotas debe volver a mostrarse (entrega normal de cliente solo-PV)
    qs("#cobro-deuda-body")?.classList.remove("hidden");
    qs("#cobro-no-deudas")?.classList.add("hidden"); // hay cuotas: no decir que el cliente no registra deudas
    const isDebtMode = state.returnTo === "deudores";
    const canDebt = (isDebtMode ? !!state.puedeCobrarDeudas : puedeCobrarEnRuta()) && !(isViewingHistory() && !isDebtMode);
    const disabled = !canDebt;
    let plan = Array.isArray(state.current?.idsCobro) ? state.current.idsCobro.map(String).filter(Boolean) : [];
    if (!plan.length && String(state.current?.idDeudaCobro || "").trim()) { const s = String(state.current.idDeudaCobro).trim(); plan = [s.startsWith("PV|") || s.startsWith("DEU|") ? s : "DEU|" + s]; }
    const fila = (pv, c) => `
      <div class="debt-row">
        <div class="row1"><strong>Cuota #${esc(c.numCuota)}</strong> <span class="muted small">· ${esc(pv.codigo || "PRE VENTAS")}</span><span class="badge st-CREDITO" id="cdpv-badge-${esc(c.idCuota)}">Saldo: ${money(c.saldo)}</span></div>
        <div class="row2">Vence: ${esc(fmtFechaCorta(c.fechaVencimiento) || "-")}${c.vencida ? ` · <strong>VENCIDA</strong>` : ""} · Programado: ${money(c.montoProgramado)} · Abonado: ${money(c.pagado)}${pv.vendedor ? ` · Vendedor: <strong>${esc(pv.vendedor)}</strong>` : ""}${plan.includes(`PV|${pv.idPreventa}|${c.idCuota}`) ? ` · <span class="badge st-PENDIENTE">En ruta</span>` : ""}</div>
        <div class="debt-pay">
          <label class="check"><input type="checkbox" class="cdpv-sel" data-id="${esc(c.idCuota)}" data-pv="${esc(pv.idPreventa)}" ${disabled ? "disabled" : ""} /> Abonar</label>
          <input type="number" step="0.01" min="0" max="${esc(c.saldo)}" class="cdpv-monto" data-id="${esc(c.idCuota)}" data-pv="${esc(pv.idPreventa)}" data-max="${esc(c.saldo)}" placeholder="Monto" ${disabled ? "disabled" : ""} />
        </div>
        <div class="debt-live"><div>Abonando: <strong id="cdpv-abonando-${esc(c.idCuota)}">S/ 0.00</strong></div><div>Saldo restante: <strong id="cdpv-restante-${esc(c.idCuota)}" class="text-danger">${money(c.saldo)}</strong></div></div>
      </div>`;
    const bind = (cont) => {
      qsa(".cdpv-sel", cont).forEach(ch => ch.addEventListener("change", (e) => {
        const id = e.target.getAttribute("data-id");
        const inp = qs(`.cdpv-monto[data-id="${CSS.escape(id)}"]`, cont);
        if (!inp) return;
        inp.dataset.manual = "";
        if (!e.target.checked) inp.value = "";
        updateCalcs();
      }));
      qsa(".cdpv-monto", cont).forEach(inp => {
        inp.addEventListener("input", (e) => { e.target.dataset.manual = "1"; updateCalcs(); });
        inp.addEventListener("blur", (e) => { const max = num(e.target.getAttribute("data-max")); let v = roundMoney(num(e.target.value)); if (v > max) v = max; if (v < 0) v = 0; e.target.value = v > 0 ? v.toFixed(2) : ""; updateCalcs(); });
      });
    };
    const todas = [];
    for (const pv of prevs) for (const c of pv.cuotas) todas.push({ pv, c });
    // Por defecto solo las asignadas; el resto de la preventa va plegado y solo si el repartidor lo activa
    const planCuotas = plan.length ? todas.filter(x => plan.includes(`PV|${x.pv.idPreventa}|${x.c.idCuota}`)) : todas;
    const otrasCuotas = plan.length ? todas.filter(x => !plan.includes(`PV|${x.pv.idPreventa}|${x.c.idCuota}`)) : [];
    const grupos = (arr) => { const map = new Map(); for (const x of arr) { if (!map.has(x.pv.idPreventa)) map.set(x.pv.idPreventa, { pv: x.pv, cuotas: [] }); map.get(x.pv.idPreventa).cuotas.push(x.c); } return [...map.values()]; };
    const htmlGrupo = (g) => `<div class="pv-grupo-cobro">${esc(g.pv.codigo || "PRE VENTAS")} · ${esc(g.pv.nombre || "")} · ${g.cuotas.length} cuota(s) · ${money(roundMoney(g.cuotas.reduce((a, c) => a + num(c.saldo), 0)))}</div>` + g.cuotas.map(c => fila(g.pv, c)).join("");
    list.innerHTML = grupos(planCuotas).map(htmlGrupo).join("")
      + (plan.length && !planCuotas.length ? `<div class="muted small">Las cuotas asignadas a esta visita ya están saldadas.</div>` : "")
      + (otrasCuotas.length ? `<div class="cobro-otras hidden">${grupos(otrasCuotas).map(htmlGrupo).join("")}</div>` : "");
    bind(list);
    updateCalcs();
    actualizarVisibilidadCobro();
  }

  function autoAllocateDebts() {
    const inputs = qsa(".cd-monto");
    const pvInputs = qsa(".cdpv-monto");
    const total = roundMoney(num(qs("#cd-efectivo")?.value) + num(qs("#cd-yape")?.value) + num(qs("#cd-transferencia")?.value));
    // Las casillas SELECCIONAN qué deudas/cuotas se cobran: si hay alguna marcada, el pago se reparte
    // solo entre las marcadas (más antiguas primero). Si no hay ninguna, se reparte entre todas.
    const selDeu = new Set(qsa(".cd-sel:checked").map(x => x.getAttribute("data-id")));
    const selPv = new Set(qsa(".cdpv-sel:checked").map(x => x.getAttribute("data-id")));
    const haySeleccion = selDeu.size > 0 || selPv.size > 0;
    const participa = (inp, sel) => !haySeleccion || sel.has(inp.getAttribute("data-id"));
    // El monto sin deuda registrada tambien descuenta del resto repartible (no se duplica contra las deudas existentes)
    let manualSum = roundMoney(num(qs("#cd-sindeuda-monto")?.value));
    const autoDeu = [], autoPv = [];
    const clasificar = (inp, sel, auto) => {
      const max = num(inp.getAttribute("data-max"));
      const esManual = inp.dataset.manual === "1";
      // Lo que está plegado en "otras deudas" no participa ni se cobra por accidente
      const enOtrasOcultas = (() => { const c = inp.closest(".cobro-otras"); return !!c && c.classList.contains("hidden"); })();
      if (enOtrasOcultas) { inp.value = ""; inp.dataset.manual = ""; return; }
      // Un monto escrito a mano siempre se respeta; la casilla solo filtra el reparto automático
      if (!participa(inp, sel) && !esManual) { inp.value = ""; return; }
      if (esManual) {
        let v = roundMoney(num(inp.value)); if (v > max) v = max; if (v < 0) v = 0;
        // OJO: no reescribir inp.value aqui (se ejecuta en cada tecla y rompe la escritura manual, ej. "10." -> "10.00"); el formato se normaliza al salir del campo (blur)
        manualSum = roundMoney(manualSum + v);
      } else auto.push(inp);
    };
    inputs.forEach(inp => clasificar(inp, selDeu, autoDeu));
    pvInputs.forEach(inp => clasificar(inp, selPv, autoPv));
    let remaining = Math.max(0, roundMoney(total - manualSum));
    const repartir = (inp) => {
      const max = num(inp.getAttribute("data-max"));
      const v = roundMoney(Math.min(max, remaining));
      inp.value = v > 0 ? v.toFixed(2) : "";
      remaining = roundMoney(remaining - v);
    };
    // Destino elegido por el repartidor: "Deuda Pre Venta" dirige el reparto automatico SOLO a cuotas,
    // "Deuda Ruta" SOLO a deudas de pedidos, y Automatico reparte primero pedidos y luego cuotas.
    // Los montos escritos a mano siempre se respetan (ya sumados en manualSum).
    const destino = String(qs("#cd-destino-abono")?.value || "AUTO").toUpperCase();
    const autoDeuDir = destino === "PREVENTA" ? [] : autoDeu;
    const autoPvDir = destino === "PEDIDOS" ? [] : autoPv;
    if (destino === "PEDIDOS") autoPv.forEach(inp => { inp.value = ""; });
    if (destino === "PREVENTA") autoDeu.forEach(inp => { inp.value = ""; });
    if (destino === "PREVENTA") { autoPvDir.forEach(repartir); autoDeuDir.forEach(repartir); }
    else { autoDeuDir.forEach(repartir); autoPvDir.forEach(repartir); }
  }

  // La tarjeta de cobro de deudas solo existe si hay algo que cobrar o un cobro asignado a la visita.
  // Unico escritor de su visibilidad: se llama al final de TODOS los caminos (con items, sin items,
  // sin permiso, con/sin cuotas) para que nunca quede mostrando u ocultando datos del cliente anterior.
  function actualizarVisibilidadCobro() {
    const card = qs("#cobro-deuda-card"); if (!card) return;
    const hayFilas = !!qs("#cobro-deudas-list .debt-row");
    const hayCuotas = !!qs("#cobro-pv-detail-list .cdpv-monto");
    // El selector de destino solo aplica si hay AMBOS tipos; "incluir otras" solo si existe bloque plegado
    const destWrap = qs("#cd-destino-wrap"); if (destWrap) destWrap.classList.toggle("hidden", !(hayFilas && hayCuotas));
    const otrasChk = qs("#cd-incluir-otras");
    if (otrasChk) { const contOtras = otrasChk.closest("div"); if (contOtras) contOtras.classList.toggle("hidden", !qs(".cobro-otras")); }
    if (state.returnTo === "deudores") { card.classList.remove("hidden"); return; }
    if (String(qs("#estado-entrega")?.value || "").toUpperCase() === "REPROGRAMADO" || String(qs("#estado-entrega")?.value || "").toUpperCase() === "RECHAZADO") { card.classList.add("hidden"); return; }
    const plan = Array.isArray(state.current?.idsCobro) ? state.current.idsCobro.filter(Boolean) : [];
    const tienePlan = plan.length > 0 || !!String(state.current?.idDeudaCobro || "").trim();
    card.classList.toggle("hidden", !(hayFilas || hayCuotas || !!state.current?.esSoloCobro || tienePlan));
  }

  function renderDebts(data) {
    const items = (data && data.items || []).filter(d => Number(d.saldoPendiente || 0) > 0);
    let planCobro = Array.isArray(state.current?.idsCobro) ? state.current.idsCobro.map(String).filter(Boolean) : [];
    if (!planCobro.length && String(state.current?.idDeudaCobro || "").trim()) { const s = String(state.current.idDeudaCobro).trim(); planCobro = [s.startsWith("PV|") || s.startsWith("DEU|") ? s : "DEU|" + s]; }
    const isDebtMode = state.returnTo === "deudores";
    const routeReadOnly = isViewingHistory() && !isDebtMode;
    const canDebt = (isDebtMode ? !!state.puedeCobrarDeudas : puedeCobrarEnRuta()) && !routeReadOnly;
    const disabled = !canDebt;
    const noDebtMsg = qs("#cobro-no-deudas");
    const debtBody = qs("#cobro-deuda-body");
    const debtStatus = qs("#debt-status-msg");
    const saldoTotal = roundMoney(items.reduce((a,b)=>a + num(b.saldoPendiente), 0));

    if (data && data.sinPermiso) {
      if (debtStatus) { debtStatus.className = "debt-alert err"; debtStatus.innerHTML = `SIN PERMISO PARA VER DEUDAS<span class="sub">Contacta al administrador.</span>`; }
      qs("#debts-list").innerHTML = `<span class="muted">No tienes permiso para ver deudas.</span>`;
      qs("#cobro-deudas-list").innerHTML = `<span class="muted">Sin permiso para ver deudas.</span>`;
      if (debtBody) debtBody.classList.add("hidden");
      qs("#cobro-deuda-card")?.classList.add("hidden");
      return;
    }
    if (!items.length) {
      if (debtStatus) {
        debtStatus.className = "debt-alert ok";
        debtStatus.innerHTML = `CLIENTE NO REGISTRA DEUDAS PENDIENTES<span class="sub">Saldo pendiente: ${money(0)}</span>`;
      }
      qs("#debts-list").innerHTML = `<span class="muted">No hay deudas anteriores registradas.</span>`;
      qs("#cobro-deudas-list").innerHTML = `<span class="muted">Sin deudas pendientes.</span>`;
      ["cd-efectivo","cd-yape","cd-transferencia","cd-recibido"].forEach(id => { const el = qs("#"+id); if (el) el.value = ""; });
      qs("#calc-cobro-deuda").textContent = money(0);
      if (noDebtMsg) { noDebtMsg.classList.toggle("hidden", isDebtMode); noDebtMsg.textContent = "CLIENTE NO REGISTRA DEUDAS PENDIENTES"; }
      // En un cobro la tarjeta SIEMPRE se muestra: puede no haber deuda de pedidos pero sí cuotas PRE VENTAS
      if (debtBody) debtBody.classList.toggle("hidden", !isDebtMode && !state.current?.esSoloCobro);
      actualizarVisibilidadCobro();
      return;
    }

    const planDeu = planCobro.filter(l => l.startsWith("DEU|")).map(l => l.slice(4));
    const asignadas = planCobro.length ? items.filter(d => planDeu.includes(String(d.idDeuda))) : items;
    if (debtStatus) {
      const montoAsignado = roundMoney(asignadas.reduce((a, d) => a + num(d.saldoPendiente), 0));
      debtStatus.className = "debt-alert err";
      debtStatus.innerHTML = `CLIENTE CON DEUDA PENDIENTE<span class="sub">Saldo total: ${money(saldoTotal)} · ${items.length} deuda(s)${planCobro.length ? ` · de pedidos asignadas a esta visita: ${money(montoAsignado)}` : ""}</span>`;
    }
    if (noDebtMsg) noDebtMsg.classList.add("hidden");
    if (debtBody) debtBody.classList.remove("hidden");

    qs("#debts-list").innerHTML = items.map(d => `
      <div class="debt-row">
        <div class="row1"><strong>${esc(d.idDeuda || "Deuda")}</strong><strong class="error">${money(d.saldoPendiente)}</strong></div>
        <div class="row2">Origen: ${esc(fmtFechaCorta(d.fechaOrigen) || "-")} · Vence: ${esc(fmtFechaCorta(d.fechaVencimiento) || "-")} · Estado: ${esc(d.estado || "-")}${d.vendedorNombre ? ` · Vendedor: <strong>${esc(d.vendedorNombre)}</strong>` : ""}</div>
      </div>`).join("") + `<div class="mt"><strong>Saldo total pendiente: ${money(saldoTotal)}</strong></div>`;

    const filaDeuda = (d) => `
      <div class="debt-row" data-deuda="${esc(d.idDeuda)}">
        <div class="row1"><strong>Deuda ${esc(d.idDeuda)}</strong><span class="badge st-CREDITO" id="cd-badge-${esc(d.idDeuda)}">Saldo: ${money(d.saldoPendiente)}</span></div>
        <div class="row2">Vence: ${esc(fmtFechaCorta(d.fechaVencimiento) || "-")}${d.vendedorNombre ? ` · Vendedor: <strong>${esc(d.vendedorNombre)}</strong>` : ""}${planCobro.includes("DEU|" + d.idDeuda) ? ` · <span class="badge st-PENDIENTE">En ruta</span>` : ""}</div>
        <div class="debt-pay">
          <label class="check"><input type="checkbox" class="cd-sel" data-id="${esc(d.idDeuda)}" ${disabled ? "disabled" : ""} /> Abonar</label>
          <input type="number" step="0.01" min="0" max="${esc(d.saldoPendiente)}" class="cd-monto" data-id="${esc(d.idDeuda)}" data-max="${esc(d.saldoPendiente)}" placeholder="Monto" ${disabled ? "disabled" : ""} />
        </div>
        <div class="debt-live" id="cd-live-${esc(d.idDeuda)}">
          <div>Abonando: <strong id="cd-abonando-${esc(d.idDeuda)}">S/ 0.00</strong></div>
          <div>Saldo restante: <strong id="cd-restante-${esc(d.idDeuda)}" class="text-danger">${money(d.saldoPendiente)}</strong></div>
        </div>
      </div>`;
    const bindDeuda = (cont) => {
      // La casilla solo SELECCIONA: el monto se reparte desde lo que el cliente paga (o se escribe a mano)
      qsa(".cd-sel", cont).forEach(ch => ch.addEventListener("change", (e) => {
        const id = e.target.getAttribute("data-id");
        const inp = qs(`.cd-monto[data-id="${id}"]`, cont);
        if (!inp) return;
        inp.dataset.manual = "";
        if (!e.target.checked) inp.value = "";
        updateCalcs();
      }));
      qsa(".cd-monto", cont).forEach(inp => {
        inp.addEventListener("input", (e) => {
          // edición manual: se respeta en el autorreparto (sin reescribir el texto mientras se teclea ni tocar la casilla)
          e.target.dataset.manual = "1";
          updateCalcs();
        });
        inp.addEventListener("blur", (e) => {
          const max = num(e.target.getAttribute("data-max"));
          let v = roundMoney(num(e.target.value));
          if (v > max) v = max;
          if (v < 0) v = 0;
          e.target.value = v > 0 ? v.toFixed(2) : "";
          updateCalcs();
        });
      });
    };
    // Por defecto solo lo asignado; el resto del cliente va plegado y solo si el repartidor lo activa
    const otras = planCobro.length ? items.filter(d => !planDeu.includes(String(d.idDeuda))) : [];
    const cobroList = qs("#cobro-deudas-list");
    cobroList.innerHTML = asignadas.map(filaDeuda).join("")
      + (planCobro.length ? `<div class="muted small mt">Esta visita: ${asignadas.length} deuda(s) asignada(s) por el administrador.</div>` : "")
      + (planCobro.length && !asignadas.length ? `<div class="muted small">Las deudas asignadas a esta visita ya no tienen saldo pendiente.</div>` : "")
      + (otras.length ? `<div class="cobro-otras hidden"><div class="muted small mt">Otras deudas del cliente (${otras.length}):</div>${otras.map(filaDeuda).join("")}</div>` : "");
    bindDeuda(cobroList);
    updateCalcs();
    actualizarVisibilidadCobro();
  }


  function getAgregadosFromUI() {
    const items = qsa(".ag-row").map((row, i) => ({
      desc: (row.querySelector(".ag-desc")?.value || `Agregado ${i+1}`).trim(),
      bultos: roundMoney(num(row.querySelector(".ag-bultos")?.value)),
      monto: roundMoney(num(row.querySelector(".ag-monto")?.value)),
    })).filter(it => it.desc || it.bultos > 0 || it.monto > 0);
    const baseBultos = roundMoney(num(qs("#ag-base-bultos")?.value));
    const baseMonto = roundMoney(num(qs("#ag-base-monto")?.value));
    const addBultos = roundMoney(items.reduce((a,it)=>a+num(it.bultos),0));
    const addMonto = roundMoney(items.reduce((a,it)=>a+num(it.monto),0));
    return { baseBultos, baseMonto, items, addBultos, addMonto, totalBultos: roundMoney(baseBultos+addBultos), totalMonto: roundMoney(baseMonto+addMonto) };
  }

  function renderAgregadosUI(data = {}) {
    const list = qs("#agregados-list"); if (!list) return;
    list.innerHTML = "";
    const items = Array.isArray(data.items) ? data.items : [];
    items.forEach((it, idx) => addAgregadoRow(it, idx+1));
    const bb=qs("#ag-base-bultos"); if(bb) bb.value = data.baseBultos ?? data.totB ?? "";
    const bm=qs("#ag-base-monto"); if(bm) bm.value = data.baseMonto ?? data.montoCobrar ?? data.totMont ?? "";
    updateAgregadosTotals();
  }

  function addAgregadoRow(item = {}, n, opts = {}) {
    const list = qs("#agregados-list"); if (!list) return;
    const idx = n || (qsa(".ag-row", list).length + 1);
    const row = document.createElement("div");
    row.className = "item ag-row";
    row.innerHTML = `
      <div class="grid2">
        <div><label>Descripción</label><input class="ag-desc" value="${esc(item.desc || `Agregado ${idx}`)}" /></div>
        <div><label>Bultos</label><input class="ag-bultos" type="number" step="0.01" min="0" value="${esc(item.bultos ?? "")}" /></div>
        <div><label>Monto (S/)</label><input class="ag-monto" type="number" step="0.01" min="0" value="${esc(item.monto ?? "")}" /></div>
        <div style="display:flex;align-items:flex-end"><button type="button" class="btn btn-light ag-remove">Quitar</button></div>
      </div>`;
    row.querySelector(".ag-remove").addEventListener("click", () => { row.remove(); updateAgregadosTotals(); });
    ["ag-desc","ag-bultos","ag-monto"].forEach(cls => row.querySelector("."+cls).addEventListener("input", updateAgregadosTotals));
    list.appendChild(row);
    if (opts.focus) { row.scrollIntoView({ block: "nearest", behavior: "smooth" }); row.querySelector(".ag-desc")?.focus({ preventScroll: true }); }
  }

  function renderAgregadosBreakdown(ag) {
    const items = Array.isArray(ag?.items) ? ag.items : [];
    const baseB = roundMoney(num(ag?.baseBultos));
    const baseM = roundMoney(num(ag?.baseMonto));
    const totalB = roundMoney(num(ag?.totalBultos));
    const totalM = roundMoney(num(ag?.totalMonto));
    const rows = [];
    rows.push(`<div class="item" style="margin:0"><div class="item-head"><div><div class="item-name">Pedido original</div><div class="item-addr">Bultos: ${esc(baseB)} · Monto: ${money(baseM)}</div></div><span class="badge st-PENDIENTE">BASE</span></div></div>`);
    items.forEach((it, idx) => {
      rows.push(`<div class="item" style="margin:0"><div class="item-head"><div><div class="item-name">${esc(it.desc || `Agregado ${idx+1}`)}</div><div class="item-addr">Bultos: ${esc(roundMoney(num(it.bultos)))} · Monto: ${money(roundMoney(num(it.monto)))}</div></div><span class="badge st-REPROGRAMADO">AGREGADO ${idx+1}</span></div></div>`);
    });
    if (!items.length) rows.push(`<div class="item" style="margin:0"><div class="item-head"><div><div class="item-name">Sin agregados</div><div class="item-addr">Este pedido no tiene agregados registrados.</div></div></div></div>`);
    const ajM = roundMoney(num(ag?.ajusteMonto));
    if (ajM) {
      const inicialM = roundMoney(totalM - ajM);
      const esCorr = String(ag.ajusteTipo || '').toUpperCase() === 'CORRECCION';
      rows.push(`<div class="item" style="margin:0"><div class="item-head"><div><div class="item-name">Monto inicial del pedido</div><div class="item-addr">Antes del ajuste · Monto: <strong>${money(inicialM)}</strong></div></div><span class="badge st-PENDIENTE">INICIAL</span></div></div>`);
      rows.push(`<div class="item" style="margin:0"><div class="item-head"><div><div class="item-name">${esCorr ? 'Corrección de precio' : 'Descuento / reclamo'}: <strong>${ajM > 0 ? '+' : '−'}${money(Math.abs(ajM))}</strong></div><div class="item-addr">Motivo: ${esc(ag.ajusteMotivo || 'Sin motivo registrado')}</div></div><span class="badge ${esCorr ? 'st-PAGADO' : 'st-RECHAZADO'}">${esCorr ? 'CORRECCIÓN' : 'DESCUENTO'}</span></div></div>`);
    }
    rows.push(`<div class="item" style="margin:0;border-left-color:#0a6ed1"><div class="item-head"><div><div class="item-name"><strong>${ajM ? 'Monto final a cobrar' : 'Total pedido'}</strong></div><div class="item-addr">Bultos: <strong>${esc(totalB)}</strong> · Monto: <strong>${money(totalM)}</strong></div></div><span class="badge st-PAGADO">TOTAL</span></div></div>`);
    const html = rows.join("");
    const box = qs("#detail-agregados-breakdown"); if (box) box.innerHTML = html;
    const ro = qs("#detail-agregados-readonly-body"); if (ro) ro.innerHTML = html;
    const top = qs("#detail-agregados-breakdown-top"); if (top) top.innerHTML = html;
  }

  function updateAgregadosTotals() {
    const ag = getAgregadosFromUI();
    const set = (id,v) => { const el=qs("#"+id); if(el) el.textContent = v; };
    set("ag-add-bultos", ag.addBultos);
    set("ag-add-monto", money(ag.addMonto));
    set("ag-total-bultos", ag.totalBultos);
    set("ag-total-monto", money(ag.totalMonto));
    const e = state.current;
    if (e && state.isAdmin && !isDebtOnly(e)) {
      e.montoCobrar = ag.totalMonto; e.totB = ag.totalBultos; e.baseBultos = ag.baseBultos; e.baseMonto = ag.baseMonto; e.agregados = ag.items;
      const tot = qs("#detail-monto"); if (tot) tot.textContent = money(ag.totalMonto);
      const bul = qs("#detail-bultos"); if (bul) bul.textContent = ag.totalBultos;
      const info = qs("#detail-agregados-info");
      if (info) {
        const has = ag.items.length || ag.baseBultos || ag.baseMonto;
        info.textContent = has ? `Original: ${money(ag.baseMonto)} / ${ag.baseBultos} bultos | Agregados: ${money(ag.addMonto)} / ${ag.addBultos} bultos` : "";
        info.classList.toggle("hidden", !has);
      }
      const ajT2 = qs("#adj-tipo")?.value || "", ajM2 = roundMoney(num(qs("#adj-monto")?.value));
      const ajF2 = ajT2 === "CORRECCION" ? ajM2 : (ajT2 === "DESCUENTO" ? -ajM2 : 0);
      renderAgregadosBreakdown({ ...ag, totalMonto: roundMoney(ag.totalMonto + ajF2), ajusteMonto: ajF2, ajusteTipo: ajT2, ajusteMotivo: (qs("#adj-motivo")?.value || "").trim() });
      updateCalcs();
    } else if (e) {
      renderAgregadosBreakdown({
        baseBultos: num(e.baseBultos ?? e.totB), baseMonto: num(e.baseMonto ?? e.montoCobrar ?? e.totMont),
        items: Array.isArray(e.agregados)?e.agregados:[], totalBultos: num(e.totB), totalMonto: num(e.montoCobrar ?? e.totMont),
        ajusteMonto: num(e.ajusteMonto || 0), ajusteTipo: e.ajusteTipo || '', ajusteMotivo: e.ajusteMotivo || ''
      });
    }
  }

  function updateCalcs() {
    const e = state.current || {};
    const est = String(qs("#estado-entrega")?.value || "PENDIENTE").toUpperCase();
    const noEntrega = isNoEntregaEstado(est);
    const isDebtMode = state.returnTo === "deudores";
    if (noEntrega) {
      ["p-efectivo","p-yape","p-transferencia","p-recibido"].forEach(id => { const el = qs(`#${id}`); if (el) el.value = ""; });
      const gd = qs("#genera-deuda"); if (gd) gd.checked = false;
      const vd = qs("#vence-deuda"); if (vd) vd.value = "";
    }
    const ag = (!isDebtMode && typeof getAgregadosFromUI === "function" && qs("#ag-base-monto")) ? getAgregadosFromUI() : null;
    if (ag) { e.montoCobrar = ag.totalMonto; e.totB = ag.totalBultos; e.baseBultos = ag.baseBultos; e.baseMonto = ag.baseMonto; e.agregados = ag.items; }
    const adjTipoUI = qs("#adj-tipo")?.value || "";
    const adjMontoUI = roundMoney(num(qs("#adj-monto")?.value));
    const adjFirmadoUI = adjTipoUI === "CORRECCION" ? adjMontoUI : (adjTipoUI === "DESCUENTO" ? -adjMontoUI : 0);
    const sinAjCalc = ag ? ag.totalMonto : roundMoney(num(e.montoCobrar != null ? e.montoCobrar : e.totMont) - num(e.ajusteMonto || 0));
    const monto = roundMoney(sinAjCalc + adjFirmadoUI);
    const adjResEl = qs("#adj-resumen");
    if (adjResEl) {
      const moA = (qs("#adj-motivo")?.value || "").trim();
      adjResEl.textContent = (!adjTipoUI && !(adjMontoUI > 0)) ? "" : (adjMontoUI > 0 && moA ? `${adjTipoUI === "CORRECCION" ? "Corrección de precio" : "Descuento/reclamo"} ${adjTipoUI === "CORRECCION" ? "+" : "−"}${money(adjMontoUI)} — el monto a cobrar queda en ${money(monto)}.` : "Completa el tipo, el monto y el motivo del ajuste.");
    }
    const ef = num(qs("#p-efectivo")?.value);
    const ya = num(qs("#p-yape")?.value);
    const tr = num(qs("#p-transferencia")?.value);
    const total = roundMoney(ef + ya + tr);
    const pMetTot = qs("#p-metodos-total"); if (pMetTot) pMetTot.textContent = money(total);
    const saldo = noEntrega ? 0 : Math.max(0, roundMoney(monto - total));

    const calcMonto = qs("#calc-monto");
    if (calcMonto) calcMonto.textContent = money(monto);
    const iniWrap = qs("#calc-inicial-wrap"), iniEl = qs("#calc-inicial");
    if (iniWrap && iniEl) { const hayAj = adjFirmadoUI !== 0 || num(e.ajusteMonto || 0) !== 0; iniWrap.classList.toggle("hidden", !hayAj); if (hayAj) iniEl.textContent = money(sinAjCalc); }
    const totalEl = qs("#calc-total"); if (totalEl) totalEl.textContent = money(total);
    const saldoEl = qs("#calc-saldo");
    if (saldoEl) { saldoEl.textContent = money(saldo); saldoEl.className = saldo > 0 ? "text-danger" : "text-success"; }
    const hintCred = qs("#calc-credito-hint");
    if (hintCred) hintCred.classList.toggle("hidden", !(saldo > 0.009 && !chipCreditoActivo()));

    const gd = qs("#genera-deuda");
    const cf = qs("#credito-fields");
    // Unico escritor del credito: chip, tarjeta y checkbox avanzan juntos. Sin saldo (o en
    // deudores / solo cobro / no-entrega) el chip se apaga y la tarjeta se oculta en el mismo paso.
    const chipCredEl = qs('#p-metodos-chips [data-metodo="credito"]');
    const credAplica = chipCreditoActivo() && saldo > 0.009 && !noEntrega && !isDebtMode && !e.esSoloCobro;
    if (chipCredEl && !credAplica) { chipCredEl.classList.remove("active"); chipCredEl.setAttribute("aria-pressed", "false"); }
    qs("#credito-card")?.classList.toggle("hidden", !credAplica);
    if (gd && credAplica) gd.checked = true;
    const shouldDebt = credAplica && !!gd && gd.checked && saldo > 0.009;
    if (cf) cf.classList.toggle("hidden", !shouldDebt);
    if (gd && saldo <= 0.009) { gd.checked = false; }
    if (shouldDebt) {
      const vd = qs("#vence-deuda");
      if (vd && !vd.value) {
        const d = new Date(todayISO()+"T12:00:00Z"); d.setUTCDate(d.getUTCDate()+7);
        vd.value = d.toISOString().slice(0,10);
      }
    }

    // "Cliente paga con" solo aplica con Efectivo activo; con Yape/transferencia no hay vuelto en efectivo
    const pEfChip = qs('#p-metodos-chips [data-metodo="efectivo"]');
    const pEfOn = !pEfChip || pEfChip.classList.contains("active");
    qs("#p-recibido")?.closest(".calc-row-input")?.classList.toggle("hidden", !pEfOn);
    if (!pEfOn) { const rEl = qs("#p-recibido"); if (rEl) rEl.value = ""; }
    const recibido = pEfOn ? num(qs("#p-recibido") && qs("#p-recibido").value) : 0;
    const vueltoWrap = qs("#calc-vuelto-wrap");
    const pvAuto = qs("#p-vuelto");
    if (pvAuto && !pvAuto.dataset.manual) {
      // El cambio real es lo recibido menos lo APLICADO al pedido (no contra el monto total):
      // si aplicó 60 de un pedido de 100 y el cliente entregó 200, el vuelto es 140.
      const vAuto = recibido > total ? roundMoney(recibido - total) : 0;
      pvAuto.value = vAuto > 0 ? vAuto.toFixed(2) : "";
    }
    if (vueltoWrap) {
      const cambioPorSobrepago = Math.max(0, roundMoney(total - monto));
      const showVuelto = recibido > total || cambioPorSobrepago > 0;
      const base = recibido > 0 ? recibido : total;
      const vuelto = roundMoney(base - total);
      vueltoWrap.classList.toggle("hidden", !showVuelto);
      // El registro del vuelto (monto, medio y nota) aparece solo cuando hay cambio
      qs("#p-vuelto-block")?.classList.toggle("hidden", !showVuelto);
      if (!showVuelto) {
        if (pvAuto) { pvAuto.value = ""; delete pvAuto.dataset.manual; }
        const viaEl = qs("#p-vuelto-via"); if (viaEl) viaEl.value = "";
        const notaEl = qs("#p-vuelto-nota"); if (notaEl) notaEl.value = "";
      }
      if (vuelto >= 0) {
        vueltoWrap.className = "text-success";
        vueltoWrap.innerHTML = `Cambio a devolver: <strong id="calc-vuelto">${money(vuelto)}</strong>`;
      } else {
        vueltoWrap.className = "text-danger";
        vueltoWrap.innerHTML = `Falta completar el efectivo: <strong id="calc-vuelto">${money(Math.abs(vuelto))}</strong>`;
      }
    }

    const cdEfEl=qs("#cd-efectivo"), cdYaEl=qs("#cd-yape"), cdTrEl=qs("#cd-transferencia");
    const cdEf = num(cdEfEl && cdEfEl.value);
    const cdYa = num(cdYaEl && cdYaEl.value);
    const cdTr = num(cdTrEl && cdTrEl.value);
    const cobro = roundMoney(cdEf + cdYa + cdTr);
    const cdMetTot = qs("#cd-metodos-total"); if (cdMetTot) cdMetTot.textContent = money(cobro);
    autoAllocateDebts();

    const cdMontoInputs = qsa(".cd-monto");
    let selTotal = 0;
    cdMontoInputs.forEach(inp => {
      const id = inp.getAttribute("data-id");
      const max = num(inp.getAttribute("data-max"));
      const v = Math.min(roundMoney(num(inp.value)), max); // tope logico al saldo (el texto tecleado no se toca)
      selTotal = roundMoney(selTotal + v);
      const restante = Math.max(0, roundMoney(max - v));
      const abonandoEl = qs(`#cd-abonando-${id}`);
      const restanteEl = qs(`#cd-restante-${id}`);
      const badgeEl = qs(`#cd-badge-${id}`);
      if (abonandoEl) abonandoEl.textContent = money(v);
      if (restanteEl) { restanteEl.textContent = money(restante); restanteEl.className = restante > 0 ? "text-danger" : "text-success"; }
      if (badgeEl) badgeEl.textContent = `Saldo: ${money(restante)}`;
    });

    qsa(".cdpv-monto").forEach(inp => {
      const id = inp.getAttribute("data-id");
      const max = num(inp.getAttribute("data-max"));
      const v = Math.min(roundMoney(num(inp.value)), max);
      selTotal = roundMoney(selTotal + v);
      const restante = Math.max(0, roundMoney(max - v));
      const abonandoEl = qs(`#cdpv-abonando-${CSS.escape(id)}`);
      const restanteEl = qs(`#cdpv-restante-${CSS.escape(id)}`);
      const badgeEl = qs(`#cdpv-badge-${CSS.escape(id)}`);
      if (abonandoEl) abonandoEl.textContent = money(v);
      if (restanteEl) { restanteEl.textContent = money(restante); restanteEl.className = restante > 0 ? "text-danger" : "text-success"; }
      if (badgeEl) badgeEl.textContent = `Saldo: ${money(restante)}`;
    });

    selTotal = roundMoney(selTotal + roundMoney(num(qs("#cd-sindeuda-monto")?.value))); // + cobro sin deuda registrada
    const refAbono = selTotal > 0 ? selTotal : cobro; // base para cambio cuando falta asignar monto en deuda
    const faltaCuadrar = Math.max(0, roundMoney(selTotal - cobro));
    const exceso = Math.max(0, roundMoney(cobro - selTotal));
    const selEl = qs("#calc-deuda-seleccionado");
    if (selEl) selEl.textContent = money(selTotal);
    const cc=qs("#calc-cobro-deuda"); if(cc) cc.textContent = money(cobro);
    const faltaEl = qs("#calc-deuda-falta");
    if (faltaEl) {
      if (selTotal > 0 && exceso > 0) {
        faltaEl.textContent = `Exceso: ${money(exceso)} (no se cobra: regístralo como monto sin deuda o devuélvelo como vuelto)`;
        faltaEl.className = "text-danger";
      } else {
        faltaEl.textContent = money(faltaCuadrar);
        faltaEl.className = faltaCuadrar > 0 ? "text-danger" : "text-success";
      }
    }

    const cdEfChip = qs('#cd-metodos-chips [data-metodo="efectivo"]');
    const cdEfOn = !cdEfChip || cdEfChip.classList.contains("active");
    qs("#cd-recibido")?.closest(".calc-row-input")?.classList.toggle("hidden", !cdEfOn);
    if (!cdEfOn) { const rEl0 = qs("#cd-recibido"); if (rEl0) rEl0.value = ""; }
    const cdRecibidoEl = qs("#cd-recibido");
    const cdRecibido = cdEfOn ? num(cdRecibidoEl && cdRecibidoEl.value) : 0;
    const cdVueltoWrap = qs("#calc-deuda-vuelto-wrap");
    if (cdVueltoWrap) {
      const baseAbono = selTotal > 0 ? selTotal : cobro;
      const cambioPorSobrepago = selTotal > 0 ? Math.max(0, roundMoney(cobro - selTotal)) : 0;
      const show = cdRecibido > 0 || cambioPorSobrepago > 0;
      const base = cdRecibido > 0 ? cdRecibido : cobro;
      const vuelto = roundMoney(base - baseAbono);
      cdVueltoWrap.classList.toggle("hidden", !show);
      // Los campos del vuelto del cobro aparecen en TODOS los modos (normal, solo cobro y Deudores)
      const cdCampos = qs("#cd-vuelto-wrap");
      if (cdCampos) {
        cdCampos.classList.toggle("hidden", !(vuelto > 0));
        if (!(vuelto > 0)) { const vVia = qs("#cd-vuelto-via"); if (vVia) vVia.value = ""; const vNota = qs("#cd-vuelto-nota"); if (vNota) vNota.value = ""; }
      }
      if (vuelto >= 0) {
        cdVueltoWrap.className = "text-success";
        cdVueltoWrap.innerHTML = `Cambio a devolver: <strong id="calc-deuda-vuelto">${money(vuelto)}</strong>`;
      } else {
        cdVueltoWrap.className = "text-danger";
        cdVueltoWrap.innerHTML = `Falta completar el efectivo: <strong id="calc-deuda-vuelto">${money(Math.abs(vuelto))}</strong>`;
      }
    }

    // Resumen del cobro en la columna derecha (visita de solo cobro): deuda total, a abonar, ingresado, falta y cambio
    const esSoloCobroUI = !!state.current?.esSoloCobro;
    const resumenCard = qs("#cobro-resumen-card");
    if (resumenCard) resumenCard.classList.toggle("hidden", !esSoloCobroUI);
    if (esSoloCobroUI) {
      const deudaTotal = roundMoney(qsa(".cd-monto").reduce((a, x) => a + num(x.getAttribute("data-max")), 0) + qsa(".cdpv-monto").reduce((a, x) => a + num(x.getAttribute("data-max")), 0));
      // Lo ENCARGADO a esta ruta: si se seleccionaron deudas/cuotas al crearla, la cabecera muestra EXACTAMENTE eso (no toda la deuda del cliente)
      let planLinks = Array.isArray(state.current?.idsCobro) ? state.current.idsCobro.map(String).filter(Boolean) : [];
      if (!planLinks.length && String(state.current?.idDeudaCobro || "").trim()) {
        const enc0 = String(state.current.idDeudaCobro).trim();
        planLinks = [enc0.startsWith("PV|") || enc0.startsWith("DEU|") ? enc0 : "DEU|" + enc0];
      }
      const planItems = [];
      for (const lk of planLinks) {
        let inp = null;
        if (lk.startsWith("PV|")) { const pp = lk.split("|"); inp = qs(`.cdpv-monto[data-pv="${CSS.escape(pp[1] || "")}"][data-id="${CSS.escape(pp[2] || "")}"]`); }
        else { const idD = lk.replace(/^DEU\|/, ""); inp = qs(`.cd-monto[data-id="${CSS.escape(idD)}"]`); }
        if (!inp) continue;
        const fila = inp.closest(".debt-row");
        const etiqueta = (fila?.querySelector(".row1")?.innerText || lk).replace(/\s+/g, " ").trim();
        planItems.push({ lk, etiqueta, saldo: num(inp.getAttribute("data-max")) });
      }
      const totalPlan = roundMoney(planItems.reduce((a, x) => a + x.saldo, 0));
      const setR = (id, v) => { const el = qs("#" + id); if (el) el.textContent = v; };
      setR("resumen-deuda-total", money(deudaTotal));
      setR("resumen-plan-count", String(planItems.length));
      setR("resumen-plan-total", money(totalPlan));
      const planBox = qs("#resumen-plan");
      if (planBox) planBox.innerHTML = planItems.length
        ? planItems.map(x => `<div class="resumen-plan-item"><span>${esc(x.etiqueta)}</span><strong>${money(x.saldo)}</strong></div>`).join("")
        : `<div class="muted small">Sin deudas/cuotas seleccionadas: se cobrará lo que el cliente pague.</div>`;
      setR("resumen-metodos", `Efectivo ${money(cdEf)} · Yape ${money(cdYa)} · Transferencia ${money(cdTr)}`);
      setR("resumen-abonar", money(selTotal));
      setR("resumen-ingresado", money(cobro));
      const faltaR = qs("#resumen-falta");
      if (faltaR) {
        if (selTotal > 0 && exceso > 0) { faltaR.textContent = "Exceso " + money(exceso); faltaR.className = "text-danger"; }
        else { faltaR.textContent = money(faltaCuadrar); faltaR.className = faltaCuadrar > 0 ? "text-danger" : "text-success"; }
      }
      const baseR = cdRecibido > 0 ? cdRecibido : cobro;
      const vR = roundMoney(baseR - (selTotal > 0 ? selTotal : cobro));
      const vueltoRW = qs("#resumen-vuelto-wrap");
      if (vueltoRW) {
        vueltoRW.classList.toggle("hidden", !(cdRecibido > 0 || vR > 0));
        const elV = qs("#resumen-vuelto");
        if (elV) elV.textContent = vR >= 0 ? money(vR) : `falta ${money(Math.abs(vR))}`;
        vueltoRW.className = vR >= 0 ? "text-success" : "text-danger";
      }
      const dm = qs("#detail-monto"); if (dm) dm.textContent = money(planItems.length ? totalPlan : deudaTotal);
      const ml = qs("#detail-monto-label"); if (ml) ml.textContent = planItems.length ? `A cobrar en esta visita (${planItems.length})` : "Deuda total del cliente";
    }
  }

  async function saveCurrent() {
    const e = state.current; const r = state.route;
    if (!e) return;
    if (state.returnTo !== "deudores" && !r) return;
    const msg = qs("#save-msg"); msg.textContent = ""; msg.className = "msg";
    const isAdminEdit = state.returnTo === "admin" && !!state.isAdmin;
    const isNotTodayRoute = String(state.route?.fecha || state.routeDate || todayISO()) !== String(todayISO());
    if ((isViewingHistory() || (isNotTodayRoute && !isAdminEdit)) && state.returnTo !== "deudores") {
      msg.textContent = "Ruta en solo lectura (solo se pueden editar rutas del día actual)."; msg.classList.add("err"); return;
    }
    if (routeIsFinalizada() && state.returnTo !== "deudores" && !isAdminEdit) {
      msg.textContent = "La ruta está finalizada. No se pueden modificar cobros de entregas."; msg.classList.add("err"); return;
    }
    const estadoEntrega = String(qs("#estado-entrega")?.value || "PENDIENTE").toUpperCase();
    const noEntrega = isNoEntregaEstado(estadoEntrega);
    const monto = num(e.montoCobrar != null ? e.montoCobrar : e.totMont);
    const pago = noEntrega
      ? { efectivo: 0, yape: 0, transferencia: 0 }
      : { efectivo: num(qs("#p-efectivo")?.value), yape: num(qs("#p-yape")?.value), transferencia: num(qs("#p-transferencia")?.value) };
    if (!noEntrega) {
      if (state.current?.esSoloCobro) {
        // Cobro: el "paga con" y el cambio se registran desde la tarjeta de cobro (con su medio)
        pago.recibido = roundMoney(num(qs("#cd-recibido")?.value));
        const vueltoCd = vueltoCalculado();
        pago.vuelto = { monto: vueltoCd > 0 ? vueltoCd : 0, via: qs("#cd-vuelto-via")?.value || "", nota: (qs("#cd-vuelto-nota")?.value || "").trim() };
      } else {
        pago.recibido = roundMoney(num(qs("#p-recibido")?.value));
        pago.vuelto = { monto: roundMoney(num(qs("#p-vuelto")?.value)), via: qs("#p-vuelto-via")?.value || "", nota: (qs("#p-vuelto-nota")?.value || "").trim() };
        // Vuelto propio del cobro de deudas/cuotas en esta misma visita (evidencia adicional; el vuelto
        // estructurado de la entrega sigue siendo el del pedido)
        const vCd0 = roundMoney(vueltoCalculado());
        pago.vueltoCobro = { monto: vCd0 > 0 ? vCd0 : 0, via: qs("#cd-vuelto-via")?.value || "", nota: (qs("#cd-vuelto-nota")?.value || "").trim() };
        pago.recibidoCobro = roundMoney(num(qs("#cd-recibido")?.value));
      }
      if (pago.vuelto.monto > 0 && !pago.vuelto.via) { msg.textContent = "Indica por qué medio se entregó el vuelto (efectivo, Yape, transferencia u oficina)."; msg.classList.add("err"); return; }
    }
    const vence = qs("#vence-deuda")?.value || "";
    if (noEntrega && !String(qs("#observacion")?.value || "").trim()) {
      msg.textContent = estadoEntrega === "REPROGRAMADO" ? "Indica el motivo/fecha acordada para reprogramar." : "Indica el motivo por el que el cliente rechazó el pedido.";
      msg.classList.add("err"); return;
    }

    // cobro deudas: toma montos ingresados (no depende solo del checkbox). En reprogramado/rechazado no hay cobro.
    const seleccion = noEntrega ? [] : qsa(".cd-monto").map(input => {
      const idDeuda = input.getAttribute("data-id");
      const max = num(input.getAttribute("data-max"));
      let montoAbono = roundMoney(num(input.value));
      if (montoAbono > max) montoAbono = max;
      return { idDeuda, monto: +montoAbono.toFixed(2) };
    }).filter(x => x.monto > 0);
    const totalAbonoSel = +seleccion.reduce((a,b)=>a+b.monto,0).toFixed(2);
    const pvSeleccion = noEntrega ? [] : qsa(".cdpv-monto").map(input => {
      const max = num(input.getAttribute("data-max"));
      let montoAbono = roundMoney(num(input.value));
      if (montoAbono > max) montoAbono = max;
      return { idPreventa: input.getAttribute("data-pv"), idCuota: input.getAttribute("data-id"), monto: +montoAbono.toFixed(2) };
    }).filter(x => x.monto > 0 && x.idPreventa && x.idCuota);
    const totalAbonoPv = roundMoney(pvSeleccion.reduce((a, b) => a + b.monto, 0));
    const sinDeudaMonto = noEntrega ? 0 : roundMoney(num(qs("#cd-sindeuda-monto")?.value));
    const totalAbonoMasSin = roundMoney(totalAbonoSel + totalAbonoPv + sinDeudaMonto);
    const cobroMet = { efectivo: num(qs("#cd-efectivo")?.value), yape: num(qs("#cd-yape")?.value), transferencia: num(qs("#cd-transferencia")?.value) };
    const totalCobroMet = +(cobroMet.efectivo + cobroMet.yape + cobroMet.transferencia).toFixed(2);
    if (totalAbonoMasSin > 0 && !(state.returnTo === "deudores" ? state.puedeCobrarDeudas : puedeCobrarEnRuta())) {
      msg.textContent = "No tienes autorización para cobrar deudas. Solicita autorización al administrador."; msg.classList.add("err"); return;
    }
    if (totalAbonoMasSin > 0 && Math.abs(totalCobroMet - totalAbonoMasSin) > 0.01) {
      msg.textContent = `El desglose del cobro de deudas (${money(totalCobroMet)}) debe ser igual al total a abonar (${money(totalAbonoMasSin)}).`;
      msg.classList.add("err"); return;
    }

    if (state.returnTo === "deudores") {
      if (totalAbonoMasSin <= 0) { msg.textContent = "Selecciona al menos una deuda para abonar o ingresa un monto sin deuda registrada."; msg.classList.add("err"); return; }
      try {
        showLoading(true); qs("#btn-save").disabled = true;
        const res = await API.cobrarDeudas({
          pin: state.session.pin,
          idCliente: e.idCliente,
          clienteNombre: e.cliente,
          cobroDeudas: seleccion,
          cobroDeudasMetodos: cobroMet,
          ...(pvSeleccion.length ? { cobroPreventaPagos: pvSeleccion } : {}),
          ...(sinDeudaMonto > 0 ? { cobroSinDeuda: { monto: sinDeudaMonto } } : {}),
          idRuta: state.route ? state.route.idRuta : ""
        });
        if (!res || !res.ok) throw new Error(res && res.error || "No se pudo registrar el cobro de deuda.");
        if (e.idCliente) delete _dvCache[String(e.idCliente)];
        msg.textContent = "Cobro de deuda registrado correctamente."; msg.classList.add("ok");
        toast("Cobro registrado");
        closeDetailModal({ restore: false });
        if (state.debtBackTo === "admin") { await loadAdminDashboard(); await loadAdminSection("deudas"); setView("admin"); }
        else { await loadDeudores(); setView("deudores"); }
      } catch (err) {
        msg.textContent = err.message || String(err); msg.classList.add("err");
      } finally {
        qs("#btn-save").disabled = (state.returnTo === "deudores") ? (!state.puedeCobrarDeudas || isViewingHistory()) : (routeIsFinalizada() || isViewingHistory());
        showLoading(false);
      }
      return;
    }

    const agSrc = (!noEntrega && typeof getAgregadosFromUI === "function" && qs("#ag-base-monto")) ? getAgregadosFromUI() : { totalMonto: roundMoney(monto), totalBultos: roundMoney(num(e.totB)), baseBultos: roundMoney(num(e.baseBultos ?? e.totB)), baseMonto: roundMoney(num(e.baseMonto ?? monto)), items: Array.isArray(e.agregados)?e.agregados:[] };
    const ag = state.isAdmin ? agSrc : { totalMonto: roundMoney(num(e.montoCobrar != null ? e.montoCobrar : e.totMont)), totalBultos: roundMoney(num(e.totB)), baseBultos: roundMoney(num(e.baseBultos ?? e.totB)), baseMonto: roundMoney(num(e.baseMonto ?? (e.montoCobrar!=null?e.montoCobrar:e.totMont))), items: Array.isArray(e.agregados)?e.agregados:[] };
    const adjTipoF = (!noEntrega && !e.esSoloCobro) ? (qs("#adj-tipo")?.value || "") : "";
    const adjMontoF = adjTipoF ? roundMoney(num(qs("#adj-monto")?.value)) : 0;
    const adjMotivoF = (qs("#adj-motivo")?.value || "").trim();
    const ajFirmadoF = adjTipoF === "CORRECCION" ? adjMontoF : (adjTipoF === "DESCUENTO" ? -adjMontoF : 0);
    if (adjTipoF && !(adjMontoF > 0)) { msg.textContent = "Ingresa el monto del ajuste mayor que cero, o elige Sin ajuste."; msg.classList.add("err"); return; }
    if (adjTipoF && adjMontoF > 0 && !adjMotivoF) { msg.textContent = "Indica el motivo del " + (adjTipoF === "DESCUENTO" ? "descuento" : "la corrección de precio") + "."; msg.classList.add("err"); qs("#adj-motivo")?.focus({ preventScroll: true }); return; }
    const montoSinAjusteFinal = noEntrega ? roundMoney(ag.totalMonto) : roundMoney(agSrc.totalMonto);
    const montoFinal = roundMoney(montoSinAjusteFinal + ajFirmadoF);
    if (!noEntrega && montoFinal < 0) { msg.textContent = "El descuento no puede superar el monto del pedido."; msg.classList.add("err"); return; }
    const totBFinal = roundMoney(ag.totalBultos);
    const totalPagadoFinal = noEntrega ? 0 : roundMoney(num(pago.efectivo)+num(pago.yape)+num(pago.transferencia));
    const saldoFinal = noEntrega ? 0 : Math.max(0, roundMoney(montoFinal - totalPagadoFinal));
    const generaDeudaFinal = !noEntrega && qs("#genera-deuda").checked && saldoFinal > 0;
    if (!noEntrega && totalPagadoFinal > roundMoney(montoFinal + 0.011)) {
      msg.textContent = `El total pagado (${money(totalPagadoFinal)}) no puede superar el monto a cobrar (${money(montoFinal)}). Registra en Efectivo solo el monto aplicado y usa "Cliente paga con" para calcular el vuelto.`;
      msg.classList.add("err"); return;
    }
    if (generaDeudaFinal && !vence && !String(e.idDeudaGenerada || "").trim()) {
      msg.textContent = "Selecciona la fecha de vencimiento para la deuda.";
      msg.classList.add("err"); return;
    }
    const payload = {
      pin: state.session.pin,
      idUsuario: state.session.usuario.id,
      usuarioNombre: state.session.usuario.nombre,
      ruta: { idRuta: r.idRuta, spreadsheetId: r.spreadsheetId, hoja: r.hoja, fecha: r.fecha, conductor: r.conductor },
      entrega: {
        idEntrega: e.idEntrega,
        row: e.row,
        idCliente: e.idCliente || "",
        cliente: e.cliente || "",
        montoCobrar: montoSinAjusteFinal,
        ajuste: { tipo: adjTipoF, monto: adjMontoF, motivo: adjMotivoF },
        totB: totBFinal,
        baseBultos: roundMoney(ag.baseBultos),
        baseMonto: roundMoney(ag.baseMonto),
        agregados: ag.items || []
      },
      pagoHoy: pago,
      totalPagadoHoy: totalPagadoFinal,
      generaDeuda: generaDeudaFinal,
      deudaNueva: generaDeudaFinal ? { monto: saldoFinal, vencimiento: vence } : null,
      cobroDeudas: seleccion,
      cobroDeudasMetodos: cobroMet,
      ...(pvSeleccion.length ? { cobroPreventaPagos: pvSeleccion } : {}),
      ...(sinDeudaMonto > 0 ? { cobroSinDeuda: { monto: sinDeudaMonto } } : {}),
      estadoEntrega: estadoEntrega,
      fechaReprogramacion: estadoEntrega === "REPROGRAMADO" ? (qs("#fecha-reprogramacion")?.value || "") : "",
      observacion: qs("#observacion")?.value || "",
      adminEdit: state.returnTo === "admin" && !!state.isAdmin
    };

    try {
      showLoading(true);
      qs("#btn-save").disabled = true;
      const res = await API.saveEntrega(payload);
      if (!res || !res.ok) throw new Error(res && res.error || "No se pudo guardar.");
      msg.textContent = "Guardado y sincronizado correctamente."; msg.classList.add("ok");
      const repro = res?.reprogramacion;
      if (estadoEntrega === "REPROGRAMADO" && repro?.moved) {
        toast(`Pedido reprogramado para ${repro.fechaDestino}. Se movió a la ruta ${repro.idRutaDestino}.`, 4500);
      } else if (estadoEntrega === "REPROGRAMADO" && repro?.duplicated) {
        toast(`Pedido ya estaba reprogramado para ${repro.fechaDestino} (ruta ${repro.idRutaDestino}).`, 4500);
      } else {
        toast("Guardado correctamente");
      }
      if (state.debtsByClient[e.idCliente]) delete state.debtsByClient[e.idCliente];
      if (e.idCliente) delete _dvCache[String(e.idCliente)];
      closeDetailModal({ restore: false });
      if (state.returnTo === "admin") {
        await loadAdminDashboard();
        await loadAdminRouteDetail(state.route?.idRuta);
        setView("admin");
      } else {
        await loadRoute();
        setView("route");
      }
    } catch (err) {
      msg.textContent = err.message || String(err); msg.classList.add("err");
      toast(err.message || "Error al guardar", 4000);
    } finally {
      qs("#btn-save").disabled = (state.returnTo === "deudores") ? (!state.puedeCobrarDeudas || isViewingHistory()) : (routeIsFinalizada() || isViewingHistory());
      showLoading(false);
    }
  }

  let _historyReq = 0;
  async function loadRouteHistory(opts = {}) {
    if (!state.session) return;
    if (!opts.keepSection) setRouteSection("historial", { skipLoad: true });
    const panel = qs("#history-panel");
    const list = qs("#history-list");
    if (panel) panel.classList.remove("hidden");
    const reqId = ++_historyReq;
    if (!opts.silent) list.innerHTML = `<span class="muted small">Cargando rutas...</span>`;
    try {
      const res = await API.listRoutes({ pin: state.session.pin, limit: 20 });
      if (reqId !== _historyReq) return;
      if (!res || !res.ok) throw new Error(res && res.error || "No se pudo cargar el historial de rutas.");
      state.routeHistory = Array.isArray(res.rutas) ? res.rutas : [];
      if (!state.routeHistory.length) { list.innerHTML = `<span class="muted small">No hay rutas para mostrar.</span>`; return; }
      list.innerHTML = state.routeHistory.map(r => {
        const active = state.route && String(state.route.idRuta) === String(r.idRuta);
        const estado = String(r.estado || "").toUpperCase();
        return `<div class="history-item ${active ? "active" : ""}">
          <div class="h-main">
            <div class="h-title">${esc(fmtFechaCorta(r.fecha))} · ${esc(r.conductor || "")}</div>
            <div class="h-sub">${esc(r.hoja || "")} · ${esc(estado || "SIN ESTADO")}</div>
          </div>
          <button class="btn ${active ? "btn-light":"btn-primary"}" data-hist="${esc(r.idRuta)}">${active ? "Viendo" : "Ver"}</button>
        </div>`;
      }).join("");
      qsa("[data-hist]").forEach(btn => btn.addEventListener("click", () => openHistoricalRoute(btn.getAttribute("data-hist"))));
      aplicarFiltroListas("#hist-q", "#history-list", ".history-item");
    } catch (e) {
      if (reqId === _historyReq) list.innerHTML = `<span class="msg err">${esc(e.message || String(e))}</span>`;
    }
  }

  async function openHistoricalRoute(idRuta) {
    if (!idRuta) return;
    try {
      showLoading(true);
      const res = await API.getRouteById({ pin: state.session.pin, idRuta });
      if (!res || !res.ok) throw new Error(res && res.error || "No se pudo cargar la ruta seleccionada.");
      state.route = res.ruta || null;
      state.entregas = Array.isArray(res.entregas) ? res.entregas : [];
      state.routeTotals = res.totales || null;
      if (res.deudasPorCliente) state.debtsByClient = { ...state.debtsByClient, ...res.deudasPorCliente };
      // Sincronizar la fecha mostrada con la ruta seleccionada (antes quedaba la fecha anterior en el selector)
      if (res.ruta?.fecha) { state.routeDate = res.ruta.fecha; const deFecha = qs("#route-date"); if (deFecha) deFecha.value = res.ruta.fecha; }
      state.viewingHistory = String(idRuta) !== String(state.activeRouteId || "") || String(res.ruta?.fecha || "") !== String(todayISO());
      setRouteSection("hoy", { skipLoad: true });
      renderRoute();
      setView("route");
      loadRouteHistory({ silent: true, keepSection: true });
      window.scrollTo({ top: 0, behavior: "smooth" });
      toast(state.viewingHistory ? (String(res.ruta?.fecha || "") > String(todayISO()) ? "Ruta futura cargada (solo lectura)" : "Ruta anterior cargada (solo lectura)") : "Ruta activa cargada", 1800);
    } catch (e) {
      toast(e.message || String(e), 4000);
    } finally { showLoading(false); }
  }

  async function backToActiveRoute() {
    setRouteSection("hoy", { skipLoad: true });
    const t = todayISO(); const de = qs("#route-date"); if (de) de.value = t; state.routeDate = t;
    if (isViewingHistory()) await loadRoute({ forceToday: true, fecha: t, idRuta: null });
    else await loadRoute({ fecha: t, idRuta: null, forceToday: true });
  }

  // ===== Calendario de rutas =====
  function calRange(ym) {
    const parts = String(ym || "").split("-").map(Number);
    const now = new Date();
    const y = parts[0] || now.getFullYear();
    const m = Math.min(12, Math.max(1, parts[1] || (now.getMonth() + 1)));
    const mm = String(m).padStart(2, "0");
    const last = new Date(y, m, 0).getDate();
    return { desde: `${y}-${mm}-01`, hasta: `${y}-${mm}-${String(last).padStart(2, "0")}`, y, m };
  }
  function calShift(ym, delta) {
    const { y, m } = calRange(ym);
    const d = new Date(y, m - 1 + delta, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  }
  async function loadCalendar(which, opts = {}) {
    if (!state.session || !state.cal || !state.cal[which]) return;
    const c = state.cal[which];
    if (!opts.force && c.mapLoadedFor === c.cursor && c.ts && (Date.now() - c.ts < 5 * 60 * 1000)) { renderCalendar(which); return; }
    try {
      const { desde, hasta } = calRange(c.cursor);
      const res = await API.listRouteDates({ pin: state.session.pin, desde, hasta });
      if (res && res.ok) { c.map = {}; (res.fechas || []).forEach(f => { c.map[f.fecha] = f; }); c.mapLoadedFor = c.cursor; c.ts = Date.now(); }
    } catch {}
    renderCalendar(which);
  }
  function renderCalendar(which) {
    const box = qs("#cal-modal-grid"); if (!box) return;
    const c = state.cal[which]; if (!c) return;
    const { y, m } = calRange(c.cursor);
    const label = new Date(y, m - 1, 1).toLocaleDateString("es-ES", { month: "long", year: "numeric" });
    const lbl = qs("#cal-modal-label"); if (lbl) lbl.textContent = label;
    const selected = which === "rep" ? (qs("#route-date")?.value || state.routeDate || todayISO()) : adminFecha();
    const today = todayISO();
    const firstDow = (new Date(y, m - 1, 1).getDay() + 6) % 7;
    const days = new Date(y, m, 0).getDate();
    let html = `<div class="cal-grid"><div class="cal-dow">Lun</div><div class="cal-dow">Mar</div><div class="cal-dow">Mié</div><div class="cal-dow">Jue</div><div class="cal-dow">Vie</div><div class="cal-dow">Sáb</div><div class="cal-dow">Dom</div>`;
    for (let i = 0; i < firstDow; i++) html += `<div class="cal-day outside"></div>`;
    for (let d = 1; d <= days; d++) {
      const iso = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      const info = c.map[iso];
      const dow = (new Date(y, m - 1, d).getDay() + 6) % 7;
      const cls = ["cal-day"];
      if (info) cls.push(info.abiertas > 0 ? "has-open" : "has-route");
      if (dow >= 5) cls.push("weekend");
      if (iso === today) cls.push("is-today");
      if (iso === selected) cls.push("is-selected");
      const title = info ? `${fmtFechaCorta(iso)} · ${info.total} ruta(s)${info.abiertas ? ` (${info.abiertas} abierta(s))` : " (finalizada(s))"}` : `${fmtFechaCorta(iso)} · Sin rutas`;
      html += `<button type="button" class="${cls.join(" ")}" data-cal-day="${iso}" title="${esc(title)}" aria-label="${esc(title)}">${d}${info ? `<span class="cal-dot"></span>` : ""}</button>`;
    }
    html += `</div>`;
    box.innerHTML = html;
  }

  function openCalendar(which) {
    if (!state.session || !state.cal || !state.cal[which]) return;
    state.calScope = which;
    const sel = which === "rep" ? (qs("#route-date")?.value || state.routeDate || todayISO()) : adminFecha();
    state.cal[which].cursor = String(sel || todayISO()).slice(0, 7);
    const sub = qs("#cal-modal-sub"); if (sub) sub.textContent = which === "rep" ? "Tus rutas asignadas · toca un día para verlo" : "Todas las rutas · toca un día para cargarlo";
    showLayer("cal-modal");
    loadCalendar(which);
  }
  function closeCalModal() { hideLayer("cal-modal"); }
  function openBackupModal() {
    showLayer("backup-modal");
    const esM = !!state.session?.usuario?.esAdminMaestro;
    const mz = qs("#maestro-zone"); if (mz) mz.classList.toggle("hidden", !esM);
    ["#btn-admin-backup-crear", "#btn-admin-backup", "#btn-admin-restore"].forEach(sel => { const b = qs(sel); if (b) b.classList.toggle("hidden", !esM); });
    const body = qs("#backup-modal .modal-body"); if (body) body.scrollTop = 0;
    loadBackupList(true);
  }
  function closeBackupModal() { hideLayer("backup-modal"); }
  // Modal generico de informacion independiente: cada lectura puntual (cuadre, detalle) en su propio modal, sin mezclar secciones
  function openInfoModal(title, subtitle, html) {
    const m = qs("#info-modal"); if (!m) return null;
    const t = qs("#info-modal-title"); if (t) t.textContent = title || "Información";
    const s = qs("#info-modal-sub"); if (s) s.textContent = subtitle || "";
    const b = qs("#info-modal-body"); if (b) { b.innerHTML = html || ""; b.scrollTop = 0; }
    showLayer("info-modal");
    return b;
  }
  let _avWrapHome = null;
  // ===== Minimizar modales: cada ventana es INDEPENDIENTE y se acumula (clave = modal + panel si aplica);
  // el contenido queda intacto y todo persiste en sessionStorage: al refrescar, los minimizados y el borrador siguen ahi =====
  const _minimized = new Map();
  function minKey(modalEl) {
    if (modalEl.id === "form-modal") { const p = qs("#form-modal .form-pane:not(.hidden)"); return p ? `form-modal:${p.id}` : "form-modal"; }
    return modalEl.id;
  }
  function serializeVals(container) {
    const vals = {};
    if (!container) return vals;
    qsa("input, select, textarea", container).forEach(el => {
      if (!el.id) return;
      if (el.type === "checkbox" || el.type === "radio") { if (el.checked) vals[el.id] = true; }
      else vals[el.id] = el.value;
    });
    return vals;
  }
  function applyVals(container, vals) {
    if (!container || !vals) return;
    Object.entries(vals).forEach(([id, v]) => {
      const el = qs("#" + CSS.escape(id), container); if (!el) return;
      if (el.type === "checkbox" || el.type === "radio") el.checked = !!v;
      else el.value = v;
    });
  }
  function serializeFormSnapshot() {
    const snap = { vals: serializeVals(qs("#form-modal")), phones: {}, addrs: {} };
    try { ["adm-c-tels", "adm-u-tels", "adm-v-tels"].forEach(cid => { if (qs("#" + cid) && typeof getPhoneValues === "function") snap.phones[cid] = getPhoneValues(cid); }); } catch (e) {}
    try { ["adm-c-dirs", "adm-u-dirs", "adm-v-dirs"].forEach(cid => { if (qs("#" + cid) && typeof getAddressValues === "function") snap.addrs[cid] = getAddressValues(cid); }); } catch (e) {}
    snap.entregaRows = qsa("#admin-ruta-entregas .admin-entrega-row").map(row => ({
      cliente: row.querySelector(".ar-cliente")?.value || "", idCliente: row.dataset.clientId || row.querySelector(".ar-idcliente")?.value || "",
      direccion: row.querySelector(".ar-dir")?.value || "", zona: row.querySelector(".ar-zona")?.value || "", vend: row.querySelector(".ar-vend")?.value || "",
      observacion: row.querySelector(".ar-obs")?.value || "", baseBultos: row.querySelector(".ar-base-bultos")?.value ?? "", baseMonto: row.querySelector(".ar-base-monto")?.value ?? "",
      esSoloCobro: row.dataset.soloCobro === "1", cobrosSeleccion: [...row.querySelectorAll(".ar-cobro-chk:checked")].map(x => x.value),
      deudaMomento: row.querySelector(".ar-deuda-momento")?.checked ? { monto: row.querySelector(".ar-deuda-monto")?.value || "", concepto: row.querySelector(".ar-deuda-concepto")?.value || "" } : null,
      agregados: qsa(".ar-ag-row", row).map(ar => ({ desc: ar.querySelector(".ar-ag-desc")?.value || "", bultos: ar.querySelector(".ar-ag-b")?.value ?? "", monto: ar.querySelector(".ar-ag-m")?.value ?? "" }))
    }));
    snap.avRows = qsa("#admin-autoventa-items .avc-row").map(rw => ({ producto: rw.querySelector(".avc-producto")?.value || "", cantidad: rw.querySelector(".avc-cant")?.value ?? "", precioUnitario: rw.querySelector(".avc-precio")?.value ?? "" }));
    return snap;
  }
  function applyFormSnapshot(snap) {
    if (!snap) return;
    try { Object.entries(snap.phones || {}).forEach(([cid, vals]) => ensurePhoneRows(cid, vals)); } catch (e) {}
    try { Object.entries(snap.addrs || {}).forEach(([cid, vals]) => ensureAddressRows(cid, vals)); } catch (e) {}
    if (Array.isArray(snap.entregaRows) && snap.entregaRows.length) {
      const boxE = qs("#admin-ruta-entregas");
      if (boxE) { boxE.innerHTML = ""; snap.entregaRows.forEach(d => addAdminEntregaRow(d)); try { renumberAdminEntregaRows(); } catch (e) {} }
    }
    if (Array.isArray(snap.avRows) && snap.avRows.length) {
      const boxA = qs("#admin-autoventa-items");
      if (boxA) { boxA.innerHTML = ""; snap.avRows.forEach(d => addAutoventaRow(d)); }
    }
    applyVals(qs("#form-modal"), snap.vals);
  }
  function buildMinEntry(modalEl) {
    const id = modalEl.id;
    const title = (qs(".modal-title", modalEl)?.textContent || id).trim();
    const pane = id === "form-modal" ? (qs("#form-modal .form-pane:not(.hidden)")?.id || null) : null;
    let ctx = {}, snapshot = null;
    if (id === "form-modal") snapshot = serializeFormSnapshot();
    else if (id === "app-modal") ctx = { idRuta: state.adminRouteId || null };
    else if (id === "detail-modal") { ctx = { idEntrega: state.current?.idEntrega || null, idRuta: state.route?.idRuta || state.adminRouteId || null }; snapshot = { vals: serializeVals(modalEl) }; }
    else if (id === "cuenta-modal") ctx = { idCliente: (typeof _cuentaData !== "undefined" && _cuentaData?.cliente?.idCliente) || null };
    else if (id === "asist-dia-modal") ctx = { fecha: qs("#asist-fecha")?.value || "" };
    else if (id === "deuda-modal") { snapshot = { vals: serializeVals(modalEl) }; ctx = { idCliente: (typeof _dmClienteId !== "undefined" ? _dmClienteId : "") || null }; }
    else if (id === "cal-modal") ctx = { scope: state.calScope || "adm" };
    else if (id === "info-modal") {
      const t = qs("#info-modal-title")?.textContent || "";
      if (qs("#info-modal-body")?.contains(qs("#admin-autoventa-wrap"))) ctx = { kind: "av-admin", idRuta: state.adminRouteId || null };
      else if (t.includes("Autoventa")) ctx = { kind: "av-rep", idRuta: state.route?.idRuta || null };
      else if (t.includes("Cuadre")) ctx = { kind: state.isAdmin ? "cuadre-admin" : "cuadre-rep", idRuta: state.isAdmin ? state.adminRouteId : (state.route?.idRuta || null) };
      else ctx = { kind: "generic" };
    }
    return { title, pane, ctx, snapshot };
  }
  function persistMinimized() {
    try { sessionStorage.setItem("me_minimized_v1", JSON.stringify([..._minimized.entries()])); } catch (e) {}
  }
  function renderMinBar() {
    const bar = qs("#minimized-bar"); if (!bar) return;
    bar.innerHTML = [..._minimized.entries()].map(([key, e]) => `<div class="min-chip"><span class="min-title">${esc(e.title)}</span><button type="button" class="btn btn-primary btn-small" data-restore-modal="${esc(key)}">Restaurar</button><button type="button" class="btn btn-light btn-small" data-discard-modal="${esc(key)}" title="Cerrar sin restaurar">&times;</button></div>`).join("");
    bar.classList.toggle("hidden", _minimized.size === 0);
    qsa("[data-restore-modal]", bar).forEach(b => b.addEventListener("click", () => restoreMinimized(b.getAttribute("data-restore-modal"))));
    qsa("[data-discard-modal]", bar).forEach(b => b.addEventListener("click", () => { _minimized.delete(b.getAttribute("data-discard-modal")); persistMinimized(); renderMinBar(); }));
  }
  function minimizeModal(modalId) {
    const m = qs("#" + modalId); if (!m || m.classList.contains("hidden")) return;
    const key = minKey(m);
    _minimized.set(key, buildMinEntry(m));
    hideLayer(modalId);
    persistMinimized();
    renderMinBar();
  }
  async function restoreMinimized(key) {
    const e = _minimized.get(key); if (!e) return;
    _minimized.delete(key); persistMinimized(); renderMinBar();
    const modalId = key.split(":")[0];
    try {
      if (modalId === "app-modal" && e.ctx?.idRuta) { await loadAdminRouteDetail(e.ctx.idRuta); return; }
      if (modalId === "detail-modal" && e.ctx?.idEntrega) {
        if (state.isAdmin && e.ctx.idRuta && String(state.adminRouteId || "") !== String(e.ctx.idRuta)) await loadAdminRouteDetail(e.ctx.idRuta);
        await openDetail(e.ctx.idEntrega, state.isAdmin ? "admin" : "route");
        if (e.snapshot) applyVals(qs("#detail-modal"), e.snapshot.vals);
        return;
      }
      if (modalId === "info-modal") {
        const kind = e.ctx?.kind;
        if (kind === "av-rep") renderAutoventaModal(false);
        else if (kind === "cuadre-rep") qs("#btn-rep-cuadre")?.click();
        else if (kind === "cuadre-admin" || kind === "av-admin") {
          if (e.ctx?.idRuta) await loadAdminRouteDetail(e.ctx.idRuta);
          (kind === "cuadre-admin" ? qs("#btn-admin-cuadre") : qs("#btn-admin-autoventa"))?.click();
        }
        return;
      }
      if (modalId === "cuenta-modal" && e.ctx?.idCliente) { openEstadoCuenta(e.ctx.idCliente); return; }
      if (modalId === "asist-dia-modal") { openAsistDiaModal(); return; }
      if (modalId === "cal-modal") { openCalendar(e.ctx?.scope || "adm"); return; }
      if (modalId === "backup-modal") { openBackupModal(); return; }
      if (modalId === "deuda-modal") { openDeudaModal(e.ctx?.idCliente ? { idCliente: e.ctx.idCliente } : {}); if (e.snapshot) applyVals(qs("#deuda-modal"), e.snapshot.vals); return; }
      if (modalId === "form-modal") {
        if (e.snapshot) applyFormSnapshot(e.snapshot);
        if (e.pane) qsa("#form-modal .form-pane").forEach(p => p.classList.toggle("hidden", p.id !== e.pane));
        showLayer("form-modal");
        return;
      }
      showLayer(modalId);
    } catch (err) { toast(err?.message || String(err), 4000); }
  }
  function loadMinimizedFromStorage() {
    try {
      const raw = sessionStorage.getItem("me_minimized_v1");
      if (!raw) return;
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) { arr.forEach(([k, v]) => { if (k && v) _minimized.set(k, v); }); renderMinBar(); }
    } catch (e) {}
  }
  document.addEventListener("click", (ev) => {
    const mb = ev.target.closest ? ev.target.closest("[data-minimize]") : null;
    if (!mb) return;
    const mid = mb.closest(".modal")?.id;
    if (mid && mid !== "pin-modal") minimizeModal(mid);
  });
  window.addEventListener("beforeunload", () => {
    try {
      qsa(".modal:not(.hidden)").forEach(m => {
        if (m.id === "pin-modal") return;
        const key = minKey(m);
        if (!_minimized.has(key)) _minimized.set(key, buildMinEntry(m));
      });
      persistMinimized();
    } catch (e) {}
  });

  function closeInfoModal() {
    try {
      const wrap = qs("#admin-autoventa-wrap");
      if (wrap && qs("#info-modal-body")?.contains(wrap) && _avWrapHome?.parent?.isConnected) {
        _avWrapHome.parent.insertBefore(wrap, _avWrapHome.next || null);
        wrap.classList.add("hidden");
        wrap.style.cssText = "margin:10px 0;padding:12px";
      }
      _avWrapHome = null;
    } catch (e) {}
    hideLayer("info-modal");
  }

  // ===== ADMIN =====
  function adminFecha() {
    const el = qs("#admin-fecha");
    let guardada = "";
    try { const gv = localStorage.getItem("me_admin_fecha") || ""; if (/^\d{4}-\d{2}-\d{2}$/.test(gv)) guardada = gv; } catch (e) {}
    const v = el && el.value ? el.value : (state.admin.fecha || guardada || todayISO());
    if (el && !el.value) el.value = v;
    state.admin.fecha = v;
    try { if (/^\d{4}-\d{2}-\d{2}$/.test(v)) localStorage.setItem("me_admin_fecha", v); } catch (e) {}
    return v;
  }

  // Muestra solo las pestañas permitidas al usuario (el maestro ve todo)
  function aplicarSeccionesVisibles() {
    const esM = !!state.session?.usuario?.esAdminMaestro;
    const u = state.session?.usuario || {};
    qsa('.admin-nav-btn[data-admin-sec]').forEach(b => {
      const s = b.getAttribute('data-admin-sec');
      let ok;
      if (s === 'asistencias') ok = esM || !!u.puedeVerAsistencias;
      else if (s === 'nuevo') ok = esM || !!u.puedeVerPreventas;
      else ok = esM || (u.secciones || {})[s] !== false;
      b.classList.toggle('hidden', !ok);
    });
  }

  function setAdminSection(sec) {
    const allowed = ["dashboard","rutas","clientes","usuarios","deudas","vendedores","asistencias","nuevo"];
    state.admin.section = allowed.includes(sec) ? sec : "dashboard";
    qsa(".admin-nav-btn[data-admin-sec]").forEach(b => b.classList.toggle("active", b.getAttribute("data-admin-sec") === state.admin.section));
    qsa(".admin-section").forEach(el => el.classList.toggle("hidden", el.id !== `admin-sec-${state.admin.section}`));
    try { qs(`.admin-nav-btn[data-admin-sec="${state.admin.section}"]`)?.scrollIntoView({ block: "nearest", inline: "center" }); } catch (e) {}
  }

  // Tarjetas plegables del panel: cada tarjeta con titulo directo se puede abrir/cerrar y recuerda su estado
  function aplicarAcordeones() {
    qsa('.admin-section .card').forEach((card, idx) => {
      const h = card.querySelector(':scope > h3');
      if (!h || h.dataset.acc === '1') return;
      h.dataset.acc = '1';
      h.classList.add('acc-head');
      const sec = card.closest('.admin-section')?.id || 'x';
      const key = `me_acc_${sec}_${idx}_${String(h.textContent || '').trim().slice(0, 18)}`;
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'acc-toggle'; btn.setAttribute('aria-label', 'Mostrar u ocultar la sección');
      btn.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      h.appendChild(btn);
      const aplicar = (oculto) => {
        let el = h.nextElementSibling;
        while (el) { el.classList.toggle('acc-hidden', oculto); el = el.nextElementSibling; }
        card.classList.toggle('acc-collapsed', oculto);
        btn.setAttribute('aria-expanded', String(!oculto));
      };
      let guardado = false; try { guardado = sessionStorage.getItem(key) === '1'; } catch (e) {}
      aplicar(guardado);
      const toggle = () => { const oculto = !card.classList.contains('acc-collapsed'); aplicar(oculto); try { sessionStorage.setItem(key, oculto ? '1' : '0'); } catch (e) {} };
      h.addEventListener('click', (ev) => { if (ev.target.closest('button:not(.acc-toggle), a, input, select')) return; toggle(); });
      btn.addEventListener('click', (ev) => { ev.stopPropagation(); toggle(); });
    });
  }

  async function loadAdminSection(sec, opts = {}) {
    if (!state.session || !state.isAdmin) return;
    // Seccion no permitida: no se entra (el maestro siempre puede); se va a la primera permitida
    if (sec && !state.session?.usuario?.esAdminMaestro) {
      const uP = state.session?.usuario || {};
      const perms = uP.secciones || {};
      const permitida = (s) => s === 'asistencias' ? !!uP.puedeVerAsistencias : s === 'nuevo' ? !!uP.puedeVerPreventas : perms[s] !== false;
      if (!permitida(sec)) {
        if (!opts.silent) toast("No tienes permiso para esa sección.", 3500);
        const alt = ['dashboard', 'rutas', 'usuarios', 'vendedores', 'clientes', 'deudas', 'asistencias', 'nuevo'].find(permitida);
        if (!alt) return;
        sec = alt;
      }
    }
    if (sec) setAdminSection(sec);
    const current = state.admin.section;
    const msg = qs("#admin-msg");
    if (msg && !opts.silent) { msg.textContent = "Cargando..."; msg.className = "msg muted"; }
    try {
      if (current === "dashboard") {
        if (!opts.silent) showLoading(true);
        const res = await API.adminDashboard({ pin: state.session.pin, fecha: adminFecha() });
        if (!res || !res.ok) throw new Error(res?.error || "No se pudo cargar el panel admin.");
        state.admin.dashboard = res; renderAdminDashboard(res);
        loadBackupList(); // mini-estado de respaldos al instante (sin esperar al tick)
      } else if (current === "deudas") {
        await Promise.all([loadAdminDeudas(opts), loadAdminMovimientos(opts)]);
      } else if (current === "usuarios") {
        await loadAdminUsuarios(opts);
      } else if (current === "clientes") {
        await Promise.all([loadAdminVendedores({ silent: true }), loadAdminClientes(opts)]);
      } else if (current === "vendedores") {
        await loadAdminVendedores(opts);
      } else if (current === "asistencias") {
        await loadAsistencias(opts);
      } else if (current === "nuevo") {
        await loadPreventas(opts);
      } else if (current === "rutas") {
        const res = await API.adminDashboard({ pin: state.session.pin, fecha: adminFecha() });
        if (!res || !res.ok) throw new Error(res?.error || "No se pudieron cargar las rutas.");
        state.admin.dashboard = res; renderAdminDashboard(res);
        loadCalendar("adm");
        await Promise.all([loadAdminUsuarios({ silent: true }), loadAdminClientes({ silent: true }), loadAdminVendedores({ silent: true })]);
      }
      if (msg && !opts.silent) { msg.textContent = "Listo."; msg.className = "msg ok"; }
    } catch (e) {
      if (msg) { msg.textContent = e.message || String(e); msg.className = "msg err"; }
      if (!opts.silent) toast(e.message || String(e), 4000);
    } finally { if (!opts.silent) showLoading(false); aplicarAcordeones(); }
  }

  // Detalle al tocar un total cobrado: lista los movimientos exactos que lo componen
  async function openCajaDetalle(alcance) {
    const fecha = adminFecha();
    openModal(alcance === "rutas" ? "Detalle del recaudado de las rutas del día" : "Detalle de la caja del día", `${fmtFechaCorta(fecha)} · ${alcance === "rutas" ? "Pagos y cobros registrados en las rutas de la fecha" : "Cobros registrados en la fecha (hora de Perú)"}`);
    const box = qs("#admin-route-detail"); if (!box) return;
    box.innerHTML = `<span class="muted small">Cargando movimientos…</span>`;
    try {
      const res = await API.adminCajaDetalle({ pin: state.session.pin, fecha, alcance: alcance === "rutas" ? "RUTAS" : "CAJA" });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo cargar el detalle.");
      const tLbl = (t) => ({ PAGO_ENTREGA: 'Pago de pedido', COBRO_DEUDA: 'Abono de deuda', AUTOVENTA: 'Venta de autoventa' }[String(t || '').toUpperCase()] || String(t || 'Movimiento'));
      const items = (res.movimientos || []).map(m => `
        <div class="item">
          <div class="item-head"><div><div class="item-name">${esc(tLbl(m.tipo))}${m.clienteNombre ? ` · ${esc(m.clienteNombre)}` : ""}${m.idRuta ? ` · ${esc(m.idRuta)}` : ""}</div><div class="item-addr">${esc(fmtFechaLocal(m.fechaHora, true))} · Usuario: <strong>${esc(m.usuario || "-")}</strong></div></div><span class="badge st-PAGADO">${money(m.montoAplicado)}</span></div>
          <div class="item-meta"><div><span class="label">Ef/Yape/Tr:</span> <strong>${money(m.efectivo)} / ${money(m.yape)} / ${money(m.transferencia)}</strong></div><div><span class="label">Resultado:</span> <strong>${esc(m.resultado || "-")}</strong></div></div>
          ${m.observacion ? `<div class="muted small obs-strong"><strong>${esc(m.observacion)}</strong></div>` : ""}
        </div>`).join("");
      box.innerHTML = (items || `<div class="empty card" style="margin:0">Sin movimientos de dinero en este alcance.</div>`)
        + `<div class="totals-grid mt"><div class="totals-cell total" style="grid-column:1/-1"><span class="k">Total de los movimientos listados</span><strong>${money(res.total)}</strong></div></div>`;
    } catch (e) { box.innerHTML = `<span class="msg err">${esc(e.message || String(e))}</span>`; }
  }

  function renderAlertasDashboard(res) {
    const card = qs("#admin-alertas-card"), body = qs("#admin-alertas-body");
    if (!card || !body) return;
    const lista = Array.isArray(res?.rutasAbiertasAnteriores) ? res.rutasAbiertasAnteriores : [];
    const venc = res?.vencidos || {};
    const hayVencidos = num(venc.ruta) > 0 || num(venc.preventa) > 0;
    if (!lista.length && !hayVencidos) { card.classList.add("hidden"); body.innerHTML = ""; return; }
    card.classList.remove("hidden");
    const filaVenc = (etiqueta, monto, n, extraBtn) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:5px 0;border-top:1px solid var(--border)"><span><strong class="text-danger">${etiqueta}: ${money(monto)}</strong> · ${esc(n)} pendiente(s)</span>${extraBtn || ""}</div>`;
    const puedePv = !!state.session?.usuario?.esAdminMaestro || !!state.session?.usuario?.puedeVerPreventas;
    body.innerHTML =
      (num(venc.ruta) > 0 ? filaVenc("Deuda de ruta vencida", venc.ruta, venc.nRuta, `<button type="button" class="btn btn-light btn-small" data-alerta-ir="deudas">Ir a Deudas</button>`) : "")
      + (num(venc.preventa) > 0 ? filaVenc("Cuotas PRE VENTAS vencidas", venc.preventa, venc.nPreventa, puedePv ? `<button type="button" class="btn btn-light btn-small" data-alerta-ir="nuevo">Ir a PRE VENTAS</button>` : "") : "")
      + lista.map(r => `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:5px 0;border-top:1px solid var(--border)"><span><strong>${esc(r.conductor || r.idRuta)}</strong> · ${esc(fmtFechaCorta(r.fecha))} · ${esc(r.hoja || r.idRuta)} <span class="badge st-PARCIAL">${esc(r.estado || "ABIERTA")}</span></span><button type="button" class="btn btn-light btn-small" data-alerta-ver="${esc(r.fecha)}">Ver</button></div>`).join("")
      + `<div style="margin-top:6px">Las rutas abiertas de días anteriores quedaron sin finalizar: cada repartidor las verá automáticamente al abrir la app (puede seguir trabajando en ellas). Los vencidos salen de la fecha de vencimiento de cada deuda/cuota.</div>`;
    qsa("[data-alerta-ir]", body).forEach(b => b.addEventListener("click", () => loadAdminSection(b.getAttribute("data-alerta-ir"))));
    qsa("[data-alerta-ver]", body).forEach(b => b.addEventListener("click", async () => {
      const f = b.getAttribute("data-alerta-ver");
      const fe = qs("#admin-fecha"); if (fe) fe.value = f;
      state.admin.fecha = f;
      await loadAdminSection("rutas");
    }));
  }

  function renderAdminDashboard(res) {
    const sum = qs("#admin-summary");
    const tot = qs("#admin-totals");
    const rutas = Array.isArray(res.rutas) ? res.rutas : [];
    const cob = res.cobrosHoy || {};
    const deu = res.resumenDeudas || {};
    const totalRecaudado = roundMoney(rutas.reduce((a,r)=>a+num(r.recaudado),0));
    const totalMonto = roundMoney(rutas.reduce((a,r)=>a+num(r.montoTotal),0));
    const totalBultos = roundMoney(rutas.reduce((a,r)=>a+num(r.totalBultos),0));
    if (sum) sum.innerHTML = `
      <div class="sum-item"><div class="n">${rutas.length}</div><div class="t">Rutas</div></div>
      <div class="sum-item" data-caja-detalle="rutas" title="Toca para ver los movimientos que componen este total" style="cursor:pointer"><div class="n">${money(totalRecaudado)}</div><div class="t">Recaudado rutas del día</div></div>
      <div class="sum-item"><div class="n">${money(totalMonto)}</div><div class="t">Monto pedidos del día</div></div>
      <div class="sum-item"><div class="n">${esc(totalBultos)}</div><div class="t">Bultos</div></div>
      <div class="sum-item" title="Ruta ${money(deu.saldoRuta || 0)}${num(deu.saldoPreventa) > 0 ? ` + PRE VENTA ${money(deu.saldoPreventa)}` : ""}"><div class="n">${money(deu.saldoTotal||0)}</div><div class="t">Deuda pendiente</div></div>
      <div class="sum-item"><div class="n">${esc(res.enLinea||0)}</div><div class="t">En línea ahora</div></div>
    `;
    const pagPedTot = roundMoney(rutas.reduce((a,r)=>a+roundMoney(num(r.recaudado)-num(r.cobroDeuda)-num(r.autoventaTotal)),0));
    const cobRutTot = roundMoney(rutas.reduce((a,r)=>a+num(r.cobroDeuda),0));
    const avRutTot = roundMoney(rutas.reduce((a,r)=>a+num(r.autoventaTotal),0));
    const notaEl = qs("#admin-summary-note");
    if (notaEl) notaEl.textContent = `Recaudado en las rutas de la fecha = pagos de pedidos ${money(pagPedTot)} + cobro de deudas en esas rutas ${money(cobRutTot)} + autoventa ${money(avRutTot)}. El monto de pedidos es el valor vendido de la fecha (cobrado o por cobrar); por eso el recaudado puede ser menor — o mayor si incluye cobros de deudas anteriores.`;
    renderAlertasDashboard(res);
    if (tot) {
      tot.classList.remove("hidden");
      tot.innerHTML = `
        <h4>Caja del día (cobros registrados en la fecha)</h4>
        <div class="totals-grid">
          <div class="totals-cell"><span class="k">Efectivo</span><strong>${money(cob.efectivo)}</strong></div>
          <div class="totals-cell"><span class="k">Yape</span><strong>${money(cob.yape)}</strong></div>
          <div class="totals-cell"><span class="k">Transferencia</span><strong>${money(cob.transferencia)}</strong></div>
          <div class="totals-cell total" data-caja-detalle="caja" title="Toca para ver los movimientos que componen este total" style="cursor:pointer"><span class="k">Total caja del día</span><strong>${money(cob.total)}</strong></div>
        </div>
        <div class="muted small mt">Por concepto: pagos de pedidos ${money(cob.pagosPedidos||0)} · cobro de deudas ${money(cob.cobroDeudas||0)} · autoventa neto ${money(cob.autoventaNeta||0)}. La caja del día incluye cobros de deudas de días anteriores registrados hoy; no incluye el valor de pedidos vendidos aún no cobrados.</div>`;
    }
    // Cierre de caja diario (tarjeta + datos para impresion)
    const cierreRows = rutas.map(r => {
      const pagPedR = roundMoney(num(r.recaudado) - num(r.cobroDeuda) - num(r.autoventaTotal));
      return { idRuta: r.idRuta, conductor: r.conductor || r.idUsuario || "-", hoja: r.hoja || "", estado: r.estado || "", montoPedidos: num(r.montoTotal), pagadoPedidos: pagPedR, cobroDeudas: num(r.cobroDeuda), autoventa: num(r.autoventaTotal), totalRuta: num(r.recaudado), efectivo: num(r.efectivo), yape: num(r.yape), transferencia: num(r.transferencia) };
    });
    state.admin.cierre = { fecha: res.fecha || adminFecha(), rutas: cierreRows, cobrosHoy: cob, totales: { montoPedidos: totalMonto, pagadoPedidos: pagPedTot, cobroDeudas: cobRutTot, autoventa: avRutTot, totalRutas: totalRecaudado } };
    const cierreBody = qs("#cierre-body");
    if (cierreBody) {
      const filaC = (r) => `<tr><td><strong>${esc(r.conductor)}</strong> · ${esc(r.hoja || r.idRuta)}<div class="muted small">${esc(r.idRuta)} · ${esc(r.estado)}</div></td><td class="r" data-label="Monto pedidos">${money(r.montoPedidos)}</td><td class="r" data-label="Pagado pedidos">${money(r.pagadoPedidos)}</td><td class="r" data-label="Cobro deudas">${money(r.cobroDeudas)}</td><td class="r" data-label="Autoventa">${money(r.autoventa)}</td><td class="r" data-label="Total ruta"><strong>${money(r.totalRuta)}</strong></td></tr>`;
      cierreBody.innerHTML = (cierreRows.length ? `<div style="overflow-x:auto"><table class="cuadre-tabla"><thead><tr><th>Ruta</th><th class="r">Monto pedidos</th><th class="r">Pagado pedidos</th><th class="r">Cobro deudas</th><th class="r">Autoventa</th><th class="r">Total ruta</th></tr></thead><tbody>${cierreRows.map(filaC).join("")}<tr class="cuadre-total"><td>TOTAL RUTAS DEL DÍA</td><td class="r" data-label="Monto pedidos">${money(totalMonto)}</td><td class="r" data-label="Pagado pedidos">${money(pagPedTot)}</td><td class="r" data-label="Cobro deudas">${money(cobRutTot)}</td><td class="r" data-label="Autoventa">${money(avRutTot)}</td><td class="r" data-label="Total ruta">${money(totalRecaudado)}</td></tr></tbody></table></div>` : `<div class="empty card" style="margin:0">Sin rutas en la fecha seleccionada.</div>`)
        + `<div class="muted small mt">Caja registrada hoy por movimientos: pagos de pedidos <strong>${money(cob.pagosPedidos||0)}</strong> · cobro de deudas <strong>${money(cob.cobroDeudas||0)}</strong> · autoventa neto <strong>${money(cob.autoventaNeta||0)}</strong> = <strong>${money(cob.total)}</strong> (Efectivo ${money(cob.efectivo)} · Yape ${money(cob.yape)} · Transferencia ${money(cob.transferencia)}). Puede diferir del total por rutas cuando hoy se cobran deudas de rutas de otros días.</div>`;
    }
    qsa("[data-caja-detalle]").forEach(el => el.addEventListener("click", () => openCajaDetalle(el.getAttribute("data-caja-detalle"))));
    const renderRutaList = (list) => {
      if (!list) return;
      if (!rutas.length) { list.innerHTML = `<div class="empty card" style="margin:0">No hay rutas para la fecha.</div>`; return; }
      list.innerHTML = rutas.map(r => `
        <div class="item">
          <div class="item-head">
            <div><div class="item-name">${esc(r.conductor||r.idUsuario||"-")} · ${esc(r.hoja||r.idRuta)}</div>
            <div class="item-addr">${esc(fmtFechaCorta(r.fecha))} · ${esc(r.estado||"")} · ${esc(r.totalEntregas||0)} entregas</div></div>
            <div class="item-actions"><button class="btn btn-light btn-small" data-admin-print-route="${esc(r.idRuta)}">Imprimir</button><button class="btn btn-light btn-small" data-admin-route="${esc(r.idRuta)}">Ver</button>${state.session?.usuario?.esAdminMaestro ? `<button class="btn btn-danger btn-small" data-admin-del-route="${esc(r.idRuta)}">Eliminar</button>` : ""}</div>
          </div>
          <div class="item-meta">
            <div><span class="label">Recaudado:</span> <strong>${money(r.recaudado)}</strong></div>
            <div><span class="label">Monto:</span> <strong>${money(r.montoTotal)}</strong></div>
          </div>
        </div>`).join("");
      qsa("[data-admin-route]", list).forEach(btn => btn.addEventListener("click", () => loadAdminRouteDetail(btn.getAttribute("data-admin-route"))));
      qsa("[data-admin-print-route]", list).forEach(btn => btn.addEventListener("click", async () => {
        const idRuta = btn.getAttribute("data-admin-print-route");
        try { showLoading(true); const res = await API.adminRouteDetail({ pin: state.session.pin, idRuta }); if (!res?.ok) throw new Error(res?.error||"No se pudo cargar ruta"); if (res.ruta && res.autoventa && !res.ruta.autoventa) res.ruta.autoventa = res.autoventa; printRouteSheet(res.ruta, res.entregas); }
        catch(e){ toast(e.message||String(e), 3500); } finally { showLoading(false); }
      }));
      qsa("[data-admin-del-route]", list).forEach(btn => btn.addEventListener("click", async () => {
        const idRuta = btn.getAttribute("data-admin-del-route");
        if (!idRuta) return;
        const ok = await eliminarRutaConConfirmacion(idRuta, {});
        if (ok) { await refreshAdminRoutes(); loadCalendar("adm", { force: true }); }
      }));
    };
    renderRutaList(qs("#admin-rutas"));
    renderRutaList(qs("#admin-rutas-sec"));
    aplicarFiltroListas("#adm-rutas-q", "#admin-rutas, #admin-rutas-sec");
  }

  async function refreshAdminRoutes() {
    if (state.admin.section === "rutas") { await loadAdminSection("rutas", { silent: true }); }
    else { await loadAdminDashboard({ silent: true }); }
  }

  function anyModalOpen() { return !!qs(".modal:not(.hidden)"); }
  function syncModalBody() { document.body.classList.toggle("modal-open", anyModalOpen()); }
  function isLayerOpen(id) { const m = qs("#" + id); return !!m && !m.classList.contains("hidden"); }
  // Pila de capas: cada modal que se abre queda ENCIMA del anterior (orden de llegada, LIFO)
  const _capaStack = [];
  function subirCapa(id) {
    const m = qs("#" + id); if (!m) return;
    const i = _capaStack.indexOf(id); if (i >= 0) _capaStack.splice(i, 1);
    _capaStack.push(id);
    // Base 60: siempre por encima del contenido y por debajo del escudo de privacidad (130) y de la carga
    m.style.zIndex = String(60 + _capaStack.length);
  }
  function quitarCapa(id) {
    const i = _capaStack.indexOf(id); if (i >= 0) _capaStack.splice(i, 1);
    const m = qs("#" + id); if (m) m.style.zIndex = "";
  }
  function showLayer(id) {
    const m = qs("#" + id); if (!m) return;
    if (id !== "form-modal" && _minimized.has(id)) { _minimized.delete(id); renderMinBar(); }
    m.classList.remove("hidden"); m.setAttribute("aria-hidden", "false");
    subirCapa(id);
    syncModalBody();
  }
  function hideLayer(id) {
    const m = qs("#" + id); if (!m) return;
    m.classList.add("hidden"); m.setAttribute("aria-hidden", "true");
    quitarCapa(id);
    syncModalBody();
  }
  function openModal(title, subtitle) {
    const m = qs("#app-modal"); if (!m) return;
    const wasHidden = m.classList.contains("hidden");
    const t = qs("#app-modal-title"); if (t) t.textContent = title || "Detalle";
    const s = qs("#app-modal-sub"); if (s) s.textContent = subtitle || "";
    m.classList.remove("hidden"); m.setAttribute("aria-hidden", "false");
    subirCapa("app-modal");
    syncModalBody();
    if (wasHidden) { const body = qs(".modal-body", m); if (body) body.scrollTop = 0; }
  }
  function closeModal() { hideLayer("app-modal"); }

  const FORM_PANES = {
    cliente: { pane: "#form-pane-cliente", title: "Nuevo cliente", sub: "El nombre y el DNI/RUC son obligatorios. Puedes añadir teléfonos y direcciones.", focus: "#adm-c-nombre" },
    usuario: { pane: "#form-pane-usuario", title: "Nuevo usuario", sub: "Define el PIN y el rol. El nombre de hoja es el que verá el repartidor.", focus: "#adm-u-nombre" },
    vendedor: { pane: "#form-pane-vendedor", title: "Nuevo vendedor", sub: "Registra los datos del vendedor una sola vez.", focus: "#adm-v-nombre" },
    empleado: { pane: "#form-pane-empleado", title: "Nuevo empleado", sub: "Registra al empleado con su jornada y horario programado.", focus: "#adm-e-nombre" },
    ruta: { pane: "#form-pane-ruta", title: "Nueva ruta", sub: "Completa la cabecera y agrega los pedidos. Al crear, la ruta aparecerá en Resumen.", focus: "#adm-r-usuario" },
  };
  // ===== Aviso de datos sin guardar: cualquier modal de registro marca su "suciedad" con input/change =====
  const _modalesSucios = new Set();
  ["input", "change"].forEach(evName => document.addEventListener(evName, (ev) => {
    const m = ev.target?.closest?.(".modal");
    if (m && m.id && m.id !== "descartar-modal") _modalesSucios.add(m.id);
  }, true));
  let _descartarResolve = null;
  function confirmarDescarte(titulo, texto) {
    const m = qs("#descartar-modal");
    if (!m) return Promise.resolve(window.confirm((titulo || "¿Descartar lo que llenaste?") + "\n\n" + (texto || "")));
    const t = qs("#descartar-modal-title"); if (t) t.textContent = titulo || "¿Descartar lo que llenaste?";
    const p = qs("#descartar-modal-text"); if (p) p.textContent = texto || "Si cierras ahora, perderás lo que escribiste. Puedes seguir editando o descartar los cambios.";
    showLayer("descartar-modal");
    setTimeout(() => qs("#btn-descartar-ok")?.focus({ preventScroll: true }), 80);
    return new Promise(res => { _descartarResolve = res; });
  }
  function cerrarDescarte(res) {
    hideLayer("descartar-modal");
    if (_descartarResolve) { const r = _descartarResolve; _descartarResolve = null; r(!!res); }
  }

  function openFormModal(type, opts = {}) {
    const cfg = FORM_PANES[type]; if (!cfg) return;
    // Abrir de nuevo ESTE panel descarta su version minimizada; otro panel minimizado (p. ej. la ruta) se conserva
    const kMin = "form-modal:" + cfg.pane;
    if (_minimized.has(kMin)) { _minimized.delete(kMin); persistMinimized(); renderMinBar(); }
    qsa("#form-modal .form-pane").forEach(p => p.classList.add("hidden"));
    const pane = qs(cfg.pane); if (pane) pane.classList.remove("hidden");
    const t = qs("#form-modal-title"); if (t) t.textContent = opts.title || cfg.title;
    const s = qs("#form-modal-sub"); if (s) s.textContent = opts.subtitle !== undefined ? opts.subtitle : cfg.sub;
    clearFormMsg();
    _modalesSucios.delete("form-modal");
    showLayer("form-modal");
    const body = qs("#form-modal-body"); if (body) body.scrollTop = 0;
    setTimeout(() => {
      const el = qs(cfg.focus);
      if (el) { try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch {} } }
    }, 80);
  }
  // Cierra el formulario; si hay datos escritos y no se fuerza (p. ej. tras guardar), primero pregunta
  async function closeFormModal(opts = {}) {
    const forzar = opts === true || opts?.force === true;
    if (!forzar && _modalesSucios.has("form-modal")) {
      const descartar = await confirmarDescarte("¿Cerrar y perder lo que llenaste?", "Hay datos sin guardar en este formulario. Si cierras ahora se perderán. Puedes seguir editando o descartar los cambios.");
      if (!descartar) return false;
    }
    _modalesSucios.delete("form-modal");
    hideLayer("form-modal");
    return true;
  }
  function setFormMsg(text, kind = "msg") {
    const el = qs("#form-modal-msg");
    if (!el) return;
    el.textContent = text || "";
    el.className = kind;
  }
  function clearFormMsg() { setFormMsg("", "msg"); }
  function openDetailModal() {
    const m = qs("#detail-modal"); if (!m) return;
    closeModal();
    const vd = qs("#view-detail"); if (vd) vd.classList.remove("hidden");
    const t = qs("#detail-modal-title"); if (t) t.textContent = qs("#detail-cliente")?.textContent || "Pedido";
    const s = qs("#detail-modal-sub"); if (s) s.textContent = [state.current?.zona ? `Zona: ${state.current.zona}` : "", state.current?.idCliente ? `ID: ${state.current.idCliente}` : "", (state.current?.vendedorNombre || state.current?.vend) ? `Vendedor: ${state.current.vendedorNombre || state.current.vend}` : "", state.current?.esSoloCobro ? "SOLO COBRO" : ""].filter(Boolean).join(" · ");
    m.classList.remove("hidden"); m.setAttribute("aria-hidden", "false");
    subirCapa("detail-modal");
    syncModalBody();
    const body = qs("#detail-modal-body"); if (body) body.scrollTop = 0;
  }
  function closeDetailModal({ restore = true } = {}) {
    hideLayer("detail-modal");
    if (restore && state.returnTo === "admin" && state.adminRouteId) {
      loadAdminRouteDetail(state.adminRouteId);
    }
  }
  let _pinResolve = null;
  // ===== Altas rapidas: un modalito dedicado para registrar cliente/vendedor/repartidor sin salir de donde estabas =====
  // Devuelve una promesa con el registro creado (o null si se cancela), para continuar el flujo original.
  let _altaResolve = null, _altaTipo = "";
  function altaRapida(tipo, opts = {}) {
    const cfg = {
      cliente: { modal: "alta-cliente-modal", focus: "#alta-c-nombre", pre: { "#alta-c-nombre": opts.nombre, "#alta-c-tel": opts.telefono, "#alta-c-dir": opts.direccion, "#alta-c-zona": opts.zona } },
      vendedor: { modal: "alta-vendedor-modal", focus: "#alta-v-nombre", pre: { "#alta-v-nombre": opts.nombre, "#alta-v-tel": opts.telefono } },
      usuario: { modal: "alta-usuario-modal", focus: "#alta-u-nombre", pre: { "#alta-u-nombre": opts.nombre, "#alta-u-tel": opts.telefono } },
    }[tipo];
    if (!cfg) return Promise.resolve(null);
    _altaTipo = tipo;
    ["#alta-c-nombre", "#alta-c-dni", "#alta-c-tel", "#alta-c-dir", "#alta-c-zona", "#alta-v-nombre", "#alta-v-dni", "#alta-v-tel", "#alta-u-nombre", "#alta-u-pin", "#alta-u-dni", "#alta-u-tel"].forEach(id => { const el = qs(id); if (el) el.value = ""; });
    Object.entries(cfg.pre || {}).forEach(([id, v]) => { const el = qs(id); if (el && v) el.value = v; });
    ["#alta-c-msg", "#alta-v-msg", "#alta-u-msg"].forEach(id => { const m = qs(id); if (m) { m.textContent = ""; m.className = "msg"; } });
    _modalesSucios.delete(cfg.modal);
    showLayer(cfg.modal);
    setTimeout(() => { try { qs(cfg.focus)?.focus({ preventScroll: true }); } catch (e) {} }, 80);
    return new Promise(res => { _altaResolve = res; });
  }
  async function cerrarAltaRapida(res = null) {
    const idModal = _altaTipo ? `alta-${_altaTipo}-modal` : null;
    // Al cerrar sin guardar (X, fondo, Esc) con datos escritos: primero avisa
    if (idModal && res === null && _modalesSucios.has(idModal)) {
      const descartar = await confirmarDescarte("¿Cerrar y perder lo que llenaste?", "Escribiste datos en este registro rápido. Si cierras ahora se perderán. Puedes seguir editando o descartar los cambios.");
      if (!descartar) return false;
    }
    if (idModal) { const m = qs("#" + idModal); if (m) hideLayer(m.id); _modalesSucios.delete(idModal); }
    _altaTipo = "";
    if (_altaResolve) { const r = _altaResolve; _altaResolve = null; r(res); }
    return true;
  }

  function openPinConfirm({ title = "Confirmar contraseña", text = "", sub = "Esta acción es definitiva.", okLabel = "Confirmar" } = {}) {
    const promptText = `${text}\n\nIngresa tu contraseña (PIN de administrador):`;
    const modalEl = qs("#pin-modal");
    const inputEl = qs("#pin-confirm-input");
    if (!modalEl || !inputEl) {
      const v = window.prompt(promptText, "");
      return Promise.resolve(v && String(v).trim() ? String(v).trim() : null);
    }
    return new Promise(resolve => {
      _pinResolve = resolve;
      const t = qs("#pin-modal-title"); if (t) t.textContent = title;
      const s = qs("#pin-modal-sub"); if (s) s.textContent = sub;
      const tx = qs("#pin-modal-text"); if (tx) tx.textContent = text;
      const ok = qs("#btn-pin-ok"); if (ok) ok.textContent = okLabel;
      if (inputEl) inputEl.value = "";
      resetPinEye("pin-confirm-input");
      const msg = qs("#pin-modal-msg"); if (msg) { msg.textContent = ""; msg.className = "msg"; }
      showLayer("pin-modal");
      setTimeout(() => {
        const i = qs("#pin-confirm-input");
        if (!i || i.offsetParent === null) {
          hideLayer("pin-modal");
          const v = window.prompt(promptText, "");
          closePinModal(v && String(v).trim() ? String(v).trim() : null);
          return;
        }
        try { i.scrollIntoView({ block: "center" }); } catch (e) {}
        try { i.focus({ preventScroll: true }); } catch { i.focus(); }
      }, 300);
    });
  }
  function closePinModal(result = null) {
    hideLayer("pin-modal");
    if (_pinResolve) { const r = _pinResolve; _pinResolve = null; r(result); }
  }
  function pinModalSubmit() {
    const v = String(qs("#pin-confirm-input")?.value || "").trim();
    const msg = qs("#pin-modal-msg");
    if (!v) { if (msg) { msg.textContent = "Ingresa tu contraseña para continuar."; msg.className = "msg err"; } return; }
    closePinModal(v);
  }
  async function eliminarRutaConConfirmacion(idRuta, meta = {}) {
    let vr = null;
    try {
      showLoading(true);
      vr = await API.adminDeleteRuta({ pin: state.session.pin, idRuta, verificar: true });
      if (!vr || !vr.ok) throw new Error(vr?.error || "No se pudo verificar la ruta.");
    } catch (e) { toast(e.message || String(e), 5000); return false; }
    finally { showLoading(false); }
    const adv = Array.isArray(vr?.advertencias) ? vr.advertencias : [];
    const textoPin = adv.length
      ? `${adv.join("\n")}\n\nSi aun así deseas eliminarla, ingresa tu contraseña: se borrará definitivamente (pedidos, pagos, deudas y movimientos de esta ruta).`
      : `Se eliminará la ruta ${idRuta}${meta.hoja ? ` (${meta.hoja})` : ""}${meta.fecha ? ` del ${meta.fecha}` : ""}. Esta acción no se puede deshacer. Ingresa tu contraseña para confirmar.`;
    const pin = await openPinConfirm({ title: "Eliminar ruta definitivamente", text: textoPin, okLabel: "Sí, eliminar ruta" });
    if (!pin) return false;
    try {
      showLoading(true);
      const dr = await API.adminDeleteRuta({ pin: state.session.pin, idRuta, confirmPin: pin });
      if (!dr || !dr.ok) throw new Error(dr?.error || "No se pudo eliminar la ruta.");
      toast("Ruta eliminada.", 2200);
      return true;
    } catch (e) { toast(e.message || String(e), 4500); return false; }
    finally { showLoading(false); }
  }
  function closeTopModal() {
    if (isLayerOpen("descartar-modal")) return cerrarDescarte(false);
    if (isLayerOpen("cmd-modal")) return hideLayer("cmd-modal");
    if (isLayerOpen("pin-modal")) return closePinModal(null);
    if (isLayerOpen("cal-modal")) return closeCalModal();
    if (isLayerOpen("alta-cliente-modal") || isLayerOpen("alta-vendedor-modal") || isLayerOpen("alta-usuario-modal")) return cerrarAltaRapida(null);
    if (isLayerOpen("fecha-modal")) return hideLayer("fecha-modal");
    if (isLayerOpen("pv-filtro-modal")) return hideLayer("pv-filtro-modal");
    if (isLayerOpen("pv-modal")) return pvCerrarForm();
    if (isLayerOpen("pv-sec-modal")) return pvCerrarSeccionModal();
    if (isLayerOpen("pv-ws-modal")) return pvCerrarWsModal();
    if (isLayerOpen("asist-modal")) return closeAsistModal();
    if (isLayerOpen("empleados-modal")) return hideLayer("empleados-modal");
    if (isLayerOpen("feriados-modal")) return closeFeriadosModal();
    if (isLayerOpen("asist-reporte-modal")) return closeAsistReporteModal();
    if (isLayerOpen("asist-dia-modal")) return closeAsistDiaModal();
    if (isLayerOpen("backup-modal")) return closeBackupModal();
    if (isLayerOpen("info-modal")) return closeInfoModal();
    if (isLayerOpen("cuenta-modal")) return closeCuentaModal();
    if (isLayerOpen("deuda-modal")) return closeDeudaModal();
    if (isLayerOpen("panel-modal")) return hideLayer("panel-modal");
    if (isLayerOpen("detail-modal")) return closeDetailModal();
    if (isLayerOpen("form-modal")) return closeFormModal();
    if (isLayerOpen("app-modal")) return closeModal();
  }
  function closeAllModals() {
    hideLayer("app-modal"); hideLayer("form-modal"); hideLayer("detail-modal"); hideLayer("cal-modal"); hideLayer("backup-modal"); hideLayer("cuenta-modal"); hideLayer("deuda-modal"); hideLayer("info-modal");
    hideLayer("asist-modal"); hideLayer("asist-dia-modal"); hideLayer("asist-reporte-modal"); hideLayer("feriados-modal"); hideLayer("empleados-modal");
    hideLayer("pv-sec-modal"); hideLayer("pv-modal"); hideLayer("pv-ws-modal"); hideLayer("pv-filtro-modal"); hideLayer("fecha-modal"); hideLayer("panel-modal"); hideLayer("cmd-modal");
    cerrarAltaRapida(null);
    closePinModal(null);
    const vd = qs("#view-detail"); if (vd) vd.classList.add("hidden");
  }
  // Desplegables de sugerencias: se cierran al salir del campo, con Enter/Escape o al tocar fuera; nunca quedan pegados tapando otros campos
  function hideOtherSuggestions(exceptEl) {
    qsa(".ar-suggestions").forEach(el => { if (el !== exceptEl && !el.classList.contains("hidden")) { el.classList.add("hidden"); el.innerHTML = ""; } });
  }
  function bindSugAutoClose(input, sug, closeFn) {
    if (!input || !sug || input.dataset.sugBound) return;
    input.dataset.sugBound = "1";
    const close = closeFn || (() => { sug.classList.add("hidden"); sug.innerHTML = ""; });
    const dismiss = () => { input.dataset.sugDismissed = "1"; close(); };
    input.addEventListener("input", () => { delete input.dataset.sugDismissed; });
    input.addEventListener("blur", () => {
      setTimeout(() => {
        const ae = document.activeElement;
        if (ae === input || (ae && sug.contains(ae))) return;
        dismiss();
      }, 220);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); dismiss(); }
      else if (e.key === "Enter") { dismiss(); }
    });
    document.addEventListener("click", (e) => { if (e.target !== input && !sug.contains(e.target)) dismiss(); }, true);
  }

  function bindEnterToSave(scope, buttonSelector, opts = {}) {
    if (!scope) return;
    scope.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const t = e.target;
      if (!t || !["INPUT", "SELECT"].includes(t.tagName)) return;
      if (t.tagName === "INPUT") {
        const type = String(t.type || "text").toLowerCase();
        if (["checkbox", "radio", "button", "submit", "file", "date"].includes(type)) return;
      }
      if (opts.excludeSelector && t.closest && t.closest(opts.excludeSelector)) return;
      e.preventDefault();
      e.stopPropagation();
      qs(buttonSelector)?.click();
    });
  }

  function calcIeTotal(id) {
    const bb = num(qs(`#adm-ie-bb-${id}`)?.value);
    const bm = num(qs(`#adm-ie-bm-${id}`)?.value);
    let addB = 0, addM = 0;
    qsa(`#adm-ie-ag-${id} .adm-ie-ag-row`).forEach(rw => { addB = roundMoney(addB + num(rw.querySelector('.a-b')?.value)); addM = roundMoney(addM + num(rw.querySelector('.a-m')?.value)); });
    const el = qs(`#adm-ie-total-${id}`);
    if (el) el.textContent = `Total: ${roundMoney(bb + addB)} bultos · S/ ${roundMoney(bm + addM).toFixed(2)} (original ${roundMoney(bb)} b / S/ ${roundMoney(bm).toFixed(2)} + agregados ${roundMoney(addB)} b / S/ ${roundMoney(addM).toFixed(2)})`;
  }

  function addIeAgRow(id, item = {}, opts = {}) {
    const list = qs(`#adm-ie-ag-${id}`); if (!list) return;
    const row = document.createElement("div");
    row.className = "item adm-ie-ag-row"; row.style.padding = "10px";
    row.innerHTML = `<div class="grid3"><div><label>Descripción</label><input class="a-d" value="${esc(item.desc || "")}" placeholder="Agregado"></div><div><label>Bultos</label><input class="a-b" type="number" min="0" step="0.01" value="${esc(item.bultos ?? "")}"></div><div><label>Monto S/</label><input class="a-m" type="number" min="0" step="0.01" value="${esc(item.monto ?? "")}"></div></div><div class="item-actions"><button type="button" class="btn btn-light btn-small a-rm">Quitar</button></div>`;
    row.querySelector('.a-rm')?.addEventListener('click', () => { row.remove(); calcIeTotal(id); });
    row.querySelectorAll('input').forEach(i => i.addEventListener('input', () => calcIeTotal(id)));
    list.appendChild(row);
    calcIeTotal(id);
    if (opts.focus) { row.scrollIntoView({ block: "nearest", behavior: "smooth" }); row.querySelector('.a-d')?.focus({ preventScroll: true }); }
  }

  // Etiqueta legible del enlace de cobro guardado en una entrega (PV|preventa|cuota -> "cuota PRE VENTAS ...")
  function etiquetaCobroEntrega(e) {
    const lista = Array.isArray(e?.idsCobro) ? e.idsCobro.map(String).filter(Boolean) : [];
    const enc = String(e?.idDeudaCobro || "").trim();
    if (!lista.length && enc) lista.push(enc.startsWith("PV|") || enc.startsWith("DEU|") ? enc : "DEU|" + enc);
    if (!lista.length) return "deuda";
    if (lista.length > 1) return `${lista.length} deudas/cuotas`;
    const unico = lista[0];
    if (unico.startsWith("PV|")) {
      const det = Array.isArray(e.detalleCobroDeuda) ? e.detalleCobroDeuda.find(x => x && x.tipo === "PREVENTA" && String(x.idCuota) === String(unico.split("|")[2] || "")) : null;
      return `cuota PRE VENTAS${det ? ` #${det.numCuota}` : ""}`;
    }
    return unico.replace(/^DEU\|/, "");
  }

  // Abre en un MODAL CENTRADO el contenido que se va a editar (mueve el nodo: conserva sus eventos)
  function abrirPanelModal(el, titulo, sub) {
    const m = qs("#panel-modal"), body = qs("#panel-modal-body");
    if (!m || !body || !el) return;
    const t = qs("#panel-modal-title"); if (t) t.textContent = titulo || "Editar";
    const s = qs("#panel-modal-sub"); if (s) s.textContent = sub || "";
    el.classList.remove("hidden");
    body.innerHTML = "";
    body.appendChild(el);
    showLayer("panel-modal");
  }

  async function loadAdminRouteDetail(idRuta) {
    if (!state.session || !state.isAdmin) return;
    hideLayer("panel-modal"); // lo que se estaba editando se recarga desde cero
    const box = qs("#admin-route-detail");
    if (!box) return;
    qsa("#app-modal .modal-panel > .order-bar").forEach(el => el.remove());
    state.adminRouteId = idRuta;
    box.innerHTML = '<span class="muted small">Cargando detalle...</span>';
    openModal("Detalle de ruta", "Cargando pedidos de la ruta...");
    try {
      // asegurar usuarios para el selector de repartidor al editar la ruta
      if (!Array.isArray(state.admin?.usuarios) || !state.admin.usuarios.length) {
        try { await loadAdminUsuarios({silent:true}); } catch {}
      }
      // asegurar catálogo para mostrar/editar vendedores al agregar pedidos
      if (!Array.isArray(state.admin?.vendedores) || !state.admin.vendedores.length) {
        try { await loadAdminVendedores({silent:true}); } catch {}
      }
      if (!Array.isArray(adminClientesCache) || !adminClientesCache.length) {
        try { await loadAdminClientes({silent:true}); } catch {}
      }
      const res = await API.adminRouteDetail({ pin: state.session.pin, idRuta });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo cargar detalle.");
      const r = res.ruta || {}; const ents = Array.isArray(res.entregas) ? res.entregas : [];
      const finalizada = String(r.estado||'').toUpperCase() === 'FINALIZADA';
      box.innerHTML = `
        <div class="item" style="margin-bottom:10px"><div class="item-head"><div><div class="item-name">${esc(r.conductor||"-")} · ${esc(r.hoja||r.idRuta||"")}</div><div class="item-addr">${esc(fmtFechaCorta(r.fecha))} · Estado: <strong>${esc(r.estado||"")}</strong> · ${ents.length} entregas/clientes</div><div class="muted small" style="margin-top:4px">Organiza el orden de visita arrastrando la fila o usando las flechas. Luego pulsa <strong>Guardar orden</strong>.</div></div><div class="item-actions" style="justify-content:flex-end"><button class="btn btn-primary" id="btn-admin-add-entrega-detail">+ Agregar pedido</button><button class="btn btn-light" id="btn-admin-add-cobro-detail">+ Agregar cobro</button><button class="btn btn-light" id="btn-admin-autoventa">Autoventa</button><button class="btn btn-light" id="btn-admin-edit-ruta">Editar ruta</button><button class="btn btn-light" id="btn-admin-cobros-ruta">Cobros ruta: inactivos</button><button class="btn btn-light" id="btn-admin-cuadre">Cuadre de caja</button><button class="btn btn-light" id="btn-admin-print-ruta2">Imprimir</button>${finalizada ? '<button class="btn btn-light" id="btn-admin-reopen-ruta">Reabrir ruta</button>' : '<button class="btn btn-danger" id="btn-admin-finalizar-ruta">Finalizar ruta</button>'}<button class="btn btn-danger" id="btn-admin-delete-ruta">Eliminar ruta</button></div></div></div>
        <div id="admin-edit-ruta-wrap" class="hidden card" style="margin:10px 0;padding:12px">
          <h4 style="margin-bottom:8px">Editar ruta ${esc(r.idRuta||"")} <span class="muted small">(fecha, repartidor y hoja se pueden cambiar; los pedidos no se mueven)</span></h4>
          <div class="grid3">
            <div><label>Nueva fecha</label><input id="adm-er-fecha" type="date" value="${esc(r.fecha||"")}"></div>
            <div><label>Repartidor</label><select id="adm-er-usuario"></select></div>
            <div><label>Hoja</label><input id="adm-er-hoja" value="${esc(r.hoja||"")}"></div>
          </div>
          <div class="muted small mt">Estado actual: <strong>${esc(r.estado||"-")}</strong> · ${ents.length} pedido(s). Cambiar la fecha o el repartidor no altera pagos, deudas ni el orden de visita.</div>
          <div class="item-actions mt"><button class="btn btn-primary" id="adm-er-save">Guardar cambios de ruta</button><button class="btn btn-light" id="adm-er-cancel">Cancelar</button></div>
          <div id="adm-er-msg" class="msg"></div>
        </div>
        <div id="admin-autoventa-wrap" class="hidden card" style="margin:10px 0;padding:12px">
          <h4 style="margin-bottom:8px">Autoventa — carga que lleva el repartidor</h4>
          <div class="muted small" style="margin-bottom:4px">Productos adicionales que el repartidor lleva para vender en esta ruta, a tu precio. Los vendidos se descuentan solos.</div>
          <div id="admin-autoventa-items-adm"></div>
          <div class="item-actions mt"><button class="btn btn-light" id="adm-av-add">+ Agregar producto</button><button class="btn btn-primary" id="adm-av-save">Guardar carga</button></div>
          <div id="adm-av-msg" class="msg"></div>
          <h4 style="margin:14px 0 8px">Ventas registradas</h4>
          <div id="adm-av-ventas"></div>
        </div>
        <div id="admin-add-entrega-wrap" class="hidden card" style="margin:10px 0;padding:12px">
          <h4 style="margin-bottom:8px">Nuevo pedido / cliente en la ruta</h4>
          <div class="grid2">

            <div><label>ID Cliente</label><input id="adm-ne-idcliente" readonly></div>
            <div><label>Cliente</label><div class="ar-search-wrap"><input id="adm-ne-cliente" placeholder="Escribe el nombre del cliente…" autocomplete="off"><div id="adm-ne-suggestions" class="ar-suggestions hidden"></div></div></div>
            <div><label>Dirección</label><input id="adm-ne-dir"></div>
            <div><label>Zona</label><input id="adm-ne-zona" placeholder="Zona / barrio"></div>
            <div class="span2-movil"><label>Vendedor</label><div class="dni-field"><select id="adm-ne-vend"></select><button type="button" class="btn btn-light btn-small" id="adm-ne-vend-nuevo">+ Registrar vendedor</button></div></div>
            <div><label>Observación</label><input id="adm-ne-obs" placeholder="Opcional (acotación por pedido)"></div>
            <div><label>Bultos original</label><input id="adm-ne-bb" type="number" step="0.01" min="0" placeholder="0"></div>
            <div><label>Monto original (S/)</label><input id="adm-ne-bm" type="number" step="0.01" min="0" placeholder="0.00"></div>
          </div>
          <div class="mt"><div class="detail-head" style="margin-bottom:0"><span class="muted small"><strong>Agregados</strong></span><button type="button" class="btn-back" id="adm-ne-add-ag">+ Agregado</button></div><div id="adm-ne-ag-list"></div><div class="muted small mt">Total: <strong id="adm-ne-total">0 bultos / S/ 0.00</strong></div></div>
          <div class="item-actions mt"><button class="btn btn-light" id="adm-ne-cliente-nuevo">+ Registrar cliente nuevo</button><button class="btn btn-primary" id="adm-ne-save">Guardar pedido</button><button class="btn btn-light" id="adm-ne-cancel">Cancelar</button></div>
          <div id="adm-ne-msg" class="msg"></div>
        </div>
        <div id="admin-add-cobro-wrap" class="hidden card" style="margin:10px 0;padding:12px">
          <h4 style="margin-bottom:8px">Agregar cobro (solo cobro) — elige un cliente con deuda pendiente</h4>
          <div class="ar-search-wrap"><label>Buscar en la lista de deudores</label><input id="ac-search" placeholder="Escribe nombre o ID del cliente…" autocomplete="off"></div>
          <div class="item-actions" style="margin-top:6px"><button type="button" class="btn btn-light btn-small" id="ac-nuevo-cliente">+ Registrar cliente nuevo</button></div>
          <div id="ac-deudores-list" class="list mt" style="max-height:250px;overflow:auto"><span class="muted small">Cargando deudores…</span></div>
          <div class="grid2 mt">
            <div><label>ID Cliente</label><input id="ac-idcliente" readonly></div>
            <div><label>Cliente seleccionado</label><input id="ac-cliente" readonly></div>
            <div><label>Deuda total del cliente</label><input id="ac-saldo" readonly placeholder="—"></div>
            <div class="span2" style="grid-column:1/-1"><label>Deudas / cuotas a cobrar (opcional)</label>
              <div id="ac-cobros-resumen" class="muted small" style="margin:2px 0 4px"></div>
              <div id="ac-cobros-list" class="list"><span class="muted small">Elige un cliente para ver sus deudas.</span></div>
              <p class="muted small" style="margin:4px 0 0">Puedes marcar una o varias. Si no marcas ninguna, la visita sirve para cobrar lo que el cliente pague.</p>
            </div>
          </div>
          <div class="mt" style="border-top:1px dashed var(--border-strong);padding-top:10px">
            <label class="check"><input type="checkbox" id="ac-sin-deuda" /> Es una <strong>deuda NO registrada en el sistema</strong> (recordada en el momento)</label>
            <div id="ac-sin-deuda-fields" class="grid2 mt hidden">
              <div><label>Monto de la deuda recordada (S/) *</label><input id="ac-sin-monto" type="number" step="0.01" min="0" inputmode="decimal" placeholder="0.00" /></div>
              <div><label>Concepto / detalle (opcional)</label><input id="ac-sin-concepto" placeholder="Ej.: saldo de papel de la semana pasada" /></div>
            </div>
            <p class="muted small" style="margin-top:6px">Al agregar, la deuda se registra en el sistema a nombre del cliente y este pedido solo cobro queda enlazado a ella: el repartidor la cobrará en la visita. También puedes elegir arriba un cliente registrado que hoy no figura con deuda.</p>
          </div>
          <div class="item-actions mt"><button class="btn btn-primary" id="ac-save">Agregar cobro</button><button class="btn btn-light" id="ac-cancel">Cancelar</button></div>
          <div id="ac-msg" class="msg"></div>
        </div>
        <div class="muted small" style="margin:8px 0 6px">Arrastra las filas o usa las flechas para ordenar. Al terminar pulsa <strong>Guardar orden</strong>.</div>
        <div style="display:flex;gap:8px;align-items:center;margin:8px 0"><input id="adm-route-filter" type="search" placeholder="Filtrar pedidos por cliente, ID, zona o vendedor…" style="flex:1"></div>
        <div class="order-bar"><div class="actions-left"><button class="btn btn-primary btn-small" id="btn-admin-add-entrega-detail-2">+ Agregar pedido</button><button class="btn btn-light btn-small" id="btn-admin-add-cobro-detail-2">+ Agregar cobro</button></div><button class="btn btn-primary btn-small" id="btn-admin-save-order">Guardar orden</button><span id="adm-order-msg" class="muted small"></span></div>
        <div class="admin-table-wrap"><table class="admin-table admin-route-table-compact" id="admin-route-table"><thead><tr><th style="width:84px">Orden</th><th>Cliente / Zona</th><th>Vendedor</th><th>Pedido</th><th>Pago</th><th>Estado</th><th>Acciones</th></tr></thead><tbody id="admin-route-tbody">
          ${ents.map((e, idx) => {
            const agItems = Array.isArray(e.agregados) ? e.agregados : [];
            const baseB = Number(e.baseBultos ?? e.totB ?? 0);
            const baseM = Number(e.baseMonto ?? e.montoCobrar ?? e.totMont ?? 0);
            const agText = agItems.length ? agItems.map((a,i)=>`${esc(a.desc||`Agregado ${i+1}`)} (${esc(Number(a.bultos||0))} b / S/ ${Number(a.monto||0).toFixed(2)})`).join("<br>") : '<span class="muted small">Sin agregados</span>';
            const rid = esc(e.idEntrega);
            const zonaTxt = e.zona ? `· Zona: ${esc(e.zona)}` : '';
            const vendTxt = e.vend ? esc(e.vend) : '<span class="muted">Sin vendedor</span>';
            const pagoDet = `Ef ${money(e.efectivo||0)} | Ya ${money(e.yape||0)} | Tr ${money(e.transferencia||0)}${num(e.vueltoMonto) ? ` · Pagó con ${e.recibidoEfectivo != null ? money(e.recibidoEfectivo) : "—"} · Vuelto ${money(e.vueltoMonto)}${e.vueltoVia ? ` (${esc(VUELTO_VIA_LABEL[e.vueltoVia] || e.vueltoVia)})` : ''}` : ""}`;
            return `<tr class="adm-order-row" draggable="true" data-ent-id="${rid}">
            <td data-label="Orden"><div style="display:flex;align-items:center;gap:6px"><span class="adm-drag-handle" title="Arrastrar para ordenar" style="cursor:grab;font-size:18px;line-height:1;user-select:none;color:var(--primary)">&#9776;</span><strong class="adm-order-num" style="min-width:18px;text-align:center">${idx+1}</strong><div style="display:flex;flex-direction:row;gap:4px"><button type="button" class="btn btn-light btn-small adm-move-up" data-move-up="${rid}" title="Subir" style="padding:2px 7px;min-width:28px;line-height:1;font-size:13px;font-weight:700">&#9650;</button><button type="button" class="btn btn-light btn-small adm-move-down" data-move-down="${rid}" title="Bajar" style="padding:2px 7px;min-width:28px;line-height:1;font-size:13px;font-weight:700">&#9660;</button></div></div></td>
            <td data-label="Cliente / Zona"><div><strong>${esc(e.cliente||"-")}</strong></div><div class="muted small">ID: ${esc(e.idCliente||"-")}</div><div class="muted small">Dirección: ${esc(e.direccion||"-")}</div><div class="muted small">Zona: ${esc(e.zona||"-")}</div><div class="muted small">Tel: ${esc(e.telefono||"-")}</div>${e.observacion?`<div class="muted small obs-strong"><strong>Obs.: ${esc(e.observacion)}</strong></div>`:""}</td>
            <td data-label="Vendedor">${vendTxt}</td>
            <td data-label="Pedido">${e.esSoloCobro ? `<div><span class="badge st-SOLO_COBRO">SOLO COBRO</span></div><div class="muted small">Visita solo para cobrar ${esc(etiquetaCobroEntrega(e))}</div>` : `<div><strong>${esc(e.totB)} b</strong> · ${money(e.montoCobrar)}</div><div class="muted small">Orig: ${esc(baseB)} b / S/ ${baseM.toFixed(2)}</div><div class="muted small">${agText}</div>${num(e.ajusteMonto) ? `<div class="muted small"><strong>${e.ajusteTipo === 'CORRECCION' ? 'Corrección de precio' : 'Descuento/reclamo'} ${num(e.ajusteMonto) > 0 ? '+' : '−'}${money(Math.abs(num(e.ajusteMonto)))}</strong> · Inicial ${money(roundMoney(num(e.montoCobrar) - num(e.ajusteMonto)))} · Final ${money(e.montoCobrar)}${e.ajusteMotivo ? ` · Motivo: ${esc(e.ajusteMotivo)}` : ""}</div>` : ""}`}</td>
            <td data-label="Pago"><div><strong>${money(e.totalPagadoHoy)}</strong></div><div class="muted small">${pagoDet}</div></td>
            <td data-label="Estado"><div>${badgeEstado(e.estadoEntrega || "PENDIENTE")}</div></td>
            <td data-label="Acciones"><div class="item-actions"><button class="btn btn-light btn-small" data-admin-inline-ent="${rid}">Editar</button><button class="btn btn-light btn-small" data-admin-edit-ent="${rid}">Abrir</button><button class="btn btn-danger btn-small" data-admin-del-ent="${rid}">Eliminar</button></div></td>
          </tr>
          <tr id="adm-inline-row-${rid}" class="hidden adm-inline-row" data-inline-for="${rid}"><td colspan="7">
            <div class="card adm-inline-panel" style="margin:8px 0;padding:12px;">
              <div class="grid3">
                <div><label>Cliente</label><input id="adm-ie-cliente-${rid}" value="${esc(e.cliente||"")}" /></div>
                <div><label>Dirección</label><input id="adm-ie-dir-${rid}" value="${esc(e.direccion||"")}" /></div>
                <div><label>Zona</label><input id="adm-ie-zona-${rid}" value="${esc(e.zona||"")}" /></div>
                <div><label>Vendedor</label><select id="adm-ie-vend-${rid}">${getVendedorOptions(e.vend || e.vendedorNombre || "")}</select></div>
                <div><label>Observación</label><input id="adm-ie-obs-${rid}" value="${esc(e.observacion||"")}" /></div>
                ${e.esSoloCobro ? "" : `<div><label>Bultos original</label><input id="adm-ie-bb-${rid}" type="number" step="0.01" min="0" value="${esc(baseB)}" /></div><div><label>Monto original S/</label><input id="adm-ie-bm-${rid}" type="number" step="0.01" min="0" value="${esc(baseM)}" /></div>`}
              </div>
              ${e.esSoloCobro ? `<div class="msg muted mt">Cobro (solo cobro): sin productos ni monto de pedido. La visita es solo para cobrar <strong>${esc(etiquetaCobroEntrega(e))}</strong>; el cobro se registra al abrir el pedido.</div>` : `<div class="mt"><div class="detail-head" style="margin-bottom:6px"><label style="margin:0">Agregados</label><button class="btn-back" type="button" data-adm-ie-add-ag="${rid}">+ Agregado</button></div><div id="adm-ie-ag-${rid}" class="list"></div></div><div class="muted small mt" id="adm-ie-total-${rid}"></div>`}
              ${num(e.ajusteMonto) ? `<div class="muted small mt">Monto inicial: <strong>${money(roundMoney(num(e.montoCobrar) - num(e.ajusteMonto)))}</strong> · ${e.ajusteTipo === 'CORRECCION' ? 'Corrección de precio' : 'Descuento/reclamo'} ${num(e.ajusteMonto) > 0 ? '+' : '−'}${money(Math.abs(num(e.ajusteMonto)))}${e.ajusteMotivo ? ` — Motivo: ${esc(e.ajusteMotivo)}` : ""} · Monto final: <strong>${money(e.montoCobrar)}</strong></div>` : ""}
              <div class="item-actions mt"><button class="btn btn-primary btn-small" data-adm-ie-save="${rid}">Guardar pedido</button><button class="btn btn-light btn-small" data-adm-ie-cancel="${rid}">Cancelar</button></div>
              <div class="msg" id="adm-ie-msg-${rid}"></div>
            </div>
          </td></tr>`; }).join("") || `<tr><td colspan="7">Sin pedidos</td></tr>`}
        </tbody></table></div>`;
      // La barra de orden es el pie FIJO del panel (fuera del scroll): siempre pegada al borde inferior
      qsa("#app-modal .modal-panel > .order-bar").forEach(el => el.remove());
      const _ob = qs(".order-bar", box), _mp = qs("#app-modal .modal-panel");
      if (_ob && _mp) _mp.appendChild(_ob);
      openModal(`Ruta ${r.hoja || r.idRuta || ""} · ${r.fecha || ""}`, `${r.conductor || "Sin repartidor"} · ${ents.length} pedidos · ${finalizada ? "Finalizada (solo lectura al editar pedidos)" : "Editable"}`);
      qs("#btn-admin-print-ruta2", box)?.addEventListener("click", () => printRouteSheet(r, ents));
      const delRutaBtn = qs("#btn-admin-delete-ruta", box); if (delRutaBtn) delRutaBtn.classList.toggle("hidden", !state.session?.usuario?.esAdminMaestro);
      // Editar cabecera de la ruta ya creada (fecha / repartidor / hoja)
      const erSel = qs("#adm-er-usuario", box);
      if (erSel) {
        const usersAll = Array.isArray(state.admin?.usuarios) ? state.admin.usuarios : [];
        const reps = usersAll.filter(u => u.activo && String(u.rol).toUpperCase() === 'REPARTIDOR');
        let erOpts = reps.map(u => `<option value="${esc(u.idUsuario)}" data-nombre="${esc(u.conductorHoja||u.nombre)}">${esc(u.nombre)} (${esc(u.idUsuario)})</option>`).join("");
        const curId = String(r.idUsuario || "");
        if (curId && !reps.some(u => String(u.idUsuario) === curId)) erOpts += `<option value="${esc(curId)}" data-nombre="${esc(r.conductor||"")}">${esc(r.conductor||"Repartidor actual")} (${esc(curId)})</option>`;
        if (!curId) erOpts = `<option value="" data-nombre="${esc(r.conductor||"")}">${esc(r.conductor||"Sin repartidor asignado")} (sin usuario)</option>` + erOpts;
        erSel.innerHTML = erOpts;
        erSel.value = curId;
      }
      qs("#btn-admin-edit-ruta")?.addEventListener("click", () => abrirPanelModal(qs("#admin-edit-ruta-wrap", box), `Editar ruta ${r.idRuta || ""}`, "Fecha, repartidor y hoja de la ruta"));
      r.autoventa = res.autoventa || null;
      renderAdminAutoventa(res.autoventa, finalizada);
      try {
        const sumE = (k) => roundMoney(ents.reduce((a, e) => a + num(e[k]), 0));
        const pedA = { efectivo: sumE("efectivo"), yape: sumE("yape"), transferencia: sumE("transferencia"), total: roundMoney(sumE("efectivo") + sumE("yape") + sumE("transferencia")) };
        const cobA = { efectivo: sumE("cobroDeudaEfectivo"), yape: sumE("cobroDeudaYape"), transferencia: sumE("cobroDeudaTransferencia"), total: roundMoney(sumE("cobroDeudaEfectivo") + sumE("cobroDeudaYape") + sumE("cobroDeudaTransferencia")) };
        const tavA = res.autoventa?.totales || {};
        const avA = ((res.autoventa?.carga || []).length || num(tavA.totalVendido) > 0) ? { efectivo: num(tavA.efectivo), yape: num(tavA.yape), transferencia: num(tavA.transferencia), total: num(tavA.totalVendido), nVentas: tavA.nVentas || 0 } : null;
        qs("#btn-admin-cuadre", box)?.addEventListener("click", () => {
          openInfoModal("Cuadre de caja de la ruta", `${r.conductor || ""} · ${r.hoja || r.idRuta || ""} · ${fmtFechaCorta(r.fecha)}`, cuadreCajaHtml(pedA, cobA, avA, res.autoventa?.carga || []));
        });
        const cobBtn = qs("#btn-admin-cobros-ruta", box);
        const setCobLbl = () => { if (cobBtn) cobBtn.textContent = r.cobrosTemporales ? "Cobros ruta: ACTIVOS" : "Cobros ruta: inactivos"; };
        setCobLbl();
        cobBtn?.addEventListener("click", async () => {
          const nuevo = !r.cobrosTemporales;
          if (!confirm(nuevo ? `¿Activar el cobro de deudas SOLO para esta ruta (${r.idRuta}), hasta finalizarla?\n\nEl repartidor ${r.conductor || ""} podrá cobrar deudas en esta ruta aunque no tenga el permiso global.` : `¿Desactivar los cobros temporales de esta ruta?`)) return;
          try {
            showLoading(true);
            const ar = await API.adminActivarCobrosRuta({ pin: state.session.pin, idRuta: r.idRuta, activo: nuevo });
            if (!ar || !ar.ok) throw new Error(ar?.error || "No se pudo actualizar los cobros de la ruta.");
            r.cobrosTemporales = !!ar.activo;
            setCobLbl();
            toast(ar.activo ? "Cobros temporales activados solo para esta ruta" : "Cobros temporales desactivados");
          } catch (e) { toast(e.message || String(e), 4500); }
          finally { showLoading(false); }
        });
      } catch (e) {}
      qs("#btn-admin-autoventa", box)?.addEventListener("click", () => {
        const wrap = qs("#admin-autoventa-wrap", box); if (!wrap) return;
        _avWrapHome = { parent: wrap.parentElement, next: wrap.nextElementSibling };
        const b = openInfoModal("Autoventa de la ruta", `${r.conductor || ""} · ${r.hoja || r.idRuta || ""} · ${fmtFechaCorta(r.fecha)}`, "");
        if (b) { b.appendChild(wrap); wrap.classList.remove("hidden"); wrap.style.cssText = "margin:0;padding:0;border:0;box-shadow:none"; }
      });
      qs("#adm-av-add")?.addEventListener("click", () => {
        const wrapItems = qs("#admin-autoventa-items-adm", box); if (!wrapItems) return;
        const row = document.createElement("div");
        row.className = "grid2 adm-av-row mt";
        row.innerHTML = `<div><label>Producto</label><input class="adm-av-producto" placeholder="Ej.: Gaseosa 500ml"></div><div><label>Cantidad que lleva</label><input class="adm-av-cant" type="number" step="0.01" min="0" placeholder="0"></div><div><label>Precio unitario (S/)</label><input class="adm-av-precio" type="number" step="0.01" min="0" placeholder="0.00"></div><div style="display:flex;align-items:flex-end"><button type="button" class="btn btn-light adm-av-remove">Quitar</button></div>`;
        row.querySelector(".adm-av-remove").addEventListener("click", () => row.remove());
        wrapItems.appendChild(row);
        row.querySelector(".adm-av-producto")?.focus({ preventScroll: true });
      });
      qs("#adm-av-save")?.addEventListener("click", async () => {
        const itemsAv = qsa(".adm-av-row", box).map(rw => ({ idCarga: rw.getAttribute("data-idcarga") || "", producto: (rw.querySelector(".adm-av-producto")?.value || "").trim(), cantidad: num(rw.querySelector(".adm-av-cant")?.value), precioUnitario: num(rw.querySelector(".adm-av-precio")?.value) })).filter(x => x.producto || x.cantidad > 0 || x.precioUnitario > 0);
        try {
          showLoading(true);
          const rr4 = await API.adminSaveCargaAutoventa({ pin: state.session.pin, idRuta: r.idRuta, items: itemsAv });
          if (!rr4 || !rr4.ok) throw new Error(rr4?.error || "No se pudo guardar la carga.");
          toast("Carga de autoventa guardada.");
          await loadAdminRouteDetail(r.idRuta);
        } catch (e) { toast(e.message || String(e), 4500); const mAv = qs("#adm-av-msg", box); if (mAv) { mAv.textContent = e.message || String(e); mAv.className = "msg err"; } }
        finally { showLoading(false); }
      });
      qsa("[data-av-anular-adm]", box).forEach(b => b.addEventListener("click", async () => {
        if (!confirm("¿Anular esta venta de autoventa? El stock volverá a estar disponible.")) return;
        try {
          showLoading(true);
          const rr5 = await API.anularVentaAutoventa({ pin: state.session.pin, idVenta: b.getAttribute("data-av-anular-adm") });
          if (!rr5 || !rr5.ok) throw new Error(rr5?.error || "No se pudo anular la venta.");
          toast("Venta anulada.");
          await loadAdminRouteDetail(r.idRuta);
        } catch (e) { toast(e.message || String(e), 4500); }
        finally { showLoading(false); }
      }));
      qs("#adm-er-cancel")?.addEventListener("click", () => { qs("#admin-edit-ruta-wrap", box)?.classList.add("hidden"); hideLayer("panel-modal"); });
      qs("#adm-er-save")?.addEventListener("click", async () => {
        const msgE = qs("#adm-er-msg", box);
        const fechaE = qs("#adm-er-fecha", box)?.value || "";
        const selE = qs("#adm-er-usuario", box);
        const idUsuarioE = selE?.value || "";
        const conductorE = selE?.selectedOptions?.[0]?.dataset?.nombre || r.conductor || "";
        const hojaE = (qs("#adm-er-hoja", box)?.value || "").trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaE)) { if (msgE) { msgE.textContent = "Selecciona una fecha válida."; msgE.className = "msg err"; } return; }
        if (!idUsuarioE && !conductorE) { if (msgE) { msgE.textContent = "Selecciona un repartidor."; msgE.className = "msg err"; } return; }
        if (!confirm(`Guardar cambios en la ruta ${r.idRuta}?\n\nFecha: ${fmtFechaCorta(fechaE)}\nRepartidor: ${conductorE}\nHoja: ${hojaE || r.hoja || "-"}`)) return;
        try {
          showLoading(true);
          const rr3 = await API.adminUpdateRuta({ pin: state.session.pin, idRuta: r.idRuta, fecha: fechaE, idUsuario: idUsuarioE, conductor: conductorE, hoja: hojaE });
          if (!rr3 || !rr3.ok) throw new Error(rr3?.error || "No se pudo guardar la ruta.");
          toast("Ruta actualizada." + (rr3.warning ? " " + rr3.warning : ""), 4200);
          await loadAdminRouteDetail(r.idRuta);
          await loadAdminDashboard({ silent: true });
          loadCalendar("adm", { force: true });
        } catch (err) { if (msgE) { msgE.textContent = err.message || String(err); msgE.className = "msg err"; } toast(err.message || String(err), 4500); }
        finally { showLoading(false); }
      });
      qs("#btn-admin-delete-ruta")?.addEventListener("click", async () => {
        const ok = await eliminarRutaConConfirmacion(r.idRuta, { hoja: r.hoja, fecha: r.fecha });
        if (!ok) return;
        box.innerHTML = '<span class="muted small">Ruta eliminada. Selecciona otra ruta.</span>';
        closeModal();
        await loadAdminDashboard();
        loadCalendar("adm", { force: true });
      });
      qs("#btn-admin-reopen-ruta")?.addEventListener("click", async () => {
        if (!confirm("¿Reabrir la ruta " + r.idRuta + "? Volverá a estado ABIERTA.")) return;
        try {
          showLoading(true);
          const rr2 = await API.adminReopenRuta({ pin: state.session.pin, idRuta: r.idRuta });
          if (!rr2 || !rr2.ok) throw new Error(rr2?.error || "No se pudo reabrir la ruta.");
          toast("Ruta reabierta.", 2200);
          await loadAdminRouteDetail(r.idRuta);
          await loadAdminDashboard();
        } catch (e) { toast(e.message || String(e), 4500); }
        finally { showLoading(false); }
      });

      qsa("[data-admin-inline-ent]", box).forEach(btn => btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-admin-inline-ent");
        const tr = qs(`#adm-inline-row-${id}`); if(!tr) return;
        const ent = ents.find(x => String(x.idEntrega) === String(id));
        // En vez de desglosar la tabla hacia abajo: el contenido se abre en el modal centrado
        const panel = tr.querySelector(".adm-inline-panel");
        if (!panel) return;
        if (ent) {
          const list = qs(`#adm-ie-ag-${id}`); if (list) list.innerHTML = "";
          (Array.isArray(ent.agregados)?ent.agregados:[]).forEach(a=>addIeAgRow(id,a));
          const vendSel = qs(`#adm-ie-vend-${id}`); if (vendSel) { const pv = vendSel.value || ent.vend || ''; vendSel.innerHTML = getVendedorOptions(pv); if (pv) vendSel.value = pv; }
          calcIeTotal(id);
        }
        abrirPanelModal(panel, `Editar pedido ${id}`, ent?.cliente || "");
      }));
      qsa("[data-adm-ie-add-ag]", box).forEach(btn => btn.addEventListener("click", ()=> addIeAgRow(btn.getAttribute("data-adm-ie-add-ag"), {}, { focus: true })));
      qsa("[data-adm-ie-cancel]", box).forEach(btn => btn.addEventListener("click", ()=> { const id=btn.getAttribute("data-adm-ie-cancel"); qs(`#adm-inline-row-${id}`)?.classList.add("hidden"); hideLayer("panel-modal"); }));
      qsa("[data-adm-ie-save]", box).forEach(btn => btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-adm-ie-save");
        const ent = ents.find(x => String(x.idEntrega) === String(id));
        const msg = qs(`#adm-ie-msg-${id}`);
        if (!ent) return;
        try {
          if (msg) { msg.textContent="Guardando..."; msg.className="msg muted"; }
          const esSoloEnt = !!ent.esSoloCobro;
          const agregados = esSoloEnt ? [] : qsa(`#adm-ie-ag-${id} .adm-ie-ag-row`).map(rw=>({
            desc: rw.querySelector('.a-d')?.value.trim()||'',
            bultos: rw.querySelector('.a-b')?.value||0,
            monto: rw.querySelector('.a-m')?.value||0
          })).filter(a=>a.desc || num(a.bultos)>0 || num(a.monto)>0);
          const baseBultos = esSoloEnt ? 0 : roundMoney(num(qs(`#adm-ie-bb-${id}`)?.value));
          const baseMonto = esSoloEnt ? 0 : roundMoney(num(qs(`#adm-ie-bm-${id}`)?.value));
          const addB = roundMoney(agregados.reduce((a,x)=>a+num(x.bultos),0));
          const addM = roundMoney(agregados.reduce((a,x)=>a+num(x.monto),0));
          const conservaDeuda = !!String(ent.idDeudaGenerada || '').trim();
          const payload = {
            pin: state.session.pin,
            idUsuario: state.session.usuario.id,
            usuarioNombre: state.session.usuario.nombre,
            ruta: { idRuta: r.idRuta, spreadsheetId: r.spreadsheetId || "", hoja: r.hoja, fecha: r.fecha, conductor: r.conductor },
            entrega: { ...ent, cliente: qs(`#adm-ie-cliente-${id}`)?.value.trim()||ent.cliente, direccion: qs(`#adm-ie-dir-${id}`)?.value.trim()||ent.direccion, zona: qs(`#adm-ie-zona-${id}`)?.value.trim()||ent.zona, vend: qs(`#adm-ie-vend-${id}`)?.value||ent.vend||"", baseBultos, baseMonto, agregados, totB: roundMoney(baseBultos+addB), montoCobrar: roundMoney(baseMonto+addM), observacion: qs(`#adm-ie-obs-${id}`)?.value||ent.observacion||"" },
            pagoHoy: { efectivo: num(ent.efectivo), yape: num(ent.yape), transferencia: num(ent.transferencia) },
            totalPagadoHoy: roundMoney(num(ent.efectivo)+num(ent.yape)+num(ent.transferencia)),
            generaDeuda: conservaDeuda, deudaNueva: conservaDeuda ? { vencimiento: ent.venceDeuda || "" } : null, cobroDeudas: [], cobroDeudasMetodos: {efectivo:0,yape:0,transferencia:0},
            estadoEntrega: ent.estadoEntrega || "PENDIENTE",
            observacion: qs(`#adm-ie-obs-${id}`)?.value||ent.observacion||"",
            adminEdit: true
          };
          const rr = await API.saveEntrega(payload);
          if (!rr || !rr.ok) throw new Error(rr?.error || "No se pudo guardar el pedido.");
          if (msg) { msg.textContent = "Pedido guardado."; msg.className = "msg ok"; }
          toast("Pedido guardado");
          await loadAdminRouteDetail(r.idRuta);
          await loadAdminDashboard();
        } catch (err) { if (msg) { msg.textContent = err.message||String(err); msg.className="msg err"; } toast(err.message||String(err), 4000); }
      }));
      // inputs recalc
      ents.forEach(e => {
        const id = e.idEntrega;
        ["bb","bm"].forEach(k=> qs(`#adm-ie-${k}-${id}`)?.addEventListener("input", ()=>calcIeTotal(id)));
      });

      qsa("[data-admin-edit-ent]", box).forEach(btn => btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-admin-edit-ent");
        const ent = ents.find(x => String(x.idEntrega) === String(id));
        if (!ent) { toast("No se encontró el pedido.", 3000); return; }
        try {
          showLoading(true);
          state.route = { ...(r || {}), idRuta: r.idRuta, fecha: r.fecha, conductor: r.conductor, hoja: r.hoja, estado: r.estado };
          state.entregas = ents.map(x => ({ ...x }));
          state.routeTotals = null;
          state.activeRouteId = state.activeRouteId || r.idRuta;
          state.viewingHistory = false;
          await openDetail(ent.idEntrega, "admin");
        } catch (err) {
          console.error("admin edit entrega", err);
          toast(err?.message || String(err), 4500);
        } finally {
          showLoading(false);
        }
      }));
            qsa("[data-admin-del-ent]", box).forEach(btn => btn.addEventListener("click", async () => {
        const idEntrega = btn.getAttribute("data-admin-del-ent");
        const ent = ents.find(x => String(x.idEntrega) === String(idEntrega));
        if (!ent) return;
        if (!confirm(`¿Eliminar pedido de ${ent.cliente || idEntrega}? Solo se permite si no tiene pagos/deuda/procesamiento.`)) return;
        try {
          const dr = await API.adminDeleteEntrega({ pin: state.session.pin, idRuta: r.idRuta, idEntrega });
          if (!dr || !dr.ok) throw new Error(dr?.error || "No se pudo eliminar el pedido.");
          toast("Pedido eliminado");
          await loadAdminRouteDetail(r.idRuta);
          await loadAdminDashboard();
        } catch(err){ toast(err.message||String(err), 4000); }
      }));


            const wrapNe = qs("#admin-add-entrega-wrap");

      qs("#btn-admin-finalizar-ruta")?.addEventListener("click", async () => {
        if (String(r.estado||"").toUpperCase()==="FINALIZADA") return;
        if (!confirm(`¿Finalizar la ruta ${r.idRuta}?\n\nLuego el repartidor no podrá editarla (solo lectura).`)) return;
        try { showLoading(true); const rr = await API.adminFinalizarRuta({ pin: state.session.pin, idRuta: r.idRuta }); if(!rr||!rr.ok) throw new Error(rr?.error||"No se pudo finalizar la ruta"); toast("Ruta finalizada"); await loadAdminRouteDetail(r.idRuta); await loadAdminDashboard({silent:true}); } catch(err){ toast(err.message||String(err),4000); } finally { showLoading(false); }
      });
      const toggleNe = () => { if (!wrapNe) return; abrirPanelModal(wrapNe, "Nuevo pedido / cliente en la ruta", `${r.hoja || r.idRuta || ""} · ${r.conductor || ""}`); setTimeout(() => qs("#adm-ne-cliente")?.focus({ preventScroll: true }), 250); };
      qs("#btn-admin-add-entrega-detail", box)?.addEventListener("click", toggleNe);
      qs("#btn-admin-add-entrega-detail-2")?.addEventListener("click", toggleNe);
      // ===== Pedido solo cobro =====
      const wrapAc = qs("#admin-add-cobro-wrap");
      let acCliente = null;
      let acDeudores = [];
      let acDeudasPorCliente = {};
      // Buscador compacto: la lista aparece mientras escribes (no ocupa espacio de entrada), con opcion de registrar
      const renderAcDeudores = (filtro = "") => {
        const boxL = qs("#ac-deudores-list"); if (!boxL) return;
        const term = String(filtro || "").trim();
        const termL = term.toLowerCase();
        if (!termL) { boxL.innerHTML = `<span class="muted small">Escribe el nombre o ID del cliente para buscarlo. Si no existe, regístralo con “+ Registrar cliente nuevo” o desde aquí abajo.</span>`; return; }
        const items = acDeudores.filter(g => `${g.nombre} ${g.idCliente} ${g.direccion || ""} ${g.zona || ""}`.toLowerCase().includes(termL)).slice(0, 6);
        const idsConDeuda = new Set(acDeudores.map(g => String(g.idCliente)));
        const sinDeuda = (Array.isArray(adminClientesCache) ? adminClientesCache : []).filter(c => c.idCliente && !idsConDeuda.has(String(c.idCliente)) && `${c.nombre} ${c.idCliente} ${c.direccion || ""} ${c.zona || ""}`.toLowerCase().includes(termL)).slice(0, 4);
        const fila = (id, nombre, sub, badge) => `<button type="button" class="ac-cli-row ${acCliente && String(acCliente.idCliente) === String(id) ? "ac-selected" : ""}" data-acdeudor="${esc(id)}"><span class="ac-cli-nom">${esc(nombre || id)}${badge || ""}</span><span class="ac-cli-sub">${sub}</span></button>`;
        let html = items.map(g => fila(g.idCliente, g.nombre || g.idCliente, `${esc(g.idCliente)} · Deuda <strong>${money(g.saldoTotal)}</strong> · ${g.n} deuda(s)${g.proxVence ? ` · vence ${esc(fmtFechaCorta(g.proxVence))}` : ""}`)).join("");
        if (sinDeuda.length) html += `<div class="muted small" style="margin:6px 0 2px">Registrados sin deuda pendiente:</div>` + sinDeuda.map(c => fila(c.idCliente, c.nombre || c.idCliente, `${esc(c.idCliente)} · S/ 0.00 · usa «Deuda no registrada»`, ' <span class="badge st-PENDIENTE">SIN DEUDA</span>')).join("");
        if (!items.length && !sinDeuda.length) {
          html = `<div class="muted small" style="margin-bottom:6px">Sin coincidencias para “${esc(term)}”.</div><button type="button" class="btn btn-primary btn-small" data-ac-crear="${esc(term)}">Registrar “${esc(term)}” y cobrar deuda del momento</button>`;
        }
        boxL.innerHTML = html;
        qsa("[data-acdeudor]", boxL).forEach(btn => btn.addEventListener("click", () => seleccionarAcDeudor(btn.getAttribute("data-acdeudor"))));
        boxL.querySelector("[data-ac-crear]")?.addEventListener("click", () => acRegistrarYCobrar(term));
      };
      const acRegistrarYCobrar = async (nombre) => {
        const r = await altaRapida("cliente", { nombre });
        if (!r || !r.idCliente) return;
        await cargarAcDeudores();
        seleccionarAcDeudor(r.idCliente);
        const chk = qs("#ac-sin-deuda");
        if (chk && !chk.checked) { chk.checked = true; chk.dispatchEvent(new Event("change", { bubbles: true })); }
        setTimeout(() => qs("#ac-sin-monto")?.focus({ preventScroll: true }), 250);
      };
      const seleccionarAcDeudor = (idCliente) => {
        let g = acDeudores.find(x => String(x.idCliente) === String(idCliente));
        if (!g) { const c = getAdminClienteById(idCliente); if (c) g = { idCliente: c.idCliente, nombre: c.nombre, direccion: c.direccion || "", zona: c.zona || "", telefono: c.telefono || "", saldoTotal: 0 }; }
        if (!g) return;
        acCliente = { idCliente: g.idCliente, nombre: g.nombre, direccion: g.direccion || "", zona: g.zona || "", telefono: g.telefono || "" };
        qs("#ac-idcliente").value = g.idCliente || "";
        qs("#ac-cliente").value = g.nombre || "";
        const sEl = qs("#ac-saldo"); if (sEl) sEl.value = `S/ ${Number(g.saldoTotal || 0).toFixed(2)}`;
        const listCobros = qs("#ac-cobros-list");
        if (listCobros) {
          listCobros.innerHTML = '<span class="muted small">Cargando deudas y cuotas…</span>';
          cargarDeudasVigentesCliente(g.idCliente).then(dv => {
            if (String(qs("#ac-idcliente")?.value || "") !== String(g.idCliente)) return;
            const pedidos = dv?.pedidos || [], prevs = dv?.preventas || [];
            const nCuotas = prevs.reduce((a, p) => a + p.cuotas.length, 0);
            const tot = roundMoney(num(dv?.totalPedidos) + num(dv?.totalPreventa));
            const resumen = qs("#ac-cobros-resumen");
            const pintarResumen = () => {
              if (!resumen) return;
              const marcadas = [...listCobros.querySelectorAll(".ac-cobro-chk:checked")];
              const sel = roundMoney(marcadas.reduce((a, x) => a + num(x.getAttribute("data-monto")), 0));
              resumen.innerHTML = `<strong>Deuda total: ${money(tot)}</strong> · ${pedidos.length} deuda(s) de pedidos · ${nCuotas} cuota(s) PRE VENTAS` + (marcadas.length ? ` · <strong class="text-success">marcado ${money(sel)}</strong> · queda ${money(Math.max(0, roundMoney(tot - sel)))}` : "");
            };
            let html = "";
            if (pedidos.length) html += `<div class="pv-grupo-cobro">Deudas de pedidos · ${pedidos.length}</div>` + pedidos.map(d => `<label class="check check-field ar-cobro-item"><input type="checkbox" class="ac-cobro-chk" value="DEU|${esc(d.idDeuda)}" data-monto="${esc(d.saldo)}" /> <span><strong title="${esc(d.idDeuda)}">${esc(idCortoDeuda(d.idDeuda))}</strong> · ${money(d.saldo)}${d.fechaVencimiento ? ` <span class="muted">· vence ${esc(fmtFechaCorta(d.fechaVencimiento))}</span>` : ""}</span></label>`).join("");
            for (const pv of prevs) html += `<div class="pv-grupo-cobro">${esc(pv.codigo || "PRE VENTAS")} · ${esc(pv.nombre || "")} · ${pv.cuotas.length} · ${money(pv.total)}</div>` + pv.cuotas.map(c => `<label class="check check-field ar-cobro-item"><input type="checkbox" class="ac-cobro-chk" value="PV|${esc(pv.idPreventa)}|${esc(c.idCuota)}" data-monto="${esc(c.saldo)}" /> <span>Cuota #${esc(c.numCuota)} · ${money(c.saldo)}${c.fechaVencimiento ? ` <span class="muted">· vence ${esc(fmtFechaCorta(c.fechaVencimiento))}</span>` : ""}${c.vencida ? " · <strong>VENCIDA</strong>" : ""}</span></label>`).join("");
            listCobros.innerHTML = html || '<span class="muted small">Sin deudas vigentes ni cuotas por cobrar.</span>';
            const dis = !!qs("#ac-sin-deuda")?.checked;
            listCobros.querySelectorAll(".ac-cobro-chk").forEach(ch => { ch.disabled = dis; ch.addEventListener("change", pintarResumen); });
            pintarResumen();
          });
        }
        renderAcDeudores(qs("#ac-search")?.value || "");
        const msg = qs("#ac-msg"); if (msg) { msg.textContent = num(g.saldoTotal) > 0 ? `Seleccionado: ${g.nombre} (${g.idCliente}) — deuda total ${money(g.saldoTotal)}.` : `Seleccionado: ${g.nombre} (${g.idCliente}) — sin deuda registrada. Si es un cobro recordado del momento, marca la opción de abajo e ingresa el monto.`; msg.className = "msg ok"; }
      };
      const cargarAcDeudores = async () => {
        const boxL = qs("#ac-deudores-list"); if (boxL) boxL.innerHTML = '<span class="muted small">Cargando deudores…</span>';
        try {
          const res = await API.adminDeudas({ pin: state.session.pin });
          const filas = (res && res.ok && Array.isArray(res.deudas)) ? res.deudas : [];
          acDeudasPorCliente = {};
          const byId = {};
          filas.forEach(d => {
            const k = String(d.idCliente || "");
            if (!k) return;
            (acDeudasPorCliente[k] = acDeudasPorCliente[k] || []).push(d);
            if (!byId[k]) byId[k] = { idCliente: k, nombre: d.clienteNombre || k, direccion: d.direccion || "", zona: d.zona || "", telefono: d.telefono || "", saldoTotal: 0, n: 0, proxVence: "" };
            byId[k].saldoTotal = roundMoney(byId[k].saldoTotal + Number(d.saldoPendiente || 0));
            byId[k].n++;
            if (d.fechaVencimiento && (!byId[k].proxVence || d.fechaVencimiento < byId[k].proxVence)) byId[k].proxVence = d.fechaVencimiento;
            if (!byId[k].direccion && d.direccion) byId[k].direccion = d.direccion;
            if (!byId[k].zona && d.zona) byId[k].zona = d.zona;
            if (!byId[k].telefono && d.telefono) byId[k].telefono = d.telefono;
          });
          acDeudores = Object.values(byId).sort((a, b) => String(a.nombre).localeCompare(String(b.nombre)));
        } catch (e) { acDeudores = []; }
        renderAcDeudores(qs("#ac-search")?.value || "");
      };
      const toggleAc = async () => {
        if (!wrapAc) return;
        const uRep = (state.admin.usuarios || []).find(u => String(u.idUsuario) === String(r.idUsuario));
        if (uRep && !uRep.puedeCobrarDeudas && !r.cobrosTemporales) {
          if (!confirm(`El repartidor ${uRep.nombre || r.conductor || ""} NO tiene activado el cobro de deudas.\n\n¿Deseas activar los cobros SOLO para esta ruta, hasta finalizarla?`)) { toast("Cobros no activados: actívalos cuando quieras con el botón «Cobros ruta».", 4500); return; }
          try {
            showLoading(true);
            const ar = await API.adminActivarCobrosRuta({ pin: state.session.pin, idRuta: r.idRuta, activo: true });
            if (!ar || !ar.ok) throw new Error(ar?.error || "No se pudo activar.");
            r.cobrosTemporales = true;
            const cb = qs("#btn-admin-cobros-ruta", box); if (cb) cb.textContent = "Cobros ruta: ACTIVOS";
            toast("Cobros temporales activados solo para esta ruta.");
          } catch (e) { toast(e.message || String(e), 4500); return; }
          finally { showLoading(false); }
        }
        abrirPanelModal(wrapAc, "Agregar cobro", `${r.hoja || r.idRuta || ""} · ${r.conductor || ""}`);
        cargarAcDeudores();
      };
      qsa("#btn-admin-add-cobro-detail", box).forEach(b => b.addEventListener("click", toggleAc));
      qsa("#btn-admin-add-cobro-detail-2").forEach(b => b.addEventListener("click", toggleAc));
      qs("#ac-cancel", box)?.addEventListener("click", () => { wrapAc?.classList.add("hidden"); hideLayer("panel-modal"); });
      qs("#ac-sin-deuda", box)?.addEventListener("change", (ev) => {
        const on = !!ev.target.checked;
        qs("#ac-sin-deuda-fields")?.classList.toggle("hidden", !on);
        qsa("#ac-cobros-list .ac-cobro-chk").forEach(ch => { ch.disabled = on; if (on) ch.checked = false; });
      });
      qs("#ac-nuevo-cliente", box)?.addEventListener("click", async () => {
        const r = await altaRapida("cliente", { nombre: qs("#ac-search")?.value || "" });
        if (r && r.idCliente) seleccionarAcDeudor(r.idCliente);
      });
      qs("#ac-search")?.addEventListener("input", (ev) => renderAcDeudores(ev.target.value || ""));
      qs("#ac-save", box)?.addEventListener("click", async () => {
        const msg = qs("#ac-msg");
        const idCliente = qs("#ac-idcliente")?.value || "";
        const cliente = qs("#ac-cliente")?.value || "";
        const esMomento = !!qs("#ac-sin-deuda")?.checked;
        const montoMomento = roundMoney(num(qs("#ac-sin-monto")?.value));
        const conceptoMomento = (qs("#ac-sin-concepto")?.value || "").trim();
        if (!idCliente || !cliente) { if (msg) { msg.textContent = "Selecciona primero un cliente (de la lista de deudores o de registrados)."; msg.className = "msg err"; } return; }
        if (esMomento && !(montoMomento > 0)) { if (msg) { msg.textContent = "Ingresa el monto de la deuda recordada (mayor que cero)."; msg.className = "msg err"; } qs("#ac-sin-monto")?.focus({ preventScroll: true }); return; }
        const cobrosSelAc = esMomento ? [] : [...document.querySelectorAll("#ac-cobros-list .ac-cobro-chk:checked")].map(x => x.value);
        try {
          if (msg) { msg.textContent = "Agregando cobro..."; msg.className = "msg muted"; }
          showLoading(true);
          const rr = await API.adminAddEntrega({ pin: state.session.pin, idRuta: r.idRuta, entrega: { cliente, idCliente, direccion: acCliente?.direccion || "", zona: acCliente?.zona || "", vend: "", baseBultos: 0, baseMonto: 0, agregados: [], observacion: esMomento ? `SOLO COBRO · Deuda del momento S/ ${montoMomento.toFixed(2)}${conceptoMomento ? ` · ${conceptoMomento}` : ""}` : (cobrosSelAc.length ? `SOLO COBRO · ${cobrosSelAc.length} deuda(s)/cuota(s)` : "SOLO COBRO · Cobrar deudas del cliente"), esSoloCobro: true, cobrosSeleccion: cobrosSelAc, ...(esMomento ? { deudaMomento: { monto: montoMomento, concepto: conceptoMomento } } : {}) } });
          if (!rr || !rr.ok) throw new Error(rr?.error || "No se pudo agregar el cobro");
          toast("Cobro agregado a la ruta");
          await loadAdminRouteDetail(r.idRuta);
          await loadAdminDashboard({ silent: true });
        } catch (err) { if (msg) { msg.textContent = err.message || String(err); msg.className = "msg err"; } else toast(err.message || String(err), 4000); }
        finally { showLoading(false); }
      });
      qs("#adm-ne-cancel")?.addEventListener("click", () => { wrapNe?.classList.add("hidden"); hideLayer("panel-modal"); ["adm-ne-search","adm-ne-idcliente","adm-ne-cliente","adm-ne-dir","adm-ne-zona","adm-ne-obs","adm-ne-bb","adm-ne-bm"].forEach(id=>{ const el=qs('#'+id); if(el) el.value=''; }); const m=qs('#adm-ne-msg'); if(m){m.textContent=''; m.className='msg';} });
      // vendedores select
      const neVend = qs('#adm-ne-vend');
      if (neVend) neVend.innerHTML = getVendedorOptions('');
      const calcNe = () => {
        const baseB=num(qs("#adm-ne-bb")?.value), baseM=num(qs("#adm-ne-bm")?.value);
        let addB=0, addM=0; qsa("#adm-ne-ag-list .adm-ne-ag-row").forEach(rw=>{ addB+=num(rw.querySelector('.a-b')?.value); addM+=num(rw.querySelector('.a-m')?.value); });
        const el=qs('#adm-ne-total'); if(el) el.textContent = `${roundMoney(baseB+addB)} bultos / ${money(baseM+addM)}`;
      };
      const addAgRow = (item={}) => {
        const list=qs('#adm-ne-ag-list'); if(!list) return;
        const row=document.createElement('div'); row.className='item adm-ne-ag-row'; row.style.padding='10px';
        row.innerHTML=`<div class="grid3"><div><label>Descripción</label><input class="a-d" value="${esc(item.desc||'')}"></div><div><label>Bultos</label><input class="a-b" type="number" min="0" step="0.01" value="${esc(item.bultos??'')}"></div><div><label>Monto S/</label><input class="a-m" type="number" min="0" step="0.01" value="${esc(item.monto??'')}"></div></div><div class="item-actions"><button type="button" class="btn btn-light btn-small a-rm">Quitar</button></div>`;
        row.querySelector('.a-rm')?.addEventListener('click', ()=>{ row.remove(); calcNe(); });
        row.querySelectorAll('input').forEach(i=>i.addEventListener('input', calcNe));
        list.appendChild(row); calcNe();
        row.scrollIntoView({ block: "nearest", behavior: "smooth" }); row.querySelector('.a-d')?.focus({ preventScroll: true });
      };
      qs('#adm-ne-add-ag')?.addEventListener('click', ()=>addAgRow({}));
      qs("#adm-ne-vend-nuevo")?.addEventListener("click", async () => { const r = await altaRapida("vendedor"); if (r && r.nombre) { const s = qs('#adm-ne-vend'); if (s) s.innerHTML = getVendedorOptions(r.nombre); } });
      qs("#adm-ne-cliente-nuevo")?.addEventListener("click", async () => { const r = await altaRapida("cliente", { nombre: qs('#adm-ne-cliente')?.value || "" }); if (r && r.idCliente) { const c = getAdminClienteById(r.idCliente); const idEl = qs('#adm-ne-idcliente'); if (idEl) idEl.value = r.idCliente; const nEl = qs('#adm-ne-cliente'); if (nEl) nEl.value = c?.nombre || r.nombre || ""; const dEl = qs('#adm-ne-dir'); if (dEl) dEl.value = c?.direccion || ""; const zEl = qs('#adm-ne-zona'); if (zEl) zEl.value = c?.zona || ""; } });
      ['adm-ne-bb','adm-ne-bm'].forEach(id=>qs('#'+id)?.addEventListener('input', calcNe));
      // autocompletar cliente
      const neSug = qs('#adm-ne-suggestions'), neSearch = qs('#adm-ne-cliente');
      const closeNeSug = ()=>{ if(neSug){ neSug.classList.add('hidden'); neSug.innerHTML=''; } };
      bindSugAutoClose(neSearch, neSug, closeNeSug);
      neSearch?.addEventListener('input', ()=>{
        const idcEl=qs('#adm-ne-idcliente'); if(idcEl) idcEl.value='';
        const term=(neSearch.value||'').toLowerCase().trim();
        if(!term){ closeNeSug(); return; }
        const matches = adminClientesCache.filter(c => (`${c.nombre} ${c.idCliente} ${c.direccion||''} ${c.vendedorNombre||''}`).toLowerCase().includes(term)).slice(0,6);
        if(!neSug) return;
        if(!matches.length){ neSug.innerHTML='<div class="ar-sug-empty">Sin coincidencias</div>'; hideOtherSuggestions(neSug); neSug.classList.remove('hidden'); return; }
        neSug.innerHTML = matches.map(c=>`<button type="button" class="ar-sug-item" data-cid="${esc(c.idCliente)}"><strong>${esc(c.nombre)}</strong><span>${esc(c.idCliente)} · ${esc(c.direccion||'-')}${c.vendedorNombre?` · Vend: ${esc(c.vendedorNombre)}`:''}</span></button>`).join('');
        hideOtherSuggestions(neSug); neSug.classList.remove('hidden');
        qsa('.ar-sug-item', neSug).forEach(btn=>btn.addEventListener('click', ()=>{ const c=getAdminClienteById(btn.getAttribute('data-cid')); if(c){ qs('#adm-ne-idcliente').value=c.idCliente||''; qs('#adm-ne-cliente').value=c.nombre||''; qs('#adm-ne-dir').value=c.direccion||''; const z=qs('#adm-ne-zona'); if(z) z.value=c.zona||''; neSearch.value=c.nombre||''; const v=qs('#adm-ne-vend'); if(v && c.vendedorNombre){ let op=[...v.options].find(o=>o.value.toUpperCase()===String(c.vendedorNombre).toUpperCase()); if(!op){ op=document.createElement('option'); op.value=c.vendedorNombre; op.textContent=c.vendedorNombre+' (cliente)'; v.appendChild(op);} v.value=c.vendedorNombre; } } closeNeSug(); }));
      });
      // cierre fuera del campo cubierto por bindSugAutoClose (blur/Enter/Escape/toque fuera)

qs('#adm-ne-save')?.addEventListener('click', async () => {
        const msg = qs('#adm-ne-msg'); if(msg){msg.textContent='Guardando...'; msg.className='msg muted';}
        try {
          const baseB=num(qs('#adm-ne-bb')?.value), baseM=num(qs('#adm-ne-bm')?.value);
          const agregados=[]; qsa('#adm-ne-ag-list .adm-ne-ag-row').forEach(rw=>{ const desc=rw.querySelector('.a-d')?.value?.trim()||''; const bultos=num(rw.querySelector('.a-b')?.value); const monto=num(rw.querySelector('.a-m')?.value); if(desc||bultos>0||monto>0) agregados.push({desc,bultos,monto}); });
          const totalM = roundMoney(baseM + agregados.reduce((a,x)=>a+num(x.monto),0));
          const totalB = roundMoney(baseB + agregados.reduce((a,x)=>a+num(x.bultos),0));
          const cliente = (qs('#adm-ne-cliente')?.value||'').trim();
          if(!cliente) throw new Error('Cliente requerido');
          if(totalM < 0 || totalB < 0) throw new Error('Bultos/monto no pueden ser negativos');
          const payload = { pin: state.session.pin, idRuta: r.idRuta, entrega: { idCliente: qs('#adm-ne-idcliente')?.value||'', cliente, direccion: qs('#adm-ne-dir')?.value||'', zona: qs('#adm-ne-zona')?.value||'', vend: qs('#adm-ne-vend')?.value||'', baseBultos: baseB, baseMonto: baseM, agregados, observacion: qs('#adm-ne-obs')?.value||'' } };
          showLoading(true);
          const rr = await API.adminAddEntrega(payload);
          if(!rr||!rr.ok) throw new Error(rr?.error||'No se pudo guardar el pedido');
          toast('Pedido agregado');
          await loadAdminRouteDetail(r.idRuta);
          await loadAdminDashboard({silent:true});
        } catch(err){ if(msg){msg.textContent=err.message||String(err); msg.className='msg err';} else toast(err.message||String(err),4000); }
        finally { showLoading(false); }
      });
      // ===== Orden de ruta (arrastrar + botones) =====
      const tbody = qs("#admin-route-tbody", box);
      const renumberAdminRoute = () => {
        if (!tbody) return;
        qsa(".adm-order-row", tbody).forEach((tr, i) => {
          const n = tr.querySelector(".adm-order-num"); if (n) n.textContent = String(i + 1);
        });
      };
      const moveRow = (id, dir) => {
        if (!tbody) return;
        const row = qs(`.adm-order-row[data-ent-id="${CSS.escape(String(id))}"]`, tbody);
        if (!row) return;
        const inline = qs(`#adm-inline-row-${CSS.escape(String(id))}`, tbody);
        const rows = qsa(".adm-order-row", tbody);
        const idx = rows.indexOf(row);
        const targetIdx = idx + dir;
        if (targetIdx < 0 || targetIdx >= rows.length) return;
        const target = rows[targetIdx];
        if (dir < 0) {
          tbody.insertBefore(row, target);
          if (inline) tbody.insertBefore(inline, row.nextSibling);
        } else {
          const targetInline = qs(`#adm-inline-row-${CSS.escape(String(target.getAttribute('data-ent-id')))}`, tbody);
          const after = targetInline ? targetInline.nextSibling : target.nextSibling;
          tbody.insertBefore(row, after);
          if (inline) tbody.insertBefore(inline, row.nextSibling);
        }
        renumberAdminRoute();
      };
      qsa('[data-move-up]', box).forEach(b => b.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); moveRow(b.getAttribute('data-move-up'), -1); }));
      qsa('[data-move-down]', box).forEach(b => b.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); moveRow(b.getAttribute('data-move-down'), 1); }));

      let dragId = null;
      qsa('.adm-order-row', tbody || box).forEach(tr => {
        tr.addEventListener('dragstart', (e) => {
          dragId = tr.getAttribute('data-ent-id');
          tr.classList.add('dragging');
          try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', dragId || ''); } catch {}
        });
        tr.addEventListener('dragend', () => { tr.classList.remove('dragging'); qsa('.adm-order-row', tbody).forEach(x=>x.classList.remove('drag-over')); dragId=null; });
        tr.addEventListener('dragover', (e) => { e.preventDefault(); try { e.dataTransfer.dropEffect='move'; } catch {} tr.classList.add('drag-over'); });
        tr.addEventListener('dragleave', () => tr.classList.remove('drag-over'));
        tr.addEventListener('drop', (e) => {
          e.preventDefault(); tr.classList.remove('drag-over');
          const srcId = dragId || (()=>{ try { return e.dataTransfer.getData('text/plain'); } catch { return null; } })();
          if (!srcId || !tbody) return;
          const src = qs(`.adm-order-row[data-ent-id="${CSS.escape(String(srcId))}"]`, tbody);
          if (!src || src === tr) return;
          const srcInline = qs(`#adm-inline-row-${CSS.escape(String(srcId))}`, tbody);
          const rect = tr.getBoundingClientRect();
          const before = (e.clientY - rect.top) < (rect.height / 2);
          if (before) {
            tbody.insertBefore(src, tr);
          } else {
            const trInline = qs(`#adm-inline-row-${CSS.escape(String(tr.getAttribute('data-ent-id')))}`, tbody);
            const after = trInline ? trInline.nextSibling : tr.nextSibling;
            tbody.insertBefore(src, after);
          }
          if (srcInline) tbody.insertBefore(srcInline, src.nextSibling);
          renumberAdminRoute();
        });
      });

      qs("#adm-route-filter", box)?.addEventListener("input", (ev) => {
        const term = (ev.target.value || "").trim().toLowerCase();
        qsa(".adm-order-row", box).forEach(tr => {
          const hit = !term || (tr.textContent || "").toLowerCase().includes(term);
          tr.classList.toggle("hidden", !hit);
          const sig = tr.nextElementSibling;
          if (sig && sig.classList.contains("adm-inline-row")) {
            if (!hit) sig.classList.add("hidden");
            else if (sig.dataset.abierto === "1") sig.classList.remove("hidden");
          }
        });
      });
      qs('#btn-admin-save-order')?.addEventListener('click', async () => {
        if (!tbody) return;
        const ids = qsa('.adm-order-row', tbody).map(tr => tr.getAttribute('data-ent-id')).filter(Boolean);
        const msg = qs('#adm-order-msg');
        if (!ids.length) { if (msg) msg.textContent = 'No hay pedidos para ordenar.'; return; }
        if (!confirm('¿Guardar este orden de ruta? El repartidor verá los pedidos en este orden.')) return;
        try {
          if (msg) { msg.textContent = 'Guardando orden...'; msg.className = 'muted small'; }
          showLoading(true);
          const rr = await API.adminReorderEntregas({ pin: state.session.pin, idRuta: r.idRuta, orden: ids });
          if (!rr || !rr.ok) throw new Error(rr?.error || 'No se pudo guardar el orden.');
          toast('Orden de ruta guardado');
          await loadAdminRouteDetail(r.idRuta);
        } catch (err) {
          if (msg) { msg.textContent = err.message || String(err); msg.className = 'msg err'; }
          toast(err.message || String(err), 4000);
        } finally { showLoading(false); }
      });
    } catch (e) { qsa("#app-modal .modal-panel > .order-bar").forEach(el => el.remove()); box.innerHTML = `<div class="msg err">${esc(e.message||String(e))}</div>`; openModal("Detalle de ruta", "No se pudo cargar la ruta."); console.error("loadAdminRouteDetail", e); }
  }
  async function loadAdminDashboard(opts = {}) {
    if (!state.session || !state.isAdmin) return;
    setView("admin");
    qs("#subtitle").textContent = "Administración";
    aplicarSeccionesVisibles();
    // Si no tiene la seccion Resumen, aterriza en la primera que si tenga
    const esMNav = !!state.session?.usuario?.esAdminMaestro;
    const secsNav = state.session?.usuario?.secciones || {};
    if (!esMNav && secsNav.dashboard === false) {
      const uNav = state.session?.usuario || {};
      const permitida = (s) => s === 'asistencias' ? !!uNav.puedeVerAsistencias : s === 'nuevo' ? !!uNav.puedeVerPreventas : secsNav[s] !== false;
      const primera = ['rutas', 'usuarios', 'vendedores', 'clientes', 'deudas', 'asistencias', 'nuevo'].find(permitida);
      if (primera) return loadAdminSection(primera);
      const msg = qs("#admin-msg");
      if (msg) { msg.textContent = "No tienes secciones autorizadas. El admin maestro puede activártelas en Usuarios."; msg.className = "msg err"; }
      return;
    }
    const bkCard = qs("#admin-backup-card"); if (bkCard) bkCard.classList.toggle("hidden", !state.session?.usuario?.esAdminMaestro);
    setAdminSection(state.admin.section || "dashboard");
    await loadAdminSection(state.admin.section || "dashboard");
  }

  async function loadAdminUsuarios(opts = {}) {
    if (!state.session || !state.isAdmin) return;
    const box = qs("#admin-users-list");
    const msg = qs("#admin-users-msg");
    if (box && !opts.silent) box.innerHTML = '<span class="muted small">Cargando...</span>';
    try {
      const res = await API.adminListUsuarios({ pin: state.session.pin });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudieron cargar usuarios.");
      const users = Array.isArray(res.usuarios) ? res.usuarios : [];
      state.admin.usuarios = users;
      state.adminUsuarios = users;
      if (box) box.innerHTML = users.map(u => {
        const esYo = state.session && String(state.session.usuario.id || "") === String(u.idUsuario);
        const sesTxt = u.sesionActiva
          ? `<div class="item-addr">${u.enLinea ? "En línea" : "Sesión activa"} · ${esc(u.sesionDispositivo || "Dispositivo")} · desde ${esc(fmtFechaLocal(u.sesionConectadaEn, true))}${u.sesionUltimaVez ? ` · última vez ${esc(fmtFechaLocal(u.sesionUltimaVez, true))}` : ""}</div>`
          : (u.ultimaSesionConectadaEn
            ? `<div class="item-addr muted">Desconectado · ${esc(u.ultimaSesionDispositivo || "Dispositivo")} · inició ${esc(fmtFechaLocal(u.ultimaSesionConectadaEn, true))} · última actividad ${esc(fmtFechaLocal(u.ultimaSesionUltimaVez, true))}${u.ultimaSesionDesconectadoEn ? ` · se desconectó ${esc(fmtFechaLocal(u.ultimaSesionDesconectadoEn, true))}` : ""}</div>`
            : `<div class="item-addr muted">Sin sesiones registradas</div>`);
        const geoTxt = (u.sesionLatitud != null && u.sesionLongitud != null)
          ? `<div class="item-addr"><a href="https://www.google.com/maps?q=${encodeURIComponent(u.sesionLatitud + "," + u.sesionLongitud)}" target="_blank" rel="noopener">Ver ubicación</a>${u.sesionUbicacionEn ? ` · ${esc(fmtFechaLocal(u.sesionUbicacionEn))}` : ""}${u.sesionPrecisionM ? ` · ±${esc(Math.round(u.sesionPrecisionM))} m` : ""}</div>`
          : "";
        return `<div class="item"><div class="item-head"><div><div class="item-name">${esc(u.nombre)} (${esc(u.rol)})${esYo ? " · Tú" : ""}${u.esAdminMaestro ? ' <span class="badge st-REPROGRAMADO">ADMIN MAESTRO</span>' : ""}</div><div class="item-addr">ID: ${esc(u.idUsuario)} · DNI/RUC: ${esc(u.dni || "pendiente")} · PIN: ${esc(u.pin)} · ${u.activo?"Activo":"Inactivo"}</div><div class="item-addr muted small">Puede: ${[u.puedeCobrarDeudas?"cobrar deudas":"", u.puedeEliminarDeudas?"eliminar deudas":"", u.puedeVerAsistencias?"asistencias":"", u.puedeVerPreventas?"PRE VENTAS":""].filter(Boolean).join(", ") || "lo básico"}${(() => { const oc = Object.entries(u.secciones || {}).filter(([k, v]) => v === false).map(([k]) => k); return oc.length ? ` · Secciones ocultas: ${esc(oc.join(", "))}` : " · Todas las secciones"; })()}</div>${sesTxt}${geoTxt}</div><div class="item-actions">${u.esAdminMaestro && !esYo ? "" : `<button class="btn btn-light btn-small" data-edit-user="${esc(u.idUsuario)}">Editar</button>`}${u.sesionActiva && !esYo && !u.esAdminMaestro ? `<button class="btn btn-danger btn-small" data-kick-user="${esc(u.idUsuario)}">Desconectar</button>` : ""}${!esYo && !u.esAdminMaestro ? `<button class="btn btn-light btn-small" data-toggle-user="${esc(u.idUsuario)}">${u.activo ? "Desactivar" : "Activar"}</button>` : ""}${!esYo && !u.esAdminMaestro && (state.session?.usuario?.esAdminMaestro || String(u.rol || "").toUpperCase() !== "ADMIN") ? `<button class="btn btn-danger btn-small" data-del-user="${esc(u.idUsuario)}">Eliminar</button>` : ""}</div></div></div>`;
      }).join("") || '<div class="empty card" style="margin:0">Sin usuarios.</div>';
      qsa("[data-edit-user]", box || document).forEach(b => b.addEventListener("click", () => {
        const u = users.find(x => String(x.idUsuario) === String(b.getAttribute("data-edit-user")));
        if (!u) return;
        qs("#adm-u-id").value=u.idUsuario||""; qs("#adm-u-nombre").value=u.nombre||""; qs("#adm-u-conductor").value=u.conductorHoja||"";
        const udn=qs("#adm-u-dni"); if(udn) udn.value=u.dni||"";
        qs("#adm-u-pin").value=u.pin||""; qs("#adm-u-rol").value=u.rol||"REPARTIDOR"; qs("#adm-u-activo").value=u.activo?"1":"0";
        const uc=qs("#adm-u-cumple"); if(uc) uc.value=u.fechaCumpleanos||"";
        qs("#adm-u-pcd").checked=!!u.puedeCobrarDeudas; qs("#adm-u-notas").value=u.notas||"";
        const pedEl=qs("#adm-u-ped"); if(pedEl) pedEl.checked=!!u.puedeEliminarDeudas;
        const ppinEl=qs("#adm-u-ppin"); if(ppinEl) ppinEl.checked=!!u.puedeVerPines;
        const ppinWrap=qs("#adm-u-ppin-wrap"); if(ppinWrap) ppinWrap.classList.toggle("hidden", !state.session?.usuario?.esAdminMaestro);
        // PIN enmascarado por el servidor: el campo queda vacío y guardar conserva el actual
        const pinEl=qs("#adm-u-pin");
        if (pinEl) { const visible=String(u.pin||""); const oculto=visible.includes("•"); pinEl.value=oculto?"":visible; pinEl.placeholder=oculto?"Sin cambios (no tienes permiso para verlo)":"Ej: 1234 o clave con letras"; }
        const pvaEl=qs("#adm-u-pva"); if(pvaEl) pvaEl.checked=u.puedeVerRutasAntiguas!==false;
        const pvfEl=qs("#adm-u-pvf"); if(pvfEl) pvfEl.checked=u.puedeVerRutasFuturas!==false;
        const pvdEl=qs("#adm-u-pvd"); if(pvdEl) pvdEl.checked=u.puedeVerDeudas!==false;
        const pasEl=qs("#adm-u-pas"); if(pasEl) pasEl.checked=!!u.puedeVerAsistencias;
        const pvpEl=qs("#adm-u-pvp"); if(pvpEl) pvpEl.checked=!!u.puedeVerPreventas;
        qsa("[data-sec-perm]").forEach(chk => { const k = chk.getAttribute("data-sec-perm"); chk.checked = u.secciones ? (u.secciones[k] !== false) : true; });
        ensurePhoneRows("adm-u-tels", Array.isArray(u.telefonos)&&u.telefonos.length?u.telefonos:(u.telefono?[{tipo:"movil",numero:u.telefono}]:[]));
        ensureAddressRows("adm-u-dirs", Array.isArray(u.direcciones)&&u.direcciones.length?u.direcciones:(u.direccion?[{tipo:"casa",direccion:u.direccion}]:[]));
        aplicarRolSecciones();
        aplicarPermisosSoloMaestro();
        openFormModal("usuario", { title: "Editar usuario", subtitle: `${u.nombre || u.idUsuario} · ID ${u.idUsuario}` });
      }));
      qsa("[data-kick-user]", box || document).forEach(b => b.addEventListener("click", async () => {
        const id = b.getAttribute("data-kick-user");
        const u = users.find(x => String(x.idUsuario) === String(id)); if (!u) return;
        if (!confirm(`¿Desconectar a ${u.nombre || id} de su dispositivo?\n\nSu sesión se cerrará de inmediato y deberá ingresar su PIN de nuevo.`)) return;
        try {
          showLoading(true);
          const kr = await API.adminKickUsuario({ pin: state.session.pin, idUsuario: id });
          if (!kr || !kr.ok) throw new Error(kr?.error || "No se pudo desconectar al usuario.");
          toast("Usuario desconectado");
          await loadAdminUsuarios({ silent: true });
        } catch (e) { toast(e.message || String(e), 4000); }
        finally { showLoading(false); }
      }));
      qsa("[data-toggle-user]", box || document).forEach(b => b.addEventListener("click", async () => {
        const id = b.getAttribute("data-toggle-user");
        const u = users.find(x => String(x.idUsuario) === String(id)); if (!u) return;
        const nuevoActivo = !u.activo;
        if (!confirm(nuevoActivo ? `¿Activar a ${u.nombre || id}?` : `¿Desactivar a ${u.nombre || id}?\n\nNo podrá ingresar y su sesión se cerrará de inmediato.`)) return;
        try {
          showLoading(true);
          const tr = await API.adminSaveUsuario({ pin: state.session.pin, idUsuario: u.idUsuario, nombre: u.nombre || "", dni: u.dni || "00000000", conductorHoja: u.conductorHoja || u.nombre || "", userPin: u.pin || "", rol: u.rol || "REPARTIDOR", activo: nuevoActivo, puedeCobrarDeudas: !!u.puedeCobrarDeudas, puedeVerRutasAntiguas: u.puedeVerRutasAntiguas !== false, puedeVerRutasFuturas: u.puedeVerRutasFuturas !== false, puedeVerDeudas: u.puedeVerDeudas !== false, telefonos: Array.isArray(u.telefonos) ? u.telefonos : [], telefono: u.telefono || "", direcciones: Array.isArray(u.direcciones) ? u.direcciones : [], direccion: u.direccion || "", fechaCumpleanos: u.fechaCumpleanos || "", notas: u.notas || "" });
          if (!tr || !tr.ok) throw new Error(tr?.error || "No se pudo actualizar el usuario.");
          toast(nuevoActivo ? "Usuario activado" : "Usuario desactivado y desconectado");
          await loadAdminUsuarios({ silent: true });
          try { ensureAdminRouteForm(); } catch (e) {}
        } catch (e) { toast(e.message || String(e), 4000); }
        finally { showLoading(false); }
      }));
      qsa("[data-del-user]", box || document).forEach(b => b.addEventListener("click", async () => {
        const id = b.getAttribute("data-del-user");
        const u = users.find(x => String(x.idUsuario) === String(id)); if (!u) return;
        if (!confirm(`¿Eliminar por completo al usuario ${u.nombre || id} (${id})?\n\nSu cuenta y sus sesiones se borrarán de inmediato. El historial de movimientos se conserva.`)) return;
        try {
          showLoading(true);
          const dr = await API.adminDeleteUsuario({ pin: state.session.pin, idUsuario: id });
          if (!dr || !dr.ok) throw new Error(dr?.error || "No se pudo eliminar el usuario.");
          toast("Usuario eliminado");
          await loadAdminUsuarios({ silent: true });
          try { ensureAdminRouteForm(); } catch (e) {}
        } catch (e) { toast(e.message || String(e), 4500); }
        finally { showLoading(false); }
      }));
      aplicarFiltroListas("#adm-u-q", "#admin-users-list");
      const sel = qs("#adm-r-usuario");
      if (sel) {
        const current = sel.value;
        const reps = users.filter(u=>u.activo && String(u.rol).toUpperCase()==='REPARTIDOR');
        sel.innerHTML = '<option value="">Seleccionar repartidor...</option>' + reps.map(u => `<option value="${esc(u.idUsuario)}" data-nombre="${esc(u.conductorHoja||u.nombre)}">${esc(u.nombre)} (${esc(u.idUsuario)})</option>`).join("");
        state.admin.usuarios = users; state.adminUsuarios = users;
        if (current) sel.value = current;
      }
    } catch (e) { if (msg && !opts.silent) { msg.textContent = e.message||String(e); msg.className = "msg err"; } }
  }

  // Las casillas de secciones del panel solo aplican a ADMIN: para un repartidor se deshabilitan y se explica
  // Los permisos solo los cambia el admin maestro: para los demás se muestran bloqueados con aviso
  function aplicarPermisosSoloMaestro() {
    const esM = !!state.session?.usuario?.esAdminMaestro;
    // Para quien no es maestro los permisos ni siquiera se nombran: se ocultan por completo
    ["adm-u-pcd", "adm-u-ped", "adm-u-pva", "adm-u-pvf", "adm-u-pvd"].forEach(id => { const el = qs("#" + id); const wrap = el?.closest(".span-full"); if (wrap) wrap.classList.toggle("hidden", !esM); });
    const secs = qs("#adm-u-secciones"); if (secs) secs.classList.toggle("hidden", !esM);
    const nota = qs("#adm-u-perm-nota"); if (nota) nota.classList.add("hidden");
  }
  function aplicarRolSecciones() {
    const esAdmin = String(qs("#adm-u-rol")?.value || "").toUpperCase() === "ADMIN";
    const esM = !!state.session?.usuario?.esAdminMaestro;
    qsa("[data-sec-perm], #adm-u-pas, #adm-u-pvp").forEach(chk => { chk.disabled = !esAdmin || !esM; });
    const nota = qs("#adm-u-sec-nota");
    if (nota) {
      nota.textContent = esAdmin
        ? "Solo aplica a usuarios ADMIN. El admin maestro siempre entra a todo."
        : "Estas opciones son del panel de ADMIN: elige el rol Administrador para configurarlas. Un repartidor usa su propio panel de entregas.";
    }
    const block = qs("#adm-u-secciones"); if (block) block.style.opacity = esAdmin ? "" : "0.6";
  }
  function resetUsuarioForm() {
    ["adm-u-id","adm-u-nombre","adm-u-dni","adm-u-conductor","adm-u-pin","adm-u-cumple","adm-u-notas"].forEach(id=>{ const el=qs("#"+id); if(el) el.value=""; });
    const rol=qs("#adm-u-rol"); if(rol) rol.value="REPARTIDOR";
    const act=qs("#adm-u-activo"); if(act) act.value="1";
    const pcd=qs("#adm-u-pcd"); if(pcd) pcd.checked=false;
    const ped=qs("#adm-u-ped"); if(ped) ped.checked=false;
    const ppin=qs("#adm-u-ppin"); if(ppin) ppin.checked=false;
    const ppinWrapR=qs("#adm-u-ppin-wrap"); if(ppinWrapR) ppinWrapR.classList.toggle("hidden", !state.session?.usuario?.esAdminMaestro);
    aplicarPermisosSoloMaestro();
    const pas=qs("#adm-u-pas"); if(pas) pas.checked=false;
    const pvp=qs("#adm-u-pvp"); if(pvp) pvp.checked=false;
    qsa("[data-sec-perm]").forEach(chk => { chk.checked = true; });
    ["adm-u-pva","adm-u-pvf","adm-u-pvd"].forEach(id=>{ const el=qs("#"+id); if(el) el.checked=true; });
    aplicarRolSecciones();
    ensurePhoneRows("adm-u-tels",[]); ensureAddressRows("adm-u-dirs",[]);
  }

  async function saveAdminUsuario() {
    const msg = qs("#form-modal-msg"); if (msg) { msg.textContent = "Guardando..."; msg.className = "msg muted"; }
    try {
      const telefonos = getPhoneValues("adm-u-tels");
      const direcciones = getAddressValues("adm-u-dirs");
      const idUsuario = qs("#adm-u-id").value.trim();
      const pinNuevo = qs("#adm-u-pin").value.trim();
      const nombreNuevo = qs("#adm-u-nombre").value.trim();
      const rolNuevo = qs("#adm-u-rol").value;
      const res = await API.adminSaveUsuario({
        pin: state.session.pin,
        idUsuario,
        nombre: nombreNuevo,
        dni: dniAuto("adm-u-dni"),
        conductorHoja: qs("#adm-u-conductor").value.trim(),
        userPin: pinNuevo,
        rol: rolNuevo,
        activo: qs("#adm-u-activo").value === "1",
        direccion: direcciones[0]?.direccion||"",
        direcciones,
        fechaCumpleanos: qs("#adm-u-cumple")?.value || "",
        telefonos,
        telefono: telefonos[0]?.numero||"",
        puedeCobrarDeudas: !!qs("#adm-u-pcd").checked,
        puedeEliminarDeudas: !!qs("#adm-u-ped")?.checked,
        puedeVerPines: !!qs("#adm-u-ppin")?.checked,
        puedeVerRutasAntiguas: !!qs("#adm-u-pva")?.checked,
        puedeVerRutasFuturas: !!qs("#adm-u-pvf")?.checked,
        puedeVerDeudas: !!qs("#adm-u-pvd")?.checked,
        puedeVerAsistencias: !!qs("#adm-u-pas")?.checked,
        puedeVerPreventas: !!qs("#adm-u-pvp")?.checked,
        // Solo un ADMIN usa el panel: a un repartidor no se le guardan permisos de secciones (no aplican)
        secciones: String(rolNuevo).toUpperCase() === "ADMIN" ? Object.fromEntries(qsa("[data-sec-perm]").map(chk => [chk.getAttribute("data-sec-perm"), chk.checked])) : undefined,
        notas: qs("#adm-u-notas").value.trim()
      });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo guardar usuario.");
      if (state.session && String(state.session.usuario.id || "") === String(res.idUsuario || "")) {
        if (pinNuevo && pinNuevo !== state.session.pin) {
          if (msg) { msg.textContent = "Tu PIN cambió. Inicia sesión nuevamente con el nuevo PIN."; msg.className = "msg ok"; }
          toast("Tu PIN cambió. Inicia sesión nuevamente con el nuevo PIN.", 3500);
          setTimeout(() => logout(), 900);
          return;
        }
        if (nombreNuevo) state.session.usuario.nombre = nombreNuevo;
        state.session.usuario.rol = rolNuevo;
        state.session.usuario.secciones = Object.fromEntries(qsa("[data-sec-perm]").map(chk => [chk.getAttribute("data-sec-perm"), chk.checked]));
        aplicarSeccionesVisibles();
        state.isAdmin = String(rolNuevo).toUpperCase() === "ADMIN";
        saveSession();
        actualizarSaludo();
      }
      if (msg) { msg.textContent = "Usuario guardado: " + res.idUsuario; msg.className = "msg ok"; }
      resetUsuarioForm();
      closeFormModal({ force: true });
      toast("Usuario guardado");
      await loadAdminUsuarios({ silent:true });
    } catch (e) { if (msg) { msg.textContent = e.message||String(e); msg.className = "msg err"; } toast(e.message||String(e), 4000); }
  }


  function ensureAdminRouteForm() {
    const f = qs("#adm-r-fecha"); if (f && !f.value) f.value = todayISO();
    const sel = qs("#adm-r-usuario");
    if (sel) {
      const prev = sel.value;
      const users = Array.isArray(state.admin.usuarios) ? state.admin.usuarios : (Array.isArray(state.adminUsuarios)?state.adminUsuarios:[]);
      const repartidores = users.filter(u => String(u.rol||"").toUpperCase()==="REPARTIDOR" && (u.activo===true||String(u.activo).toUpperCase()==="SI"));
      sel.innerHTML = '<option value="">Selecciona repartidor...</option>' + repartidores.map(u => `<option value="${esc(u.idUsuario)}" data-nombre="${esc(u.conductorHoja||u.nombre||'')}">${esc(u.nombre||u.idUsuario)} (${esc(u.idUsuario)})</option>`).join('');
      if (prev && repartidores.some(u=>String(u.idUsuario)===String(prev))) sel.value = prev;
      else if (!prev && repartidores.length) sel.value = repartidores[0].idUsuario;
    }
    const box = qs("#admin-ruta-entregas");
    if (box && !box.children.length) addAdminEntregaRow();
    // actualizar selects de vendedor en filas existentes (si se cargaron vendedores luego)
    if (box) {
      qsa('.ar-vend', box).forEach(selVend => {
        const prevV = selVend.value;
        selVend.innerHTML = getVendedorOptions(prevV);
        if (prevV) selVend.value = prevV;
      });
    }
  }


  async function loadAdminVendedores(opts = {}) {
    if (!state.session || !state.isAdmin) return;
    const box = qs("#admin-vendedores-list");
    const msg = qs("#admin-vendedores-msg");
    if (box && !opts.silent) box.innerHTML = '<span class="muted small">Cargando...</span>';
    try {
      const res = await API.adminListVendedores({ pin: state.session.pin });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudieron cargar vendedores.");
      const vendedores = Array.isArray(res.vendedores) ? res.vendedores : [];
      state.admin.vendedores = vendedores;
      // refrescar selects en crear ruta / agregar pedido
      try { ensureAdminRouteForm(); } catch {}
      const neVend = qs('#adm-ne-vend'); if (neVend) { const pv=neVend.value; neVend.innerHTML = getVendedorOptions(pv); if(pv) neVend.value=pv; }
      const sel = qs("#adm-c-vendedor");
      if (sel) {
        const cur = sel.value;
        sel.innerHTML = '<option value="">Sin vendedor</option>' + vendedores.filter(v=>v.activo!==false).map(v=>`<option value="${esc(v.idVendedor)}">${esc(v.nombre)} (${esc(v.idVendedor)})</option>`).join("");
        if (cur) sel.value = cur;
      }
      if (box) box.innerHTML = vendedores.map(v => `
        <div class="item"><div class="item-head"><div><div class="item-name">${esc(v.nombre)}</div><div class="item-addr">ID: ${esc(v.idVendedor)} · DNI/RUC: ${esc(v.dni || "pendiente")} ${v.telefono?`· ${esc(v.telefono)}`:""} ${v.activo?"":"· INACTIVO"}</div></div><div class="item-actions"><button class="btn btn-light btn-small" data-edit-vend="${esc(v.idVendedor)}">Editar</button><button class="btn btn-danger btn-small" data-del-vend="${esc(v.idVendedor)}">Eliminar</button></div></div></div>`).join("") || '<div class="empty card" style="margin:0">Sin vendedores. Registra uno arriba.</div>';
      qsa("[data-del-vend]", box||document).forEach(b=>b.addEventListener("click", async ()=>{
        const id = b.getAttribute("data-del-vend");
        const v = vendedores.find(x=>String(x.idVendedor)===String(id)); if(!v) return;
        if (!confirm(`¿Eliminar al vendedor ${v.nombre || id} (${id})?\n\nSolo se eliminará si no tiene clientes asociados. Si tiene clientes, desactívalo desde Editar.`)) return;
        try {
          showLoading(true);
          const dr = await API.adminDeleteVendedor({ pin: state.session.pin, idVendedor: id });
          if (!dr || !dr.ok) throw new Error(dr?.error || "No se pudo eliminar el vendedor.");
          toast("Vendedor eliminado");
          await loadAdminVendedores({ silent: true });
        } catch(e) { toast(e.message || String(e), 4500); }
        finally { showLoading(false); }
      }));
      qsa("[data-edit-vend]", box||document).forEach(b=>b.addEventListener("click", ()=>{
        const v = vendedores.find(x=>String(x.idVendedor)===String(b.getAttribute("data-edit-vend"))); if(!v) return;
        qs("#adm-v-id").value=v.idVendedor||""; qs("#adm-v-nombre").value=v.nombre||""; if(qs("#adm-v-dni")) qs("#adm-v-dni").value=v.dni||""; if(qs("#adm-v-cumple")) qs("#adm-v-cumple").value=v.fechaCumpleanos||""; qs("#adm-v-activo").value=v.activo?"1":"0"; qs("#adm-v-notas").value=v.notas||""; ensurePhoneRows("adm-v-tels", Array.isArray(v.telefonos)&&v.telefonos.length?v.telefonos:(v.telefono?[{tipo:"movil",numero:v.telefono}]:[])); ensureAddressRows("adm-v-dirs", Array.isArray(v.direcciones)&&v.direcciones.length?v.direcciones:(v.direccion?[{tipo:"tienda",direccion:v.direccion}]:[]));
        openFormModal("vendedor", { title: "Editar vendedor", subtitle: `${v.nombre || v.idVendedor} · ID ${v.idVendedor}` });
      }));
      aplicarFiltroListas("#adm-v-q", "#admin-vendedores-list");
      if (res.missingTable && msg && !opts.silent) { msg.textContent = "Falta tabla VENDEDORES. Ejecuta sql/migration_vendedores.sql en SQL Server."; msg.className = "msg err"; }
    } catch (e) { if (msg && !opts.silent) { msg.textContent = e.message||String(e); msg.className="msg err"; } }
  }

  function resetVendedorForm() {
    ["adm-v-id","adm-v-nombre","adm-v-dni","adm-v-cumple","adm-v-notas"].forEach(id=>{ const el=qs("#"+id); if(el) el.value=""; });
    const act=qs("#adm-v-activo"); if(act) act.value="1";
    ensurePhoneRows("adm-v-tels",[]); ensureAddressRows("adm-v-dirs",[]);
  }

  async function saveAdminVendedor() {
    const msg = qs("#form-modal-msg"); if (msg) { msg.textContent="Guardando..."; msg.className="msg muted"; }
    try {
      const telefonos = getPhoneValues("adm-v-tels");
      const direcciones = getAddressValues("adm-v-dirs");
      const res = await API.adminSaveVendedor({ pin: state.session.pin, idVendedor: qs("#adm-v-id").value.trim(), nombre: qs("#adm-v-nombre").value.trim(), dni: dniAuto("adm-v-dni"), telefonos, telefono: telefonos[0]?.numero||"", direcciones, direccion: direcciones[0]?.direccion||"", fechaCumpleanos: qs("#adm-v-cumple").value, activo: qs("#adm-v-activo").value==="1", notas: qs("#adm-v-notas").value.trim() });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo guardar vendedor.");
      if (msg) { msg.textContent = "Vendedor guardado: " + res.idVendedor; msg.className="msg ok"; }
      resetVendedorForm();
      closeFormModal({ force: true });
      toast("Vendedor guardado");
      await loadAdminVendedores({ silent:true });
      await loadAdminClientes({ silent:true });
    } catch(e) { if (msg) { msg.textContent=e.message||String(e); msg.className="msg err"; } toast(e.message||String(e), 4000); }
  }
  // ===== ASISTENCIAS (solo admin maestro o admin con permiso activado en Usuarios) =====
  function diaSemanaUI(fechaISO) {
    try { const s = new Intl.DateTimeFormat('es-PE', { timeZone: 'UTC', weekday: 'long' }).format(new Date(fechaISO + 'T12:00:00Z')); return s ? s.charAt(0).toUpperCase() + s.slice(1) : ''; } catch (e) { return ''; }
  }
  let _asistEmpleados = [];
  let _asistReporteRows = [];

  function renderAsistEmpleados() {
    const cnt = qs("#asist-empleados-count");
    if (cnt) cnt.textContent = _asistEmpleados.length ? `${_asistEmpleados.length} empleado(s) registrado(s). Toca Ver empleados para editarlos.` : "Aún no hay empleados registrados.";
    const box = qs("#empleados-list"); if (!box) return;
    if (!_asistEmpleados.length) { box.innerHTML = `<div class="empty card" style="margin:0">Aún no hay empleados registrados. Agrega el primero con el botón <strong>+ Nuevo empleado</strong>.</div>`; return; }
    box.innerHTML = _asistEmpleados.map(e => `
      <div class="item">
        <div class="item-head"><div><div class="item-name">${esc(e.nombre)} ${e.activo ? "" : '<span class="muted small">(INACTIVO)</span>'}</div>
        <div class="item-addr">ID: ${esc(e.idEmpleado)} · DNI/RUC: <strong>${esc(e.dni || "-")}</strong>${e.cargo ? ` · ${esc(e.cargo)}` : ""} · Jornada: <strong>${esc(e.jornada || "-")}</strong>${e.horasJornada ? ` · <strong>${esc(e.horasJornada)} h/día</strong>` : ""}${e.fechaIngreso ? ` · Ingreso: ${esc(fmtFechaCorta(e.fechaIngreso))}` : ""}${(e.horaEntradaProg || e.horaSalidaProg) ? ` · Programado: ${esc(e.horaEntradaProg || "--:--")} – ${esc(e.horaSalidaProg || "--:--")}` : ""}${e.direccion ? ` · ${esc(e.direccion)}` : ""}${e.telefono ? ` · Tel: ${esc(e.telefono)}` : ""}</div></div>
        <div class="item-actions"><button class="btn btn-light btn-small" data-edit-emp="${esc(e.idEmpleado)}">Editar</button><button class="btn btn-danger btn-small" data-del-emp="${esc(e.idEmpleado)}">Eliminar</button></div></div>
      </div>`).join("");
    qsa("[data-edit-emp]", box).forEach(b => b.addEventListener("click", () => {
      const e = _asistEmpleados.find(x => String(x.idEmpleado) === String(b.getAttribute("data-edit-emp"))); if (!e) return;
      qs("#adm-e-id").value = e.idEmpleado || ""; qs("#adm-e-nombre").value = e.nombre || ""; qs("#adm-e-cargo").value = e.cargo || "";
      const dniEl = qs("#adm-e-dni"); if (dniEl) dniEl.value = e.dni || "";
      const dirEl = qs("#adm-e-dir"); if (dirEl) dirEl.value = e.direccion || "";
      const j = qs("#adm-e-jornada"); if (j) j.value = e.jornada || "Completa";
      const hep = qs("#adm-e-hep"); if (hep) hep.value = e.horaEntradaProg || "";
      const hsp = qs("#adm-e-hsp"); if (hsp) hsp.value = e.horaSalidaProg || "";
      const hjEl = qs("#adm-e-hj"); if (hjEl) hjEl.value = e.horasJornada ?? "";
      const fingEl = qs("#adm-e-fing"); if (fingEl) fingEl.value = e.fechaIngreso || "";
      qs("#adm-e-telefono").value = e.telefono || ""; qs("#adm-e-activo").value = e.activo ? "1" : "0"; qs("#adm-e-notas").value = e.notas || "";
      // La lista de empleados se mantiene abierta detrás: solo se cierra el formulario al guardar
      openFormModal("empleado", { title: "Editar empleado", subtitle: `${e.nombre || e.idEmpleado} · ID ${e.idEmpleado}` });
    }));
    qsa("[data-del-emp]", box).forEach(b => b.addEventListener("click", async () => {
      const e = _asistEmpleados.find(x => String(x.idEmpleado) === String(b.getAttribute("data-del-emp"))); if (!e) return;
      if (!confirm(`¿Eliminar al empleado ${e.nombre || e.idEmpleado}?\n\nSolo se puede eliminar si no tiene registros de asistencia. Si ya tiene registros, desactívalo en lugar de eliminarlo.`)) return;
      try {
        showLoading(true);
        const res = await API.asistenciasEliminarEmpleado({ pin: state.session.pin, idEmpleado: e.idEmpleado });
        if (!res || !res.ok) throw new Error(res?.error || "No se pudo eliminar el empleado.");
        toast("Empleado eliminado");
        await loadAsistencias({ silent: true });
      } catch (err) { toast(err.message || String(err), 4500); }
      finally { showLoading(false); }
    }));
  }

  let _asistDiaRegs = [];
  let _asistFeriadoDia = null;
  function asistEstadoBadge(estado, justificada = false) {
    const map = { PRESENTE: ['st-PAGADO', 'Presente'], TARDANZA: ['st-PARCIAL', 'Tardanza'], FALTA: ['st-RECHAZADO', 'Falta'], FERIADO: ['st-REPROGRAMADO', 'Feriado'], DESCANSO: ['st-PENDIENTE', 'Descanso'] };
    const key = String(estado || '').toUpperCase();
    const m = map[key];
    if (!m) return '';
    let txt = m[1];
    let cls = m[0];
    if (justificada && key === 'FALTA') { txt = 'Falta justificada'; cls = 'st-REPROGRAMADO'; }
    if (justificada && key === 'TARDANZA') txt = 'Tardanza justificada';
    return `<span class="badge ${cls}">${txt}</span>`;
  }
  function fmtHoras(min) {
    if (min == null || isNaN(min)) return '—';
    const m = Math.abs(Math.round(min));
    return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
  }
  function fmtSaldoHoras(min) {
    if (min == null || isNaN(min)) return '—';
    if (min === 0) return '0:00';
    return `${min < 0 ? '−' : '+'}${fmtHoras(min)}`;
  }

  // El registro del dia vive en su propio modal: la seccion solo muestra la fecha y los accesos
  function openAsistDiaModal() {
    const m = qs("#asist-dia-modal"); if (!m) return;
    m.classList.remove("hidden"); m.setAttribute("aria-hidden", "false"); subirCapa(m.id); syncModalBody();
    loadAsistDia().catch(e => toast(e.message || String(e), 4000));
  }
  function closeAsistDiaModal() { hideLayer("asist-dia-modal"); }
  function openAsistReporteModal() {
    const m = qs("#asist-reporte-modal"); if (!m) return;
    m.classList.remove("hidden"); m.setAttribute("aria-hidden", "false"); subirCapa(m.id); syncModalBody();
  }
  function closeAsistReporteModal() { hideLayer("asist-reporte-modal"); }

  async function loadAsistDia() {
    const box = qs("#asist-dia-list"); if (!box) return;
    const fecha = qs("#asist-fecha")?.value || todayISO();
    const diaEl = qs("#asist-dia-nombre"); if (diaEl) diaEl.textContent = diaSemanaUI(fecha) || "—";
    const res = await API.asistenciasDia({ pin: state.session.pin, fecha });
    if (!res || !res.ok) throw new Error(res?.error || "No se pudieron cargar las asistencias del día.");
    _asistDiaRegs = Array.isArray(res.registros) ? res.registros : [];
    _asistFeriadoDia = res.feriado || null;
    const banner = qs("#asist-feriado-banner");
    if (banner) { banner.classList.toggle("hidden", !_asistFeriadoDia); banner.textContent = _asistFeriadoDia ? `Feriado: ${_asistFeriadoDia.nombre} — quien no registre asistencia figurará como Feriado en el reporte (no como falta).` : ""; }
    const subDia = qs("#asist-dia-modal-sub");
    if (subDia) subDia.textContent = `${fmtFechaCorta(fecha)} · ${diaSemanaUI(fecha) || "—"} · ${_asistDiaRegs.length} empleado(s)${_asistFeriadoDia ? ` · Feriado: ${_asistFeriadoDia.nombre}` : ""}`;
    if (!_asistDiaRegs.length) { box.innerHTML = `<div class="empty card" style="margin:0">Aún no hay empleados registrados. Agrega el primero con el botón <strong>+ Nuevo empleado</strong>.</div>`; return; }
    box.innerHTML = _asistDiaRegs.map(r => {
      const badge = r.idRegistro ? asistEstadoBadge(r.estado, r.justificada) : (_asistFeriadoDia ? asistEstadoBadge('FERIADO') : '<span class="badge st-PENDIENTE">Sin registrar</span>');
      const netasTxt = r.minutosTrabajados != null ? ` · Netas <strong>${fmtHoras(r.minutosTrabajados)}</strong>` : (r.idRegistro && r.estado !== 'FALTA' && r.estado !== 'FERIADO' && r.estado !== 'DESCANSO' ? ' · <span class="text-danger">Incompleto (falta ingreso o salida)</span>' : '');
      const resumen = r.idRegistro
        ? `Ingreso <strong>${esc(r.horaIngreso || "—")}</strong> · Break ${esc(r.horaInicioBreak || "—")}–${esc(r.horaFinBreak || "—")} · Salida <strong>${esc(r.horaSalida || "—")}</strong>${netasTxt}${r.observacion ? ` · ${esc(r.observacion)}` : ""}`
        : (_asistFeriadoDia ? "Dia feriado. Toca para registrar si trabajó." : "Toca para registrar su asistencia.");
      return `
      <div class="item asist-card" data-emp="${esc(r.idEmpleado)}" role="button" tabindex="0" style="cursor:pointer" title="Clic para registrar o editar la asistencia">
        <div class="item-head"><div><div class="item-name">${esc(r.nombre)}${r.activo === false ? ' <span class="muted small">(INACTIVO)</span>' : ""}</div>
        <div class="item-addr">${esc(r.cargo || "")}${r.cargo ? " · " : ""}Jornada: <strong>${esc(r.jornada || "-")}</strong>${r.dni ? ` · DNI/RUC ${esc(r.dni)}` : ""}</div></div>
        <div>${badge}</div></div>
        <div class="item-meta"><div>${resumen}</div></div>
      </div>`;
    }).join("");
    qsa(".asist-card", box).forEach(card => {
      const abrir = () => { const reg = _asistDiaRegs.find(x => String(x.idEmpleado) === String(card.getAttribute("data-emp"))); if (reg) openAsistModal(reg); };
      card.addEventListener("click", abrir);
      card.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); abrir(); } });
    });
  }

  let _asistEdit = null;
  function closeAsistModal() { hideLayer("asist-modal"); }
  function updateAsistEstadoUI() {
    const sel = qs("#asist-f-estado");
    // Si marcas Justificada sin hora de ingreso, la ausencia es una Falta (se muestra tal cual en el selector)
    const jusChk = qs("#asist-f-jus")?.checked;
    if (jusChk && sel && !sel.value && !qs("#asist-f-hi")?.value) sel.value = "FALTA";
    const manual = ["FALTA", "FERIADO", "DESCANSO"].includes(sel?.value || "");
    ["asist-f-hi", "asist-f-hib", "asist-f-hfb", "asist-f-hs"].forEach(id => { const el = qs("#" + id); if (el) el.disabled = manual; });
    const hint = qs("#asist-f-estado-hint");
    const mins = v => { if (!v) return null; const pp = String(v).split(":").map(Number); return (pp[0] || 0) * 60 + (pp[1] || 0); };
    if (hint) {
      if (manual) hint.textContent = `Estado ${sel.value}${sel.value === 'FALTA' && qs("#asist-f-jus")?.checked ? ' justificada' : ''}: no se registran horas para este día.`;
      else {
        const hi = qs("#asist-f-hi")?.value || "";
        const prog = _asistEdit?.horaEntradaProg || "";
        if (hi && prog) hint.textContent = mins(hi) > mins(prog) + 10 ? `Se guardará como: Tardanza${qs("#asist-f-jus")?.checked ? ' justificada' : ''} (ingreso ${hi} supera en más de 10 min la entrada programada ${prog}).` : `Se guardará como: Presente.`;
        else if (hi) hint.textContent = "Se guardará como: Presente (sin horario programado).";
        else hint.textContent = "Automático: presente, o tardanza si el ingreso supera en más de 10 minutos la hora programada" + (prog ? ` (${prog})` : "") + ".";
      }
    }
    const hh = qs("#asist-f-horas-hint");
    if (hh) {
      if (manual) { hh.textContent = sel.value === 'FALTA' ? "Sin horas trabajadas: el día cuenta como debe (salvo que esté justificada)." : "Sin horas trabajadas este día."; }
      else {
        const ing = mins(qs("#asist-f-hi")?.value), sal = mins(qs("#asist-f-hs")?.value);
        const b1 = mins(qs("#asist-f-hib")?.value), b2 = mins(qs("#asist-f-hfb")?.value);
        if (ing != null && sal != null) {
          let bruto = sal - ing; if (bruto < 0) bruto += 1440;
          const brk = (b1 != null && b2 != null) ? Math.max(0, b2 - b1) : 0;
          const neto = Math.max(0, bruto - brk);
          let esp = null;
          const hj = Number(_asistEdit?.horasJornada);
          const pe = mins(_asistEdit?.horaEntradaProg), ps = mins(_asistEdit?.horaSalidaProg);
          if (Number.isFinite(hj) && hj > 0) esp = Math.round(hj * 60);
          else if (pe != null && ps != null) { let d = ps - pe; if (d < 0) d += 1440; if (d > 0) esp = d; }
          if (esp == null) esp = 480;
          const saldo = neto - esp;
          hh.textContent = `Trabajadas netas: ${fmtHoras(neto)} (bruto ${fmtHoras(bruto)}${brk ? ` − break ${fmtHoras(brk)}` : ""}) · Esperadas: ${fmtHoras(esp)} · Saldo: ${fmtSaldoHoras(saldo)}${saldo > 0 ? " (horas extras)" : saldo < 0 ? " (debe horas)" : " (exacto)"}.`;
        } else hh.textContent = "Completa ingreso y salida para ver las horas trabajadas netas (se descuenta el break).";
      }
    }
  }
  function openAsistModal(reg) {
    const fecha = qs("#asist-fecha")?.value || todayISO();
    _asistEdit = { idEmpleado: reg.idEmpleado, fecha, horaEntradaProg: reg.horaEntradaProg || "", horaSalidaProg: reg.horaSalidaProg || "", horasJornada: reg.horasJornada ?? null, idRegistro: reg.idRegistro || null };
    const t = qs("#asist-modal-title"); if (t) t.textContent = reg.nombre || "Asistencia";
    const s = qs("#asist-modal-sub"); if (s) s.textContent = `${reg.idRegistro ? "Editar asistencia" : "Registrar asistencia"} · ${reg.cargo || ""} · Jornada ${reg.jornada || "-"}${reg.dni ? " · DNI/RUC " + reg.dni : ""}`;
    const empTitle = qs("#asist-form-empleado"); if (empTitle) empTitle.textContent = `${reg.nombre || ""}${reg.horaEntradaProg ? ` · Entrada programada ${reg.horaEntradaProg}` : ""}`;
    const ff = qs("#asist-f-fecha"); if (ff) ff.value = fecha;
    const fd = qs("#asist-f-dia"); if (fd) fd.value = diaSemanaUI(fecha);
    const est = qs("#asist-f-estado"); if (est) est.value = (reg.idRegistro && ["FALTA", "FERIADO", "DESCANSO"].includes(String(reg.estado || "").toUpperCase())) ? String(reg.estado).toUpperCase() : "";
    const setV = (id, v) => { const el = qs("#" + id); if (el) el.value = v || ""; };
    setV("asist-f-hi", reg.horaIngreso); setV("asist-f-hib", reg.horaInicioBreak); setV("asist-f-hfb", reg.horaFinBreak); setV("asist-f-hs", reg.horaSalida); setV("asist-f-obs", reg.observacion);
    const jusEl = qs("#asist-f-jus"); if (jusEl) jusEl.checked = !!reg.justificada;
    setV("asist-f-jusmotivo", reg.justificacion);
    const msgF = qs("#asist-f-msg"); if (msgF) { msgF.textContent = ""; msgF.className = "msg"; }
    const btnDel = qs("#btn-asist-f-eliminar"); if (btnDel) btnDel.classList.toggle("hidden", !reg.idRegistro);
    updateAsistEstadoUI();
    const m = qs("#asist-modal"); if (m) { m.classList.remove("hidden"); m.setAttribute("aria-hidden", "false"); subirCapa(m.id); syncModalBody(); }
    setTimeout(() => { try { qs("#asist-f-hi")?.focus({ preventScroll: true }); } catch (e) {} }, 80);
  }
  async function saveAsistModal() {
    if (!_asistEdit) return;
    const msgF = qs("#asist-f-msg");
    const estadoSel = qs("#asist-f-estado")?.value || "";
    const manual = ["FALTA", "FERIADO", "DESCANSO"].includes(estadoSel);
    const item = {
      idEmpleado: _asistEdit.idEmpleado, estado: estadoSel,
      horaIngreso: manual ? "" : (qs("#asist-f-hi")?.value || ""),
      horaInicioBreak: manual ? "" : (qs("#asist-f-hib")?.value || ""),
      horaFinBreak: manual ? "" : (qs("#asist-f-hfb")?.value || ""),
      horaSalida: manual ? "" : (qs("#asist-f-hs")?.value || ""),
      justificada: !!qs("#asist-f-jus")?.checked,
      justificacion: (qs("#asist-f-jusmotivo")?.value || "").trim(),
      observacion: (qs("#asist-f-obs")?.value || "").trim()
    };
    try {
      showLoading(true);
      const res = await API.asistenciasGuardarDia({ pin: state.session.pin, fecha: _asistEdit.fecha, registros: [item] });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo guardar la asistencia.");
      closeAsistModal();
      toast("Asistencia guardada");
      await loadAsistDia();
      await loadAsistReporte({ silent: true });
    } catch (e) { if (msgF) { msgF.textContent = e.message || String(e); msgF.className = "msg err"; } toast(e.message || String(e), 4500); }
    finally { showLoading(false); }
  }
  async function deleteAsistModal() {
    if (!_asistEdit) return;
    if (!confirm("¿Eliminar el registro de asistencia de este empleado en esta fecha?\n\nVolverá a figurar como falta (o feriado, si la fecha es feriado) en el reporte.")) return;
    try {
      showLoading(true);
      const res = await API.asistenciasGuardarDia({ pin: state.session.pin, fecha: _asistEdit.fecha, registros: [{ idEmpleado: _asistEdit.idEmpleado }] });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo eliminar el registro.");
      closeAsistModal();
      toast("Registro eliminado");
      await loadAsistDia();
      await loadAsistReporte({ silent: true });
    } catch (e) { toast(e.message || String(e), 4500); }
    finally { showLoading(false); }
  }

  // El guardado por empleado vive en el modal de asistencia (saveAsistModal).

  let _asistReporteActual = null;
  function renderAsistReporte(res) {
    const box = qs("#asist-reporte-list");
    const info = qs("#asist-reporte-info");
    const regs = Array.isArray(res?.registros) ? res.registros : [];
    _asistReporteRows = regs;
    _asistReporteActual = res;
    if (info) info.textContent = regs.length ? `${regs.length} registro(s) del ${fmtFechaCorta(res.desde)} al ${fmtFechaCorta(res.hasta)}, ordenados por fecha y hora de ingreso.${res.faltasGeneradas ? ` Incluye ${res.faltasGeneradas} falta(s) generada(s) por días sin registro.` : ""}${res.feriadosGenerados ? ` ${res.feriadosGenerados} día(s) feriado.` : ""}` : "";
    if (!box) return;
    if (!regs.length) { box.innerHTML = `<div class="empty card" style="margin:0">Sin registros de asistencia en el rango elegido.</div>`; return; }
    const conteosEmp = {};
    regs.forEach(r => { const c = conteosEmp[r.idEmpleado] ||= { faltas: 0, faltasJust: 0, tard: 0, tardJust: 0 }; if (r.estado === 'FALTA') r.justificada ? c.faltasJust++ : c.faltas++; if (r.estado === 'TARDANZA') r.justificada ? c.tardJust++ : c.tard++; });
    const resumenHtml = (Array.isArray(res?.resumenPorEmpleado) && res.resumenPorEmpleado.length) ? `<div class="cuadre-titulo">Resumen por empleado (base para el pago)</div><div class="admin-table-wrap" style="margin-bottom:12px"><table class="admin-table"><thead><tr><th>Empleado</th><th>Trabajadas</th><th>Esperadas</th><th>Extras</th><th>Debe</th><th>Faltas</th><th>Tardanzas</th><th>Saldo</th></tr></thead><tbody>${res.resumenPorEmpleado.map(s => { const c = conteosEmp[s.idEmpleado] || { faltas: 0, faltasJust: 0, tard: 0, tardJust: 0 }; return `<tr><td><strong>${esc(s.nombre)}</strong></td><td><strong>${fmtHoras(s.minNetos)}</strong></td><td>${fmtHoras(s.minEsperados)}</td><td><span class="text-success"><strong>${s.minExtras ? '+' + fmtHoras(s.minExtras) : '—'}</strong></span></td><td><span class="text-danger"><strong>${s.minDebe ? '−' + fmtHoras(s.minDebe) : '—'}</strong></span></td><td>${c.faltas}${c.faltasJust ? ` <span class="muted small">(${c.faltasJust} just.)</span>` : ""}</td><td>${c.tard}${c.tardJust ? ` <span class="muted small">(${c.tardJust} just.)</span>` : ""}</td><td><span class="${s.saldo > 0 ? 'text-success' : s.saldo < 0 ? 'text-danger' : ''}"><strong>${fmtSaldoHoras(s.saldo)}</strong></span>${s.incompletos ? `<div class="muted small">${s.incompletos} incompleto(s)</div>` : ""}</td></tr>`; }).join("")}</tbody></table></div>` : "";
    box.innerHTML = resumenHtml + `<div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>Fecha</th><th>Día</th><th>Empleado</th><th>Jornada</th><th>Estado</th><th>Ingreso</th><th>Inicio break</th><th>Fin break</th><th>Salida</th><th>Trabajadas</th><th>Esperadas</th><th>Saldo</th><th>Observación</th></tr></thead><tbody>${
      regs.map(r => `<tr><td><strong>${esc(fmtFechaCorta(r.fecha))}</strong></td><td>${esc(r.dia || "")}</td><td><strong>${esc(r.nombre)}</strong>${r.dni ? `<div class="muted small">DNI/RUC ${esc(r.dni)}</div>` : ""}${r.cargo ? `<div class="muted small">${esc(r.cargo)}</div>` : ""}</td><td>${esc(r.jornada || "-")}</td><td>${asistEstadoBadge(r.estado, r.justificada)}${r.esFaltaGenerada ? '<div class="muted small">Sin registro</div>' : ""}${r.justificacion ? `<div class="muted small">${esc(r.justificacion)}</div>` : ""}</td><td><strong>${esc(r.horaIngreso || "—")}</strong></td><td>${esc(r.horaInicioBreak || "—")}</td><td>${esc(r.horaFinBreak || "—")}</td><td><strong>${esc(r.horaSalida || "—")}</strong></td><td><strong>${fmtHoras(r.minutosTrabajados)}</strong></td><td>${fmtHoras(r.minutosEsperados)}</td><td><span class="${r.saldoMinutos > 0 ? 'text-success' : r.saldoMinutos < 0 ? 'text-danger' : ''}"><strong>${fmtSaldoHoras(r.saldoMinutos)}</strong></span></td><td>${esc(r.observacion || "")}</td></tr>`).join("")
    }</tbody></table></div>`;
  }

  // Excel del reporte de asistencias: CSV para Excel (UTF-8 con BOM, separador ;) ordenado y sin celdas rotas.
  // Minutos como enteros (seguro para sumar) y horas como HH:MM (legible); textos saneados.
  function exportarAsistReporteExcel() {
    const res = _asistReporteActual;
    const regs = Array.isArray(res?.registros) ? res.registros : _asistReporteRows;
    if (!Array.isArray(regs) || !regs.length) { toast("Genera primero el reporte para descargarlo.", 3200); return; }
    const txt = (v) => { let s = String(v ?? "").replace(/[\r\n\t]+/g, " ").trim(); if (/^[=+\-@]/.test(s)) s = "'" + s; return s; };
    const ent = (v) => (v === null || v === undefined || v === "") ? "" : Number(v);
    const filas = [];
    filas.push(["DISTRIBUIDORA MUNDO ESCOLAR S.A.C."]);
    filas.push(["REPORTE DE ASISTENCIAS"]);
    filas.push(["Desde", res.desde || "", "Hasta", res.hasta || ""]);
    filas.push(["Generado", fmtFechaLocal(new Date().toISOString(), true)]);
    filas.push(["Incluye faltas automaticas", qs("#asist-rep-generar")?.checked ? "Si" : "No", "Registros", regs.length, "Faltas generadas", Number(res.faltasGeneradas || 0), "Dias feriado", Number(res.feriadosGenerados || 0)]);
    filas.push([]);
    const conteosEmp = {};
    regs.forEach(r => { const c = conteosEmp[r.idEmpleado] ||= { faltas: 0, faltasJust: 0, tard: 0, tardJust: 0 }; if (r.estado === 'FALTA') r.justificada ? c.faltasJust++ : c.faltas++; if (r.estado === 'TARDANZA') r.justificada ? c.tardJust++ : c.tard++; });
    const resumen = Array.isArray(res.resumenPorEmpleado) ? res.resumenPorEmpleado : [];
    if (resumen.length) {
      filas.push(["RESUMEN POR EMPLEADO (base para el pago)"]);
      filas.push(["Empleado", "Min. trabajados", "Horas trabajadas", "Min. esperados", "Horas esperadas", "Min. extras", "Horas extras", "Min. debe", "Horas debe", "Saldo (min)", "Saldo (HH:MM)", "Faltas", "Faltas justificadas", "Tardanzas", "Tardanzas justificadas", "Registros incompletos"]);
      resumen.forEach(s => { const c = conteosEmp[s.idEmpleado] || { faltas: 0, faltasJust: 0, tard: 0, tardJust: 0 }; filas.push([txt(s.nombre), ent(s.minNetos), fmtHoras(s.minNetos), ent(s.minEsperados), fmtHoras(s.minEsperados), ent(s.minExtras), fmtHoras(s.minExtras), ent(s.minDebe), fmtHoras(s.minDebe), ent(s.saldo), fmtSaldoHoras(s.saldo), c.faltas, c.faltasJust, c.tard, c.tardJust, Number(s.incompletos || 0)]); });
      filas.push([]);
    }
    filas.push(["DETALLE DE REGISTROS (ordenado por fecha y hora de ingreso)"]);
    filas.push(["Fecha", "Dia", "Empleado", "DNI/RUC", "Cargo", "Jornada", "Estado", "Justificada", "Justificacion", "Ingreso", "Inicio break", "Fin break", "Salida", "Min. brutos", "Min. break", "Min. trabajados", "Min. esperados", "Saldo (min)", "Saldo (HH:MM)", "Observacion"]);
    regs.forEach(r => filas.push([
      r.fecha || "", r.dia || "", txt(r.nombre), txt(r.dni), txt(r.cargo), txt(r.jornada), txt(r.estado),
      r.justificada ? "Si" : "No", txt(r.justificacion),
      r.horaIngreso || "", r.horaInicioBreak || "", r.horaFinBreak || "", r.horaSalida || "",
      ent(r.minutosBrutos), ent(r.minutosBreak), ent(r.minutosTrabajados), ent(r.minutosEsperados), ent(r.saldoMinutos), fmtSaldoHoras(r.saldoMinutos),
      txt(r.observacion)
    ]));
    const nombre = `asistencias-${res.desde || 'inicio'}-a-${res.hasta || 'fin'}-${todayISO()}.csv`;
    pvCSV(nombre, filas);
    toast("Excel del reporte descargado: " + nombre, 3500);
  }

  async function loadAsistReporte(opts = {}) {
    const box = qs("#asist-reporte-list");
    if (box && !opts.silent) box.innerHTML = `<span class="muted small">Cargando reporte...</span>`;
    const desde = qs("#asist-desde")?.value || todayISO();
    const hasta = qs("#asist-hasta")?.value || desde;
    const idEmpleado = qs("#asist-rep-empleado")?.value || "";
    const res = await API.asistenciasReporte({ pin: state.session.pin, desde, hasta, idEmpleado, incluirGeneradas: !!qs("#asist-rep-generar")?.checked });
    if (!res || !res.ok) throw new Error(res?.error || "No se pudo cargar el reporte de asistencias.");
    renderAsistReporte(res);
    return res;
  }

  let _feriadosList = [];
  let _ferCursor = todayISO().slice(0, 7);
  let _ferSel = null;
  function ferMap() { const m = {}; _feriadosList.forEach(f => { m[f.fecha] = f; }); return m; }

  function mostrarDetalleFeriado(iso, fijar = false) {
    const f = ferMap()[iso];
    const det = qs("#fer-detalle"), vacio = qs("#fer-detalle-vacio"), btnDel = qs("#btn-fer-del");
    if (f) {
      if (det) { det.classList.remove("hidden"); det.innerHTML = `<strong>${esc(f.nombre)}</strong><br>${esc(fmtFechaCorta(f.fecha))} · ${esc(diaSemanaUI(f.fecha))}${f.observacion ? `<br><span class="muted">${esc(f.observacion)}</span>` : ""}`; }
      if (vacio) vacio.classList.add("hidden");
      if (fijar && btnDel) btnDel.classList.toggle("hidden", false);
    } else {
      if (det) det.classList.add("hidden");
      if (vacio) { vacio.classList.remove("hidden"); vacio.textContent = `Sin feriado el ${fmtFechaCorta(iso)} (${diaSemanaUI(iso)}).`; }
      if (btnDel && fijar) btnDel.classList.toggle("hidden", true);
    }
  }

  function renderFerCalendario() {
    const grid = qs("#fer-cal-grid"); if (!grid) return;
    const [y, m] = _ferCursor.split('-').map(Number);
    const label = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("es-PE", { timeZone: "UTC", month: "long", year: "numeric" });
    const lbl = qs("#fer-month-label"); if (lbl) lbl.textContent = label.charAt(0).toUpperCase() + label.slice(1);
    const map = ferMap();
    const hoy = todayISO();
    const firstDow = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7;
    const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
    let html = `<div class="cal-dow">Lun</div><div class="cal-dow">Mar</div><div class="cal-dow">Mié</div><div class="cal-dow">Jue</div><div class="cal-dow">Vie</div><div class="cal-dow">Sáb</div><div class="cal-dow">Dom</div>`;
    for (let i = 0; i < firstDow; i++) html += `<div class="cal-day outside"></div>`;
    for (let d = 1; d <= days; d++) {
      const iso = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      const f = map[iso];
      const cls = ["cal-day"];
      if (f) cls.push("has-route");
      if (iso === hoy) cls.push("is-today");
      if (iso === _ferSel) cls.push("is-selected");
      const title = f ? `${fmtFechaCorta(iso)} · ${f.nombre}` : `${fmtFechaCorta(iso)} · Sin feriado`;
      html += `<button type="button" class="${cls.join(" ")}" data-fer-day="${iso}" title="${esc(title)}" aria-label="${esc(title)}">${d}${f ? `<span class="cal-dot"></span>` : ""}</button>`;
    }
    grid.innerHTML = html;
    qsa("[data-fer-day]", grid).forEach(btn => {
      const iso = btn.getAttribute("data-fer-day");
      btn.addEventListener("mouseenter", () => mostrarDetalleFeriado(iso, false));
      btn.addEventListener("focus", () => mostrarDetalleFeriado(iso, false));
      btn.addEventListener("click", () => {
        _ferSel = iso;
        qsa("[data-fer-day]", grid).forEach(x => x.classList.toggle("is-selected", x === btn));
        mostrarDetalleFeriado(iso, true);
      });
    });
  }

  function moverMesFeriados(delta) {
    const [y, m] = _ferCursor.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 1 + delta, 1));
    _ferCursor = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    renderFerCalendario();
  }

  function closeFeriadosModal() { hideLayer("feriados-modal"); }
  async function openFeriadosModal() {
    _ferCursor = (qs("#asist-fecha")?.value || todayISO()).slice(0, 7);
    _ferSel = null;
    try { await loadAsistFeriados(); } catch (e) { toast(e.message || String(e), 4000); return; }
    const m = qs("#feriados-modal");
    if (m) { m.classList.remove("hidden"); m.setAttribute("aria-hidden", "false"); subirCapa(m.id); syncModalBody(); }
    renderFerCalendario();
    const vacio = qs("#fer-detalle-vacio"); if (vacio) { vacio.classList.remove("hidden"); vacio.textContent = "Pasa el mouse (o toca) una fecha resaltada para ver su detalle."; }
    const det = qs("#fer-detalle"); if (det) det.classList.add("hidden");
    const btnDel = qs("#btn-fer-del"); if (btnDel) btnDel.classList.add("hidden");
  }

  async function eliminarRegistrosAsistUI(desde, hasta) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(desde || '') || !/^\d{4}-\d{2}-\d{2}$/.test(hasta || '')) { toast("Selecciona las fechas desde y hasta.", 3500); return; }
    if (hasta < desde) { toast("La fecha hasta no puede ser anterior a la fecha desde.", 3500); return; }
    if (!confirm(`¿Eliminar TODOS los registros de asistencia del ${fmtFechaCorta(desde)} al ${fmtFechaCorta(hasta)}?\n\nEsta acción no se puede deshacer. Los empleados y los feriados no se borran; solo se eliminan los registros de asistencia de esas fechas.`)) return;
    const pin = await openPinConfirm({ title: "Eliminar registros de asistencia", text: `Se eliminarán los registros del ${fmtFechaCorta(desde)} al ${fmtFechaCorta(hasta)}.\n\nIngresa tu contraseña para continuar.`, okLabel: "Sí, eliminar" });
    if (!pin) return;
    try {
      showLoading(true);
      const res = await API.asistenciasEliminarRegistros({ pin: state.session.pin, confirmPin: pin, desde, hasta });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudieron eliminar los registros.");
      toast(`Se eliminaron ${res.eliminados} registro(s) de asistencia.`);
      await loadAsistDia();
      await loadAsistReporte({ silent: true });
    } catch (e) { toast(e.message || String(e), 4500); }
    finally { showLoading(false); }
  }

  async function loadAsistFeriados() {
    const res = await API.asistenciasFeriados({ pin: state.session.pin });
    if (!res || !res.ok) throw new Error(res?.error || "No se pudieron cargar los feriados.");
    _feriadosList = Array.isArray(res.feriados) ? res.feriados : [];
    const cnt = qs("#asist-feriados-count");
    if (cnt) cnt.textContent = _feriadosList.length ? `${_feriadosList.length} feriado(s) registrados. Toca Revisar feriados para verlos en el calendario.` : "Sin feriados registrados. Toca Revisar feriados para agregarlos en el calendario.";
    renderFerCalendario();
  }

  async function guardarFeriadoUI() {
    const fecha = qs("#fer-fecha")?.value || "";
    const nombre = (qs("#fer-nombre")?.value || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) { toast("Selecciona la fecha del feriado.", 3500); return; }
    if (!nombre) { toast("Escribe el nombre del feriado.", 3500); qs("#fer-nombre")?.focus({ preventScroll: true }); return; }
    try {
      showLoading(true);
      const r = await API.asistenciasGuardarFeriado({ pin: state.session.pin, fecha, nombre });
      if (!r || !r.ok) throw new Error(r?.error || "No se pudo guardar el feriado.");
      toast("Feriado guardado");
      const fn = qs("#fer-nombre"); if (fn) fn.value = "";
      _ferCursor = fecha.slice(0, 7);
      _ferSel = fecha;
      await loadAsistFeriados();
      renderFerCalendario();
      mostrarDetalleFeriado(fecha, true);
      await loadAsistDia();
      await loadAsistReporte({ silent: true });
    } catch (e) { toast(e.message || String(e), 4500); }
    finally { showLoading(false); }
  }

  async function eliminarFeriadoUI() {
    const fecha = _ferSel;
    if (!fecha) return;
    const f = ferMap()[fecha];
    if (!f) return;
    if (!confirm(`¿Quitar el feriado ${f.nombre} del ${fmtFechaCorta(fecha)}?\n\nLos empleados sin registro ese día volverán a figurar como falta en el reporte.`)) return;
    try {
      showLoading(true);
      const r = await API.asistenciasEliminarFeriado({ pin: state.session.pin, fecha });
      if (!r || !r.ok) throw new Error(r?.error || "No se pudo quitar el feriado.");
      toast("Feriado eliminado");
      _ferSel = null;
      await loadAsistFeriados();
      renderFerCalendario();
      const det = qs("#fer-detalle"); if (det) det.classList.add("hidden");
      const btnDel = qs("#btn-fer-del"); if (btnDel) btnDel.classList.add("hidden");
      await loadAsistDia();
      await loadAsistReporte({ silent: true });
    } catch (e) { toast(e.message || String(e), 4500); }
    finally { showLoading(false); }
  }

  async function loadAsistencias(opts = {}) {
    if (!state.session || !state.isAdmin) return;
    const msg = qs("#asist-msg");
    try {
      const resEmp = await API.asistenciasEmpleados({ pin: state.session.pin });
      if (!resEmp || !resEmp.ok) throw new Error(resEmp?.error || "No se pudieron cargar los empleados.");
      _asistEmpleados = Array.isArray(resEmp.empleados) ? resEmp.empleados : [];
      renderAsistEmpleados();
      const sel = qs("#asist-rep-empleado");
      if (sel) { const actual = sel.value; sel.innerHTML = `<option value="">Todos los empleados</option>` + _asistEmpleados.map(e => `<option value="${esc(e.idEmpleado)}">${esc(e.nombre)}</option>`).join(""); sel.value = actual || ""; }
      const f = qs("#asist-fecha"); if (f && !f.value) f.value = todayISO();
      const dEl = qs("#asist-desde"), hEl = qs("#asist-hasta");
      if (dEl && !dEl.value) dEl.value = todayISO();
      if (hEl && !hEl.value) hEl.value = todayISO();
      await loadAsistFeriados();
      await loadAsistDia();
      await loadAsistReporte(opts);
      if (msg) { msg.textContent = ""; msg.className = "msg"; }
    } catch (e) {
      if (msg) { msg.textContent = e.message || String(e); msg.className = "msg err"; }
      if (!opts.silent) toast(e.message || String(e), 4500);
    }
  }

  function resetEmpleadoForm() {
    ["adm-e-id","adm-e-nombre","adm-e-cargo","adm-e-telefono","adm-e-notas","adm-e-hep","adm-e-hsp","adm-e-dni","adm-e-dir","adm-e-hj","adm-e-fing"].forEach(id => { const el = qs("#" + id); if (el) el.value = ""; });
    const j = qs("#adm-e-jornada"); if (j) j.value = "Completa";
    const act = qs("#adm-e-activo"); if (act) act.value = "1";
  }
  function openNewEmpleadoForm() { resetEmpleadoForm(); openFormModal("empleado"); }

  async function saveAdminEmpleado() {
    const msg = qs("#form-modal-msg"); if (msg) { msg.textContent = "Guardando..."; msg.className = "msg muted"; }
    try {
      const res = await API.asistenciasGuardarEmpleado({
        pin: state.session.pin,
        empleado: {
          idEmpleado: qs("#adm-e-id").value.trim(),
          nombre: qs("#adm-e-nombre").value.trim(),
          dni: dniAuto("adm-e-dni"),
          direccion: qs("#adm-e-dir")?.value.trim() || "",
          cargo: qs("#adm-e-cargo").value.trim(),
          jornada: qs("#adm-e-jornada")?.value || "Completa",
          horaEntradaProg: qs("#adm-e-hep")?.value || "",
          horaSalidaProg: qs("#adm-e-hsp")?.value || "",
          horasJornada: (qs("#adm-e-hj")?.value || "").trim(),
          fechaIngreso: qs("#adm-e-fing")?.value || "",
          telefono: qs("#adm-e-telefono").value.trim(),
          activo: qs("#adm-e-activo").value === "1",
          notas: qs("#adm-e-notas").value.trim()
        }
      });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo guardar el empleado.");
      if (msg) { msg.textContent = "Empleado guardado: " + res.idEmpleado; msg.className = "msg ok"; }
      resetEmpleadoForm();
      closeFormModal({ force: true });
      toast("Empleado guardado");
      await loadAsistencias({ silent: true });
    } catch (e) { if (msg) { msg.textContent = e.message || String(e); msg.className = "msg err"; } toast(e.message || String(e), 4000); }
  }

  async function printAsistenciasReporte() {
    try {
      const res = await loadAsistReporte({ silent: true });
      const regs = res.registros || [];
      if (!regs.length) { toast("No hay registros para imprimir en ese rango.", 3500); return; }
      const empSel = qs("#asist-rep-empleado");
      const empNom = empSel?.selectedOptions?.[0]?.textContent || "Todos los empleados";
      const porEmp = (id) => { const rr = regs.filter(x => String(x.idEmpleado) === String(id)); return { faltas: rr.filter(x => x.estado === 'FALTA' && !x.justificada).length, faltasJust: rr.filter(x => x.estado === 'FALTA' && x.justificada).length, tardanzas: rr.filter(x => x.estado === 'TARDANZA' && !x.justificada).length, tardJust: rr.filter(x => x.estado === 'TARDANZA' && x.justificada).length, incompletosP: rr.filter(x => x.minutosTrabajados == null).length }; };
      const rows = regs.map(r => {
        const obsParts = [];
        if (r.observacion) obsParts.push(esc(r.observacion));
        if (r.justificacion) obsParts.push(`<div><strong>Justificación:</strong> ${esc(r.justificacion)}</div>`);
        if (r.minutosTrabajados == null && r.idRegistro) obsParts.push('<div><strong>Registro incompleto</strong> (falta ingreso o salida)</div>');
        const brkTxt = r.minutosBreak != null ? ` <span class="sm">(${fmtHoras(r.minutosBreak)})</span>` : '';
        return `<tr><td><strong>${esc(fmtFechaCorta(r.fecha))}</strong></td><td>${esc(r.dia || "")}</td><td><strong>${esc(r.nombre)}</strong>${r.dni ? `<div class="sm">DNI/RUC ${esc(r.dni)}</div>` : ""}${r.cargo ? `<div class="sm">${esc(r.cargo)}</div>` : ""}</td><td>${esc(r.jornada || "-")}${r.horasJornada ? `<div class="sm">${esc(r.horasJornada)} h/día</div>` : ""}</td><td class="c"><strong>${esc(r.estado || "")}${r.justificada ? " (justificada)" : ""}</strong></td><td class="c"><strong>${esc(r.horaIngreso || "—")}</strong></td><td class="c">${esc(r.horaInicioBreak || "—")}${brkTxt}</td><td class="c">${esc(r.horaFinBreak || "—")}</td><td class="c"><strong>${esc(r.horaSalida || "—")}</strong></td><td class="c"><strong>${fmtHoras(r.minutosTrabajados)}</strong></td><td class="c">${fmtHoras(r.minutosEsperados)}</td><td class="c"><strong>${fmtSaldoHoras(r.saldoMinutos)}</strong></td><td>${obsParts.join("")}</td></tr>`;
      }).join("");
      const totNetas = regs.reduce((a, r) => a + (r.minutosTrabajados || 0), 0);
      const totEsp = regs.reduce((a, r) => a + (r.minutosEsperados || 0), 0);
      const totSaldo = regs.reduce((a, r) => a + (r.saldoMinutos || 0), 0);
      const nFaltas = regs.filter(r => r.estado === 'FALTA' && !r.justificada).length;
      const nFaltasJust = regs.filter(r => r.estado === 'FALTA' && r.justificada).length;
      const nTard = regs.filter(r => r.estado === 'TARDANZA' && !r.justificada).length;
      const nTardJust = regs.filter(r => r.estado === 'TARDANZA' && r.justificada).length;
      const nFeriados = regs.filter(r => r.estado === 'FERIADO').length;
      const nIncompletos = regs.filter(r => r.minutosTrabajados == null).length;
      const resumenPrint = (Array.isArray(res.resumenPorEmpleado) && res.resumenPorEmpleado.length) ? `<h2 style="margin-top:12pt"><strong>RESUMEN POR EMPLEADO (base para el pago)</strong></h2><table><colgroup><col style="width:22%"><col style="width:11%"><col style="width:11%"><col style="width:10%"><col style="width:10%"><col style="width:11%"><col style="width:9%"><col style="width:9%"><col style="width:7%"></colgroup><thead><tr><th>Empleado</th><th class="c">Trabajadas</th><th class="c">Esperadas</th><th class="c">Extras</th><th class="c">Debe</th><th class="c">Saldo</th><th class="c">Faltas</th><th class="c">Tardanzas</th><th class="c">Incompl.</th></tr></thead><tbody>${res.resumenPorEmpleado.map(s => { const p = porEmp(s.idEmpleado); return `<tr><td><strong>${esc(s.nombre)}</strong></td><td class="c"><strong>${fmtHoras(s.minNetos)}</strong></td><td class="c">${fmtHoras(s.minEsperados)}</td><td class="c">${s.minExtras ? '+' + fmtHoras(s.minExtras) : '—'}</td><td class="c">${s.minDebe ? '−' + fmtHoras(s.minDebe) : '—'}</td><td class="c"><strong>${fmtSaldoHoras(s.saldo)}</strong></td><td class="c">${p.faltas}${p.faltasJust ? ` <span class="sm">(${p.faltasJust} just.)</span>` : ""}</td><td class="c">${p.tardanzas}${p.tardJust ? ` <span class="sm">(${p.tardJust} just.)</span>` : ""}</td><td class="c">${p.incompletosP || '—'}</td></tr>`; }).join("")}</tbody></table>` : "";
      const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Reporte de Asistencias</title>
        <style>
          @page { size: A4 landscape; margin: 10mm; }
          *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
          body{font-family:Arial,Helvetica,sans-serif;color:#111;margin:0;font-size:9.5pt;line-height:1.35;font-variant-numeric:tabular-nums}
          h1{margin:0;font-size:17pt} h2{margin:2pt 0 0;font-size:10pt;color:#444;font-weight:normal}
          .meta{display:flex;flex-wrap:wrap;gap:4pt 14pt;margin:8pt 0 10pt;font-size:9.5pt}
          table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:9pt}
          thead{display:table-header-group}
          th,td{border:0.6pt solid #333;padding:3pt 4pt;vertical-align:top;overflow-wrap:anywhere}
          th{background:#f2f2f2;font-size:8.5pt;text-align:left}
          tbody tr{break-inside:avoid}
          .c{text-align:center} .sm{font-size:8pt;color:#222;margin-top:1.5pt;line-height:1.3}
          .foot{margin-top:10pt;font-size:9pt;display:flex;justify-content:space-between;gap:12pt;flex-wrap:wrap}
          .resumen-exec{display:flex;flex-wrap:wrap;gap:4pt 16pt;border:0.6pt solid #333;padding:5pt 8pt;margin-bottom:10pt;font-size:9.5pt;background:#f7f7f7}
          tfoot td{font-weight:700;background:#f2f2f2}
          .sign{margin-top:18mm;border-top:0.8pt solid #333;width:62mm;padding-top:3pt;font-size:9pt;break-inside:avoid}
          @media print{.pfoot{position:fixed;bottom:0;left:0;right:0;font-size:7.5pt;color:#555;display:flex;justify-content:space-between;border-top:0.4pt solid #999;padding-top:2pt}}
          @media screen{body{margin:16px}}
          @media print{.noprint{display:none}}
        </style></head><body>
        <div class="noprint" style="margin-bottom:10px"><button onclick="window.print()" style="padding:8px 14px">Imprimir / Guardar PDF</button></div>
        <h1>DISTRIBUIDORA MUNDO ESCOLAR S.A.C.</h1><h2 style="margin-top:2pt">Reporte de asistencias</h2>
        <h2>Ordenado por fecha y hora de ingreso. Horas en horario de Trujillo (Perú).</h2>
        <div class="meta"><span><strong>Rango:</strong> ${esc(fmtFechaCorta(res.desde))} al ${esc(fmtFechaCorta(res.hasta))}</span><span><strong>Empleado:</strong> ${esc(empNom)}</span><span><strong>Registros:</strong> ${regs.length}</span><span><strong>Generado por:</strong> ${esc(state.session?.usuario?.nombre || "-")}</span><span><strong>Generado:</strong> ${esc(fmtFechaLocal(new Date().toISOString(), true))} (Trujillo, Perú)</span></div>
        <div class="resumen-exec"><span><strong>Total trabajadas:</strong> ${fmtHoras(totNetas)}</span><span><strong>Total esperadas:</strong> ${fmtHoras(totEsp)}</span><span><strong>Saldo general:</strong> ${fmtSaldoHoras(totSaldo)}</span><span><strong>Faltas:</strong> ${nFaltas} (${nFaltasJust} justificadas)</span><span><strong>Tardanzas:</strong> ${nTard} (${nTardJust} justificadas)</span><span><strong>Feriados:</strong> ${nFeriados}</span><span><strong>Incompletos:</strong> ${nIncompletos}</span></div>
        <table><colgroup><col style="width:8%"><col style="width:7%"><col style="width:12%"><col style="width:8%"><col style="width:9%"><col style="width:6%"><col style="width:7%"><col style="width:7%"><col style="width:6%"><col style="width:7%"><col style="width:7%"><col style="width:7%"><col style="width:9%"></colgroup>
        <thead><tr><th>Fecha</th><th>Día</th><th>Empleado</th><th>Jornada</th><th>Estado</th><th class="c">Ingreso</th><th class="c">Inicio break</th><th class="c">Fin break</th><th class="c">Salida</th><th class="c">Trabajadas</th><th class="c">Esperadas</th><th class="c">Saldo</th><th>Observación / Justificación</th></tr></thead>
        <tbody>${rows}</tbody>
        <tfoot><tr><td colspan="9" style="text-align:right">TOTALES</td><td class="c">${fmtHoras(totNetas)}</td><td class="c">${fmtHoras(totEsp)}</td><td class="c">${fmtSaldoHoras(totSaldo)}</td><td></td></tr></tfoot></table>
        ${resumenPrint}
        <div class="foot"><div><strong>Total de registros:</strong> ${regs.length}</div><div>Distribuidora Mundo Escolar S.A.C. · Control de asistencias</div></div>
        <div style="display:flex;gap:40pt;margin-top:10pt"><div class="sign">Firma responsable</div><div class="sign">Firma / V°B° Gerencia</div></div>
        <div class="pfoot"><span>Distribuidora Mundo Escolar S.A.C. · Reporte de asistencias · Rango ${esc(fmtFechaCorta(res.desde))} al ${esc(fmtFechaCorta(res.hasta))}</span><span>Generado por ${esc(state.session?.usuario?.nombre || "")} · ${esc(fmtFechaLocal(new Date().toISOString(), true))}</span></div>
        </body></html>`;
      const w = window.open("", "_blank");
      if (!w) { toast("Permite las ventanas emergentes para imprimir el reporte.", 4000); return; }
      w.document.write(html); w.document.close(); w.focus();
    } catch (e) { toast(e.message || String(e), 4500); }
  }

  async function loadAdminClientes(opts = {}) {
    if (!state.session || !state.isAdmin) return;
    const box = qs("#admin-clientes-list");
    const msg = qs("#admin-clientes-msg");
    const q = (qs("#adm-c-q")?.value || "").trim();
    // Contexto de cliente recordado: si hay uno guardado, buscarlo en la lista automáticamente
    const ctxId = state.clienteSeleccionado ? state.clienteSeleccionado.idCliente : null;
    if (box && !opts.silent) box.innerHTML = '<span class="muted small">Cargando...</span>';
    try {
      const res = await API.adminListClientes({ pin: state.session.pin, q });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudieron cargar clientes.");
      const clientes = Array.isArray(res.clientes) ? res.clientes : [];
      if (!q) adminClientesCache = clientes;
      clientes.forEach(c => { const i = adminClientesCache.findIndex(x=>String(x.idCliente)===String(c.idCliente)); if (i>=0) adminClientesCache[i]=c; else adminClientesCache.push(c); });
            if (box) box.innerHTML = clientes.map(c => `
        <div class="item"><div class="item-head"><div><div class="item-name">${esc(c.nombre)} ${c.activo?"":'<span class="muted small">(INACTIVO)</span>'}</div><div class="item-addr">ID: ${esc(c.idCliente)} · DNI/RUC: ${esc(c.dni || "pendiente")}${c.zona ? `· ${esc(c.zona)}` : ""}${c.direccion ? `· ${esc(c.direccion)}` : ""}</div>${c.telefono?`<div class="muted small">Tel: ${esc(c.telefono)}</div>`:""}</div><div class="item-actions"><button class="btn btn-light" data-cuenta="${esc(c.idCliente)}">Estado de cuenta</button><button class="btn btn-light" data-edit-cli="${esc(c.idCliente)}">Editar</button><button class="btn btn-primary" data-use-cli="${esc(c.idCliente)}">Usar en ruta</button><button class="btn btn-danger btn-small" data-del-cli="${esc(c.idCliente)}">Eliminar</button></div></div></div>`).join("") || '<div class="empty card" style="margin:0">Sin clientes.</div>';
      qsa("[data-edit-cli]", box || document).forEach(b => b.addEventListener("click", () => {
        const c = (clientes.find(x => String(x.idCliente) === String(b.getAttribute("data-edit-cli"))) || getAdminClienteById(b.getAttribute("data-edit-cli")));
        if (!c) return;
        qs("#adm-c-id").value = c.idCliente||""; qs("#adm-c-nombre").value = c.nombre||"";
        const cdn = qs("#adm-c-dni"); if (cdn) cdn.value = c.dni||"";
        qs("#adm-c-zona").value = c.zona||""; qs("#adm-c-activo").value = c.activo?"1":"0"; qs("#adm-c-notas").value = c.notas||""; qs("#adm-c-cumple").value=c.fechaCumpleanos||"";
        ensurePhoneRows("adm-c-tels", Array.isArray(c.telefonos)&&c.telefonos.length?c.telefonos:(c.telefono?[{tipo:"movil",numero:c.telefono}]:[]));
        ensureAddressRows("adm-c-dirs", Array.isArray(c.direcciones)&&c.direcciones.length?c.direcciones:(c.direccion?[{tipo:"casa",direccion:c.direccion}]:[]));
        const sv = qs("#adm-c-vendedor"); if (sv) sv.value = c.idVendedor || "";
        openFormModal("cliente", { title: "Editar cliente", subtitle: `${c.nombre || c.idCliente} · ID ${c.idCliente}` });
      }));
      qsa("[data-use-cli]", box || document).forEach(b => b.addEventListener("click", () => {
        const c = (getAdminClienteById(b.getAttribute("data-use-cli")) || clientes.find(x=>String(x.idCliente)===String(b.getAttribute("data-use-cli"))));
        if (!c) return;
        setAdminSection("rutas");
        ensureAdminRouteForm();
        pruneEmptyAdminEntregaRows();
        addOrFillAdminEntregaRow({ cliente: c.nombre, idCliente: c.idCliente, direccion: c.direccion, zona: c.zona });
        openFormModal("ruta", { subtitle: "Cliente agregado al borrador. Completa los datos y crea la ruta." });
      }));

      qsa("[data-del-cli]", box || document).forEach(b => b.addEventListener("click", async () => {
        const id = b.getAttribute("data-del-cli");
        const c = getAdminClienteById(id) || clientes.find(x=>String(x.idCliente)===String(id));
        const nombre = c?.nombre || id;
        if (!confirm(`¿Eliminar cliente "${nombre}" (${id})?\n\nSolo se eliminará si no tiene rutas, deudas ni movimientos asociados. Si tiene historial, usa "Inactivo".`)) return;
        try {
          showLoading(true);
          const r = await API.adminDeleteCliente({ pin: state.session.pin, idCliente: id });
          if (!r || !r.ok) throw new Error(r?.error || "No se pudo eliminar el cliente.");
          toast("Cliente eliminado");
          await loadAdminClientes({ silent:true });
        } catch(err) { toast(err.message || String(err), 4500); }
        finally { showLoading(false); }
      }));
    } catch (e) { if (msg && !opts.silent) { msg.textContent = e.message||String(e); msg.className = "msg err"; } }
  }

  function resetClienteForm() {
    ["adm-c-id","adm-c-nombre","adm-c-dni","adm-c-zona","adm-c-cumple","adm-c-notas"].forEach(id=>{ const el=qs("#"+id); if(el) el.value=""; });
    const act=qs("#adm-c-activo"); if(act) act.value="1";
    const sv=qs("#adm-c-vendedor"); if(sv) sv.value="";
    ensurePhoneRows("adm-c-tels",[]); ensureAddressRows("adm-c-dirs",[]);
  }
  function openNewClienteForm() { resetClienteForm(); openFormModal("cliente"); }
  function openNewUsuarioForm() { resetUsuarioForm(); openFormModal("usuario"); }
  function openNewVendedorForm() { resetVendedorForm(); openFormModal("vendedor"); }
  function adminEntregaRowHasData(row) {
    if (!row) return false;
    const values = [".ar-cliente", ".ar-idcliente", ".ar-dir", ".ar-zona", ".ar-obs", ".ar-base-monto", ".ar-base-bultos", ".ar-deuda-monto", ".ar-deuda-concepto"]
      .map(sel => String(row.querySelector(sel)?.value || "").trim());
    return values.some(Boolean) || !!row.querySelector(".ar-ag-row") || !!row.querySelector(".ar-cobro-chk:checked") || !!row.querySelector(".ar-deuda-momento")?.checked;
  }
  function pruneEmptyAdminEntregaRows() {
    const box = qs("#admin-ruta-entregas"); if (!box) return;
    qsa(".admin-entrega-row", box).forEach(row => { if (!adminEntregaRowHasData(row)) row.remove(); });
  }
  function addOrFillAdminEntregaRow(data = {}, opts = {}) {
    const box = qs("#admin-ruta-entregas"); if (!box) return null;
    const rows = qsa(".admin-entrega-row", box);
    const last = rows[rows.length - 1];
    const sinAgregados = !Array.isArray(data.agregados) || !data.agregados.length;
    // Una fila vacia solo se reutiliza si es del mismo tipo (pedido/cobranza); con datos de cliente (cliente rapido) se rellena conservando su tipo
    const lastSolo = !!last && last.dataset.soloCobro === "1";
    const quiereSolo = data.esSoloCobro === true || String(data.esSoloCobro || "") === "1";
    if (last && !adminEntregaRowHasData(last) && quiereSolo === lastSolo) {
      if (!Object.keys(data).length) {
        last.scrollIntoView({ behavior: "smooth", block: "center" });
        setTimeout(() => { last.querySelector(".ar-cliente")?.focus({ preventScroll: true }); }, 250);
        return last;
      }
      if (sinAgregados) {
        if (data.idCliente) { const c = getAdminClienteById(data.idCliente); if (c) fillEntregaRowFromCliente(last, c); }
        if (data.cliente != null) last.querySelector(".ar-cliente").value = data.cliente || "";
        if (data.direccion != null) last.querySelector(".ar-dir").value = data.direccion || "";
        if (data.zona != null) last.querySelector(".ar-zona").value = data.zona || "";
        if (data.idCliente) { last.querySelector(".ar-idcliente").value = data.idCliente || ""; last.dataset.clientId = data.idCliente || ""; }
        if (data.observacion != null) last.querySelector(".ar-obs").value = data.observacion || "";
        if (data.baseBultos != null && last.querySelector(".ar-base-bultos")) last.querySelector(".ar-base-bultos").value = data.baseBultos;
        if (data.baseMonto != null && last.querySelector(".ar-base-monto")) last.querySelector(".ar-base-monto").value = data.baseMonto;
        ["ar-base-bultos", "ar-base-monto"].forEach(cn => last.querySelector("." + cn)?.dispatchEvent(new Event("input", { bubbles: true })));
        renumberAdminEntregaRows();
        last.scrollIntoView({ behavior: "smooth", block: "center" });
        return last;
      }
    }
    addAdminEntregaRow(data, opts);
    return qsa(".admin-entrega-row", box).pop() || null;
  }
  async function openNewRutaForm() {
    if (!(state.admin.usuarios || []).length) {
      try { await loadAdminUsuarios({ silent: true }); } catch (e) {}
    }
    if (!Array.isArray(adminClientesCache) || !adminClientesCache.length) {
      try { await loadAdminClientes({ silent: true }); } catch (e) {}
    }
    _dvCache = {};
    clearAdminRutaForm();
    const f = qs("#adm-r-fecha"); if (f) f.value = adminFecha() || todayISO();
    ensureAdminRouteForm();
    openFormModal("ruta");
  }

  async function saveAdminCliente() {
    const msg = qs("#form-modal-msg"); if (msg) { msg.textContent = "Guardando..."; msg.className = "msg muted"; }
    try {
      const telefonos = getPhoneValues("adm-c-tels");
      const direcciones = getAddressValues("adm-c-dirs");
      const res = await API.adminSaveCliente({
        pin: state.session.pin,
        idCliente: qs("#adm-c-id").value.trim(),
        nombre: qs("#adm-c-nombre").value.trim(),
        dni: dniAuto("adm-c-dni"),
        direccion: direcciones[0]?.direccion||"",
        direcciones,
        zona: qs("#adm-c-zona").value.trim(),
        telefonos,
        telefono: telefonos[0]?.numero||"",
        fechaCumpleanos: qs("#adm-c-cumple")?.value || "",
        idVendedor: qs("#adm-c-vendedor")?.value || "",
        activo: qs("#adm-c-activo").value === "1",
        notas: qs("#adm-c-notas").value.trim()
      });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo guardar cliente.");
      if (res.duplicado) {
        if (msg) { msg.textContent = `Ya existe un cliente con ese nombre (${res.idCliente}). No se creó un duplicado: búscalo en la lista de Clientes para editarlo.`; msg.className = "msg err"; }
        toast("Ya existe un cliente con ese nombre", 4000);
        return;
      }
      if (msg) { msg.textContent = "Cliente guardado: " + res.idCliente; msg.className = "msg ok"; }
      resetClienteForm();
      closeFormModal({ force: true });
      toast("Cliente guardado");
      await loadAdminClientes({ silent:true });
    } catch (e) { if (msg) { msg.textContent = e.message||String(e); msg.className = "msg err"; } toast(e.message||String(e), 4000); }
  }

  let adminClientesCache = [];
  state.adminUsuarios = state.adminUsuarios || [];
  function getAdminClienteById(id) { return adminClientesCache.find(c => String(c.idCliente) === String(id)); }
  function fillEntregaRowFromCliente(row, c) {
    if (!row || !c) return;
    row.querySelector(".ar-cliente").value = c.nombre || "";
    row.querySelector(".ar-idcliente").value = c.idCliente || "";
    row.querySelector(".ar-dir").value = c.direccion || "";
    row.querySelector(".ar-zona").value = c.zona || "";
    row.dataset.clientId = c.idCliente || "";
    const s = row.querySelector(".ar-search"); if (s) s.value = c.nombre || "";
    // asignar vendedor del cliente (si existe)
    const vendSel = row.querySelector('.ar-vend');
    const vendName = (c.vendedorNombre || c.vendedor || '').trim();
    if (vendSel && vendName) {
      let opt = Array.from(vendSel.options).find(o => o.value.toUpperCase() === vendName.toUpperCase());
      if (!opt) { opt = document.createElement('option'); opt.value = vendName; opt.textContent = vendName + ' (cliente)'; opt.selected = true; vendSel.appendChild(opt); }
      vendSel.value = vendName;
    }
    if (row.dataset.soloCobro === "1") refreshRowDeudas(row);
  }

  const PHONE_TYPES = [["movil","Móvil"],["casa","Casa"],["trabajo","Trabajo"],["whatsapp","WhatsApp"],["otro","Otro"]];
  const ADDR_TYPES = [["casa","Casa"],["trabajo","Trabajo"],["tienda","Tienda"],["entrega","Entrega"],["otro","Otro"]];
  function typeOptions(list, cur){ return list.map(([v,l])=>`<option value="${v}" ${cur===v?"selected":""}>${l}</option>`).join(""); }
  function ensurePhoneRows(containerId, values=[]) {
    const box = qs("#"+containerId); if (!box) return; box.innerHTML = "";
    const vals = Array.isArray(values) && values.length ? values : [{tipo:"movil",numero:""}];
    vals.forEach(v => addPhoneRow(containerId, v));
  }
  function addPhoneRow(containerId, value="", opts={}) {
    const box = qs("#"+containerId); if (!box) return;
    const v = (value && typeof value==="object") ? value : {tipo:"movil", numero:String(value||"")};
    const row = document.createElement("div"); row.className="item"; row.style.padding="8px";
    row.innerHTML = `<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><select class="phone-tipo" style="max-width:160px">${typeOptions(PHONE_TYPES,v.tipo||"movil")}</select><input class="phone-val" placeholder="Teléfono" value="${esc(v.numero||"")}" style="flex:1;min-width:140px" /><button type="button" class="btn btn-danger btn-small phone-rm">Quitar</button></div>`;
    row.querySelector(".phone-rm").addEventListener("click", ()=>{ row.remove(); if(!box.querySelector(".phone-val")) addPhoneRow(containerId,{tipo:"movil",numero:""}); });
    box.appendChild(row);
    if (opts.focus) { row.scrollIntoView({ block: "nearest", behavior: "smooth" }); row.querySelector(".phone-val")?.focus({ preventScroll: true }); }
  }
  function getPhoneValues(containerId) {
    return qsa(`#${containerId} .item, #${containerId} > div`).map(row=>{
      const numero = String(row.querySelector(".phone-val")?.value||"").trim();
      const tipo = String(row.querySelector(".phone-tipo")?.value||"movil").trim();
      return numero ? {tipo, numero} : null;
    }).filter(Boolean);
  }
  function ensureAddressRows(containerId, values=[]) {
    const box = qs("#"+containerId); if (!box) return; box.innerHTML = "";
    const vals = Array.isArray(values) && values.length ? values : [{tipo:"casa",direccion:""}];
    vals.forEach(v => addAddressRow(containerId, v));
  }
  function addAddressRow(containerId, value="", opts={}) {
    const box = qs("#"+containerId); if (!box) return;
    const v = (value && typeof value==="object") ? value : {tipo:"casa", direccion:String(value||"")};
    const row = document.createElement("div"); row.className="item"; row.style.padding="8px";
    row.innerHTML = `<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><select class="addr-tipo" style="max-width:160px">${typeOptions(ADDR_TYPES,v.tipo||"casa")}</select><input class="addr-val" placeholder="Dirección" value="${esc(v.direccion||"")}" style="flex:1;min-width:180px" /><button type="button" class="btn btn-danger btn-small addr-rm">Quitar</button></div>`;
    row.querySelector(".addr-rm").addEventListener("click", ()=>{ row.remove(); if(!box.querySelector(".addr-val")) addAddressRow(containerId,{tipo:"casa",direccion:""}); });
    box.appendChild(row);
    if (opts.focus) { row.scrollIntoView({ block: "nearest", behavior: "smooth" }); row.querySelector(".addr-val")?.focus({ preventScroll: true }); }
  }
  function getAddressValues(containerId) {
    return qsa(`#${containerId} .item, #${containerId} > div`).map(row=>{
      const direccion = String(row.querySelector(".addr-val")?.value||"").trim();
      const tipo = String(row.querySelector(".addr-tipo")?.value||"casa").trim();
      return direccion ? {tipo, direccion} : null;
    }).filter(Boolean);
  }
  function bindEntregaSearch(row) {
    const input = row.querySelector(".ar-cliente");
    const sug = row.querySelector(".ar-suggestions");
    if (!input || !sug) return;
    const close = () => { sug.classList.add("hidden"); sug.innerHTML = ""; };
    const renderSug = (q) => {
      const term = String(q||"").toLowerCase().trim();
      if (!term) return close();
      const matches = adminClientesCache.filter(c => (`${c.nombre} ${c.idCliente} ${c.direccion||""} ${c.zona||""} ${c.vendedorNombre||""} ${c.telefono||""}`).toLowerCase().includes(term)).slice(0, 6);
      if (!matches.length) { sug.innerHTML = `<div class="ar-sug-empty">Sin coincidencias. Puedes escribir manual o usar “Cliente rápido”.</div>`; hideOtherSuggestions(sug); sug.classList.remove("hidden"); return; }
      sug.innerHTML = matches.map(c => `<button type="button" class="ar-sug-item" data-cid="${esc(c.idCliente)}"><strong>${esc(c.nombre)}</strong><span>${esc(c.idCliente)} · ${esc(c.direccion||"-")}${c.zona?` · ${esc(c.zona)}`:''}${c.vendedorNombre?` · Vend: ${esc(c.vendedorNombre)}`:''}${c.telefono?` · Tel: ${esc(c.telefono)}`:''}</span></button>`).join("");
      hideOtherSuggestions(sug); sug.classList.remove("hidden");
      qsa(".ar-sug-item", sug).forEach(btn => btn.addEventListener("click", () => {
        const c = getAdminClienteById(btn.getAttribute("data-cid"));
        fillEntregaRowFromCliente(row, c); close();
      }));
    };
    input.addEventListener("input", (e) => { row.dataset.clientId = ""; row.querySelector(".ar-idcliente").value = ""; renderSug(e.target.value); });
    input.addEventListener("focus", (e) => renderSug(e.target.value));
    input.addEventListener("keydown", (e) => {
      const items = qsa(".ar-sug-item", sug);
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); return; }
      if (!items.length) return;
      let idx = items.findIndex(x => x.classList.contains("active"));
      if (e.key === "ArrowDown") { e.preventDefault(); idx = (idx + 1) % items.length; }
      else if (e.key === "ArrowUp") { e.preventDefault(); idx = (idx - 1 + items.length) % items.length; }
      else if (e.key === "Enter" && idx >= 0) { e.preventDefault(); items[idx].click(); return; }
      else return;
      items.forEach((x, i) => x.classList.toggle("active", i === idx));
      items[idx].scrollIntoView({ block: "nearest" });
    });
    bindSugAutoClose(input, sug, close);
  }
  function getVendedorOptions(selected='') {
    const vend = Array.isArray(state.admin.vendedores) ? state.admin.vendedores : [];
    const opts = ['<option value="">(Sin vendedor)</option>'];
    vend.filter(v => v && (v.activo===true || String(v.activo).toUpperCase()==='SI' || v.activo===1)).forEach(v => {
      const name = String(v.nombre||v.idVendedor||'').trim();
      const sel = (String(selected||'').trim().toUpperCase() === name.toUpperCase() || String(selected||'').trim() === String(v.idVendedor||'').trim()) ? ' selected' : '';
      opts.push(`<option value="${esc(name)}" data-idvend="${esc(v.idVendedor||'')}"${sel}>${esc(name)}</option>`);
    });
    if (selected && !opts.some(o => o.includes(`value="${esc(String(selected).trim())}"`))) {
      opts.push(`<option value="${esc(String(selected).trim())}" selected>${esc(String(selected).trim())} (manual)</option>`);
    }
    return opts.join('');
  }

  function renumberAdminEntregaRows() {
    const box = qs('#admin-ruta-entregas'); if (!box) return;
    qsa('.admin-entrega-row', box).forEach((row, i) => {
      const n = row.querySelector('.ar-order-num'); if (n) n.textContent = String(i+1);
    });
  }

  let _dragEntregaRow = null;
  function moveAdminEntregaRow(row, dir) {
    const box = qs('#admin-ruta-entregas'); if (!box || !row) return;
    const rows = qsa('.admin-entrega-row', box);
    const idx = rows.indexOf(row);
    const target = rows[idx + dir];
    if (!target) return;
    if (dir < 0) box.insertBefore(row, target); else box.insertBefore(target, row);
    renumberAdminEntregaRows();
  }

  // ID legible y corto para listas de deudas (el completo queda en title)
  function idCortoDeuda(id) { const t = String(id || ""); const m = t.match(/_([A-Z0-9]{4,})$/i); return m ? `${t.split("_")[0]}…${m[1]}` : t; }
  let _dvCache = {};
  async function cargarDeudasVigentesCliente(idCliente) {
    const k = String(idCliente || "");
    if (!k) return null;
    if (_dvCache[k]) return _dvCache[k];
    try {
      const res = await API.deudasVigentesCliente({ pin: state.session.pin, idCliente: k });
      if (res && res.ok) { _dvCache[k] = res; return res; }
    } catch (e) { /* sin datos: se muestra como sin deudas */ }
    return null;
  }
  async function refreshRowDeudas(row, keepValues = []) {
    if (!row || row.dataset.soloCobro !== "1") return;
    const list = row.querySelector(".ar-cobros-list"); if (!list) return;
    const info = row.querySelector(".ar-deuda-info");
    const idCl = String(row.querySelector(".ar-idcliente")?.value || row.dataset.clientId || "").trim();
    const prevRaw = Array.isArray(keepValues) ? keepValues : (keepValues ? [String(keepValues)] : [...row.querySelectorAll(".ar-cobro-chk:checked")].map(x => x.value));
    // Compatibilidad con borradores antiguos: un id suelto era una deuda de pedido
    const prev = prevRaw.map(v => { const s = String(v || ""); return s && !s.startsWith("DEU|") && !s.startsWith("PV|") ? "DEU|" + s : s; }).filter(Boolean);
    if (!idCl) {
      list.innerHTML = '<span class="muted small">Primero elige el cliente registrado.</span>';
      if (info) info.textContent = "Primero elige el cliente registrado para ver sus deudas.";
      return;
    }
    list.innerHTML = '<span class="muted small">Cargando deudas y cuotas del cliente…</span>';
    const dv = await cargarDeudasVigentesCliente(idCl);
    if (String(row.querySelector(".ar-idcliente")?.value || row.dataset.clientId || "").trim() !== idCl) return;
    const pedidos = dv?.pedidos || [];
    const prevs = dv?.preventas || [];
    let html = "";
    if (pedidos.length) html += `<div class="pv-grupo-cobro">Deudas de pedidos · ${pedidos.length}</div>` + pedidos.map(d => `
      <label class="check check-field ar-cobro-item"><input type="checkbox" class="ar-cobro-chk" value="DEU|${esc(d.idDeuda)}" data-monto="${esc(d.saldo)}" ${prev.includes("DEU|" + d.idDeuda) ? "checked" : ""} /> <span><strong title="${esc(d.idDeuda)}">${esc(idCortoDeuda(d.idDeuda))}</strong> · ${money(d.saldo)}${d.fechaVencimiento ? ` <span class="muted">· vence ${esc(fmtFechaCorta(d.fechaVencimiento))}</span>` : ""}${d.idRutaOrigen ? ` <span class="muted">· ${esc(d.idRutaOrigen)}</span>` : ""}</span></label>`).join("");
    for (const pv of prevs) html += `<div class="pv-grupo-cobro">${esc(pv.codigo || "PRE VENTAS")} · ${esc(pv.nombre || "")} · ${pv.cuotas.length}</div>` + pv.cuotas.map(c => `
      <label class="check check-field ar-cobro-item"><input type="checkbox" class="ar-cobro-chk" value="PV|${esc(pv.idPreventa)}|${esc(c.idCuota)}" data-monto="${esc(c.saldo)}" ${prev.includes(`PV|${pv.idPreventa}|${c.idCuota}`) ? "checked" : ""} /> <span>Cuota #${esc(c.numCuota)} · ${money(c.saldo)}${c.fechaVencimiento ? ` <span class="muted">· vence ${esc(fmtFechaCorta(c.fechaVencimiento))}</span>` : ""}${c.vencida ? " · <strong>VENCIDA</strong>" : ""}</span></label>`).join("");
    list.innerHTML = html || '<span class="muted small">Sin deudas vigentes ni cuotas por cobrar.</span>';
    const disabled = !!row.querySelector(".ar-deuda-momento")?.checked;
    const infoCobros = () => {
      const marcadas = [...row.querySelectorAll(".ar-cobro-chk:checked")];
      const montoSel = roundMoney(marcadas.reduce((a, x) => a + num(x.getAttribute("data-monto")), 0));
      const tot = roundMoney(num(dv?.totalPedidos) + num(dv?.totalPreventa));
      // Resumen SIEMPRE visible junto al titulo: total, lo marcado y lo que quedara pendiente
      const totEl = row.querySelector(".ar-cobro-totales");
      if (totEl) totEl.innerHTML = disabled ? "" : `<strong>Total ${money(tot)}</strong>${montoSel > 0 ? ` · marcado <strong class="text-success">${money(montoSel)}</strong> · queda ${money(Math.max(0, roundMoney(tot - montoSel)))}` : " · marca una o varias"}`;
      if (!info) return;
      if (disabled) { info.textContent = "Al crear la ruta se registrará esta deuda a nombre del cliente y el cobro quedará enlazado a ella."; return; }
      info.innerHTML = marcadas.length
        ? `<strong>${marcadas.length} seleccionada(s): ${money(montoSel)}</strong> · de la deuda total ${money(tot)} quedarán ${money(Math.max(0, roundMoney(tot - montoSel)))}. El repartidor podrá amortizar una parte o el total de cada una.`
        : (tot > 0 ? `<strong>Deuda total: ${money(tot)}</strong> (pedidos ${money(dv.totalPedidos)} · PRE VENTAS ${money(dv.totalPreventa)}). Si no seleccionas ninguna, se cobrará lo que el cliente pague.` : "Este cliente no tiene deudas vigentes (ni de pedidos ni de PRE VENTAS). Si vas a cobrar una deuda recordada, marca la opción de abajo.");
    };
    row.querySelectorAll(".ar-cobro-chk").forEach(ch => ch.addEventListener("change", infoCobros));
    row.querySelectorAll(".ar-cobro-chk").forEach(ch => { ch.disabled = disabled; ch.addEventListener("change", infoCobros); });
    infoCobros();
  }
  function addAdminCobranzaRow(opts = {}) {
    const box = qs("#admin-ruta-entregas"); if (!box) return null;
    const rows = qsa(".admin-entrega-row", box);
    const last = rows[rows.length - 1];
    if (last && last.dataset.soloCobro === "1" && !adminEntregaRowHasData(last)) {
      last.scrollIntoView({ behavior: "smooth", block: "center" });
      setTimeout(() => { last.querySelector(".ar-cliente")?.focus({ preventScroll: true }); }, 250);
      return last;
    }
    addAdminEntregaRow({ esSoloCobro: true }, opts);
    return qsa(".admin-entrega-row", box).pop() || null;
  }

  function addAdminEntregaRow(data = {}, opts = {}) {
    const box = qs("#admin-ruta-entregas"); if (!box) return;
    const soloCobroRow = data.esSoloCobro === true || String(data.esSoloCobro || "") === "1" || String(data.esSoloCobro || "").toLowerCase() === "true";
    const row = document.createElement("div");
    row.className = "item admin-entrega-row" + (soloCobroRow ? " admin-entrega-row-solo" : "");
    if (soloCobroRow) row.dataset.soloCobro = "1";
    row.draggable = true;
    row.innerHTML = `
      <div style="display:flex;gap:8px;align-items:flex-start;justify-content:space-between;flex-wrap:wrap">
        <div style="display:flex;gap:8px;align-items:center">
          <span class="adm-drag-handle" title="Arrastrar para ordenar" style="cursor:grab;font-size:18px;line-height:1;user-select:none;color:var(--primary)">&#9776;</span>
          <span class="route-order-badge ar-order-num">1</span>
          ${soloCobroRow ? `<strong>Cobro</strong> <span class="badge st-SOLO_COBRO">SOLO COBRO</span>` : `<strong class="muted small">Cliente / pedido en ruta</strong>`}
        </div>
        <div class="item-actions" style="margin-top:0">
          <button type="button" class="btn btn-light btn-small ar-move-up" title="Subir">&#9650; Subir</button>
          <button type="button" class="btn btn-light btn-small ar-move-down" title="Bajar">&#9660; Bajar</button>
        </div>
      </div>
      <div class="grid2 mt">
        <div><label>Cliente</label><div class="ar-search-wrap"><input class="ar-cliente" placeholder="Escribe el nombre del cliente…" autocomplete="off" value="${esc(data.cliente||"")}"><div class="ar-suggestions hidden"></div></div></div>
        <div><label>ID Cliente (auto)</label><input class="ar-idcliente" placeholder="Se asigna automático" value="${esc(data.idCliente||"")}" readonly></div>
        <div><label>Dirección</label><input class="ar-dir" placeholder="Dirección" value="${esc(data.direccion||"")}"></div>
        <div><label>Zona</label><input class="ar-zona" placeholder="Zona" value="${esc(data.zona||"")}"></div>
        <div class="span2-movil"><label>Vendedor</label><div class="dni-field"><select class="ar-vend">${getVendedorOptions(data.vend || data.vendedorNombre || '')}</select><button type="button" class="btn btn-light btn-small ar-vend-nuevo" title="Registrar un vendedor nuevo en su modalito">+ Registrar</button></div></div>
        <div><label>Observación</label><input class="ar-obs" placeholder="Opcional (acotación del pedido)" value="${esc(data.observacion||"")}"></div>
        ${soloCobroRow ? "" : `<div><label>Bultos pedido original</label><input class="ar-base-bultos" type="number" step="0.01" min="0" placeholder="0" value="${esc(data.baseBultos ?? data.totB ?? "")}"></div><div><label>Monto original (S/)</label><input class="ar-base-monto" type="number" step="0.01" min="0" placeholder="0.00" value="${esc(data.baseMonto ?? data.montoCobrar ?? "")}"></div>`}
      </div>
      ${soloCobroRow ? `<div class="ar-cobranza-block mt">
        <div class="detail-head" style="margin-bottom:4px">
          <label style="margin:0">Deudas / cuotas a cobrar en la visita</label>
          <span class="ar-cobro-totales muted small" aria-live="polite"></span>
          <span class="item-actions" style="margin-top:0"><button type="button" class="btn-back ar-cobro-todas">Marcar todas</button><button type="button" class="btn-back ar-cobro-ninguna">Limpiar</button></span>
        </div>
        <div class="ar-cobros-list list"><span class="muted small">Primero elige el cliente registrado.</span></div>
        <div class="muted small ar-deuda-info" style="margin-top:4px">Primero elige el cliente registrado para ver sus deudas.</div>
        <label class="check check-field mt"><input type="checkbox" class="ar-deuda-momento" ${data.deudaMomento ? "checked" : ""} /> <span>Es una <strong>deuda NO registrada</strong> (recordada en el momento)</span></label>
        <div class="ar-deuda-momento-fields grid2 mt ${data.deudaMomento ? "" : "hidden"}">
          <div><label>Monto de la deuda recordada (S/) *</label><input class="ar-deuda-monto" type="number" step="0.01" min="0" inputmode="decimal" placeholder="0.00" value="${esc(data.deudaMomento?.monto ?? "")}"></div>
          <div><label>Concepto / detalle</label><input class="ar-deuda-concepto" placeholder="Ej.: saldo de papel de la semana pasada" value="${esc(data.deudaMomento?.concepto || "")}"></div>
        </div>
        <div class="muted small mt">Sin productos: el repartidor solo visita para cobrar. Si marcas la deuda del momento, al crear la ruta se registra a nombre del cliente y esta cobranza queda enlazada a ella.</div>
      </div>` : `<div class="mt" style="border-top:1px dashed #e5e7eb;padding-top:8px">
        <div class="detail-head" style="margin-bottom:0"><span class="muted small"><strong>Agregados</strong> (opcionales)</span><button type="button" class="btn-back ar-add-ag">+ Agregado</button></div>
        <div class="ar-agregados-list"></div>
        <div class="muted small mt">Total: <strong class="ar-total-bultos">0</strong> bultos · <strong class="ar-total-monto">S/ 0.00</strong></div>
      </div>`}
      <div class="item-actions"><button class="btn btn-light ar-remove">Quitar entrega</button></div>`;

    const recalc = () => {
      const baseB = roundMoney(num(row.querySelector(".ar-base-bultos")?.value));
      const baseM = roundMoney(num(row.querySelector(".ar-base-monto")?.value));
      let addB=0, addM=0;
      qsa(".ar-ag-row", row).forEach(ar => { addB = roundMoney(addB + num(ar.querySelector(".ar-ag-b")?.value)); addM = roundMoney(addM + num(ar.querySelector(".ar-ag-m")?.value)); });
      const tb = row.querySelector(".ar-total-bultos"); const tm = row.querySelector(".ar-total-monto");
      if (tb) tb.textContent = String(roundMoney(baseB+addB));
      if (tm) tm.textContent = money(roundMoney(baseM+addM));
    };
    const addAg = (ag={}, focusNew=false) => {
      const wrap = row.querySelector(".ar-agregados-list");
      const div = document.createElement("div");
      div.className = "grid2 ar-ag-row";
      div.style.cssText = "gap:8px;margin-top:8px;padding:8px;background:#f8fafc;border-radius:8px";
      div.innerHTML = `<div><label>Agregado</label><input class="ar-ag-desc" value="${esc(ag.desc||`Agregado ${qsa(".ar-ag-row",row).length+1}`)}"></div>
        <div><label>Bultos</label><input class="ar-ag-b" type="number" step="0.01" min="0" value="${esc(ag.bultos??"")}"></div>
        <div><label>Monto (S/)</label><input class="ar-ag-m" type="number" step="0.01" min="0" value="${esc(ag.monto??"")}"></div>
        <div style="display:flex;align-items:flex-end"><button type="button" class="btn btn-light ar-ag-del">Quitar</button></div>`;
      div.querySelector(".ar-ag-del").addEventListener("click", ()=>{div.remove(); recalc();});
      ["ar-ag-desc","ar-ag-b","ar-ag-m"].forEach(c=>div.querySelector("."+c).addEventListener("input", recalc));
      wrap.appendChild(div); recalc();
      if (focusNew) { div.scrollIntoView({ block: "nearest", behavior: "smooth" }); div.querySelector(".ar-ag-desc")?.focus({ preventScroll: true }); }
    };
    row.querySelector(".ar-add-ag")?.addEventListener("click", () => addAg({}, true));
    ["ar-base-bultos","ar-base-monto"].forEach(c=>row.querySelector("."+c)?.addEventListener("input", recalc));
    (Array.isArray(data.agregados)?data.agregados:[]).forEach(a=>addAg(a));
    row.querySelector(".ar-remove").addEventListener("click", () => { row.remove(); if (!box.children.length) addAdminEntregaRow(); });
    row.querySelector(".ar-cliente").addEventListener("input", () => { row.dataset.clientId = ""; row.querySelector(".ar-idcliente").value = ""; if (soloCobroRow) refreshRowDeudas(row); });
    row.querySelector(".ar-vend-nuevo")?.addEventListener("click", async () => {
      const r = await altaRapida("vendedor", { nombre: row.querySelector(".ar-vend")?.value || "" });
      if (r && r.nombre) {
        try { await loadAdminVendedores({ silent: true }); } catch (e) {}
        qsa(".ar-vend").forEach(sel => { const cur = sel.value; sel.innerHTML = getVendedorOptions(cur); sel.value = cur; });
        const miSel = row.querySelector(".ar-vend"); if (miSel) miSel.value = r.nombre;
        toast("Vendedor registrado y seleccionado en esta fila");
      }
    });
    // Subir / Bajar y arrastre: el orden de visita se puede cambiar de las dos formas
    row.querySelector(".ar-move-up")?.addEventListener("click", () => moveAdminEntregaRow(row, -1));
    row.querySelector(".ar-move-down")?.addEventListener("click", () => moveAdminEntregaRow(row, 1));
    row.addEventListener("dragstart", (ev) => { _dragEntregaRow = row; row.classList.add("dragging"); try { ev.dataTransfer.effectAllowed = "move"; } catch (e) {} });
    row.addEventListener("dragend", () => { row.classList.remove("dragging"); qsa(".admin-entrega-row", box).forEach(x => x.classList.remove("drag-over")); _dragEntregaRow = null; });
    row.addEventListener("dragover", (ev) => { if (!_dragEntregaRow || _dragEntregaRow === row) return; ev.preventDefault(); try { ev.dataTransfer.dropEffect = "move"; } catch (e) {} row.classList.add("drag-over"); });
    row.addEventListener("dragleave", () => row.classList.remove("drag-over"));
    row.addEventListener("drop", (ev) => {
      ev.preventDefault(); row.classList.remove("drag-over");
      if (!_dragEntregaRow || _dragEntregaRow === row) return;
      const rect = row.getBoundingClientRect();
      const despues = (ev.clientY || 0) > rect.top + rect.height / 2;
      box.insertBefore(_dragEntregaRow, despues ? row.nextSibling : row);
      renumberAdminEntregaRows();
      _dragEntregaRow = null;
    });
    bindEntregaSearch(row);
    if (data.idCliente) { const c = getAdminClienteById(data.idCliente); if (c) fillEntregaRowFromCliente(row, c); }
    if (soloCobroRow) {
      const momChk = row.querySelector(".ar-deuda-momento");
      momChk?.addEventListener("change", () => { row.querySelector(".ar-deuda-momento-fields")?.classList.toggle("hidden", !momChk.checked); refreshRowDeudas(row); });
      row.querySelector(".ar-cobro-todas")?.addEventListener("click", () => { row.querySelectorAll(".ar-cobro-chk").forEach(ch => { if (!ch.disabled) ch.checked = true; }); row.querySelector(".ar-cobro-chk")?.dispatchEvent(new Event("change", { bubbles: true })); });
      row.querySelector(".ar-cobro-ninguna")?.addEventListener("click", () => { row.querySelectorAll(".ar-cobro-chk").forEach(ch => { ch.checked = false; }); row.querySelector(".ar-cobro-chk")?.dispatchEvent(new Event("change", { bubbles: true })); });
      const keep = Array.isArray(data.cobrosSeleccion) ? data.cobrosSeleccion : (data.idDeudaCobro ? [data.idDeudaCobro] : []);
      refreshRowDeudas(row, keep);
    }
    recalc();
    box.appendChild(row);
    if (opts && opts.focus) {
      row.scrollIntoView({ behavior: "smooth", block: "center" });
      setTimeout(() => { row.querySelector(".ar-cliente")?.focus({ preventScroll: true }); }, 280);
    }
  }

  function clearAdminRutaForm() {
    ["adm-r-id","adm-r-hoja"].forEach(id=>{ const el=qs("#"+id); if(el) el.value=""; });
    const f=qs("#adm-r-fecha"); if(f && !f.value) f.value=todayISO();
    const sel=qs("#adm-r-usuario"); if(sel) sel.value="";
    const box=qs("#admin-ruta-entregas"); if(box) box.innerHTML="";
    const avBox=qs("#admin-autoventa-items"); if(avBox) avBox.innerHTML="";
    addAdminEntregaRow();
    const msg=qs("#admin-ruta-msg"); if(msg){msg.textContent=""; msg.className="msg";}
  }

  let qcClienteExistente = null;
  let qcSugerencias = [];
  let _qcTimer = null;

  async function saveQuickClienteAndAddToRuta() {
    const msg = qs("#admin-quick-client-msg"); if (msg) { msg.textContent = "Guardando cliente..."; msg.className = "msg muted"; }
    try {
      const nombre = qs("#adm-qc-nombre").value.trim();
      const direccion = qs("#adm-qc-dir").value.trim();
      const zona = qs("#adm-qc-zona").value.trim();
      const telefono = qs("#adm-qc-tel").value.trim();
      if (!nombre) throw new Error("Nombre de cliente es requerido.");
      let clienteObj, creado = false;
      if (qcClienteExistente) {
        clienteObj = { idCliente: qcClienteExistente.idCliente, nombre: qcClienteExistente.nombre || nombre, direccion: qcClienteExistente.direccion || direccion, zona: qcClienteExistente.zona || zona, telefono: qcClienteExistente.telefono || telefono, activo: true };
      } else {
        const res = await API.adminSaveCliente({ pin: state.session.pin, nombre, dni: dniAuto("adm-qc-dni"), direccion, zona, telefono, telefonos: telefono ? [{tipo:"movil", numero: telefono}] : [], direcciones: direccion ? [{tipo:"entrega", direccion}] : [], activo: true, notas: "Creado desde Crear Ruta" });
        if (!res || !res.ok) throw new Error(res?.error || "No se pudo guardar cliente.");
        creado = !res.duplicado;
        clienteObj = { idCliente: res.idCliente, nombre, direccion, zona, telefono, activo: true };
        if (res.duplicado) {
          const ex = getAdminClienteById(res.idCliente) || qcSugerencias.find(x => String(x.idCliente) === String(res.idCliente));
          if (ex) clienteObj = { ...ex, direccion: ex.direccion || direccion, zona: ex.zona || zona };
        }
      }
      adminClientesCache.push(clienteObj);
      ensureAdminRouteForm();
      addOrFillAdminEntregaRow({ cliente: clienteObj.nombre, idCliente: clienteObj.idCliente, direccion: clienteObj.direccion || direccion, zona: clienteObj.zona || zona });
      ["adm-qc-nombre","adm-qc-dni","adm-qc-dir","adm-qc-zona","adm-qc-tel"].forEach(id=>{ const el=qs("#"+id); if(el) el.value=""; });
      qcClienteExistente = null;
      const bqc = qs("#btn-admin-quick-save-client"); if (bqc) bqc.textContent = "Guardar y agregar a ruta";
      const sug2 = qs("#adm-qc-suggestions"); if (sug2) { sug2.classList.add("hidden"); sug2.innerHTML = ""; }
      if (msg) { msg.textContent = creado ? "Cliente creado y agregado: " + clienteObj.idCliente : "Cliente existente agregado a la ruta (sin duplicar): " + clienteObj.idCliente; msg.className = "msg ok"; }
      toast("Cliente agregado a la ruta");
      qs("#admin-quick-client-body")?.classList.add("hidden");
      const lastRow = qsa("#admin-ruta-entregas .admin-entrega-row").pop();
      lastRow?.scrollIntoView({ behavior: "smooth", block: "center" });
      setTimeout(() => lastRow?.querySelector(".ar-base-monto")?.focus({ preventScroll: true }), 250);
      loadAdminClientes({ silent:true });
    } catch (e) { if (msg) { msg.textContent = e.message || String(e); msg.className = "msg err"; } }
  }

  async function createAdminRuta() {
    const msg = qs("#admin-ruta-msg"); if (msg) { msg.textContent = "Creando ruta..."; msg.className = "msg muted"; }
    try {
      const sel = qs("#adm-r-usuario");
      const idUsuario = sel?.value || "";
      if (!idUsuario) throw new Error("Selecciona el repartidor de la ruta.");
      const fecha = qs("#adm-r-fecha")?.value || "";
      if (!fecha) throw new Error("Selecciona la fecha de la ruta.");
      const uSel = (state.admin.usuarios||state.adminUsuarios||[]).find(u=>String(u.idUsuario)===String(idUsuario));
      const conductor = sel?.selectedOptions?.[0]?.getAttribute("data-nombre") || uSel?.conductorHoja || uSel?.nombre || "";
      pruneEmptyAdminEntregaRows();
      const entregas = qsa(".admin-entrega-row").map((r, idxFila) => {
        const clienteF = r.querySelector(".ar-cliente")?.value.trim() || "";
        const idClienteF = r.querySelector(".ar-idcliente")?.value.trim() || "";
        const direccionF = r.querySelector(".ar-dir")?.value.trim() || "";
        const zonaF = r.querySelector(".ar-zona")?.value.trim() || "";
        const vendF = r.querySelector(".ar-vend")?.value.trim() || "";
        const obsF = r.querySelector(".ar-obs")?.value.trim() || "";
        if (r.dataset.soloCobro === "1") {
          // Cobranza: visita solo para cobrar; sin productos ni monto de pedido
          if (!clienteF && !idClienteF) throw new Error(`Cobranza #${idxFila + 1}: elige el cliente al que visitarás para cobrar.`);
          if (!idClienteF) throw new Error(`Cobranza #${idxFila + 1} (${clienteF}): elige un cliente registrado de la lista (busca y selecciónalo).`);
          const momentoF = !!r.querySelector(".ar-deuda-momento")?.checked;
          const montoMomF = roundMoney(num(r.querySelector(".ar-deuda-monto")?.value));
          const conceptoMomF = (r.querySelector(".ar-deuda-concepto")?.value || "").trim();
          const cobrosSelF = momentoF ? [] : [...r.querySelectorAll(".ar-cobro-chk:checked")].map(x => x.value);
          if (momentoF && !(montoMomF > 0)) throw new Error(`Cobro #${idxFila + 1} (${clienteF}): ingresa el monto de la deuda recordada (mayor que cero).`);
          return {
            cliente: clienteF, idCliente: idClienteF, direccion: direccionF, zona: zonaF, vend: vendF,
            baseBultos: 0, baseMonto: 0,
            observacion: obsF || (momentoF ? `SOLO COBRO · Deuda del momento S/ ${montoMomF.toFixed(2)}${conceptoMomF ? ` · ${conceptoMomF}` : ""}` : (cobrosSelF.length ? `SOLO COBRO · ${cobrosSelF.length} deuda(s)/cuota(s)` : "SOLO COBRO · Cobrar deudas del cliente")),
            agregados: [], esSoloCobro: true, cobrosSeleccion: cobrosSelF,
            ...(momentoF ? { deudaMomento: { monto: montoMomF, concepto: conceptoMomF } } : {})
          };
        }
        const agregados = qsa(".ar-ag-row", r).map(ar => ({
          desc: ar.querySelector(".ar-ag-desc")?.value.trim() || "",
          bultos: ar.querySelector(".ar-ag-b")?.value || 0,
          monto: ar.querySelector(".ar-ag-m")?.value || 0,
        })).filter(a => a.desc || Number(a.bultos)>0 || Number(a.monto)>0);
        return {
          cliente: clienteF,
          idCliente: idClienteF,
          direccion: direccionF,
          zona: zonaF,
          vend: vendF,
          baseBultos: r.querySelector(".ar-base-bultos")?.value ?? 0,
          baseMonto: r.querySelector(".ar-base-monto")?.value ?? 0,
          observacion: obsF,
          agregados
        };
      }).filter(e => e.cliente || e.direccion || e.observacion || e.vend || String(e.baseMonto).trim() !== "" || String(e.baseBultos).trim() !== "" || (e.agregados||[]).length>0 || e.esSoloCobro);

      const autoventaAv = qsa("#admin-autoventa-items .avc-row").map(rw => ({ producto: (rw.querySelector(".avc-producto")?.value || "").trim(), cantidad: num(rw.querySelector(".avc-cant")?.value), precioUnitario: num(rw.querySelector(".avc-precio")?.value) })).filter(x => x.producto || x.cantidad > 0 || x.precioUnitario > 0);
      const res = await API.adminCreateRuta({
        pin: state.session.pin,
        fecha,
        idUsuario,
        conductor,
        hoja: qs("#adm-r-hoja").value.trim(),
        idRuta: qs("#adm-r-id").value.trim(),
        entregas,
        autoventa: autoventaAv
      });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo crear ruta.");
      _dvCache = {};
      const nPedidosRuta = entregas.filter(e => !e.esSoloCobro).length;
      const nCobranzasRuta = entregas.filter(e => e.esSoloCobro).length;
      toast(`Ruta creada: ${res.idRuta} (${nPedidosRuta} pedido(s)${nCobranzasRuta ? ` · ${nCobranzasRuta} cobro(s)` : ""})`, 3200);
      clearAdminRutaForm();
      closeFormModal({ force: true });
      await loadAdminSection("rutas");
      loadCalendar("adm", { force: true });
    } catch (e) { if (msg) { msg.textContent = e.message||String(e); msg.className = "msg err"; } }
  }
  async function loadAdminDeudas(opts = {}) {
    if (!state.session || !state.isAdmin) return;
    const box = qs("#admin-deudas");
    if (box && !opts.silent) box.innerHTML = `<span class="muted small">Cargando...</span>`;
    try {
      const res = await API.adminDeudas({ pin: state.session.pin });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudieron cargar deudas.");
      const deudas = Array.isArray(res.deudas) ? res.deudas : [];
      state.admin.deudas = deudas;
      if (!box) return;
      if (!deudas.length) { box.innerHTML = `<div class="empty card" style="margin:0">No hay deudas pendientes.</div>`; return; }
      // UN registro por cliente (sin repetir al mismo cliente por cada deuda): nombre, total y detalle pequeño.
      // Al tocar el registro se abre el detalle completo de todas sus deudas.
      const hoyIso = todayISO();
      const porCli = new Map();
      for (const d of deudas) {
        const k = String(d.idCliente || "");
        if (!porCli.has(k)) porCli.set(k, { idCliente: k, nombre: d.clienteNombre || k, direccion: d.direccion || "", zona: d.zona || "", telefono: d.telefono || "", vendedor: "", deudas: [], nRuta: 0, saldo: 0, saldoPreventa: 0, nPreventa: 0, vencido: 0, proxVence: "" });
        const g = porCli.get(k);
        g.deudas.push(d);
        if (d.idDeuda) g.nRuta++;
        g.saldo = roundMoney(g.saldo + num(d.saldoPendiente));
        g.saldoPreventa = roundMoney(num(d.saldoPreventa));
        g.nPreventa = Number(d.nPreventa || 0);
        if (!g.vendedor && d.vendedorNombre) g.vendedor = d.vendedorNombre;
        if (!g.direccion && d.direccion) g.direccion = d.direccion;
        if (!g.zona && d.zona) g.zona = d.zona;
        if (!g.telefono && d.telefono) g.telefono = d.telefono;
        if (d.fechaVencimiento) {
          if (!g.proxVence || d.fechaVencimiento < g.proxVence) g.proxVence = d.fechaVencimiento;
          if (d.fechaVencimiento < hoyIso) g.vencido = roundMoney(g.vencido + num(d.saldoPendiente));
        }
      }
      const grupos = [...porCli.values()].sort((a, b) => String(a.nombre).localeCompare(String(b.nombre)));
      box.innerHTML = grupos.map(g => `
        <div class="item deuda-cli-card" data-ver-deudas-cli="${esc(g.idCliente)}" style="cursor:pointer" title="Toca para ver el detalle de sus deudas">
          <div class="item-head">
            <div><div class="item-name">${esc(g.nombre)} <span class="muted small">›</span></div>
              <div class="item-addr">${esc(g.direccion || g.zona || "-")}${g.vendedor ? ` · Vendedor: ${esc(g.vendedor)}` : ""}</div>
              <div class="item-addr">ID: ${esc(g.idCliente)}${g.nRuta ? ` · <strong>${g.nRuta} deuda(s) de ruta</strong>${g.proxVence ? ` · vence ${esc(fmtFechaCorta(g.proxVence))}` : ""}${g.vencido > 0 ? ` · <strong class="text-danger">Vencido ${money(g.vencido)}</strong>` : ""}` : ""}</div>
              ${g.saldoPreventa > 0 ? `<div class="item-addr"><strong>PRE VENTA:</strong> ${money(g.saldoPreventa)} · ${g.nPreventa} cuota(s) pendiente(s)</div>` : ""}
            </div>
            <span class="badge st-CREDITO" title="Deuda total del cliente (ruta + PRE VENTA)">${money(roundMoney(g.saldo + g.saldoPreventa))}</span>
          </div>
          <div class="item-actions">
            <button class="btn btn-light" data-cuenta="${esc(g.idCliente)}">Ver deudas</button>
            ${state.puedeCobrarDeudas ? `<button class="btn btn-primary" data-admin-cobrar-deuda="${esc(g.idCliente)}">Cobrar / Abonar</button>` : `<span class="muted small">Para cobrar aquí, activa "Puede cobrar deudas" en tu usuario admin.</span>`}
          </div>
        </div>`).join("");
      qsa("[data-ver-deudas-cli]", box).forEach(card => card.addEventListener("click", (ev) => {
        if (ev.target.closest("button")) return;
        openEstadoCuenta(card.getAttribute("data-ver-deudas-cli"));
      }));
      qsa("[data-admin-cobrar-deuda]", box).forEach(btn => btn.addEventListener("click", async () => {
        if (!state.puedeCobrarDeudas) { toast("No tienes autorización para cobrar deudas.", 3000); return; }
        const idCliente = btn.getAttribute("data-admin-cobrar-deuda");
        const clienteDeudas = deudas.filter(x => String(x.idCliente) === String(idCliente));
        const d = clienteDeudas[0]; if (!d) return;
        state.deudores = [{ idCliente: d.idCliente, clienteNombre: d.clienteNombre || d.idCliente, direccion: d.direccion || d.zona || "", vendedor: d.vendedorNombre || "", saldoTotal: clienteDeudas.reduce((a,x)=>a+num(x.saldoPendiente),0), saldoPreventa: clienteDeudas[0]?.saldoPreventa || 0, deudas: clienteDeudas.filter(x=>x.idDeuda).map(x=>({ idDeuda:x.idDeuda, fechaOrigen:x.fechaOrigen, fechaVencimiento:x.fechaVencimiento, saldoPendiente:x.saldoPendiente, montoOriginal:x.montoOriginal, idRutaOrigen:x.idRutaOrigen, vendedorNombre:x.vendedorNombre||'' })) }];
        await openDeudor(idCliente, "admin");
      }));
      aplicarFiltroListas("#adm-deudas-q", "#admin-deudas");
    } catch (e) { if (box) box.innerHTML = `<span class="msg err">${esc(e.message||String(e))}</span>`; }
  }

  async function loadAdminMovimientos(opts = {}) {
    if (!state.session || !state.isAdmin) return;
    const box = qs("#admin-movs");
    if (box && !opts.silent) box.innerHTML = `<span class="muted small">Cargando...</span>`;
    try {
      const dMov = qs("#mov-desde")?.value || "", hMov = qs("#mov-hasta")?.value || "";
      const res = await API.adminMovimientos({ pin: state.session.pin, limit: 500, desde: dMov, hasta: hMov });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudieron cargar movimientos.");
      const movs = Array.isArray(res.movimientos) ? res.movimientos : [];
      state.admin.movimientos = movs;
      const notaMov = qs("#mov-rango-info");
      if (notaMov) notaMov.textContent = res.desde ? `Mostrando ${movs.length} movimiento(s) del ${fmtFechaCorta(res.desde)} al ${fmtFechaCorta(res.hasta)} (hora de Perú). El buscador filtra dentro de este rango y el Excel descarga exactamente este rango.` : `Mostrando los ${movs.length} movimientos más recientes.`;
      if (!box) return;
      if (!movs.length) { box.innerHTML = `<div class="empty card" style="margin:0">Sin movimientos en el rango elegido (${esc(fmtFechaCorta(dMov))} al ${esc(fmtFechaCorta(hMov))}).</div>`; return; }
      const tipoLbl = (t) => ({ PAGO_ENTREGA: 'Pago de pedido', COBRO_DEUDA: 'Abono de deuda', DEUDA_MANUAL: 'Deuda registrada', DEUDA_ELIMINADA: 'Deuda eliminada', RUTA_CREADA: 'Ruta creada', RUTA_EDITADA: 'Ruta editada', RUTA_FINALIZADA: 'Ruta finalizada', RUTA_REABRIDA: 'Ruta reabierta', RUTA_ELIMINADA: 'Ruta eliminada', PEDIDO_AGREGADO: 'Pedido agregado', PEDIDO_ELIMINADO: 'Pedido eliminado', CARGA_AUTOVENTA: 'Carga de autoventa', AUTOVENTA: 'Venta de autoventa', USUARIO_GUARDADO: 'Usuario guardado', USUARIO_DESCONECTADO: 'Usuario desconectado', CLIENTE_GUARDADO: 'Cliente guardado', CLIENTE_ELIMINADO: 'Cliente eliminado', VENDEDOR_GUARDADO: 'Vendedor guardado', SISTEMA_REINICIADO: 'Sistema reiniciado', SESION: 'Sesión', ENTREGA_GUARDADA: 'Pedido guardado', ENTREGA_ESTADO: 'Estado del pedido', RUTA_ORDEN: 'Orden de ruta', RESPALDO_CREADO: 'Respaldo creado', RESPALDO_DESCARGADO: 'Respaldo descargado', RESPALDO_RESTAURADO: 'Respaldo restaurado', DESCARGA: 'Descarga', MOVIMIENTO_ELIMINADO: 'Registro eliminado', SEGURIDAD: 'Seguridad', USUARIO_ELIMINADO: 'Usuario eliminado', VENDEDOR_ELIMINADO: 'Vendedor eliminado', COBROS_TEMPORALES: 'Cobros temporales de ruta', ASISTENCIA_DIA: 'Registro diario de asistencia', EMPLEADO_ASISTENCIA: 'Empleado de asistencia', ASISTENCIA_ELIMINADA: 'Registros de asistencia eliminados', FERIADO_ASISTENCIA: 'Feriado' }[String(t || '').toUpperCase()] || String(t || 'Movimiento'));
      const resLbl = (r) => ({ PAGO_COMPLETO: 'Pago completo', PAGO_PARCIAL_GENERA_DEUDA: 'Pago parcial (genera deuda)', CANCELA_DEUDA: 'Deuda cancelada', ABONO_DEUDA: 'Abono a deuda', DEUDA_REGISTRADA: 'Deuda registrada', DEUDA_ELIMINADA: 'Deuda eliminada', VENTA_AUTOVENTA: 'Venta registrada', VENTA_ANULADA: 'Venta anulada', CARGA_GUARDADA: 'Carga guardada', RUTA_CREADA: 'Ruta creada', RUTA_EDITADA: 'Ruta editada', RUTA_FINALIZADA: 'Ruta finalizada', RUTA_REABRIDA: 'Ruta reabierta', RUTA_ELIMINADA: 'Ruta eliminada', PEDIDO_AGREGADO: 'Pedido agregado', PEDIDO_ELIMINADO: 'Pedido eliminado', USUARIO_CREADO: 'Usuario creado', USUARIO_ACTUALIZADO: 'Usuario actualizado', DESCONEXION_FORZADA: 'Desconexión forzada', CLIENTE_CREADO: 'Cliente creado', CLIENTE_ACTUALIZADO: 'Cliente actualizado', CLIENTE_ELIMINADO: 'Cliente eliminado', VENDEDOR_CREADO: 'Vendedor creado', VENDEDOR_ACTUALIZADO: 'Vendedor actualizado', SESION_INICIADA: 'Sesión iniciada', SESION_CERRADA: 'Sesión cerrada', ORDEN_GUARDADO: 'Orden guardado', RESPALDO_CREADO: 'Respaldo creado', RESPALDO_RESTAURADO: 'Respaldo restaurado', SISTEMA_COMPLETO: 'Sistema completo', EXCEL_MOVIMIENTOS: 'Excel de movimientos', EXCEL_ESTADO_CUENTA: 'Excel de estado de cuenta', CAPTURA_PANTALLA: 'Intento de captura de pantalla', MENU_CONTEXTO: 'Menú contextual bloqueado', MOVIMIENTO_ELIMINADO: 'Registro eliminado', ELIMINACION_MASIVA: 'Eliminación masiva', SEGURIDAD: 'Seguridad', USUARIO_ELIMINADO: 'Usuario eliminado', VENDEDOR_ELIMINADO: 'Vendedor eliminado', COBROS_TEMPORALES: 'Cobros temporales de ruta', ASISTENCIA_GUARDADA: 'Asistencia guardada', EMPLEADO_CREADO: 'Empleado registrado', EMPLEADO_ACTUALIZADO: 'Empleado actualizado', EMPLEADO_ELIMINADO: 'Empleado eliminado', REGISTROS_ELIMINADOS: 'Registros eliminados', FERIADO_GUARDADO: 'Feriado guardado', FERIADO_ELIMINADO: 'Feriado eliminado' }[String(r || '').toUpperCase()] || String(r || '-'));
      const esM = !!state.session?.usuario?.esAdminMaestro;
      qsa(".maestro-only").forEach(b => b.classList.toggle("hidden", !esM));
      box.innerHTML = movs.map(m => `
        <div class="item">
          <div class="item-head"><div><div class="item-name">${esc(tipoLbl(m.tipo))}${m.clienteNombre ? ` · ${esc(m.clienteNombre)}` : (m.idCliente ? ` · ${esc(m.idCliente)}` : "")}${m.idRuta ? ` · ${esc(m.idRuta)}` : ""}</div><div class="item-addr">${esc(fmtFechaLocal(m.fechaHora, true))} · Usuario: <strong>${esc(m.usuario || "-")}</strong></div></div><span class="badge st-PAGADO">${money(m.montoAplicado)}</span></div>
          <div class="item-meta"><div><span class="label">Ef/Yape/Tr:</span> <strong>${money(m.efectivo)} / ${money(m.yape)} / ${money(m.transferencia)}</strong></div><div><span class="label">Resultado:</span> <strong>${esc(resLbl(m.resultado))}</strong></div></div>
          ${m.observacion ? `<div class="muted small obs-strong"><strong>${esc(m.observacion)}</strong></div>` : ""}
          ${esM && m.idMovimiento ? `<div class="item-actions"><button type="button" class="btn btn-danger btn-small" data-del-mov="${esc(m.idMovimiento)}">Eliminar registro</button></div>` : ""}
        </div>`).join("");
      qsa("[data-del-mov]", box).forEach(b => b.addEventListener("click", async () => {
        const idMov = b.getAttribute("data-del-mov");
        if (!confirm("Eliminar este registro del historial? Quedará un movimiento de auditoría indicando qué se eliminó.")) return;
        const pin = await openPinConfirm({ title: "Eliminar registro", text: "Solo el admin maestro puede eliminar registros del historial.\n\nEsta acción no se puede deshacer (quedará constancia de la eliminación).\n\nIngresa tu contraseña para continuar.", okLabel: "Sí, eliminar" });
        if (!pin) return;
        try {
          showLoading(true);
          const res = await API.adminDeleteMovimiento({ pin: state.session.pin, confirmPin: pin, idMovimiento: idMov });
          if (!res || !res.ok) throw new Error(res?.error || "No se pudo eliminar el registro.");
          toast("Registro eliminado. Quedó constancia en el historial.");
          await loadAdminMovimientos({ silent: true });
        } catch (e) { toast(e.message || String(e), 4500); }
        finally { showLoading(false); }
      }));
      aplicarFiltroListas("#adm-movs-q", "#admin-movs");
    } catch (e) { if (box) box.innerHTML = `<span class="msg err">${esc(e.message||String(e))}</span>`; }
  }

  function applyTheme(theme) {
    const dark = theme === "dark";
    document.body.classList.toggle("dark", dark);
    const btn = qs("#btn-theme");
    if (btn) {
      // Iconos SVG (los glifos de luna/sol no se ven igual en todos los dispositivos)
      btn.innerHTML = dark
        ? '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="4.2" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>'
        : '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" focusable="false"><path d="M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5Z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>';
      btn.title = dark ? "Modo claro" : "Modo oscuro"; btn.setAttribute("aria-label", btn.title);
    }
    try { localStorage.setItem("me_theme", dark ? "dark" : "light"); } catch {}
  }
  function initTheme() {
    let t = "light";
    try { t = localStorage.getItem("me_theme") || (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"); } catch {}
    applyTheme(t);
  }

  // ===== Métodos de pago dinámicos: chips que muestran solo los montos elegidos =====
  function initMetodoChips(chipsId, prefijo) {
    const chips = qsa(`#${chipsId} .metodo-chip`);
    if (!chips.length) return () => {};
    const sync = () => {
      chips.forEach(ch => {
        const met = ch.getAttribute("data-metodo");
        const on = ch.classList.contains("active");
        ch.setAttribute("aria-pressed", String(on));
        const wrap = qs(`#${prefijo}-${met}-wrap`);
        if (wrap) wrap.classList.toggle("hidden", !on);
        if (!on) { const inp = qs(`#${prefijo}-${met}`); if (inp) inp.value = ""; }
      });
    };
    chips.forEach(ch => ch.addEventListener("click", () => { ch.classList.toggle("active"); sync(); updateCalcs(); }));
    return sync;
  }
  let _syncMetodosPago = null, _syncMetodosCobro = null;
  function chipCreditoActivo() { return !!qs('#p-metodos-chips [data-metodo="credito"]')?.classList.contains('active'); }
  function sincronizarCredito() {
    const on = chipCreditoActivo();
    qs('#credito-card')?.classList.toggle('hidden', !on);
    const gd = qs('#genera-deuda'); if (gd) gd.checked = on;
    updateCalcs();
  }
  function resetOpcionesPago() {
    const cred = qs('#p-metodos-chips [data-metodo="credito"]'); if (cred) cred.classList.remove('active');
    const w = qs('#ajuste-wrap'); if (w) { w.classList.add('hidden'); delete w.dataset.guardado; }
    ['adj-tipo', 'adj-monto', 'adj-motivo'].forEach(id => { const el = qs('#' + id); if (el) el.value = ''; });
    const btnAj = qs('#btn-ajuste-toggle'); if (btnAj) btnAj.textContent = '+ Descuento / corrección de precio';
    const pvB = qs('#p-vuelto-block'); if (pvB) pvB.classList.add('hidden');
  }
  function resetMetodoChips() {
    ["p-metodos-chips", "cd-metodos-chips"].forEach(id => qsa(`#${id} .metodo-chip`).forEach(ch => ch.classList.toggle("active", ch.getAttribute("data-metodo") === "efectivo")));
    _syncMetodosPago?.(); _syncMetodosCobro?.();
  }

  // ===== Buscador global de secciones y acciones (Ctrl+K), estilo Fiori =====
  let _cmdItems = [], _cmdIdx = 0;
  function cmdItems() {
    const items = [];
    const esM = !!state.session?.usuario?.esAdminMaestro;
    if (state.isAdmin) {
      qsa('.admin-nav-btn[data-admin-sec]').forEach(b => {
        if (b.classList.contains('hidden')) return;
        items.push({ grupo: 'Secciones', txt: b.textContent.trim(), fn: () => b.click() });
      });
      items.push({ grupo: 'Acciones', txt: 'Nueva ruta', fn: async () => { await loadAdminSection('rutas'); await openNewRutaForm(); } });
      items.push({ grupo: 'Acciones', txt: 'Nuevo cliente', fn: async () => { await loadAdminSection('clientes'); openNewClienteForm(); } });
      items.push({ grupo: 'Acciones', txt: 'Nuevo usuario', fn: async () => { await loadAdminSection('usuarios'); openNewUsuarioForm(); } });
      items.push({ grupo: 'Acciones', txt: 'Nuevo vendedor', fn: async () => { await loadAdminSection('vendedores'); openNewVendedorForm(); } });
      items.push({ grupo: 'Acciones', txt: 'Registrar asistencia del día', fn: async () => { await loadAdminSection('asistencias'); qs('#btn-asist-abrir-dia')?.click(); } });
      items.push({ grupo: 'Acciones', txt: 'Nueva preventa', fn: async () => { await loadAdminSection('nuevo'); qs('#btn-pv-nueva')?.click(); } });
      if (esM) items.push({ grupo: 'Acciones', txt: 'Respaldos y restauración', fn: async () => { await loadAdminSection('dashboard'); openBackupModal(); } });
    } else {
      items.push({ grupo: 'Secciones', txt: 'Mi ruta', fn: () => backToActiveRoute() });
      items.push({ grupo: 'Secciones', txt: 'Historial de rutas', fn: () => loadRouteHistory() });
      if (state.puedeVerDeudas !== false) items.push({ grupo: 'Secciones', txt: 'Deudores', fn: () => loadDeudores() });
      items.push({ grupo: 'Acciones', txt: 'Imprimir hoja de ruta', fn: () => printRouteSheet(state.route, state.entregas) });
    }
    items.push({ grupo: 'Sistema', txt: document.body.classList.contains('dark') ? 'Cambiar a tema claro' : 'Cambiar a tema oscuro', fn: () => applyTheme(document.body.classList.contains('dark') ? 'light' : 'dark') });
    items.push({ grupo: 'Sistema', txt: 'Cerrar sesión', fn: () => logout() });
    return items;
  }
  function renderCmd() {
    const q = String(qs('#cmd-input')?.value || '').toLowerCase().trim();
    const todos = cmdItems();
    _cmdItems = q ? todos.filter(x => `${x.grupo} ${x.txt}`.toLowerCase().includes(q)) : todos;
    if (_cmdIdx >= _cmdItems.length) _cmdIdx = Math.max(0, _cmdItems.length - 1);
    const list = qs('#cmd-list'); if (!list) return;
    let html = '', g = '';
    _cmdItems.forEach((x, i) => {
      if (x.grupo !== g) { g = x.grupo; html += `<div class="cmd-grupo">${esc(g)}</div>`; }
      html += `<button type="button" class="cmd-item ${i === _cmdIdx ? 'active' : ''}" data-cmd-i="${i}"><span>${esc(x.txt)}</span><span class="cmd-enter" aria-hidden="true">↵</span></button>`;
    });
    list.innerHTML = html || `<div class="muted small" style="padding:10px">Sin resultados para “${esc(q)}”.</div>`;
    qsa('[data-cmd-i]', list).forEach(b => b.addEventListener('click', () => ejecutarCmd(Number(b.getAttribute('data-cmd-i')))));
    qs('.cmd-item.active')?.scrollIntoView({ block: 'nearest' });
  }
  async function ejecutarCmd(i) {
    const it = _cmdItems[i]; if (!it) return;
    hideLayer('cmd-modal');
    try { await it.fn(); } catch (e) { toast(e.message || String(e), 4500); }
  }
  function abrirCmd() {
    if (!state.session) return;
    const m = qs('#cmd-modal'); if (!m) return;
    const inp = qs('#cmd-input'); if (inp) inp.value = '';
    _cmdIdx = 0;
    renderCmd();
    showLayer('cmd-modal');
    setTimeout(() => { try { qs('#cmd-input')?.focus({ preventScroll: true }); } catch (e) {} }, 80);
  }




  // ===== Autoventa: carga que lleva el repartidor para vender en ruta =====
  // Buscador de cliente registrado en la venta: sugiere coincidencias; si no es registrado, se vende con el nombre manual (direccion/zona/telefono opcionales)
  function bindAvClienteSearch(row) {
    const input = row.querySelector(".av-cliente");
    const sug = row.querySelector(".ar-suggestions");
    if (!input || !sug) return;
    let timer = null;
    const close = () => { sug.classList.add("hidden"); sug.innerHTML = ""; };
    bindSugAutoClose(input, sug, close);
    input.addEventListener("input", () => {
      row.dataset.clienteId = "";
      clearTimeout(timer);
      const term = input.value.trim();
      if (term.length < 2) { close(); return; }
      timer = setTimeout(async () => {
        if (document.activeElement !== input || input.dataset.sugDismissed) return;
        try {
          const res = await API.buscarClientes({ pin: state.session.pin, q: term });
          if (document.activeElement !== input || input.dataset.sugDismissed) return;
          const clientes = (res && res.ok && Array.isArray(res.clientes)) ? res.clientes : [];
          if (!clientes.length) { sug.innerHTML = `<div class="ar-sug-empty">Sin coincidencias. Puedes registrar la venta con el nombre tal como lo escribiste.</div>`; hideOtherSuggestions(sug); sug.classList.remove("hidden"); return; }
          sug.innerHTML = clientes.map(c => `<button type="button" class="ar-sug-item" data-avcid="${esc(c.idCliente)}"><strong>${esc(c.nombre)}</strong><span>${esc(c.idCliente)} · ${esc(c.direccion || "-")}${c.zona ? ` · ${esc(c.zona)}` : ""}${c.telefono ? ` · Tel: ${esc(c.telefono)}` : ""}</span></button>`).join("");
          hideOtherSuggestions(sug); sug.classList.remove("hidden");
          qsa("[data-avcid]", sug).forEach(btn => btn.addEventListener("click", () => {
            const c = clientes.find(x => String(x.idCliente) === String(btn.getAttribute("data-avcid")));
            if (!c) return;
            input.value = c.nombre || "";
            row.dataset.clienteId = c.idCliente || "";
            const dEl = row.querySelector(".av-dir"); if (dEl) dEl.value = c.direccion || "";
            const zEl = row.querySelector(".av-zona"); if (zEl) zEl.value = c.zona || "";
            const tEl = row.querySelector(".av-tel"); if (tEl) tEl.value = c.telefono || "";
            close();
          }));
        } catch (e) { close(); }
      }, 250);
    });
  }

  // Autoventa del repartidor: resumen compacto en la ruta + modal independiente con carga, ventas y pago mixto
  function renderAutoventaRep() {
    const card = qs("#autoventa-card"); const body = qs("#autoventa-body");
    if (!card || !body) return;
    const av = state.autoventa || { carga: [], ventas: [], totales: {} };
    const carga = Array.isArray(av.carga) ? av.carga : [];
    if (!carga.length) { card.classList.add("hidden"); body.innerHTML = ""; return; }
    card.classList.remove("hidden");
    const tot = av.totales || {};
    const badge = qs("#autoventa-total-badge");
    if (badge) badge.textContent = `Vendido: ${money(tot.totalVendido || 0)}`;
    const quedanTot = carga.reduce((a, c) => a + num(c.quedan), 0);
    body.innerHTML = `<div class="muted small">Carga asignada: <strong>${carga.length} producto(s)</strong> · Stock disponible: <strong>${esc(quedanTot)}</strong> · Vendido: <strong>${money(tot.totalVendido || 0)}</strong> · ${esc(tot.nVentas || 0)} venta(s)</div><div class="item-actions mt"><button type="button" id="btn-rep-autoventa" class="btn btn-primary btn-small">Abrir autoventa</button></div>`;
    qs("#btn-rep-autoventa")?.addEventListener("click", () => renderAutoventaModal(false));
    if (isLayerOpen("info-modal") && (qs("#info-modal-title")?.textContent || "").includes("Autoventa")) renderAutoventaModal(true);
  }

  function renderAutoventaModal(keepOpen) {
    const av = state.autoventa || { carga: [], ventas: [], totales: {} };
    const carga = Array.isArray(av.carga) ? av.carga : [];
    if (!carga.length) return;
    const tot = av.totales || {};
    const finalizada = routeIsFinalizada();
    const itemsHtml = carga.map(it => `
      <div class="item av-item" data-idcarga="${esc(it.idCarga)}" style="margin-bottom:8px">
        <div class="item-head"><div>
          <div class="item-name">${esc(it.producto)} <span class="muted small">· ${money(it.precioUnitario)} c/u</span></div>
          <div class="item-addr">Llevas <strong>${esc(it.cantidad)}</strong> · Vendidos <strong>${esc(it.cantidadVendida)}</strong> · Quedan <strong>${esc(it.quedan)}</strong></div>
        </div></div>
        ${finalizada ? "" : `<div class="mt"><label>Cliente *</label><div class="ar-search-wrap"><input class="av-cliente" placeholder="Escribe el nombre del cliente…" autocomplete="off"><div class="ar-suggestions hidden"></div></div></div>
        <div class="grid3 mt">
          <div><label>Dirección (opcional)</label><input class="av-dir" placeholder="Dirección"></div>
          <div><label>Zona (opcional)</label><input class="av-zona" placeholder="Zona"></div>
          <div><label>Teléfono (opcional)</label><input class="av-tel" placeholder="Teléfono"></div>
        </div>
        <div class="grid2 mt" style="align-items:end">
          <div><label>Cantidad</label><input class="av-cant" type="number" step="0.01" min="0" value="1"></div>
          <div><span class="muted small">Total: <strong class="av-total">${money(it.precioUnitario)}</strong></span></div>
        </div>
        <div class="grid3 mt">
          <div><label>Efectivo (S/)</label><input class="av-ef" type="number" step="0.01" min="0" inputmode="decimal" placeholder="0.00"></div>
          <div><label>Yape (S/)</label><input class="av-ya" type="number" step="0.01" min="0" inputmode="decimal" placeholder="0.00"></div>
          <div><label>Transferencia (S/)</label><input class="av-tr" type="number" step="0.01" min="0" inputmode="decimal" placeholder="0.00"></div>
        </div>
        <div class="muted small mt">Pago mixto: combina los métodos como pague el cliente. <span class="av-falta"></span></div>
        <div class="item-actions mt"><button type="button" class="btn btn-primary btn-small" data-av-vender>Registrar venta</button></div>`}
      </div>`).join("");
    const ventasHtml = (Array.isArray(av.ventas) ? av.ventas : []).slice().reverse().map(v => `
      <div class="item" style="margin-bottom:8px"><div class="item-head"><div>
        <div class="item-name">${esc(v.producto)} × ${esc(v.cantidad)} <span class="muted small">· ${money(v.monto)}</span> ${v.estado === 'ANULADA' ? '<span class="badge st-RECHAZADO">ANULADA</span>' : ''}</div>
        <div class="item-addr">${esc(fmtFechaLocal(v.fechaHora, true))} · ${esc(v.clienteNombre || 'Sin nombre')}${v.direccion ? ` · ${esc(v.direccion)}` : ""}${v.zona ? ` · Zona: ${esc(v.zona)}` : ""}${v.telefono ? ` · Tel: ${esc(v.telefono)}` : ""} · ${[v.efectivo > 0 ? `Efectivo ${money(v.efectivo)}` : "", v.yape > 0 ? `Yape ${money(v.yape)}` : "", v.transferencia > 0 ? `Transf. ${money(v.transferencia)}` : ""].filter(Boolean).join(" · ")} · ${esc(v.usuario || '')}</div>
      </div>${(v.estado !== 'ANULADA' && !finalizada) ? `<div class="item-actions"><button type="button" class="btn btn-light btn-small" data-av-anular="${esc(v.idVenta)}">Anular</button></div>` : ""}</div></div>`).join("");
    const html = itemsHtml + `<div class="muted small mt"><strong>Total vendido: ${money(tot.totalVendido || 0)}</strong> · Efectivo ${money(tot.efectivo || 0)} · Yape ${money(tot.yape || 0)} · Transferencia ${money(tot.transferencia || 0)} · ${tot.nVentas || 0} venta(s)</div>`
      + (ventasHtml ? `<h4 style="margin:12px 0 8px">Ventas de autoventa</h4>${ventasHtml}` : `<p class="muted small mt">Aún no registras ventas de autoventa.</p>`);
    let body = null;
    if (keepOpen) { body = qs("#info-modal-body"); if (body) body.innerHTML = html; }
    if (!body) body = openInfoModal("Autoventa de la ruta", `${state.route?.conductor || ""} · ${state.route?.hoja || state.route?.idRuta || ""} · ${fmtFechaCorta(state.route?.fecha || todayISO())}`, html);
    if (!body) return;
    qsa(".av-item", body).forEach(row => {
      const cant = row.querySelector(".av-cant"), totEl = row.querySelector(".av-total"), fal = row.querySelector(".av-falta");
      const ef = row.querySelector(".av-ef"), ya = row.querySelector(".av-ya"), tr = row.querySelector(".av-tr");
      const precio = num(carga.find(c => String(c.idCarga) === String(row.getAttribute("data-idcarga")))?.precioUnitario);
      const totalDe = () => roundMoney(num(cant.value) * precio);
      const updFalta = () => {
        const t = totalDe();
        if (totEl) totEl.textContent = money(t);
        const s = roundMoney(num(ef?.value) + num(ya?.value) + num(tr?.value));
        const falta = roundMoney(t - s);
        if (fal) fal.innerHTML = falta > 0.009 ? `<strong class="text-danger">Falta ${money(falta)}</strong>` : (falta < -0.009 ? `<strong class="text-danger">Sobra ${money(-falta)}</strong>` : `<strong class="text-success">Pago completo</strong>`);
      };
      cant?.addEventListener("input", () => { if (!row.dataset.metodoManual) { if (ef) ef.value = totalDe().toFixed(2); if (ya) ya.value = ""; if (tr) tr.value = ""; } updFalta(); });
      [ya, tr].forEach(el => el?.addEventListener("input", () => { row.dataset.metodoManual = "1"; }));
      [ef, ya, tr].forEach(el => el?.addEventListener("input", updFalta));
      if (ef) ef.value = precio.toFixed(2);
      updFalta();
      bindAvClienteSearch(row);
    });
  }

  function renderAdminAutoventa(av, finalizada) {
    const boxItems = qs("#admin-autoventa-items-adm");
    if (!boxItems) return;
    const carga = Array.isArray(av?.carga) ? av.carga : [];
    const dis = finalizada ? "disabled" : "";
    boxItems.innerHTML = carga.map(it => `
      <div class="grid2 adm-av-row mt" data-idcarga="${esc(it.idCarga)}">
        <div><label>Producto</label><input class="adm-av-producto" value="${esc(it.producto)}" ${dis}></div>
        <div><label>Cantidad que lleva</label><input class="adm-av-cant" type="number" step="0.01" min="0" value="${esc(it.cantidad)}" ${dis}></div>
        <div><label>Precio unitario (S/)</label><input class="adm-av-precio" type="number" step="0.01" min="0" value="${esc(it.precioUnitario)}" ${dis}></div>
        <div style="display:flex;align-items:flex-end;gap:8px;flex-wrap:wrap"><span class="muted small">Vendidos: <strong>${esc(it.cantidadVendida)}</strong> · Quedan: <strong>${esc(it.quedan)}</strong></span>${finalizada ? "" : `<button type="button" class="btn btn-light adm-av-remove">Quitar</button>`}</div>
      </div>`).join("") || `<p class="muted small">Sin carga de autoventa en esta ruta.</p>`;
    qsa(".adm-av-remove", boxItems).forEach(b => b.addEventListener("click", () => b.closest(".adm-av-row")?.remove()));
    const ventasBox = qs("#adm-av-ventas");
    if (ventasBox) {
      const ventas = Array.isArray(av?.ventas) ? av.ventas : [];
      const tot = av?.totales || {};
      ventasBox.innerHTML = (ventas.length ? ventas.slice().reverse().map(v => `
        <div class="item" style="margin-bottom:8px"><div class="item-head"><div>
          <div class="item-name">${esc(v.producto)} × ${esc(v.cantidad)} <span class="muted small">· ${money(v.monto)}</span> ${v.estado === 'ANULADA' ? '<span class="badge st-RECHAZADO">ANULADA</span>' : ''}</div>
          <div class="item-addr">${esc(fmtFechaLocal(v.fechaHora, true))} · ${esc(v.clienteNombre || 'Sin nombre')}${v.direccion ? ` · ${esc(v.direccion)}` : ""}${v.zona ? ` · Zona: ${esc(v.zona)}` : ""}${v.telefono ? ` · Tel: ${esc(v.telefono)}` : ""} · Ef ${money(v.efectivo || 0)} · Ya ${money(v.yape || 0)} · Tr ${money(v.transferencia || 0)} · Usuario: <strong>${esc(v.usuario || '-')}</strong></div>
        </div>${v.estado !== 'ANULADA' ? `<div class="item-actions"><button type="button" class="btn btn-danger btn-small" data-av-anular-adm="${esc(v.idVenta)}">Anular</button></div>` : ""}</div></div>`).join("") : `<p class="muted small">Sin ventas registradas.</p>`)
        + `<div class="muted small mt"><strong>Total vendido: ${money(tot.totalVendido || 0)}</strong> · Efectivo ${money(tot.efectivo || 0)} · Yape ${money(tot.yape || 0)} · Transferencia ${money(tot.transferencia || 0)} · ${tot.nVentas || 0} venta(s)</div>`;
    }
    const saveBtn = qs("#adm-av-save"); if (saveBtn) saveBtn.classList.toggle("hidden", !!finalizada);
    const addBtn = qs("#adm-av-add"); if (addBtn) addBtn.classList.toggle("hidden", !!finalizada);
  }

  function addAutoventaRow(data = {}) {
    const box = qs("#admin-autoventa-items"); if (!box) return;
    const row = document.createElement("div");
    row.className = "grid2 avc-row mt";
    row.innerHTML = `<div><label>Producto</label><input class="avc-producto" placeholder="Ej.: Gaseosa 500ml" value="${esc(data.producto || "")}"></div>
      <div><label>Cantidad que lleva</label><input class="avc-cant" type="number" step="0.01" min="0" placeholder="0" value="${esc(data.cantidad ?? "")}"></div>
      <div><label>Precio unitario (S/)</label><input class="avc-precio" type="number" step="0.01" min="0" placeholder="0.00" value="${esc(data.precioUnitario ?? "")}"></div>
      <div style="display:flex;align-items:flex-end"><button type="button" class="btn btn-light avc-remove">Quitar</button></div>`;
    row.querySelector(".avc-remove").addEventListener("click", () => row.remove());
    box.appendChild(row);
    row.querySelector(".avc-producto")?.focus({ preventScroll: true });
  }

  // ===================== PRE VENTAS: multiples preventas independientes =====================
  const PV_METODOS = ["EFECTIVO", "YAPE", "TRANSFERENCIA", "DEPOSITO", "OTRO"];
  const PV_SECCIONES = { resumen: "Resumen de la preventa", clientes: "Clientes de la preventa", creditos: "Créditos por marca", cronogramas: "Cronogramas de pago", cobranzas: "Cobranzas", despachos: "Despachos", estados: "Estados de cuenta", reportes: "Reportes", configuracion: "Configuración de la preventa" };
  let _pvClientesCache = null;
  function pvPuedeEntrar() { return !!state.isAdmin && !!(state.session?.usuario?.esAdminMaestro || state.session?.usuario?.puedeVerPreventas); }
  function pvPuedeEscribir() { const d = state.pv.detalle; return !!d && !!d.puedeAdministrar && !d.cerrada; }
  function pvMsg(txt, tipo = "msg", el = "#pv-msg") { const m = qs(el); if (m) { m.textContent = txt || ""; m.className = tipo; } }
  function pvD(iso) { return fmtFechaCorta(iso) || "—"; }
  function pvBadge(estado) { const e = String(estado || "").toUpperCase(); const cls = e === "ACTIVA" ? "st-PAGADO" : e === "PLANIFICADA" ? "st-PENDIENTE" : e === "CERRADA" ? "st-RECHAZADO" : "st-REPROGRAMADO"; return `<span class="badge ${cls}">${esc(e || "-")}</span>`; }
  function pvBadgeCuota(e) { const k = String(e || "").toUpperCase(); const cls = k === "PAGADO" ? "st-PAGADO" : (k === "SOBREPAGO" || k === "VENCIDO") ? "st-RECHAZADO" : k === "FALTA MONTO" ? "st-PARCIAL" : "st-PENDIENTE"; return `<span class="badge ${cls}">${esc(k || "-")}</span>`; }
  function pvFiltro(sec, ph) { return `<div class="pv-filtro-tabla"><input data-pv-filtro="${sec}" value="${esc(state.pv.busq?.[sec] || "")}" placeholder="${esc(ph)}" autocomplete="off" /></div>`; }
  // Relacion de clientes de una seccion: primero el cliente, luego su detalle (todo dinamico)
  function pvAgrupar(rows) {
    const m = new Map();
    for (const r of rows) { const k = String(r.idCliente || ""); if (!m.has(k)) m.set(k, { idCliente: k, nombre: r.clienteNombre || k, rows: [] }); m.get(k).rows.push(r); }
    return [...m.values()].sort((a, b) => String(a.nombre).localeCompare(String(b.nombre)));
  }
  function pvRelacion(sec, ph, headers, filas, aligns = []) {
    return `<div class="detail-head"><h3 style="margin:0">${esc(PV_SECCIONES[sec] || sec)}</h3></div>
      <p class="muted small" style="margin:0">Elige un cliente para ver su detalle.</p>
      ${pvFiltro(sec, ph)}
      ${pvTabla(headers, filas, aligns)}`;
  }
  function pvDetalleHead(sec, titulo) {
    const id = state.pv.filtroCli || "", nom = state.pv.filtroCliNom || id;
    const vend = pvVendedorDe(id);
    const secs = [["creditos", "Créditos"], ["cronogramas", "Cuotas"], ["cobranzas", "Cobros"], ["despachos", "Despachos"], ["estados", "Estado de cuenta"]];
    return `<div class="detail-head"><div><h3 style="margin:0">${esc(titulo)} · <strong>${esc(nom)}</strong></h3><div class="muted small">${esc(id)}${vend ? ` · Vendedor: <strong>${esc(vend)}</strong>` : ""}</div></div>
        <div class="item-actions" style="margin-top:0"><button class="btn btn-light btn-small" data-pv-volver-rel="${sec}" type="button">← Volver a la relación</button></div></div>
      <div class="pv-acciones-fila" style="margin:2px 0 8px">${secs.map(([s, l]) => `<button class="btn ${s === sec ? "btn-primary" : "btn-light"} btn-small" data-pv-ir="${s}" data-cli="${esc(id)}" data-cli-nom="${esc(nom)}" type="button">${l}</button>`).join("")}</div>`;
  }
  function pvChipFiltro(sec) {
    if (!state.pv.filtroCli) return "";
    return `<div class="pv-chip-filtro"><span>Cliente: <strong>${esc(state.pv.filtroCliNom || state.pv.filtroCli)}</strong></span><button class="btn btn-light btn-small" data-pv-quitar-filtro="${sec}" type="button">Ver todos</button></div>`;
  }
  function pvSemaforo(c) {
    const b = [];
    if (c.vencidas > 0) b.push('<span class="badge st-RECHAZADO">Vencidas</span>');
    if (c.programado > c.aprobado + 0.011) b.push('<span class="badge st-PARCIAL">Programa excede</span>');
    if (c.aprobado - c.despachado > 0.009) b.push('<span class="badge st-PENDIENTE">Por despachar</span>');
    if (c.saldo > 0.009 && !b.some(x => /Vencidas/.test(x))) b.push('<span class="badge st-PENDIENTE">Con saldo</span>');
    if (!b.length) b.push('<span class="badge st-PAGADO">Al día</span>');
    return b.join(" ");
  }
  function pvTabla(headers, filas, aligns = []) {
    return `<div class="admin-table-wrap"><table class="admin-table"><thead><tr>${headers.map((h, i) => `<th class="${aligns[i] === "r" ? "r" : ""}">${h}</th>`).join("")}</tr></thead><tbody>${filas.length ? filas.map(f => `<tr>${f.map((c, i) => `<td class="${aligns[i] === "r" ? "r" : ""}">${c}</td>`).join("")}</tr>`).join("") : `<tr><td colspan="${headers.length}" class="c">Sin registros.</td></tr>`}</tbody></table></div>`;
  }
  function pvCSV(nombre, filas) {
    const eCsv = (v) => { const s = String(v ?? ""); return /[";\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const texto = "\ufeff" + filas.map(f => f.map(eCsv).join(";")).join("\r\n");
    const blob = new Blob([texto], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = nombre; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }
  // Espacio de firmas al final de cada reporte impreso (un buen espacio para firmar a mano)
  function firmasImpresion(l1 = "Firma del cliente", l2 = "Firma del responsable") {
    return `<div style="display:flex;gap:48pt;margin-top:64pt;page-break-inside:avoid">
      <div style="flex:1;border-top:.9pt solid #444;padding-top:5pt;text-align:center;font-size:9pt">${esc(l1)}</div>
      <div style="flex:1;border-top:.9pt solid #444;padding-top:5pt;text-align:center;font-size:9pt">${esc(l2)}</div>
    </div>`;
  }

  function pvImprimir(titulo, cuerpo) {
    const w = window.open("", "_blank");
    if (!w) { toast("Permite ventanas emergentes para imprimir.", 4000); return; }
    const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${esc(titulo)}</title><style>
      @page { size: A4 portrait; margin: 12mm; }
      body { font-family: "Segoe UI", Arial, sans-serif; font-size: 10.5pt; color: #1d2327; }
      h1 { font-size: 15pt; margin: 0 0 2pt; } h2 { font-size: 12pt; margin: 14pt 0 6pt; border-bottom: 1.5pt solid #0a6ed1; padding-bottom: 3pt; }
      .hdr { display:flex; justify-content:space-between; align-items:baseline; border-bottom:2pt solid #0a6ed1; padding-bottom:6pt; margin-bottom:10pt; }
      .hdr .sub { font-size: 9pt; color:#5c6266; } .muted { color:#5c6266; }
      table { width:100%; border-collapse: collapse; margin: 6pt 0; }
      th, td { border: .6pt solid #9aa39a; padding: 3pt 5pt; text-align:left; vertical-align: top; }
      th { background:#eef2f6; font-size: 9pt; } td.r, th.r { text-align:right; } td.c { text-align:center; }
      .sign { display:flex; gap:40pt; margin-top:44pt; } .sign div { flex:1; border-top:.8pt solid #444; padding-top:4pt; text-align:center; font-size:9pt; }
      .foot { margin-top:16pt; font-size:8.5pt; color:#5c6266; border-top:.6pt solid #bbb; padding-top:4pt; display:flex; justify-content:space-between; }
    </style></head><body>${cuerpo}<div class="foot"><span>Distribuidora Mundo Escolar S.A.C. · PRE VENTAS</span><span>Generado: ${esc(fmtFechaLocal(new Date().toISOString(), true))}</span></div></body></html>`;
    w.document.open(); w.document.write(html); w.document.close(); w.focus();
  }

async function loadPreventas(opts = {}) {
    if (!pvPuedeEntrar()) return;
    _pvClientesCache = null;
    // Usar cliente recordado si está disponible (para no volver a seleccionar al navegar entre secciones)
    const clienteCtx = state.clienteSeleccionado || opts.idCliente || null;
    const box = qs("#pv-lista"); if (box && !opts.silent) box.innerHTML = '<span class="muted small">Cargando preventas...</span>';
    try {
      const res = await API.preventasListar({ pin: state.session.pin, idCliente: clienteCtx });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudieron cargar las preventas.");
      state.pv.lista = res.preventas || [];
      state.pv.total = Number(res.totalPreventas || (res.preventas || []).length);
      state.pv.maestro = !!res.maestro;
      qs("#btn-pv-nueva")?.classList.toggle("hidden", !res.maestro);
      renderPreventasLista();
      pvMsg("", "msg");
      // Si hay contexto de cliente, actualizar el estado recordado
      if (clienteCtx && state.clienteSeleccionado?.idCliente !== String(clienteCtx)) {
        state.clienteSeleccionado = { idCliente: String(clienteCtx), nombre: null };
      }
    } catch (e) { pvMsg(e.message || String(e), "msg err"); if (box) box.innerHTML = ""; }
  }

  // ===== Calendario modal reutilizable: TODO campo de fecha del sistema abre aquí =====
  const PV_MESES = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
  // Selectores de MES y AÑO en cualquier calendario (saltar rápido a la fecha que buscas)
  function pvLlenarSelectsCal(prefijo, mesStr) {
    const [y, m] = String(mesStr).split("-").map(Number);
    const sm = qs(`#${prefijo}-mes`), sa = qs(`#${prefijo}-anio`);
    if (sm) sm.innerHTML = PV_MESES.map((n, i) => `<option value="${i + 1}"${i + 1 === m ? " selected" : ""}>${n}</option>`).join("");
    if (sa) {
      const anioHoy = Number(todayISO().slice(0, 4));
      if (!sa.options.length) { let h = ""; for (let a = anioHoy - 10; a <= anioHoy + 10; a++) h += `<option value="${a}">${a}</option>`; sa.innerHTML = h; }
      if (![...sa.options].some(o => o.value === String(y))) sa.insertAdjacentHTML("afterbegin", `<option value="${y}">${y}</option>`);
      sa.value = String(y);
    }
  }
  function pvLeerSelectsCal(prefijo, actual) {
    const y = Number(qs(`#${prefijo}-anio`)?.value || String(actual).slice(0, 4));
    const m = Number(qs(`#${prefijo}-mes`)?.value || String(actual).slice(5, 7));
    return `${y}-${String(m).padStart(2, "0")}`;
  }
  let _fechaTarget = null, _fechaMes = todayISO().slice(0, 7);
  function abrirFechaModal(el, titulo) {
    if (!el || el.disabled) return;
    _fechaTarget = el;
    _fechaMes = /^\d{4}-\d{2}/.test(String(el.value || "")) ? String(el.value).slice(0, 7) : todayISO().slice(0, 7);
    state.fechaEventosMap = {}; state.fechaEvActual = [];
    const box = qs("#fecha-eventos"); if (box) box.innerHTML = "";
    const t = qs("#fecha-modal-title"); if (t) t.textContent = titulo || "Elegir fecha";
    renderFechaCal();
    showLayer("fecha-modal");
  }
  // Eventos del mes visible: rutas, feriados, inicio/fin de preventas y cuotas por vencer
  function eventosDelDia(iso) { return (state.fechaEventosMap[String(iso).slice(0, 7)] || []).filter(e => e.fecha === iso); }
  async function cargarEventosMesFecha(y, m) {
    if (!state.session) return;
    const key = `${y}-${String(m).padStart(2, "0")}`;
    if (state.fechaEventosMap[key]) { decorarFechaCal(); return; }
    const desde = `${key}-01`;
    const hasta = `${key}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
    try {
      const res = await API.eventosCalendario({ pin: state.session.pin, desde, hasta });
      state.fechaEventosMap[key] = (res && res.ok && Array.isArray(res.eventos)) ? res.eventos : [];
    } catch (e) { state.fechaEventosMap[key] = []; }
    if (_fechaMes === key) decorarFechaCal();
  }
  function decorarFechaCal() {
    // La vista previa de eventos solo en equipos con mouse: en tactil, mostrar contenido al
    // tocar desplazaba el calendario y el toque terminaba en otra semana (21 -> 28)
    const puedeHover = !!(window.matchMedia && window.matchMedia("(hover: hover) and (pointer: fine)").matches);
    qsa("#fecha-grid [data-fecha-day]").forEach(b => {
      const iso = b.getAttribute("data-fecha-day");
      const evs = eventosDelDia(iso);
      b.querySelector(".cal-dot")?.remove();
      b.onmouseenter = null; b.onfocus = null;
      if (!evs.length) { b.classList.remove("con-evento"); b.removeAttribute("title"); return; }
      b.classList.add("con-evento");
      b.insertAdjacentHTML("beforeend", '<span class="cal-dot"></span>');
      b.title = evs.map(e => e.titulo + (e.detalle ? " · " + e.detalle : "")).join("\n");
      if (puedeHover) { b.onmouseenter = () => mostrarEventosFecha(iso); b.onfocus = () => mostrarEventosFecha(iso); }
    });
  }
  function mostrarEventosFecha(iso) {
    const box = qs("#fecha-eventos"); if (!box) return;
    const evs = eventosDelDia(iso);
    state.fechaEvActual = evs;
    if (!evs.length) { box.innerHTML = ""; return; }
    box.innerHTML = `<div class="pv-ev-title">${esc(fmtFechaCorta(iso))} · ${evs.length} evento(s)</div>` + evs.map((e, i) => `<div class="pv-ev-item"><div class="pv-ev-txt"><strong>${esc(e.titulo)}</strong>${e.detalle ? `<div class="muted small">${esc(e.detalle)}</div>` : ""}</div>${e.accion ? `<button class="btn btn-light btn-small" type="button" data-fecha-ir="${i}">Ir</button>` : ""}</div>`).join("");
  }
  async function irAEventoFecha(e) {
    hideLayer("fecha-modal");
    try {
      if (e.accion === "ruta" && e.idRuta) {
        if (state.isAdmin) {
          document.querySelector('.admin-nav-btn[data-admin-sec="rutas"]')?.click();
          await loadAdminRouteDetail(e.idRuta);
        } else {
          const rd = qs("#route-date");
          if (rd) { rd.value = e.fecha; rd.dispatchEvent(new Event("change", { bubbles: true })); }
        }
      } else if (e.accion === "preventa" && e.idPreventa) {
        document.querySelector('.admin-nav-btn[data-admin-sec="nuevo"]')?.click();
        await abrirPreventa(e.idPreventa);
      } else if (e.accion === "cuota" && e.idPreventa) {
        document.querySelector('.admin-nav-btn[data-admin-sec="nuevo"]')?.click();
        await abrirPreventa(e.idPreventa);
        pvSeccion("cronogramas");
      } else if (e.accion === "feriado" || e.accion === "asistencia") {
        if (!state.session?.usuario?.esAdminMaestro && !state.session?.usuario?.puedeVerAsistencias) return;
        document.querySelector('.admin-nav-btn[data-admin-sec="asistencias"]')?.click();
        const af = qs("#asist-fecha");
        if (af) { af.value = e.fecha; af.dispatchEvent(new Event("change", { bubbles: true })); }
      }
    } catch (err) { toast(err.message || String(err), 4500); }
  }
  function moverMesFecha(delta) {
    const [y, m] = _fechaMes.split("-").map(Number);
    const d = new Date(Date.UTC(y, m - 1 + delta, 1));
    _fechaMes = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    renderFechaCal();
  }
  function renderFechaCal() {
    const grid = qs("#fecha-grid"); if (!grid) return;
    pvLlenarSelectsCal("fecha", _fechaMes);
    const [y, m] = _fechaMes.split("-").map(Number);
    // (la etiqueta con nombre de mes no existe como elemento: el mes se elige con los selects)
    const firstDow = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7;
    const diasMes = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const val = _fechaTarget?.value || "", hoy = todayISO();
    let html = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"].map(d => `<div class="cal-dow">${d}</div>`).join("");
    for (let i = 0; i < firstDow; i++) html += `<div class="cal-day outside"></div>`;
    for (let d = 1; d <= diasMes; d++) {
      const iso = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
      const cls = ["cal-day"];
      if (dow === 0 || dow === 6) cls.push("weekend");
      if (iso === hoy) cls.push("is-today");
      if (iso === val) cls.push("pv-edge");
      html += `<button type="button" class="${cls.join(" ")}" data-fecha-day="${iso}" aria-label="${iso}">${d}</button>`;
    }
    grid.innerHTML = html;
    qsa("[data-fecha-day]", grid).forEach(b => b.addEventListener("click", () => {
      const iso = b.getAttribute("data-fecha-day");
      if (_fechaTarget) {
        _fechaTarget.value = iso;
        _fechaTarget.dispatchEvent(new Event("input", { bubbles: true }));
        _fechaTarget.dispatchEvent(new Event("change", { bubbles: true }));
      }
      // La fecha ya quedó elegida: el calendario se cierra solo (los eventos del día se ven al pasar el mouse antes)
      hideLayer("fecha-modal");
    }));
    const sel = qs("#fecha-sel"); if (sel) sel.textContent = val ? `Elegida: ${fmtFechaCorta(val)}` : "Ninguna fecha elegida";
    const sub = qs("#fecha-modal-sub"); if (sub) sub.textContent = val ? `Valor actual: ${fmtFechaCorta(val)}` : "Sin fecha elegida";
    cargarEventosMesFecha(y, m);
  }
  function fechaElegirHoy() {
    if (_fechaTarget) { _fechaTarget.value = todayISO(); _fechaTarget.dispatchEvent(new Event("input", { bubbles: true })); _fechaTarget.dispatchEvent(new Event("change", { bubbles: true })); }
    hideLayer("fecha-modal");
  }
  function fechaLimpiar() {
    if (_fechaTarget) { _fechaTarget.value = ""; _fechaTarget.dispatchEvent(new Event("input", { bubbles: true })); _fechaTarget.dispatchEvent(new Event("change", { bubbles: true })); }
    hideLayer("fecha-modal");
  }

  // Calendario propio del filtro: mes navegable y rango con día inicial y final resaltados
  function pvMoverMesCal(delta) {
    const [y, m] = String(state.pv.calMes || todayISO().slice(0, 7)).split("-").map(Number);
    const d = new Date(Date.UTC(y, m - 1 + delta, 1));
    state.pv.calMes = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    renderPvCalendario();
  }
  function renderPvCalendario() {
    const grid = qs("#pv-cal-grid"); if (!grid) return;
    pvLlenarSelectsCal("pv-cal", state.pv.calMes || todayISO().slice(0, 7));
    const [y, m] = String(state.pv.calMes || todayISO().slice(0, 7)).split("-").map(Number);
    // (sin etiqueta de mes: mandan los selects de mes/anio)
    const firstDow = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7; // lunes primero, igual que el calendario de rutas
    const diasMes = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const f = state.pv.filtro || {};
    const hoy = todayISO();
    let html = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"].map(d => `<div class="cal-dow">${d}</div>`).join("");
    for (let i = 0; i < firstDow; i++) html += `<div class="cal-day outside"></div>`;
    for (let d = 1; d <= diasMes; d++) {
      const iso = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
      const cls = ["cal-day"];
      if (dow === 0 || dow === 6) cls.push("weekend");
      if (iso === hoy) cls.push("is-today");
      if (f.desde && f.hasta && iso >= f.desde && iso <= f.hasta) cls.push("pv-in-range");
      if (iso === f.desde || iso === f.hasta) cls.push("pv-edge");
      html += `<button type="button" class="${cls.join(" ")}" data-pv-cal-day="${iso}" aria-label="${iso}">${d}</button>`;
    }
    grid.innerHTML = html;
    qsa("[data-pv-cal-day]", grid).forEach(b => b.addEventListener("click", () => {
      const iso = b.getAttribute("data-pv-cal-day");
      const cur = state.pv.filtro || { desde: "", hasta: "" };
      if (!cur.desde || (cur.desde && cur.hasta)) state.pv.filtro = { desde: iso, hasta: "" };
      else if (iso < cur.desde) state.pv.filtro = { desde: iso, hasta: cur.desde };
      else state.pv.filtro = { desde: cur.desde, hasta: iso };
      renderPvCalendario(); renderPreventasLista();
      // Rango completo: se cierra solo; con solo el día inicial sigue abierto para elegir el final
      if (state.pv.filtro?.desde && state.pv.filtro?.hasta) hideLayer("pv-filtro-modal");
    }));
    const res = qs("#pv-cal-resumen");
    if (res) res.textContent = (!f.desde && !f.hasta) ? "Todas las fechas" : `Del ${fmtFechaCorta(f.desde)}${f.hasta ? " al " + fmtFechaCorta(f.hasta) : " en adelante"}`;
  }

  // Filtro por fechas: muestra las preventas cuyo periodo se cruza con el rango elegido
  function pvFiltradas() {
    const lista = state.pv.lista || [];
    const f = state.pv.filtro || {};
    if (!f.desde && !f.hasta) return lista;
    return lista.filter(p => {
      const ini = p.fechaInicio || '', fin = p.fechaFin || ini;
      if (f.desde && fin && fin < f.desde) return false;
      if (f.hasta && ini && ini > f.hasta) return false;
      return true;
    });
  }
  function renderPreventasLista() {
    const box = qs("#pv-lista"); if (!box) return;
    const todas = state.pv.lista || [];
    const lista = pvFiltradas();
    const info = qs("#pv-filtro-info");
    if (info) info.textContent = (state.pv.filtro?.desde || state.pv.filtro?.hasta) ? `${lista.length} de ${todas.length} preventa(s) en el rango` : "";
    if (!lista.length) {
      const total = Number(state.pv.total || 0);
      const txt = todas.length ? "Ninguna preventa se cruza con el rango de fechas elegido."
        : total > 0 ? "Hay preventas creadas, pero no tienes acceso a ninguna. El admin maestro puede autorizarte en cada preventa (dentro de la preventa → Configuración → Permisos)."
        : `Aún no hay preventas creadas.${state.pv.maestro ? " Usa <strong>+ Nueva preventa</strong> para comenzar." : " El admin maestro debe crear una y habilitarte el módulo (Usuarios → PRE VENTAS)."}`;
      box.innerHTML = `<div class="empty card" style="margin:0">${txt}</div>`; return;
    }
    box.innerHTML = lista.map(p => {
      const cerrada = ["CERRADA", "FINALIZADA"].includes(String(p.estado).toUpperCase());
      return `<div class="item pv-card">
        <div class="item-head">
          <div><div class="item-name">${esc(p.nombre)} ${pvBadge(p.estado)}</div>
          <div class="item-addr"><strong>${esc(p.codigo)}</strong> · ${pvD(p.fechaInicio)} al ${pvD(p.fechaFin)}${p.descripcion ? ` · ${esc(p.descripcion)}` : ""}</div></div>
          <div class="item-actions">
            <button class="btn btn-primary btn-small" data-pv-abrir="${esc(p.idPreventa)}" type="button">Ingresar</button>
            ${state.pv.maestro && !cerrada ? `<button class="btn btn-light btn-small" data-pv-editar="${esc(p.idPreventa)}" type="button">Editar</button>` : ""}
            <button class="btn btn-light btn-small" data-pv-rep="${esc(p.idPreventa)}" type="button">Reportes</button>
            ${state.pv.maestro ? (cerrada ? `<button class="btn btn-danger btn-small" data-pv-reabrir="${esc(p.idPreventa)}" type="button">Reabrir</button>` : `<button class="btn btn-danger btn-small" data-pv-cerrar="${esc(p.idPreventa)}" type="button">Cerrar</button>`) : ""}
            ${state.pv.maestro ? `<button class="btn btn-danger btn-small" data-pv-eliminar="${esc(p.idPreventa)}" type="button">Eliminar</button>` : ""}
          </div>
        </div>
        <div class="pv-metrics">
          <div><span class="label">Clientes</span><strong>${p.clientes}</strong></div>
          <div><span class="label">Solicitado</span><strong>${money(p.solicitado)}</strong></div>
          <div><span class="label">Aprobado</span><strong>${money(p.aprobado)}</strong></div>
          <div><span class="label">Cobrado</span><strong>${money(p.cobrado)}</strong></div>
          <div><span class="label">Saldo</span><strong class="${p.saldo > 0 ? "text-danger" : "text-success"}">${money(p.saldo)}</strong></div>
          <div><span class="label">Despachado</span><strong>${money(p.despachado)}</strong></div>
        </div>
      </div>`;
    }).join("");
    qsa("[data-pv-abrir]", box).forEach(b => b.addEventListener("click", () => abrirPreventa(b.getAttribute("data-pv-abrir"))));
    qsa("[data-pv-editar]", box).forEach(b => b.addEventListener("click", () => pvFormPreventa(lista.find(x => String(x.idPreventa) === String(b.getAttribute("data-pv-editar"))))));
    qsa("[data-pv-rep]", box).forEach(b => b.addEventListener("click", async () => { await abrirPreventa(b.getAttribute("data-pv-rep")); pvSeccion("reportes"); }));
    qsa("[data-pv-cerrar]", box).forEach(b => b.addEventListener("click", () => pvCerrarPreventa(b.getAttribute("data-pv-cerrar"), "CERRADA")));
    qsa("[data-pv-reabrir]", box).forEach(b => b.addEventListener("click", () => pvReabrirPreventa(b.getAttribute("data-pv-reabrir"))));
    qsa("[data-pv-eliminar]", box).forEach(b => b.addEventListener("click", () => pvEliminarPreventa(b.getAttribute("data-pv-eliminar"))));
  }

  async function pvEliminarPreventa(id) {
    const p = (state.pv.lista || []).find(x => String(x.idPreventa) === String(id));
    const pin = await openPinConfirm({ title: "Eliminar preventa", text: `Se eliminará la preventa ${p?.codigo || id} (${p?.nombre || ""}) SOLO si no tiene pagos ni despachos. Esta acción no se puede deshacer.`, okLabel: "Eliminar preventa" });
    if (!pin) return;
    try {
      showLoading(true);
      const res = await API.preventaEliminar({ pin: state.session.pin, idPreventa: id, confirmPin: pin });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo eliminar la preventa.");
      toast("Preventa eliminada");
      if (String(state.pv.id) === String(id)) { state.pv.id = null; state.pv.detalle = null; pvCerrarWsModal(); }
      await loadPreventas({ silent: true });
    } catch (e) { toast(e.message || String(e), 5000); }
    finally { showLoading(false); }
  }

  async function abrirPreventa(id) {
    try {
      showLoading(true);
      const res = await API.preventaDetalle({ pin: state.session.pin, idPreventa: id });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo abrir la preventa.");
      state.pv.detalle = res; state.pv.id = id; state.pv.rep = null; state.pv.filtroCli = ""; state.pv.filtroCliNom = "";
      qs("#pv-ws-title").textContent = `${res.preventa.nombre} · ${res.preventa.codigo}`;
      const sub = qs("#pv-ws-sub");
      if (sub) sub.innerHTML = `${pvBadge(res.preventa.estado)} <strong>${esc(pvD(res.preventa.fechaInicio))}</strong> al <strong>${esc(pvD(res.preventa.fechaFin))}</strong>${res.cerrada ? ` · <strong class="text-danger">Solo lectura (preventa ${esc(res.preventa.estado)})</strong>` : (!res.puedeAdministrar ? ` · <strong>Solo lectura</strong>: el admin maestro debe activarte “Administrar” en esta preventa (Configuración → Permisos)` : "")}`;
      pvRenderWsActions();
      showLayer("pv-ws-modal");
      // Al ingresar se muestra de frente el Resumen; el detalle por cliente queda en Clientes
      pvSeccion("resumen");
    } catch (e) { pvMsg(e.message || String(e), "msg err"); }
    finally { showLoading(false); }
  }

  function pvRenderWsActions() {
    const d = state.pv.detalle; const box = qs("#pv-ws-actions"); if (!d || !box) return;
    const cerrada = ["CERRADA", "FINALIZADA"].includes(String(d.preventa.estado).toUpperCase());
    box.innerHTML = `${state.pv.maestro && !cerrada ? `<button class="btn btn-light btn-small" data-pv-editar="${esc(d.preventa.idPreventa)}" type="button">Editar preventa</button>` : ""}${state.pv.maestro ? (cerrada ? `<button class="btn btn-danger btn-small" data-pv-reabrir="${esc(d.preventa.idPreventa)}" type="button">Reabrir preventa</button>` : `<button class="btn btn-danger btn-small" data-pv-cerrar="${esc(d.preventa.idPreventa)}" type="button">Cerrar preventa</button>`) : ""}`;
    qsa("[data-pv-editar]", box).forEach(b => b.addEventListener("click", () => pvFormPreventa(d.preventa)));
    qsa("[data-pv-cerrar]", box).forEach(b => b.addEventListener("click", () => pvCerrarPreventa(d.preventa.idPreventa, "CERRADA")));
    qsa("[data-pv-reabrir]", box).forEach(b => b.addEventListener("click", () => pvReabrirPreventa(d.preventa.idPreventa)));
  }

  async function pvCerrarPreventa(id, estado) {
    const pin = await openPinConfirm({ title: "Cerrar preventa", text: `La preventa quedará ${estado} y solo se podrá consultar. No se elimina nada.\n\nSi aún queda dinero por cobrar o mercadería por despachar, el sistema te lo dirá antes de cerrar.`, okLabel: "Cerrar preventa" });
    if (!pin) return;
    try {
      showLoading(true);
      let res = await API.preventaCerrar({ pin: state.session.pin, idPreventa: id, confirmPin: pin, estado });
      if (!res || !res.ok) {
        const msg = res?.error || "No se pudo cerrar la preventa.";
        if (/pendientes/i.test(msg) && confirm(msg + "\n\n¿Cerrar de todas formas?")) {
          res = await API.preventaCerrar({ pin: state.session.pin, idPreventa: id, confirmPin: pin, estado, forzar: true });
          if (!res || !res.ok) throw new Error(res?.error || "No se pudo cerrar la preventa.");
        } else throw new Error(msg);
      }
      toast("Preventa cerrada");
      await loadPreventas({ silent: true });
      if (String(state.pv.id) === String(id)) await abrirPreventa(id);
    } catch (e) { toast(e.message || String(e), 4500); }
    finally { showLoading(false); }
  }
  async function pvReabrirPreventa(id) {
    const pin = await openPinConfirm({ title: "Reabrir preventa", text: "La preventa volverá a ACTIVA para seguir registrando. Todo queda auditado.", okLabel: "Reabrir preventa" });
    if (!pin) return;
    try {
      showLoading(true);
      const res = await API.preventaReabrir({ pin: state.session.pin, idPreventa: id, confirmPin: pin });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo reabrir la preventa.");
      toast("Preventa reabierta");
      await loadPreventas({ silent: true });
      await abrirPreventa(id);
    } catch (e) { toast(e.message || String(e), 4500); }
    finally { showLoading(false); }
  }

  // Cada opcion del espacio de trabajo se abre en SU modal: la pantalla principal solo muestra las opciones
  function pvSeccion(sec) {
    state.pv.seccion = sec;
    qsa("#pv-nav [data-pv-sec]").forEach(b => b.classList.toggle("active", b.getAttribute("data-pv-sec") === sec));
    qsa(".pv-sec").forEach(el => el.classList.toggle("hidden", el.id !== `pv-sec-${sec}`));
    pvMsg("", "msg", "#pv-msg2");
    // Resumen y Clientes viven DENTRO del modal de la preventa: nada de modales repetidos
    if (sec === "resumen" || sec === "clientes") {
      hideLayer("pv-sec-modal");
      pvCargarSeccion(sec).catch(e => pvMsg(e.message || String(e), "msg err", "#pv-msg2"));
      return;
    }
    const m = qs("#pv-sec-modal");
    if (m) {
      const t = qs("#pv-sec-modal-title"); if (t) t.textContent = PV_SECCIONES[sec] || "PRE VENTAS";
      const s = qs("#pv-sec-modal-sub");
      if (s && state.pv.detalle?.preventa) s.textContent = `${state.pv.detalle.preventa.nombre} · ${state.pv.detalle.preventa.codigo} · ${pvD(state.pv.detalle.preventa.fechaInicio)} al ${pvD(state.pv.detalle.preventa.fechaFin)}`;
      showLayer("pv-sec-modal");
    }
    pvCargarSeccion(sec).catch(e => pvMsg(e.message || String(e), "msg err", "#pv-msg2"));
  }
  function pvCerrarSeccionModal() {
    hideLayer("pv-sec-modal");
    if (!state.pv.id) return;
    // Nunca queda el modal vacío: si estábamos dentro de un cliente se vuelve a la relación; si no, al resumen
    if (state.pv.filtroCli) { state.pv.filtroCli = ""; state.pv.filtroCliNom = ""; pvSeccion("clientes"); return; }
    pvSeccion("resumen");
  }
  function pvCerrarWsModal() { hideLayer("pv-sec-modal"); hideLayer("pv-ws-modal"); }
  function pvIrASeccion(sec, idCliente, nombre) {
    state.pv.filtroCli = idCliente || "";
    state.pv.filtroCliNom = nombre || "";
    if (idCliente && sec !== "clientes") { pvAbrirSubSeccion(sec); return; }
    pvSeccion(sec);
  }
  // Dentro de Clientes: elegido el cliente, aqui se elige QUE ver de el (cuenta, creditos, cuotas, cobros, despachos)
  function pvAbrirSubSeccion(sec) {
    // Se recuerda la sub-seccion abierta: al guardar se refresca ESTA y no una anterior
    state.pv.seccion = sec;
    qsa(".pv-sec").forEach(el => el.classList.toggle("hidden", el.id !== `pv-sec-${sec}`));
    qsa("#pv-nav [data-pv-sec]").forEach(b => b.classList.toggle("active", b.getAttribute("data-pv-sec") === "clientes"));
    const m = qs("#pv-sec-modal"); if (!m) return;
    const t = qs("#pv-sec-modal-title"); if (t) t.textContent = `Clientes · ${PV_SECCIONES[sec] || sec}`;
    const s = qs("#pv-sec-modal-sub"); if (s) s.textContent = state.pv.filtroCliNom || state.pv.filtroCli || "";
    pvMsg("", "msg", "#pv-msg2");
    showLayer("pv-sec-modal");
    pvCargarSeccion(sec).catch(e => pvMsg(e.message || String(e), "msg err", "#pv-msg2"));
  }
  // Accesos que no son opcion principal (reportes/configuracion) se abren desde Resumen en su modal
  function pvAbrirExtra(sec) {
    state.pv.seccion = sec;
    qsa(".pv-sec").forEach(el => el.classList.toggle("hidden", el.id !== `pv-sec-${sec}`));
    const m = qs("#pv-sec-modal"); if (!m) return;
    const t = qs("#pv-sec-modal-title"); if (t) t.textContent = PV_SECCIONES[sec] || sec;
    const s = qs("#pv-sec-modal-sub"); if (s && state.pv.detalle?.preventa) s.textContent = `${state.pv.detalle.preventa.nombre} · ${state.pv.detalle.preventa.codigo}`;
    pvMsg("", "msg", "#pv-msg2");
    showLayer("pv-sec-modal");
    pvCargarSeccion(sec).catch(e => pvMsg(e.message || String(e), "msg err", "#pv-msg2"));
  }
  async function pvRefrescar() {
    state.pv.rep = null;
    if (!state.pv.id) { await loadPreventas({ silent: true }); return; }
    await pvCargarSeccion(state.pv.seccion);
    loadPreventas({ silent: true }).catch(() => {});
  }

  async function pvCargarSeccion(sec) {
    if (!state.pv.id) return;
    const pin = state.session.pin, idPreventa = state.pv.id;
    if (sec === "resumen") {
      const res = await API.preventaDetalle({ pin, idPreventa });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo cargar el resumen.");
      state.pv.detalle = res;
      qs("#pv-ws-title").textContent = `${res.preventa.nombre} · ${res.preventa.codigo}`;
      const sub = qs("#pv-ws-sub");
      if (sub) sub.innerHTML = `${pvBadge(res.preventa.estado)} <strong>${esc(pvD(res.preventa.fechaInicio))}</strong> al <strong>${esc(pvD(res.preventa.fechaFin))}</strong>${res.cerrada ? ` · <strong class="text-danger">Solo lectura (preventa ${esc(res.preventa.estado)})</strong>` : (!res.puedeAdministrar ? ` · <strong>Solo lectura</strong>: el admin maestro debe activarte “Administrar” en esta preventa (Configuración → Permisos)` : "")}`;
      pvRenderWsActions();
      pvRenderResumen(res);
    } else if (sec === "clientes") {
      const res = await API.preventaClientes({ pin, idPreventa });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudieron cargar los clientes.");
      pvRenderClientes(res.clientes || []);
    } else if (sec === "creditos") {
      const [res, cli] = await Promise.all([API.preventaCreditos({ pin, idPreventa }), API.preventaClientes({ pin, idPreventa })]);
      if (!res || !res.ok) throw new Error(res?.error || "No se pudieron cargar los créditos.");
      state.pv.clientes = cli?.clientes || [];
      pvRenderCreditos(res.creditos || []);
    } else if (sec === "cronogramas") {
      const res = await API.preventaCronograma({ pin, idPreventa });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo cargar el cronograma.");
      pvRenderCronogramas(res.cuotas || []);
    } else if (sec === "cobranzas") {
      const res = await API.preventaPagos({ pin, idPreventa });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudieron cargar las cobranzas.");
      pvRenderCobranzas(res.pagos || []);
    } else if (sec === "despachos") {
      const res = await API.preventaDespachos({ pin, idPreventa });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudieron cargar los despachos.");
      pvRenderDespachos(res.despachos || []);
    } else if (sec === "estados") {
      const cli = await API.preventaClientes({ pin, idPreventa });
      pvRenderEstados(cli?.clientes || []);
    } else if (sec === "reportes") {
      await pvRenderReportes();
    } else if (sec === "configuracion") {
      await pvRenderConfiguracion();
    }
  }

  // ----- Modal de formularios de PRE VENTAS -----
  function pvAbrirForm(tipo, titulo, sub, html, saveFn) {
    state.pv.modal = { tipo, saveFn };
    const t = qs("#pv-modal-title"); if (t) t.textContent = titulo;
    const s = qs("#pv-modal-sub"); if (s) s.textContent = sub || "";
    const b = qs("#pv-modal-body"); if (b) b.innerHTML = `<div class="form-section"><div class="form-grid">${html}</div></div>`;
    const m = qs("#pv-modal-msg"); if (m) { m.textContent = ""; m.className = "msg"; }
    _modalesSucios.delete("pv-modal");
    showLayer("pv-modal");
    setTimeout(() => { try { qs("#pv-modal-body input, #pv-modal-body select")?.focus({ preventScroll: true }); } catch (e) {} }, 80);
  }
  async function pvCerrarForm(opts = {}) {
    const forzar = opts === true || opts?.force === true;
    if (!forzar && _modalesSucios.has("pv-modal")) {
      const descartar = await confirmarDescarte("¿Cerrar y perder lo que llenaste?", "Hay datos sin guardar en este formulario de PRE VENTAS. Si cierras ahora se perderán. Puedes seguir editando o descartar los cambios.");
      if (!descartar) return false;
    }
    _modalesSucios.delete("pv-modal");
    hideLayer("pv-modal"); state.pv.modal = null;
    return true;
  }
  async function pvGuardarModal() {
    const fn = state.pv.modal?.saveFn; if (!fn) return;
    const msg = qs("#pv-modal-msg");
    try {
      showLoading(true);
      if (msg) { msg.textContent = ""; msg.className = "msg"; }
      await fn();
      await pvCerrarForm({ force: true });
      await pvRefrescar();
    } catch (e) {
      if (msg) { msg.textContent = e.message || String(e); msg.className = "msg err"; }
    } finally { showLoading(false); }
  }

  function pvFormPreventa(p) {
    const esEd = !!p;
    const html = `<div class="span2"><label>Nombre de la preventa *</label><input id="pv-f-nombre" value="${esc(p?.nombre || "")}" placeholder="Ej: PREVENTA CAMPAÑA ESCOLAR 2027"></div>
      <div class="span2"><label>Descripción</label><input id="pv-f-desc" value="${esc(p?.descripcion || "")}" placeholder="Opcional"></div>
      <div><label>Fecha de inicio</label><input id="pv-f-fi" type="date" value="${esc(p?.fechaInicio || todayISO())}"></div>
      <div><label>Fecha de finalización</label><input id="pv-f-ff" type="date" value="${esc(p?.fechaFin || todayISO())}"></div>
      <div><label>Estado</label><select id="pv-f-estado">${["PLANIFICADA", "ACTIVA"].map(e => `<option value="${e}"${String(p?.estado || "PLANIFICADA").toUpperCase() === e ? " selected" : ""}>${e}</option>`).join("")}</select><p class="muted small" style="margin:4px 0 0">Para cerrarla usa <strong>Cerrar preventa</strong> (con PIN).</p></div>
      <div class="span-full"><label>Observaciones</label><input id="pv-f-obs" value="${esc(p?.observaciones || "")}" placeholder="Opcional"></div>`;
    pvAbrirForm("preventa", esEd ? "Editar preventa" : "Nueva preventa", "Las fechas son del evento comercial; no son vencimientos de cuotas.", html, async () => {
      const res = await API.preventaGuardar({ pin: state.session.pin, idPreventa: p?.idPreventa || "", nombre: qs("#pv-f-nombre")?.value || "", descripcion: qs("#pv-f-desc")?.value || "", fechaInicio: qs("#pv-f-fi")?.value || "", fechaFin: qs("#pv-f-ff")?.value || "", estado: qs("#pv-f-estado")?.value || "PLANIFICADA", observaciones: qs("#pv-f-obs")?.value || "" });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo guardar la preventa.");
      toast("Preventa guardada: " + res.codigo);
      await loadPreventas({ silent: true });
      if (state.pv.id && String(state.pv.id) === String(res.idPreventa)) await abrirPreventa(res.idPreventa);
    });
  }

  // ----- RESUMEN (dashboard de la preventa) -----
  function pvBarras(titulo, items, kLbl, kVal) {
    const max = Math.max(1, ...items.map(x => Number(x[kVal]) || 0));
    return `<div class="pv-chart"><div class="form-section-title" style="margin-bottom:8px">${esc(titulo)}</div>${items.length ? items.map(x => `<div class="pv-bar-row"><span class="pv-bar-lbl">${esc(x[kLbl] || "-")}</span><span class="pv-bar-track"><span class="pv-bar-fill" style="width:${Math.max(2, Math.round((Number(x[kVal]) || 0) / max * 100))}%"></span></span><strong class="pv-bar-val">${money(x[kVal])}</strong></div>`).join("") : '<div class="muted small">Sin datos todavía.</div>'}</div>`;
  }
  function pvRenderResumen(d) {
    const box = qs("#pv-sec-resumen"); if (!box) return;
    const t = d.totales || {};
    const est = Object.entries(d.estadosCuotas || {}).map(([k, v]) => `${esc(k)}: <strong>${v}</strong>`).join(" · ") || "Sin cuotas registradas.";
    box.innerHTML = `
      <div class="pv-metrics">
        <div><span class="label">Clientes</span><strong>${t.clientes || 0}</strong></div>
        <div><span class="label">Crédito solicitado</span><strong>${money(t.solicitado)}</strong></div>
        <div><span class="label">Crédito aprobado</span><strong>${money(t.aprobado)}</strong></div>
        <div><span class="label">Total cobrado</span><strong class="text-success">${money(t.cobrado)}</strong></div>
        <div><span class="label">Saldo pendiente</span><strong class="${t.saldo > 0 ? "text-danger" : "text-success"}">${money(t.saldo)}</strong>${t.saldoAFavor > 0 ? `<div class="muted small">A favor: ${money(t.saldoAFavor)}</div>` : ""}</div>
        <div><span class="label">Cuotas pendientes</span><strong>${d.cuotasPendientes || 0}</strong></div>
        <div><span class="label">Cuotas vencidas</span><strong class="${d.cuotasVencidas ? "text-danger" : ""}">${d.cuotasVencidas || 0}</strong></div>
        <div><span class="label">Total despachado</span><strong>${money(t.despachado)}</strong></div>
        <div><span class="label">Saldo por despachar</span><strong>${money(Math.max(0, (t.aprobado || 0) - (t.despachado || 0)))}</strong></div>
      </div>
      <div class="muted small mt">Estados de cuotas: ${est}</div>
      <div class="detail-cols mt">
        ${pvBarras("Crédito aprobado por marca", d.porMarca || [], "marca", "aprobado")}
        ${pvBarras("Cobranzas por método de pago", d.porMetodo || [], "metodo", "total")}
      </div>
      <div class="card mt" style="margin-bottom:0"><h3>Control por cliente</h3>
        ${pvTabla(["Cliente", "Línea", "Aprobado", "Programado", "Cobrado", "Despachado", "Saldo", "Vencidas", "Semáforo"],
        (d.controlPorCliente || []).map(c => [`<strong>${esc(c.nombre)}</strong>${c.activo === false ? ' <span class="badge st-RECHAZADO">INACTIVO</span>' : ""}<div class="muted small">${esc(c.idCliente)}${c.dni ? " · DNI/RUC " + esc(c.dni) : ""}</div>`, money(c.lineaCredito), money(c.aprobado), money(c.programado), money(c.pagado), money(c.despachado), money(c.saldo), c.vencidas ? `<span class="text-danger"><strong>${c.vencidas}</strong></span>` : "0", pvSemaforo(c)]),
        ["", "r", "r", "r", "r", "r", "r", "r", ""])}
        <div class="muted small mt">Semáforo: <span class="badge st-RECHAZADO">Vencidas</span> cuotas pasadas sin pagar · <span class="badge st-PARCIAL">Programa excede</span> cronograma mayor al crédito aprobado · <span class="badge st-PENDIENTE">Por despachar</span> crédito aprobado sin despachar · <span class="badge st-PAGADO">Al día</span></div>
      </div>
      <div class="item-actions mt">
        <button class="btn btn-light" data-pv-extra="reportes" type="button">Reportes de la preventa</button>
        <button class="btn btn-light" data-pv-extra="configuracion" type="button">Configuración de la preventa</button>
      </div>`;
  }

  // ----- CLIENTES -----
  function pvRenderClientes(clis) {
    state.pv.raw.clientes = clis;
    const q = String(state.pv.busq?.clientes || "").toLowerCase();
    const lista = clis.filter(c => !q || `${c.nombre} ${c.idCliente} ${c.dni} ${c.vendedor} ${c.telefono} ${c.direccion}`.toLowerCase().includes(q));
    const box = qs("#pv-sec-clientes"); if (!box) return;
    box.innerHTML = `
      <div class="detail-head"><h3 style="margin:0">Clientes de la preventa</h3><div class="item-actions" style="margin-top:0">${pvPuedeEscribir() ? `<button class="btn btn-primary" id="pv-add-cliente" type="button">+ Agregar cliente</button>` : ""}</div></div>
      ${pvFiltro("clientes", "Buscar por nombre, DNI/RUC, ID, vendedor…")}
      ${pvTabla(["Cliente", "DNI/RUC", "Contacto", "Vendedor", "Línea", "Solicitado", "Aprobado", "Abonado", "Saldo", "Acciones"],
      lista.map(c => [`<strong>${esc(c.nombre)}</strong><div class="muted small">${esc(c.idCliente)}${c.activo ? "" : " · INACTIVO"}</div>`, esc(c.dni || "—"), `${esc(c.telefono || "—")}<div class="muted small">${esc(c.direccion || "")}</div>`, esc(c.vendedor || "—"), money(c.lineaCredito), money(c.solicitado), money(c.aprobado), money(c.pagado), money(c.saldo),
        `<div class="pv-acciones-fila">
          <button class="btn btn-primary btn-small" data-pv-ir="estados" data-cli="${esc(c.idCliente)}" data-cli-nom="${esc(c.nombre)}" type="button">Abrir</button>
          ${pvPuedeEscribir() ? `<button class="btn btn-light btn-small" data-pv-edit-cli="${esc(c.idPvc)}" type="button">Editar</button><button class="btn btn-danger btn-small" data-pv-quitar-cli="${esc(c.idPvc)}" type="button">Quitar</button>` : ""}
        </div>`]),
      ["", "", "", "", "r", "r", "r", "r", "r", ""])}
      <div class="muted small mt">${lista.length} de ${clis.length} cliente(s) de la preventa.</div>`;
    qs("#pv-add-cliente")?.addEventListener("click", () => pvFormClienteAgregar());
    qsa("[data-pv-edit-cli]", box).forEach(b => b.addEventListener("click", () => pvFormClienteEditar(clis.find(x => String(x.idPvc) === String(b.getAttribute("data-pv-edit-cli"))))));
    qsa("[data-pv-quitar-cli]", box).forEach(b => b.addEventListener("click", () => pvQuitarCliente(b.getAttribute("data-pv-quitar-cli"))));
  }
  async function pvQuitarCliente(idPvc) {
    if (!confirm("¿Quitar este cliente de la preventa? Solo se quita si no tiene créditos, cuotas, pagos ni despachos.")) return;
    try {
      showLoading(true);
      const res = await API.preventaClienteQuitar({ pin: state.session.pin, idPreventa: state.pv.id, idPvc });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo quitar el cliente.");
      toast("Cliente quitado de la preventa");
      await pvRefrescar();
    } catch (e) { toast(e.message || String(e), 5000); }
    finally { showLoading(false); }
  }
  // Cliente ya elegido en el detalle (filtroCli): los formularios de ESE cliente nacen con el cliente
  // FIJO y visible (sin desplegable para escoger otro). Devuelve null si no hay cliente en contexto:
  // en ese caso el formulario muestra el selector como siempre.
  function pvClienteFijo(campoId, opts = {}) {
    const idCli = String(opts.idCliente || state.pv.filtroCli || "");
    if (!idCli) return null;
    const cli = (state.pv.clientes || []).find(x => String(x.idCliente) === idCli);
    const vend = cli?.vendedor || pvVendedorDe(idCli);
    const nombre = opts.nombre || state.pv.filtroCliNom || cli?.nombre || idCli;
    const valor = campoId === "pv-f-pvc" ? String(opts.idPvc || cli?.idPvc || "") : idCli;
    return { idCliente: idCli, idPvc: valor, nombre, vendedor: vend,
      html: `<div class="span2"><label>Cliente *</label><div class="value"><strong>${esc(nombre)}</strong> <span class="muted small">(${esc(idCli)})${vend ? ` · Vendedor: <strong>${esc(vend)}</strong>` : ""}</span></div><input type="hidden" id="${campoId}" value="${esc(valor)}"></div>` };
  }
  function pvVendedorDe(idCliente) {
    if (!idCliente) return "";
    const c1 = (state.pv.clientes || []).find(x => String(x.idCliente) === String(idCliente));
    if (c1?.vendedor) return c1.vendedor;
    const c2 = (_pvClientesCache || []).find(x => String(x.idCliente) === String(idCliente));
    return c2?.vendedorNombre || c2?.vendedor || "";
  }
  async function pvClientesSelect(selId = "") {
    if (!_pvClientesCache) { const r = await API.adminListClientes({ pin: state.session.pin }); _pvClientesCache = (r?.clientes || []).filter(c => c.activo !== false); }
    return `<select id="pv-f-cliente"><option value="">Selecciona un cliente…</option>${_pvClientesCache.map(c => `<option value="${esc(c.idCliente)}"${String(selId) === String(c.idCliente) ? " selected" : ""}>${esc(c.nombre)} (${esc(c.idCliente)})${c.dni ? " · DNI/RUC " + esc(c.dni) : ""}</option>`).join("")}</select>`;
  }
  async function pvFormClienteAgregar() {
    const vres = await API.adminListVendedores({ pin: state.session.pin });
    const vendedores = (vres?.vendedores || []).filter(v => v.activo !== false);
    const html = `<div class="span2"><label>Cliente ya registrado</label>${await pvClientesSelect()}
        <button class="btn btn-light btn-small mt" id="pv-cli-nuevo" type="button">+ Registrar cliente nuevo</button></div>
      <div><label>Línea de crédito (S/)</label><input id="pv-f-linea" type="number" step="0.01" min="0" inputmode="decimal" value="0"></div>
      <div class="span-full"><label>Vendedor responsable</label>
        <div class="dni-field"><select id="pv-f-vend"><option value="">Sin vendedor</option>${vendedores.map(v => `<option value="${esc(v.nombre)}">${esc(v.nombre)}${v.dni ? " · DNI/RUC " + esc(v.dni) : ""}</option>`).join("")}</select><button class="btn btn-light btn-small" id="pv-vend-nuevo" type="button">+ Registrar vendedor</button></div>
      </div>`;
    pvAbrirForm("cliente-add", "Agregar cliente a la preventa", "Elige uno registrado o regístralo con su botón; el vendedor también.", html, async () => {
      const res = await API.preventaClienteAgregar({ pin: state.session.pin, idPreventa: state.pv.id, idCliente: qs("#pv-f-cliente")?.value || "", lineaCredito: qs("#pv-f-linea")?.value || 0, vendedor: qs("#pv-f-vend")?.value || "" });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo agregar el cliente.");
    });
    // Registro nuevo en su propio modalito; al volver queda seleccionado aqui
    qs("#pv-cli-nuevo")?.addEventListener("click", async () => {
      const r = await altaRapida("cliente");
      if (r && r.idCliente) {
        const s = qs("#pv-f-cliente");
        if (s) { s.insertAdjacentHTML("beforeend", `<option value="${esc(r.idCliente)}">${esc(r.nombre || r.idCliente)} (${esc(r.idCliente)})</option>`); s.value = r.idCliente; }
      }
    });
    qs("#pv-vend-nuevo")?.addEventListener("click", async () => {
      const r = await altaRapida("vendedor");
      if (r && r.nombre) {
        const s = qs("#pv-f-vend");
        if (s) { s.insertAdjacentHTML("beforeend", `<option value="${esc(r.nombre)}">${esc(r.nombre)}</option>`); s.value = r.nombre; }
      }
    });
  }
  function pvFormClienteEditar(c) {
    if (!c) return;
    const html = `<div class="span2"><label>Cliente</label><div class="value">${esc(c.nombre)} · ${esc(c.idCliente)}</div></div>
      <div><label>Línea de crédito (S/)</label><input id="pv-f-linea" type="number" step="0.01" min="0" inputmode="decimal" value="${c.lineaCredito}"></div>
      <div><label>Vendedor responsable</label><input id="pv-f-vend" value="${esc(c.vendedor || "")}"></div>
      <div><label>Estado</label><select id="pv-f-activo"><option value="1"${c.activo ? " selected" : ""}>Activo</option><option value="0"${c.activo ? "" : " selected"}>Inactivo</option></select></div>
      <div class="span-full"><label>Observación</label><input id="pv-f-obs" value="${esc(c.observacion || "")}"></div>`;
    pvAbrirForm("cliente-edit", "Editar cliente de la preventa", `${c.nombre} · ${c.idCliente}`, html, async () => {
      const res = await API.preventaClienteGuardar({ pin: state.session.pin, idPreventa: state.pv.id, idPvc: c.idPvc, lineaCredito: qs("#pv-f-linea")?.value || 0, vendedor: qs("#pv-f-vend")?.value || "", activo: (qs("#pv-f-activo")?.value || "1") === "1", observacion: qs("#pv-f-obs")?.value || "" });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo guardar el cliente.");
    });
  }

  // ----- CREDITOS POR MARCA -----
  function pvRenderCreditos(creditos) {
    state.pv.raw.creditos = creditos;
    const box = qs("#pv-sec-creditos"); if (!box) return;
    const q = String(state.pv.busq?.creditos || "").toLowerCase();
    // 1) Relacion de clientes; 2) al abrir uno, su detalle
    if (!state.pv.filtroCli) {
      const grupos = pvAgrupar(creditos).filter(g => !q || `${g.nombre} ${g.idCliente}`.toLowerCase().includes(q));
      box.innerHTML = pvRelacion("creditos", "Buscar cliente…", ["Cliente", "Créditos", "Solicitado", "Aprobado", "Despachado", "Saldo despacho", ""],
        grupos.map(g => {
          const act = g.rows.filter(c => c.estado !== "ANULADO");
          const suma = (k) => act.reduce((a, c) => a + Number(c[k] || 0), 0);
          return [`<strong>${esc(g.nombre)}</strong><div class="muted small">${esc(g.idCliente)}</div>`, String(g.rows.length), money(suma("montoSolicitado")), money(suma("montoAprobado")), money(suma("despachado")), money(suma("saldoDespacho")),
            `<button class="btn btn-primary btn-small" data-pv-ir="creditos" data-cli="${esc(g.idCliente)}" data-cli-nom="${esc(g.nombre)}" type="button">Abrir</button>`];
        }), ["", "r", "r", "r", "r", "r", ""]);
      return;
    }
    const lista = creditos.filter(c => String(c.idCliente) === String(state.pv.filtroCli)).filter(c => !q || `${c.marca} ${c.numPedido} ${c.estado}`.toLowerCase().includes(q));
    box.innerHTML = `${pvDetalleHead("creditos", "Créditos por marca")}
      ${pvFiltro("creditos", "Buscar marca, pedido o estado…")}
      ${pvPuedeEscribir() ? `<div class="item-actions" style="margin:0 0 8px"><button class="btn btn-primary" id="pv-add-credito" type="button">+ Nuevo crédito</button></div>` : ""}
      ${pvTabla(["Marca", "N° pedido", "Solicitado", "Aprobado", "Diferencia", "Despachado", "Saldo despacho", "Fechas", "Estado", "Acciones"],
      lista.map(c => [esc(c.marca), esc(c.numPedido || "—"), money(c.montoSolicitado), money(c.montoAprobado), `<span class="${c.diferencia < 0 ? "text-danger" : "text-success"}">${money(c.diferencia)}</span>`, money(c.despachado), money(c.saldoDespacho), `<span class="muted small">Pedido: ${esc(pvD(c.fechaPedido))}<br>Entrega: ${esc(pvD(c.fechaEntrega))}</span>`, esc(c.estado), pvPuedeEscribir() && c.estado !== "ANULADO" ? `<div class="pv-acciones-fila"><button class="btn btn-light btn-small" data-pv-edit-cre="${esc(c.idCredito)}" type="button">Editar</button><button class="btn btn-danger btn-small" data-pv-anul-cre="${esc(c.idCredito)}" type="button">Anular</button>${c.despachado ? "" : `<button class="btn btn-danger btn-small" data-pv-del-cre="${esc(c.idCredito)}" type="button">Eliminar</button>`}</div>` : ""]),
      ["", "", "r", "r", "r", "r", "r", "", "", ""])}
      <div class="muted small mt">${lista.length} crédito(s) de este cliente.</div>`;
    qs("#pv-add-credito")?.addEventListener("click", () => pvFormCredito(null));
    qsa("[data-pv-edit-cre]", box).forEach(b => b.addEventListener("click", () => pvFormCredito(creditos.find(x => String(x.idCredito) === String(b.getAttribute("data-pv-edit-cre"))))));
    qsa("[data-pv-anul-cre]", box).forEach(b => b.addEventListener("click", () => pvAnularCredito(b.getAttribute("data-pv-anul-cre"))));
    qsa("[data-pv-del-cre]", box).forEach(b => b.addEventListener("click", () => pvEliminarCredito(b.getAttribute("data-pv-del-cre"))));
  }
  async function pvEliminarCredito(idCredito) {
    if (!confirm("¿Eliminar este crédito? Solo se elimina si no tiene despachos; si los tiene, anúlalo para conservar el historial.")) return;
    try {
      showLoading(true);
      const res = await API.preventaCreditoEliminar({ pin: state.session.pin, idPreventa: state.pv.id, idCredito });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo eliminar el crédito.");
      toast("Crédito eliminado");
      await pvRefrescar();
    } catch (e) { toast(e.message || String(e), 5000); }
    finally { showLoading(false); }
  }
  async function pvFormCredito(c) {
    const clis = state.pv.clientes || (await API.preventaClientes({ pin: state.session.pin, idPreventa: state.pv.id }))?.clientes || [];
    state.pv.clientes = clis;
    const esEd = !!c;
    const fijoCli = pvClienteFijo("pv-f-pvc", { idPvc: esEd ? c.idPvc : "", idCliente: esEd ? c.idCliente : "", nombre: esEd ? (c.clienteNombre || "") : "" });
    const html = `${fijoCli ? fijoCli.html : `<div class="span2"><label>Cliente *</label><select id="pv-f-pvc"${esEd ? " disabled" : ""}><option value="">Selecciona…</option>${clis.filter(x => x.activo).map(x => `<option value="${esc(x.idPvc)}"${String(c?.idPvc) === String(x.idPvc) ? " selected" : ""}>${esc(x.nombre)} (${esc(x.idCliente)})</option>`).join("")}</select></div>`}
      <div><label>Marca *</label><input id="pv-f-marca" value="${esc(c?.marca || "")}" placeholder="Ej: VINIFAN"></div>
      <div><label>N° de pedido</label><input id="pv-f-numped" value="${esc(c?.numPedido || "")}"></div>
      <div><label>Monto solicitado (S/)</label><input id="pv-f-sol" type="number" step="0.01" min="0" inputmode="decimal" value="${c?.montoSolicitado ?? 0}"></div>
      <div><label>Monto aprobado (S/)</label><input id="pv-f-apr" type="number" step="0.01" min="0" inputmode="decimal" value="${c?.montoAprobado ?? 0}"></div>
      <div><label>Fecha de pedido</label><input id="pv-f-fped" type="date" value="${esc(c?.fechaPedido || "")}"></div>
      <div><label>Fecha de entrega</label><input id="pv-f-fent" type="date" value="${esc(c?.fechaEntrega || "")}"></div>
      <div><label>Estado</label><select id="pv-f-estado">${["REGISTRADO", "APROBADO", "ENTREGADO"].map(e => `<option value="${e}"${String(c?.estado || "REGISTRADO").toUpperCase() === e ? " selected" : ""}>${e}</option>`).join("")}</select></div>
      <div class="span-full"><label>Observación</label><input id="pv-f-obs" value="${esc(c?.observacion || "")}"></div>
      <div id="pv-cred-hint" class="pv-hint-live span-full"></div>`;
    // Si el cliente hace un NUEVO pedido: el crédito se SUMA a su total aprobado y el cronograma sugiere la siguiente cuota
    const hintCredito = async (idCliente) => {
      const box = qs("#pv-cred-hint"); if (!box) return;
      if (!idCliente) { box.textContent = "Elige el cliente para ver su crédito actual y lo que falta programar."; return; }
      try {
        const r = await API.preventaClienteResumen({ pin: state.session.pin, idPreventa: state.pv.id, idCliente });
        if (!r || !r.ok) throw new Error(r?.error || "No se pudo leer el resumen del cliente.");
        const vendH = pvVendedorDe(idCliente);
        box.innerHTML = `${vendH ? `Vendedor responsable: <strong>${esc(vendH)}</strong> · ` : ""}Crédito actual del cliente: aprobado ${money(r.aprobado)} · programado ${money(r.programado)} · cobrado ${money(r.pagado)} · <strong>por programar ${money(r.porProgramar)}</strong>${r.porProgramar > 0.009 ? ` → al guardar, registra la cuota <strong>#${r.nextCuota}</strong> en Cronogramas` : ""}<br><span class="muted">Un nuevo pedido se SUMA al aprobado del mismo cliente; cada marca/orden es una fila de crédito.</span>`;
      } catch (e) { box.textContent = e.message || String(e); }
    };
    pvAbrirForm("credito", esEd ? "Editar crédito" : "Nuevo crédito por marca", "Un cliente puede tener varias marcas; cada crédito lleva su monto solicitado y aprobado.", html, async () => {
      const res = await API.preventaCreditoGuardar({ pin: state.session.pin, idPreventa: state.pv.id, idCredito: c?.idCredito || "", idPvc: esEd ? c.idPvc : (qs("#pv-f-pvc")?.value || ""), marca: qs("#pv-f-marca")?.value || "", numPedido: qs("#pv-f-numped")?.value || "", montoSolicitado: qs("#pv-f-sol")?.value || 0, montoAprobado: qs("#pv-f-apr")?.value || 0, fechaPedido: qs("#pv-f-fped")?.value || "", fechaEntrega: qs("#pv-f-fent")?.value || "", estado: qs("#pv-f-estado")?.value || "REGISTRADO", observacion: qs("#pv-f-obs")?.value || "" });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo guardar el crédito.");
    });
    qs("#pv-f-pvc")?.addEventListener("change", (ev) => { const sel = clis.find(x => String(x.idPvc) === String(ev.target.value)); hintCredito(sel?.idCliente || ""); });
    hintCredito(esEd ? c.idCliente : (fijoCli?.idCliente || ""));
  }
  async function pvAnularCredito(idCredito) {
    const motivo = window.prompt("Motivo de la anulación del crédito:");
    if (!motivo) return;
    try {
      showLoading(true);
      const res = await API.preventaCreditoAnular({ pin: state.session.pin, idPreventa: state.pv.id, idCredito, motivo });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo anular el crédito.");
      toast("Crédito anulado");
      await pvRefrescar();
    } catch (e) { toast(e.message || String(e), 4500); }
    finally { showLoading(false); }
  }

  // ----- CRONOGRAMAS -----
  function pvRenderCronogramas(cuotas) {
    state.pv.raw.cronogramas = cuotas;
    const box = qs("#pv-sec-cronogramas"); if (!box) return;
    const q = String(state.pv.busq?.cronogramas || "").toLowerCase();
    if (!state.pv.filtroCli) {
      const grupos = pvAgrupar(cuotas).filter(g => !q || `${g.nombre} ${g.idCliente}`.toLowerCase().includes(q));
      box.innerHTML = pvRelacion("cronogramas", "Buscar cliente…", ["Cliente", "Cuotas", "Programado", "Abonado", "Saldo", "Vencidas", ""],
        grupos.map(g => {
          const prog = g.rows.reduce((a, c) => a + c.montoProgramado, 0), pag = g.rows.reduce((a, c) => a + c.pagado, 0), sal = g.rows.reduce((a, c) => a + Math.max(0, c.saldo), 0), ven = g.rows.filter(c => c.vencida).length;
          return [`<strong>${esc(g.nombre)}</strong><div class="muted small">${esc(g.idCliente)}</div>`, String(g.rows.length), money(prog), money(pag), money(sal), ven ? `<span class="text-danger"><strong>${ven}</strong></span>` : "0",
            `<button class="btn btn-primary btn-small" data-pv-ir="cronogramas" data-cli="${esc(g.idCliente)}" data-cli-nom="${esc(g.nombre)}" type="button">Abrir</button>`];
        }), ["", "r", "r", "r", "r", "r", ""]);
      return;
    }
    const lista = cuotas.filter(c => String(c.idCliente) === String(state.pv.filtroCli)).filter(c => !q || `${c.estado} ${c.numCuota}`.toLowerCase().includes(q));
    const tot = lista.reduce((a, c) => ({ prog: a.prog + c.montoProgramado, pag: a.pag + c.pagado, sal: a.sal + Math.max(0, c.saldo) }), { prog: 0, pag: 0, sal: 0 });
    box.innerHTML = `${pvDetalleHead("cronogramas", "Cronograma general")}
      ${pvFiltro("cronogramas", "Buscar por estado o número…")}
      ${pvPuedeEscribir() ? `<div class="item-actions" style="margin:0 0 8px"><button class="btn btn-primary" id="pv-add-cuota" type="button">+ Nueva cuota</button></div>` : ""}
      ${pvTabla(["#", "Vencimiento", "Programado", "Abonado", "Saldo", "Estado", "Acciones"],
      lista.map(c => [String(c.numCuota), pvD(c.fechaVencimiento), money(c.montoProgramado), money(c.pagado), money(c.saldo), pvBadgeCuota(c.estado) + (c.vencida ? ' <span class="badge st-RECHAZADO">VENCIDA</span>' : ""), pvPuedeEscribir() ? `<div class="pv-acciones-fila"><button class="btn btn-light btn-small" data-pv-edit-cuo="${esc(c.idCuota)}" type="button">Editar</button>${c.nPagos ? "" : `<button class="btn btn-danger btn-small" data-pv-del-cuo="${esc(c.idCuota)}" type="button">Eliminar</button>`}</div>` : ""]),
      ["", "", "r", "r", "r", "", ""])}
      <div class="muted small mt"><strong>Totales del cliente:</strong> programado ${money(tot.prog)} · abonado ${money(tot.pag)} · saldo ${money(tot.sal)} · ${lista.length} cuota(s)</div>`;
    qs("#pv-add-cuota")?.addEventListener("click", () => pvFormCuota(null));
    qsa("[data-pv-edit-cuo]", box).forEach(b => b.addEventListener("click", () => pvFormCuota(cuotas.find(x => String(x.idCuota) === String(b.getAttribute("data-pv-edit-cuo"))))));
    qsa("[data-pv-del-cuo]", box).forEach(b => b.addEventListener("click", () => pvEliminarCuota(b.getAttribute("data-pv-del-cuo"))));
  }
  async function pvFormCuota(c) {
    const clis = state.pv.clientes || (await API.preventaClientes({ pin: state.session.pin, idPreventa: state.pv.id }))?.clientes || [];
    state.pv.clientes = clis;
    const esEd = !!c;
    const fijoCli = pvClienteFijo("pv-f-pvc", { idPvc: esEd ? c.idPvc : "", idCliente: esEd ? c.idCliente : "", nombre: esEd ? (c.clienteNombre || "") : "" });
    const html = `${fijoCli ? fijoCli.html : `<div class="span2"><label>Cliente *</label><select id="pv-f-pvc"${esEd ? " disabled" : ""}><option value="">Selecciona…</option>${clis.filter(x => x.activo).map(x => `<option value="${esc(x.idPvc)}"${String(c?.idPvc) === String(x.idPvc) ? " selected" : ""}>${esc(x.nombre)} (${esc(x.idCliente)})</option>`).join("")}</select></div>`}
      <div><label>N° de cuota *</label><input id="pv-f-num" type="number" min="1" step="1" inputmode="numeric" value="${c?.numCuota ?? 1}"></div>
      <div><label>Fecha de vencimiento</label><input id="pv-f-fven" type="date" value="${esc(c?.fechaVencimiento || "")}"></div>
      <div><label>Monto programado (S/)</label><input id="pv-f-monto" type="number" step="0.01" min="0" inputmode="decimal" value="${c?.montoProgramado ?? 0}"></div>
      <div class="span-full"><label>Observación</label><input id="pv-f-obs" value="${esc(c?.observacion || "")}"></div>
      <div id="pv-cuota-hint" class="pv-hint-live span-full"></div>`;
    // Inteligente: sugiere el siguiente numero de cuota y el monto que falta programar, con el resumen del cliente
    const actualizarSug = async (idCliente) => {
      const box = qs("#pv-cuota-hint"); if (!box) return;
      if (!idCliente) { box.textContent = "Elige el cliente para ver su crédito, lo programado y lo cobrado."; return; }
      try {
        const r = await API.preventaClienteResumen({ pin: state.session.pin, idPreventa: state.pv.id, idCliente });
        if (!r || !r.ok) throw new Error(r?.error || "No se pudo leer el resumen del cliente.");
        if (!esEd) {
          const numEl = qs("#pv-f-num"); if (numEl) numEl.value = r.nextCuota;
          if (r.porProgramar > 0.009) { const mEl = qs("#pv-f-monto"); if (mEl && (!Number(mEl.value) || Number(mEl.value) === 0)) mEl.value = r.porProgramar; }
        }
        const vendH = pvVendedorDe(idCliente);
        box.innerHTML = `${vendH ? `Vendedor responsable: <strong>${esc(vendH)}</strong><br>` : ""}Aprobado ${money(r.aprobado)} · programado ${money(r.programado)} · cobrado ${money(r.pagado)} · <strong>saldo ${money(r.saldo)}</strong><br>Siguiente cuota: <strong>#${r.nextCuota}</strong> · por programar ${money(r.porProgramar)}${r.sobreProgramado > 0 ? ` · <span class="text-warn">el cronograma excede el crédito en ${money(r.sobreProgramado)}</span>` : ""} · saldo de cuotas ${money(r.saldoCuotas)}`;
      } catch (e) { box.textContent = e.message || String(e); }
    };
    pvAbrirForm("cuota", esEd ? "Editar cuota" : "Nueva cuota", "El cronograma es general por cliente, no por marca.", html, async () => {
      const res = await API.preventaCuotaGuardar({ pin: state.session.pin, idPreventa: state.pv.id, idCuota: c?.idCuota || "", idPvc: esEd ? c.idPvc : (qs("#pv-f-pvc")?.value || ""), numCuota: qs("#pv-f-num")?.value || 0, fechaVencimiento: qs("#pv-f-fven")?.value || "", montoProgramado: qs("#pv-f-monto")?.value || 0, observacion: qs("#pv-f-obs")?.value || "" });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo guardar la cuota.");
    });
    qs("#pv-f-pvc")?.addEventListener("change", (ev) => { const sel = clis.find(x => String(x.idPvc) === String(ev.target.value)); actualizarSug(sel?.idCliente || ""); });
    actualizarSug(esEd ? c.idCliente : (fijoCli?.idCliente || ""));
  }
  async function pvEliminarCuota(idCuota) {
    if (!confirm("¿Eliminar esta cuota? Solo se elimina si no tiene ningún pago (aunque esté anulado).")) return;
    try {
      showLoading(true);
      const res = await API.preventaCuotaEliminar({ pin: state.session.pin, idPreventa: state.pv.id, idCuota });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo eliminar la cuota.");
      toast("Cuota eliminada");
      await pvRefrescar();
    } catch (e) { toast(e.message || String(e), 4500); }
    finally { showLoading(false); }
  }

  // ----- COBRANZAS -----
  function pvRenderCobranzas(pagos) {
    state.pv.raw.cobranzas = pagos;
    const box = qs("#pv-sec-cobranzas"); if (!box) return;
    const q = String(state.pv.busq?.cobranzas || "").toLowerCase();
    if (!state.pv.filtroCli) {
      const grupos = pvAgrupar(pagos).filter(g => !q || `${g.nombre} ${g.idCliente}`.toLowerCase().includes(q));
      box.innerHTML = pvRelacion("cobranzas", "Buscar cliente…", ["Cliente", "Pagos", "Cobrado vigente", "Anulados", ""],
        grupos.map(g => {
          const act = g.rows.filter(p => p.estado === "ACTIVO");
          return [`<strong>${esc(g.nombre)}</strong><div class="muted small">${esc(g.idCliente)}</div>`, String(g.rows.length), money(act.reduce((a, p) => a + p.importe, 0)), String(g.rows.length - act.length),
            `<button class="btn btn-primary btn-small" data-pv-ir="cobranzas" data-cli="${esc(g.idCliente)}" data-cli-nom="${esc(g.nombre)}" type="button">Abrir</button>`];
        }), ["", "r", "r", "r", ""]);
      return;
    }
    const lista = pagos.filter(p => String(p.idCliente) === String(state.pv.filtroCli)).filter(p => !q || `${p.metodo} ${p.numOperacion} ${p.estado} ${p.numCuota}`.toLowerCase().includes(q));
    const act = lista.filter(p => p.estado === "ACTIVO");
    const tot = act.reduce((a, p) => a + p.importe, 0);
    box.innerHTML = `${pvDetalleHead("cobranzas", "Cobranzas")}
      ${pvFiltro("cobranzas", "Buscar método, operación o estado…")}
      ${pvPuedeEscribir() ? `<div class="item-actions" style="margin:0 0 8px"><button class="btn btn-primary" id="pv-add-pago" type="button">+ Registrar cobro</button></div>` : ""}
      ${pvTabla(["Fecha", "Cuota", "Método", "N° operación", "Importe", "Estado", "Acciones"],
      lista.map(p => [pvD(p.fechaPago), "#" + p.numCuota, esc(p.metodo), esc(p.numOperacion || "—"), money(p.importe), p.estado === "ANULADO" ? `<span class="badge st-RECHAZADO">ANULADO</span><div class="muted small">${esc(p.motivoAnulacion || "")}</div>` : `<span class="badge st-PAGADO">ACTIVO</span>`, pvPuedeEscribir() && p.estado === "ACTIVO" ? `<div class="pv-acciones-fila"><button class="btn btn-light btn-small" data-pv-corr-pago="${esc(p.idPago)}" data-cli="${esc(p.idCliente)}" data-cuo="${esc(p.idCuota)}" type="button">Corregir</button><button class="btn btn-danger btn-small" data-pv-anul-pago="${esc(p.idPago)}" type="button">Anular</button></div>` : ""]),
      ["", "", "", "", "r", "", ""])}
      <div class="muted small mt"><strong>Total cobrado vigente del cliente:</strong> ${money(tot)} (los pagos anulados no suman) · ${lista.length} pago(s)</div>`;
    qs("#pv-add-pago")?.addEventListener("click", () => pvFormPago());
    qsa("[data-pv-anul-pago]", box).forEach(b => b.addEventListener("click", () => pvAnularPago(b.getAttribute("data-pv-anul-pago"))));
    qsa("[data-pv-corr-pago]", box).forEach(b => b.addEventListener("click", () => pvCorregirPago(b.getAttribute("data-pv-corr-pago"), b.getAttribute("data-cli"), b.getAttribute("data-cuo"))));
  }
  async function pvCorregirPago(idPago, idCliente, idCuota) {
    const motivo = window.prompt("Motivo de la corrección: el pago actual quedará ANULADO en el historial y registrarás el correcto.");
    if (!motivo) return;
    try {
      showLoading(true);
      const res = await API.preventaPagoAnular({ pin: state.session.pin, idPreventa: state.pv.id, idPago, motivo });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo anular el pago a corregir.");
      toast("Pago anterior anulado. Registra ahora el importe correcto.", 4000);
      await pvFormPago({ idCliente, idCuota });
    } catch (e) { toast(e.message || String(e), 4500); }
    finally { showLoading(false); }
  }
  async function pvCuotasClienteSelect(idCliente, selId = "") {
    if (!idCliente) return `<select id="pv-f-cuota" disabled><option value="">Elige primero el cliente…</option></select>`;
    const r = await API.preventaCronograma({ pin: state.session.pin, idPreventa: state.pv.id, idCliente });
    const cuotas = r?.cuotas || [];
    return `<select id="pv-f-cuota"><option value="">Selecciona una cuota…</option>${cuotas.map(c => `<option value="${esc(c.idCuota)}" data-num="${c.numCuota}" data-prog="${c.montoProgramado}" data-pagado="${c.pagado}" data-saldo="${c.saldo}"${String(selId) === String(c.idCuota) ? " selected" : ""}>#${c.numCuota} · vence ${esc(c.fechaVencimiento || "sin fecha")} · prog. ${money(c.montoProgramado)} · pagado ${money(c.pagado)} · saldo ${money(c.saldo)} (${esc(c.estado)})</option>`).join("")}</select>`;
  }
  async function pvFormPago(opts = {}) {
    // Si el cobro nace dentro del detalle de un cliente (o al corregir un pago de ese cliente),
    // el cliente va FIJO: no se vuelve a preguntar a quien cobrarle.
    const fijoCli = pvClienteFijo("pv-f-cliente", { idCliente: opts.idCliente || "" });
    const idCliIni = fijoCli?.idCliente || opts.idCliente || "";
    const html = `${fijoCli ? fijoCli.html : `<div class="span2"><label>Cliente *</label>${await pvClientesSelect(opts.idCliente || "")}</div>`}
      <div class="span2" id="pv-cuota-wrap"><label>Cuota *</label>${await pvCuotasClienteSelect(idCliIni, opts.idCuota || "")}</div>
      <div><label>Fecha de pago *</label><input id="pv-f-fecha" type="date" value="${todayISO()}"></div>
      <div><label>Importe (S/) *</label><input id="pv-f-importe" type="number" step="0.01" min="0.01" inputmode="decimal"></div>
      <div><label>Método *</label><select id="pv-f-metodo">${PV_METODOS.map(m => `<option value="${m}">${m}</option>`).join("")}</select></div>
      <div><label>N° de operación</label><input id="pv-f-numop"></div>
      <div class="span-full"><label>Observación</label><input id="pv-f-obs"></div>
      <div class="span-full"><label class="check check-field"><input id="pv-f-distribuir" type="checkbox" /> <span>Repartir automáticamente en las cuotas más antiguas pendientes (si el pago cubre varias)</span></label></div>
      <div id="pv-pago-hint" class="pv-hint-live span-full"></div>`;
    pvAbrirForm("pago", "Registrar cobro", "El abonado, saldo y estado de la cuota se recalculan en el servidor.", html, async () => {
      const res = await API.preventaPagoRegistrar({ pin: state.session.pin, idPreventa: state.pv.id, idCliente: qs("#pv-f-cliente")?.value || "", idCuota: qs("#pv-f-cuota")?.value || "", distribuir: !!qs("#pv-f-distribuir")?.checked, fechaPago: qs("#pv-f-fecha")?.value || "", importe: qs("#pv-f-importe")?.value || 0, metodo: qs("#pv-f-metodo")?.value || "", numOperacion: qs("#pv-f-numop")?.value || "", observacion: qs("#pv-f-obs")?.value || "" });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo registrar el pago.");
      if (Array.isArray(res.distribuido)) toast("Pago repartido: " + res.distribuido.map(p => `#${p.num} ${money(p.monto)}`).join(" · "), 4500);
      else toast(res.sobrepago ? `Pago registrado. Sobrepago S/ ${res.sobrepago.toFixed(2)} a favor.` : `Pago registrado · cuota ${res.estadoCuota}`, 3500);
    });
    const cuotasData = () => [...(qs("#pv-f-cuota")?.options || [])].filter(o => o.value).map(o => ({ id: o.value, num: Number(o.dataset.num || 0), saldo: Number(o.dataset.saldo || 0) }));
    const hintPago = () => {
      const box = qs("#pv-pago-hint"); if (!box) return;
      const vend = pvVendedorDe(qs("#pv-f-cliente")?.value || "");
      const vendLbl = vend ? `Vendedor responsable: <strong>${esc(vend)}</strong><br>` : "";
      const imp = Number(qs("#pv-f-importe")?.value || 0);
      const dist = !!qs("#pv-f-distribuir")?.checked;
      if (dist) {
        let resto = imp; const plan = [];
        for (const c of cuotasData()) { if (resto <= 0.009) break; if (c.saldo <= 0.009) continue; const m = Math.min(resto, c.saldo); plan.push({ num: c.num, monto: m }); resto = Math.round((resto - m) * 100) / 100; }
        box.innerHTML = imp > 0 ? `${vendLbl}Se repartirá: ${plan.map(p => `#${p.num} ${money(p.monto)}`).join(" · ") || "—"}${resto > 0.009 ? ` · <span class="text-warn">sobran ${money(resto)} (sobrepago en la última cuota)</span>` : ""}` : `${vendLbl}Escribe el importe para ver cómo se repartirá.`;
        return;
      }
      const o = qs("#pv-f-cuota")?.selectedOptions?.[0];
      if (!o || !o.value) { box.innerHTML = `${vendLbl}Elige la cuota (o marca repartir automáticamente).`; return; }
      const saldo = Number(o.dataset.saldo || 0), pagado = Number(o.dataset.pagado || 0), prog = Number(o.dataset.prog || 0);
      const despues = Math.round((saldo - imp) * 100) / 100;
      box.innerHTML = `${vendLbl}Cuota #${o.dataset.num} · programado ${money(prog)} · abonado ${money(pagado)} · <strong>saldo ${money(saldo)}</strong>${imp > 0 ? (despues < 0 ? ` · <span class="text-warn">sobrepago ${money(-despues)} (marca repartir para evitarlo)</span>` : ` · después del pago: <strong>${money(despues)}</strong>`) : ""}`;
    };
    const bindHint = () => { qs("#pv-f-cuota")?.addEventListener("change", hintPago); hintPago(); };
    qs("#pv-f-importe")?.addEventListener("input", hintPago);
    qs("#pv-f-distribuir")?.addEventListener("change", (ev) => { const s = qs("#pv-f-cuota"); if (s) s.disabled = ev.target.checked; hintPago(); });
    bindHint();
    // Cliente fijo (detalle de un cliente): las cuotas ya vienen cargadas; se preselecciona la más antigua con saldo
    if (fijoCli && !opts.idCuota) {
      const s0 = qs("#pv-f-cuota");
      if (s0) { const primera = [...s0.options].find(o => o.value && Number(o.dataset.saldo || 0) > 0.009); if (primera) s0.value = primera.value; }
      hintPago();
    }
    qs("#pv-f-cliente")?.addEventListener("change", async (ev) => {
      const wrap = qs("#pv-cuota-wrap"); if (wrap) wrap.innerHTML = `<label>Cuota *</label>` + await pvCuotasClienteSelect(ev.target.value);
      // Preselecciona la cuota mas antigua con saldo (la que toca cobrar primero)
      const s = qs("#pv-f-cuota");
      if (s) { const primera = [...s.options].find(o => o.value && Number(o.dataset.saldo || 0) > 0.009); if (primera) s.value = primera.value; }
      bindHint();
    });
  }
  async function pvAnularPago(idPago) {
    const motivo = window.prompt("Motivo de la anulación del pago:");
    if (!motivo) return;
    try {
      showLoading(true);
      const res = await API.preventaPagoAnular({ pin: state.session.pin, idPreventa: state.pv.id, idPago, motivo });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo anular el pago.");
      toast("Pago anulado (queda en el historial)");
      await pvRefrescar();
    } catch (e) { toast(e.message || String(e), 4500); }
    finally { showLoading(false); }
  }

  // ----- DESPACHOS -----
  function pvRenderDespachos(des) {
    state.pv.raw.despachos = des;
    const box = qs("#pv-sec-despachos"); if (!box) return;
    const q = String(state.pv.busq?.despachos || "").toLowerCase();
    if (!state.pv.filtroCli) {
      const grupos = pvAgrupar(des).filter(g => !q || `${g.nombre} ${g.idCliente}`.toLowerCase().includes(q));
      box.innerHTML = pvRelacion("despachos", "Buscar cliente…", ["Cliente", "Despachos", "Total vigente", "Anulados", ""],
        grupos.map(g => {
          const act = g.rows.filter(d => d.estado === "ACTIVO");
          return [`<strong>${esc(g.nombre)}</strong><div class="muted small">${esc(g.idCliente)}</div>`, String(g.rows.length), money(act.reduce((a, d) => a + d.monto, 0)), String(g.rows.length - act.length),
            `<button class="btn btn-primary btn-small" data-pv-ir="despachos" data-cli="${esc(g.idCliente)}" data-cli-nom="${esc(g.nombre)}" type="button">Abrir</button>`];
        }), ["", "r", "r", "r", ""]);
      return;
    }
    const lista = des.filter(d => String(d.idCliente) === String(state.pv.filtroCli)).filter(d => !q || `${d.marca} ${d.estado} ${d.numero}`.toLowerCase().includes(q));
    const tot = lista.filter(d => d.estado === "ACTIVO").reduce((a, d) => a + d.monto, 0);
    box.innerHTML = `${pvDetalleHead("despachos", "Despachos por crédito")}
      ${pvFiltro("despachos", "Buscar marca o estado…")}
      ${pvPuedeEscribir() ? `<div class="item-actions" style="margin:0 0 8px"><button class="btn btn-primary" id="pv-add-desp" type="button">+ Nuevo despacho</button></div>` : ""}
      ${(() => {
        // Agrupado por despacho (fecha): el mismo día comparte número aunque haya varias marcas
        const grupos = [];
        for (const d of lista) { let g = grupos.find(x => Number(x.numero) === Number(d.numero)); if (!g) { g = { numero: d.numero, fecha: d.fecha, rows: [] }; grupos.push(g); } g.rows.push(d); }
        grupos.sort((a, b) => Number(b.numero) - Number(a.numero));
        const filas = grupos.map(g => {
          const act = g.rows.filter(x => x.estado === "ACTIVO").reduce((a, x) => a + x.monto, 0);
          return `<tr class="pv-desp-grupo"><td colspan="5"><strong>Despacho #${g.numero}</strong> · ${esc(pvD(g.fecha))} · ${g.rows.length} registro(s) · <strong>${money(act)}</strong></td></tr>` +
            g.rows.map(d => `<tr><td>${esc(d.marca)}<div class="muted small">${esc(d.clienteNombre)}</div></td><td>${esc(d.clienteNombre)}</td><td class="r">${money(d.monto)}</td><td>${d.estado === "ANULADO" ? `<span class="badge st-RECHAZADO">ANULADO</span><div class="muted small">${esc(d.motivoAnulacion || "")}</div>` : `<span class="badge st-PAGADO">ACTIVO</span>`}</td><td>${pvPuedeEscribir() && d.estado === "ACTIVO" ? `<div class="pv-acciones-fila"><button class="btn btn-light btn-small" data-pv-edit-desp="${esc(d.idDespacho)}" type="button">Editar</button><button class="btn btn-danger btn-small" data-pv-anul-desp="${esc(d.idDespacho)}" type="button">Anular</button></div>` : ""}</td></tr>`).join("");
        }).join("");
        return `<div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>Marca / Cliente</th><th>Cliente</th><th class="r">Monto</th><th>Estado</th><th>Acciones</th></tr></thead><tbody>${filas || '<tr><td colspan="5" class="c">Sin registros.</td></tr>'}</tbody></table></div>`;
      })()}
      <div class="muted small mt"><strong>Total despachado vigente del cliente:</strong> ${money(tot)} · los despachos no afectan la deuda cobrada</div>`;
    qs("#pv-add-desp")?.addEventListener("click", () => pvFormDespacho());
    qsa("[data-pv-anul-desp]", box).forEach(b => b.addEventListener("click", () => pvAnularDespacho(b.getAttribute("data-pv-anul-desp"))));
    qsa("[data-pv-edit-desp]", box).forEach(b => b.addEventListener("click", () => pvEditarDespacho(des.find(x => String(x.idDespacho) === String(b.getAttribute("data-pv-edit-desp"))))));
  }
  function pvEditarDespacho(d) {
    if (!d) return;
    const html = `<div class="span2"><label>Despacho</label><div class="value">#${d.numero} · ${esc(d.clienteNombre)} · ${esc(d.marca)}</div></div>
      <div><label>Fecha *</label><input id="pv-f-fecha" type="date" value="${esc(d.fecha || todayISO())}"></div>
      <div><label>Monto (S/) *</label><input id="pv-f-monto" type="number" step="0.01" min="0.01" inputmode="decimal" value="${d.monto}"></div>
      <div class="span-full"><label>Observación</label><input id="pv-f-obs" value="${esc(d.observacion || "")}"></div>
      <div class="pv-hint-live span-full">Aprobado del crédito: ${money(d.montoAprobado)} · este despacho: ${money(d.monto)}</div>`;
    pvAbrirForm("despacho-edit", "Editar despacho", "El cambio queda auditado (valor anterior y nuevo).", html, async () => {
      const res = await API.preventaDespachoEditar({ pin: state.session.pin, idPreventa: state.pv.id, idDespacho: d.idDespacho, fecha: qs("#pv-f-fecha")?.value || "", monto: qs("#pv-f-monto")?.value || 0, observacion: qs("#pv-f-obs")?.value || "" });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo editar el despacho.");
      toast("Despacho actualizado");
    });
  }
  async function pvFormDespacho() {
    const r = await API.preventaCreditos({ pin: state.session.pin, idPreventa: state.pv.id });
    const creds = (r?.creditos || []).filter(c => c.estado !== "ANULADO" && c.saldoDespacho > 0.009 && (!state.pv.filtroCli || String(c.idCliente) === String(state.pv.filtroCli)));
    const html = `<div class="span2"><label>Crédito (cliente · marca) *</label><select id="pv-f-credito"><option value="">Selecciona…</option>${creds.map(c => `<option value="${esc(c.idCredito)}" data-cliente="${esc(c.idCliente || "")}" data-aprobado="${c.montoAprobado}" data-despachado="${c.despachado}" data-saldo="${c.saldoDespacho}">${esc(c.clienteNombre)} · ${esc(c.marca)} · aprobado ${money(c.montoAprobado)} · por despachar ${money(c.saldoDespacho)}</option>`).join("")}</select>${creds.length ? "" : '<div class="muted small mt">No hay créditos con saldo por despachar. Registra el crédito por marca primero.</div>'}</div>
      <div><label>Fecha *</label><input id="pv-f-fecha" type="date" value="${todayISO()}"></div>
      <div><label>Monto (S/) *</label><input id="pv-f-monto" type="number" step="0.01" min="0.01" inputmode="decimal"></div>
      <div class="span-full"><label>Observación</label><input id="pv-f-obs" placeholder="Ej: guía 001-235, 3 cajas"></div>
      <div id="pv-desp-grupo-hint" class="pv-hint-live span-full"></div>
      <div id="pv-desp-hint" class="pv-hint-live span-full"></div>`;
    pvAbrirForm("despacho", "Nuevo despacho", "El despacho es mercadería entregada: no se confunde con la deuda cobrada.", html, async () => {
      const res = await API.preventaDespachoRegistrar({ pin: state.session.pin, idPreventa: state.pv.id, idCredito: qs("#pv-f-credito")?.value || "", fecha: qs("#pv-f-fecha")?.value || "", monto: qs("#pv-f-monto")?.value || 0, observacion: qs("#pv-f-obs")?.value || "" });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo registrar el despacho.");
      toast(`Despacho #${res.numero} registrado · saldo por despachar ${money(res.saldoDespacho)}`, 3500);
    });
    // Ayuda en vivo: cuánto queda por despachar del crédito elegido
    const hintDesp = () => {
      const o = qs("#pv-f-credito")?.selectedOptions?.[0];
      const m = Number(qs("#pv-f-monto")?.value || 0);
      const box = qs("#pv-desp-hint"); if (!box) return;
      if (!o || !o.value) { box.textContent = "Elige el crédito para ver su saldo por despachar."; return; }
      const saldo = Number(o.dataset.saldo || 0), aprob = Number(o.dataset.aprobado || 0), desp = Number(o.dataset.despachado || 0);
      const queda = Math.round((saldo - m) * 100) / 100;
      box.innerHTML = `Aprobado ${money(aprob)} · despachado ${money(desp)} · <strong>por despachar ${money(saldo)}</strong>${m > 0 ? (queda < 0 ? ` · <span class="text-warn">excede en ${money(-queda)}</span>` : ` · después del despacho: <strong>${money(queda)}</strong>`) : ""}`;
    };
    qs("#pv-f-credito")?.addEventListener("change", hintDesp);
    qs("#pv-f-monto")?.addEventListener("input", hintDesp);
    hintDesp();
    // Muestra a qué despacho (grupo por fecha del cliente) se sumará este registro
    const hintGrupo = () => {
      const f = qs("#pv-f-fecha")?.value || "";
      const box = qs("#pv-desp-grupo-hint"); if (!box) return;
      const selCr = qs("#pv-f-credito")?.selectedOptions?.[0];
      const idCli = selCr?.getAttribute("data-cliente") || "";
      if (!idCli) { box.textContent = "Elige el crédito (cliente · marca) para ver a qué despacho se sumará por fecha."; return; }
      if (!f) { box.textContent = ""; return; }
      const des = (state.pv.raw?.despachos || []).filter(d => String(d.idCliente) === String(idCli));
      const g = des.find(d => d.fecha === f);
      if (g) { box.innerHTML = `Ese día ya tiene el <strong>DESPACHO ${Number(g.numeroGrupo ?? g.numero ?? 0)}</strong> de este cliente: este registro se agrupará con él.`; return; }
      const fechasCli = [...new Set(des.map(d => d.fecha).filter(Boolean))].sort();
      const pos = fechasCli.filter(x => x < f).length + 1;
      box.innerHTML = `Será un despacho nuevo: <strong>DESPACHO ${pos}</strong> del ${esc(pvD(f))} para este cliente.`;
    };
    qs("#pv-f-fecha")?.addEventListener("change", hintGrupo);
    qs("#pv-f-credito")?.addEventListener("change", hintGrupo);
    hintGrupo();
  }
  async function pvAnularDespacho(idDespacho) {
    const motivo = window.prompt("Motivo de la anulación del despacho:");
    if (!motivo) return;
    try {
      showLoading(true);
      const res = await API.preventaDespachoAnular({ pin: state.session.pin, idPreventa: state.pv.id, idDespacho, motivo });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo anular el despacho.");
      toast("Despacho anulado");
      await pvRefrescar();
    } catch (e) { toast(e.message || String(e), 4500); }
    finally { showLoading(false); }
  }

  // ----- ESTADOS DE CUENTA -----
  async function pvRenderEstados(clientes = []) {
    const box = qs("#pv-sec-estados"); if (!box) return;
    if (!state.pv.filtroCli) {
      state.pv.raw.estados = clientes;
      const q = String(state.pv.busq?.estados || "").toLowerCase();
      const lista = (clientes || []).filter(c => !q || `${c.nombre} ${c.idCliente} ${c.dni}`.toLowerCase().includes(q));
      box.innerHTML = pvRelacion("estados", "Buscar cliente…", ["Cliente", "Línea", "Aprobado", "Cobrado", "Saldo", ""],
        lista.map(c => [`<strong>${esc(c.nombre)}</strong>${c.activo === false ? ' <span class="badge st-RECHAZADO">INACTIVO</span>' : ""}<div class="muted small">${esc(c.idCliente)}${c.dni ? " · DNI/RUC " + esc(c.dni) : ""}</div>`, money(c.lineaCredito), money(c.aprobado), money(c.pagado), money(c.saldo),
          `<button class="btn btn-primary btn-small" data-pv-ir="estados" data-cli="${esc(c.idCliente)}" data-cli-nom="${esc(c.nombre)}" type="button">Abrir</button>`]), ["", "r", "r", "r", "r", ""]);
      return;
    }
    box.innerHTML = `${pvDetalleHead("estados", "Estado de cuenta")}<div id="pv-ec-out" class="mt"></div>`;
    try {
      showLoading(true);
      const res = await API.preventaEstadoCuenta({ pin: state.session.pin, idPreventa: state.pv.id, idCliente: state.pv.filtroCli });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo cargar el estado de cuenta.");
      state.pv.ec = res;
      pvRenderEstadoCuenta(res);
    } catch (e) { toast(e.message || String(e), 4500); }
    finally { showLoading(false); }
  }
  // Despachos del estado agrupados por fecha: misma fecha = mismo DESPACHO N (correlativo ascendente); subtotal cuando el grupo tiene varios registros
  function pvFilasDespachosEstado(lista) {
    const filas = [];
    const ordenadas = [...(lista || [])].sort((a, b) => String(a.fecha || "").localeCompare(String(b.fecha || "")) || (Number(a.numeroGrupo ?? a.numero ?? 0) - Number(b.numeroGrupo ?? b.numero ?? 0)));
    let i = 0;
    while (i < ordenadas.length) {
      const g = Number(ordenadas[i].numeroGrupo ?? ordenadas[i].numero ?? 0);
      const grupo = [];
      while (i < ordenadas.length && Number(ordenadas[i].numeroGrupo ?? ordenadas[i].numero ?? 0) === g) { grupo.push(ordenadas[i]); i++; }
      for (const d of grupo) filas.push(d);
      if (grupo.length > 1) filas.push({ __subtotalDespacho: true, numeroGrupo: g, fecha: grupo[0].fecha, monto: roundMoney(grupo.filter(x => x.estado === "ACTIVO").reduce((a, x) => a + num(x.monto), 0)), estado: "", marca: `Subtotal DESPACHO ${g} (${grupo.length} registros)` });
    }
    return filas;
  }
  function pvRenderEstadoCuenta(r) {
    const box = qs("#pv-ec-out"); if (!box) return;
    const t = r.totales || {};
    box.innerHTML = `
      <div class="card">
        <div class="detail-head"><div><h3 style="margin:0">${esc(r.cliente.nombre)}</h3><p class="muted small" style="margin:2px 0 0">${esc(r.preventa.nombre)} · ${esc(r.preventa.codigo)} · DNI/RUC ${esc(r.cliente.dni || "—")} · ${esc(r.cliente.telefono || "")} · ${esc(r.cliente.direccion || "")}</p></div>
        <div class="item-actions" style="margin-top:0"><button class="btn btn-light" id="pv-ec-imprimir" type="button">Imprimir / PDF</button><button class="btn btn-light" id="pv-ec-excel" type="button">Excel (CSV)</button><button class="btn btn-primary" id="pv-ec-ficha" type="button">Ficha de compromiso</button></div></div>
        <div class="pv-metrics">
          <div><span class="label">Solicitado</span><strong>${money(t.solicitado)}</strong></div>
          <div><span class="label">Aprobado</span><strong>${money(t.aprobado)}</strong></div>
          <div><span class="label">Cobrado</span><strong class="text-success">${money(t.cobrado)}</strong></div>
          <div><span class="label">Saldo</span><strong class="${t.saldo > 0 ? "text-danger" : "text-success"}">${money(t.saldo)}</strong></div>
          <div><span class="label">Despachado</span><strong>${money(t.despachado)}</strong></div>
          <div><span class="label">Por despachar</span><strong>${money(t.saldoDespacho)}</strong></div>
          <div><span class="label">A favor</span><strong>${money(t.saldoAFavor)}</strong></div>
          <div><span class="label">Programado</span><strong>${money(t.programado)}</strong></div>
          <div><span class="label">Por programar</span><strong>${money(t.porProgramar)}</strong></div>
          <div><span class="label">Saldo de cuotas</span><strong>${money(t.porCobrar)}</strong></div>
        </div>
      </div>
      <div class="card"><h3>Créditos por marca</h3>${pvTabla(["Marca", "N° pedido", "Solicitado", "Aprobado", "Despachado", "Estado"], r.creditos.map(c => [esc(c.marca), esc(c.numPedido || "—"), money(c.solicitado), money(c.aprobado), money(c.despachado), esc(c.estado)]), ["", "", "r", "r", "r", ""])}</div>
      <div class="card"><h3>Cronograma y abonos</h3>${pvTabla(["#", "Vence", "Programado", "Abonado", "Saldo", "Estado"], r.cuotas.map(c => [String(c.numCuota), pvD(c.fechaVencimiento), money(c.montoProgramado), money(c.pagado), money(c.saldo), pvBadgeCuota(c.estado)]), ["", "", "r", "r", "r", ""])}</div>
      <div class="card"><h3>Pagos</h3>${pvTabla(["Fecha", "Cuota", "Método", "N° op.", "Importe", "Estado"], r.pagos.map(p => [pvD(p.fechaPago), "#" + p.numCuota, esc(p.metodo), esc(p.numOperacion || "—"), money(p.importe), p.estado === "ANULADO" ? `<span class="badge st-RECHAZADO">ANULADO</span>` : `<span class="badge st-PAGADO">ACTIVO</span>`]), ["", "", "", "", "r", ""])}</div>
      <div class="card"><h3>Despachos</h3>${pvTabla(["Despacho", "Fecha", "Marca", "Monto", "Estado"], pvFilasDespachosEstado(r.despachos).map(d => d.__subtotalDespacho ? ["", `<strong>${pvD(d.fecha)}</strong>`, `<strong>${esc(d.marca)}</strong>`, `<strong>${money(d.monto)}</strong>`, ""] : [`DESPACHO ${Number(d.numeroGrupo ?? d.numero ?? 0)}`, pvD(d.fecha), esc(d.marca), money(d.monto), d.estado === "ANULADO" ? `<span class="badge st-RECHAZADO">ANULADO</span>` : `<span class="badge st-PAGADO">ACTIVO</span>`]), ["", "", "", "r", ""])}</div>`;
    qs("#pv-ec-imprimir")?.addEventListener("click", () => pvImprimirEstadoCuenta(r));
    qs("#pv-ec-excel")?.addEventListener("click", () => pvExcelEstadoCuenta(r));
    qs("#pv-ec-ficha")?.addEventListener("click", () => pvFichaCompromiso(r));
  }
  function pvTablaImpresion(headers, filas, aligns = []) {
    return `<table><thead><tr>${headers.map((h, i) => `<th class="${aligns[i] === "r" ? "r" : ""}">${h}</th>`).join("")}</tr></thead><tbody>${filas.length ? filas.map(f => `<tr>${f.map((c, i) => `<td class="${aligns[i] === "r" ? "r" : ""}">${c}</td>`).join("")}</tr>`).join("") : `<tr><td colspan="${headers.length}" class="c">Sin registros.</td></tr>`}</tbody></table>`;
  }
  function pvImprimirEstadoCuenta(r) {
    const t = r.totales || {};
    const cuerpo = `<div class="hdr"><div><h1>DISTRIBUIDORA MUNDO ESCOLAR S.A.C.</h1><div class="sub">ESTADO DE CUENTA · PRE VENTAS</div></div><div class="sub">${esc(r.preventa.nombre)}<br>${esc(r.preventa.codigo)} · ${esc(r.preventa.estado)}</div></div>
      <div><strong>Cliente:</strong> ${esc(r.cliente.nombre)} (${esc(r.cliente.idCliente)}) · <strong>DNI:</strong> ${esc(r.cliente.dni || "—")} · <strong>Tel:</strong> ${esc(r.cliente.telefono || "—")} · <strong>Dir:</strong> ${esc(r.cliente.direccion || "—")}</div>
      <div class="muted">Preventa del ${esc(pvD(r.preventa.fechaInicio))} al ${esc(pvD(r.preventa.fechaFin))} · Vendedor: ${esc(r.cliente.vendedor || "—")}</div>
      <h2>Resumen</h2>
      <table><tbody><tr><th>Solicitado</th><td class="r">S/ ${num(t.solicitado).toFixed(2)}</td><th>Aprobado</th><td class="r">S/ ${num(t.aprobado).toFixed(2)}</td></tr><tr><th>Cobrado</th><td class="r">S/ ${num(t.cobrado).toFixed(2)}</td><th>Saldo</th><td class="r"><strong>S/ ${num(t.saldo).toFixed(2)}</strong></td></tr><tr><th>Despachado</th><td class="r">S/ ${num(t.despachado).toFixed(2)}</td><th>Por despachar</th><td class="r">S/ ${num(t.saldoDespacho).toFixed(2)}</td></tr><tr><th>Programado</th><td class="r">S/ ${num(t.programado).toFixed(2)}</td><th>Por programar</th><td class="r">S/ ${num(t.porProgramar).toFixed(2)}</td></tr><tr><th>Saldo de cuotas</th><td class="r">S/ ${num(t.porCobrar).toFixed(2)}</td><th>A favor</th><td class="r">S/ ${num(t.saldoAFavor).toFixed(2)}</td></tr></tbody></table>
      <h2>Créditos por marca</h2>${pvTablaImpresion(["Marca", "N° pedido", "Solicitado", "Aprobado", "Despachado", "Estado"], r.creditos.map(c => [c.marca, c.numPedido || "—", "S/ " + c.solicitado.toFixed(2), "S/ " + c.aprobado.toFixed(2), "S/ " + c.despachado.toFixed(2), c.estado]), ["", "", "r", "r", "r", ""])}
      <h2>Cronograma</h2>${pvTablaImpresion(["#", "Vence", "Programado", "Abonado", "Saldo", "Estado"], r.cuotas.map(c => [c.numCuota, pvD(c.fechaVencimiento), "S/ " + c.montoProgramado.toFixed(2), "S/ " + c.pagado.toFixed(2), "S/ " + c.saldo.toFixed(2), c.estado]), ["", "", "r", "r", "r", ""])}
      <h2>Pagos</h2>${pvTablaImpresion(["Fecha", "Cuota", "Método", "N° op.", "Importe", "Estado"], r.pagos.map(p => [pvD(p.fechaPago), "#" + p.numCuota, p.metodo, p.numOperacion || "—", "S/ " + p.importe.toFixed(2), p.estado]), ["", "", "", "", "r", ""])}
      <h2>Despachos</h2>${pvTablaImpresion(["Despacho", "Fecha", "Marca", "Monto despachado", "Estado"], pvFilasDespachosEstado(r.despachos).map(d => d.__subtotalDespacho ? ["", pvD(d.fecha), d.marca, "S/ " + d.monto.toFixed(2), ""] : [`DESPACHO ${Number(d.numeroGrupo ?? d.numero ?? 0)}`, pvD(d.fecha), d.marca, "S/ " + d.monto.toFixed(2), d.estado]), ["", "", "", "r", ""])}
      <h2>Pendiente por despachar por marca</h2>${pvTablaImpresion(["Marca", "Crédito aprobado", "Despachado", "Pendiente por despachar"], (() => {
        const map = {};
        for (const c of r.creditos) { if (String(c.estado).toUpperCase() === 'ANULADO') continue; const k = c.marca || '—'; map[k] = map[k] || { aprobado: 0, despachado: 0 }; map[k].aprobado += c.aprobado; }
        for (const d of r.despachos) { if (String(d.estado).toUpperCase() !== 'ACTIVO') continue; const k = d.marca || '—'; map[k] = map[k] || { aprobado: 0, despachado: 0 }; map[k].despachado += d.monto; }
        return Object.entries(map).map(([marca, x]) => [marca, "S/ " + num(x.aprobado).toFixed(2), "S/ " + num(x.despachado).toFixed(2), "S/ " + Math.max(0, num(x.aprobado) - num(x.despachado)).toFixed(2)]);
      })(), ["", "r", "r", "r"])}
      <div class="sign"><div>Firma del cliente</div><div>Firma responsable</div></div>`;
    pvImprimir(`Estado de cuenta · ${r.cliente.nombre}`, cuerpo);
  }
  function pvExcelEstadoCuenta(r) {
    const filas = [["ESTADO DE CUENTA - PRE VENTAS", r.preventa.nombre, r.preventa.codigo], ["Cliente", r.cliente.nombre, r.cliente.idCliente, "DNI/RUC", r.cliente.dni || ""], []];
    filas.push(["RESUMEN"], ["Solicitado", r.totales.solicitado], ["Aprobado", r.totales.aprobado], ["Programado", r.totales.programado], ["Por programar", r.totales.porProgramar], ["Cobrado", r.totales.cobrado], ["Saldo", r.totales.saldo], ["Saldo de cuotas", r.totales.porCobrar], ["Despachado", r.totales.despachado], ["Por despachar", r.totales.saldoDespacho], ["A favor", r.totales.saldoAFavor], []);
    filas.push(["CREDITOS POR MARCA"], ["Marca", "N pedido", "Solicitado", "Aprobado", "Despachado", "Estado"], ...r.creditos.map(c => [c.marca, c.numPedido, c.solicitado, c.aprobado, c.despachado, c.estado]), []);
    filas.push(["CRONOGRAMA"], ["#", "Vence", "Programado", "Abonado", "Saldo", "Estado"], ...r.cuotas.map(c => [c.numCuota, c.fechaVencimiento, c.montoProgramado, c.pagado, c.saldo, c.estado]), []);
    filas.push(["PAGOS"], ["Fecha", "Cuota", "Metodo", "N op", "Importe", "Estado"], ...r.pagos.map(p => [p.fechaPago, p.numCuota, p.metodo, p.numOperacion, p.importe, p.estado]), []);
    filas.push(["DESPACHOS"], ["Despacho", "Fecha", "Marca", "Monto", "Estado"], ...pvFilasDespachosEstado(r.despachos).map(d => d.__subtotalDespacho ? ["", d.fecha, d.marca, d.monto, ""] : [Number(d.numeroGrupo ?? d.numero ?? 0), d.fecha, d.marca, d.monto, d.estado]));
    pvCSV(`estado-cuenta-${r.cliente.idCliente}-${todayISO()}.csv`, filas);
  }
  function pvFichaCompromiso(r) {
    const cuerpo = `<div class="hdr"><div><h1>DISTRIBUIDORA MUNDO ESCOLAR S.A.C.</h1><div class="sub">COMPROMISO DE PAGO · PREVENTA</div></div><div class="sub">${esc(r.preventa.nombre)}<br>${esc(r.preventa.codigo)}</div></div>
      <table><tbody><tr><th>Cliente</th><td>${esc(r.cliente.nombre)}</td><th>DNI/RUC</th><td>${esc(r.cliente.dni || "—")}</td></tr><tr><th>Teléfono</th><td>${esc(r.cliente.telefono || "—")}</td><th>Dirección</th><td>${esc(r.cliente.direccion || "—")}</td></tr><tr><th>Preventa</th><td>${esc(r.preventa.nombre)}</td><th>Vigencia</th><td>${esc(pvD(r.preventa.fechaInicio))} al ${esc(pvD(r.preventa.fechaFin))}</td></tr><tr><th>Vendedor</th><td>${esc(r.cliente.vendedor || "—")}</td><th>Línea de crédito</th><td>S/ ${num(r.cliente.lineaCredito).toFixed(2)}</td></tr></tbody></table>
      <h2>Créditos por marca</h2>${pvTablaImpresion(["Marca", "Solicitado", "Aprobado"], r.creditos.map(c => [c.marca, "S/ " + c.solicitado.toFixed(2), "S/ " + c.aprobado.toFixed(2)]), ["", "r", "r"])}
      <h2>Cronograma de pago</h2>${pvTablaImpresion(["#", "Vencimiento", "Monto", "Abonado", "Saldo"], r.cuotas.map(c => [c.numCuota, pvD(c.fechaVencimiento), "S/ " + c.montoProgramado.toFixed(2), "S/ " + c.pagado.toFixed(2), "S/ " + c.saldo.toFixed(2)]), ["", "", "r", "r", "r"])}
      <div><strong>Total aprobado:</strong> S/ ${num(r.totales.aprobado).toFixed(2)} · <strong>Total cobrado:</strong> S/ ${num(r.totales.cobrado).toFixed(2)} · <strong>Saldo pendiente:</strong> S/ ${num(r.totales.saldo).toFixed(2)}</div>
      <p class="muted">Me comprometo a cumplir con el cronograma de pago acordado con DISTRIBUIDORA MUNDO ESCOLAR S.A.C. Los montos y fechas aquí detallados son de mi conocimiento.</p>
      <div class="sign"><div>Firma del cliente<br>${esc(r.cliente.nombre)}</div><div>Firma responsable<br>Distribuidora Mundo Escolar S.A.C.</div></div>`;
    pvImprimir(`Compromiso de pago · ${r.cliente.nombre}`, cuerpo);
  }

  // ----- REPORTES -----
  const PV_REPORTES = { general: "Reporte general", conciliacion: "Conciliación por cliente", clientes: "Clientes participantes", creditos: "Créditos por marca", lineas: "Líneas de crédito", solapr: "Solicitado y aprobado", cronogramas: "Cronogramas", pendientes: "Cuotas pendientes", vencidas: "Cuotas vencidas", cobranzas: "Cobranzas", metodos: "Pagos por método", despachos: "Despachos", saldos: "Saldos pendientes", deudores: "Clientes con deuda", aldia: "Clientes al día" };
  // Ficha del cliente para todo reporte: primero los datos, debajo el reporte en si
  function pvFichaCliente(c, p) {
    const cc = c || {}, pp = p || {};
    return `<div class="admin-table-wrap" style="margin-bottom:10px"><table class="admin-table pv-ficha-cli">
      <thead><tr><th colspan="4">Datos del cliente</th></tr></thead>
      <tbody>
        <tr><th>Cliente</th><td><strong>${esc(cc.nombre || '')}</strong></td><th>DNI/RUC</th><td>${esc(cc.dni || '00000000')}</td></tr>
        <tr><th>Teléfono</th><td>${esc(cc.telefono || '—')}</td><th>Zona</th><td>${esc(cc.zona || '—')}</td></tr>
        <tr><th>Dirección</th><td colspan="3">${esc(cc.direccion || '—')}</td></tr>
        <tr><th>Vendedor</th><td>${esc(cc.vendedor || '—')}</td><th>Línea de crédito</th><td>${money(cc.lineaCredito)}</td></tr>
        <tr><th>Preventa</th><td>${esc(pp.nombre || '')} (${esc(pp.codigo || '')})</td><th>Vigencia</th><td>${esc(pvD(pp.fechaInicio))} al ${esc(pvD(pp.fechaFin))}</td></tr>
      </tbody></table></div>`;
  }
  function pvFichaClienteImpresion(c, p) {
    const cc = c || {}, pp = p || {};
    return `<table><tbody>
      <tr><th>Cliente</th><td><strong>${esc(cc.nombre || '')}</strong></td><th>DNI/RUC</th><td>${esc(cc.dni || '00000000')}</td></tr>
      <tr><th>Teléfono</th><td>${esc(cc.telefono || '—')}</td><th>Zona</th><td>${esc(cc.zona || '—')}</td></tr>
      <tr><th>Dirección</th><td colspan="3">${esc(cc.direccion || '—')}</td></tr>
      <tr><th>Vendedor</th><td>${esc(cc.vendedor || '—')}</td><th>Línea de crédito</th><td>${money(cc.lineaCredito)}</td></tr>
      <tr><th>Preventa</th><td>${esc(pp.nombre || '')} (${esc(pp.codigo || '')})</td><th>Vigencia</th><td>${esc(pvD(pp.fechaInicio))} al ${esc(pvD(pp.fechaFin))}</td></tr>
    </tbody></table>`;
  }
  async function pvRenderReportes() {
    const box = qs("#pv-sec-reportes"); if (!box) return;
    const cli = await API.preventaClientes({ pin: state.session.pin, idPreventa: state.pv.id });
    state.pv.clientes = cli?.clientes || [];
    box.innerHTML = `<div class="detail-head"><h3 style="margin:0">Reportes</h3></div>
      <div class="grid2" style="align-items:end">
        <div><label>1. Cliente</label><select id="pv-rep-cliente"><option value="">Selecciona el cliente…</option>${state.pv.clientes.map(c => `<option value="${esc(c.idCliente)}">${esc(c.nombre)} (${esc(c.idCliente)})</option>`).join("")}</select></div>
        <div><label>2. Tipo de reporte</label><select id="pv-rep-tipo">${Object.entries(PV_REPORTES).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join("")}</select></div>
      </div>
      <div class="item-actions mt"><button class="btn btn-primary" id="pv-rep-ver" type="button">Generar</button><button class="btn btn-light" id="pv-rep-print" type="button">Imprimir / PDF</button><button class="btn btn-light" id="pv-rep-excel" type="button">Excel (CSV)</button></div>
      <div id="pv-rep-out" class="mt"></div>`;
    qs("#pv-rep-cliente")?.addEventListener("change", () => {
      const t = qs("#pv-rep-tipo"); if (t) t.focus({ preventScroll: true });
    });
    qs("#pv-rep-ver")?.addEventListener("click", () => pvGenerarReporte().catch(e => pvMsg(e.message || String(e), "msg err", "#pv-msg2")));
    qs("#pv-rep-print")?.addEventListener("click", () => pvImprimirReporte());
    qs("#pv-rep-excel")?.addEventListener("click", () => pvExcelReporte());
  }
  async function pvGenerarReporte() {
    const idCliente = qs("#pv-rep-cliente")?.value || "";
    if (!idCliente) throw new Error("Primero elige el cliente del reporte.");
    const tipo = qs("#pv-rep-tipo")?.value || "general";
    showLoading(true);
    try {
      if (!state.pv.rep) { const r = await API.preventaReporteGeneral({ pin: state.session.pin, idPreventa: state.pv.id }); if (!r || !r.ok) throw new Error(r?.error || "No se pudo cargar el reporte."); state.pv.rep = r; }
      const d = state.pv.rep;
      const cli = (state.pv.clientes || []).find(c => String(c.idCliente) === String(idCliente)) || { idCliente, nombre: idCliente };
      // Todo el reporte es del cliente elegido (creditos, cuotas, pagos, despachos)
      const filtrado = {
        ...d,
        clientes: (d.clientes || []).filter(x => String(x.idCliente) === String(idCliente)),
        creditos: (d.creditos || []).filter(x => String(x.idCliente) === String(idCliente)),
        cuotas: (d.cuotas || []).filter(x => String(x.idCliente) === String(idCliente)),
        pagos: (d.pagos || []).filter(x => String(x.idCliente) === String(idCliente)),
        despachos: (d.despachos || []).filter(x => String(x.idCliente) === String(idCliente)),
      };
      const sum = (arr, k, cond) => arr.filter(cond || (() => true)).reduce((a, x) => a + Number(x[k] || 0), 0);
      const sol = sum(filtrado.creditos.filter(c => c.estado !== "ANULADO"), "montoSolicitado");
      const apr = sum(filtrado.creditos.filter(c => c.estado !== "ANULADO"), "montoAprobado");
      const cob = sum(filtrado.pagos.filter(p => p.estado === "ACTIVO"), "importe");
      const desp = sum(filtrado.despachos.filter(x => x.estado === "ACTIVO"), "monto");
      const prog = sum(filtrado.cuotas, "montoProgramado");
      filtrado.totales = { clientes: 1, solicitado: sol, aprobado: apr, cobrado: cob, despachado: desp, saldo: roundMoney(apr - cob), saldoAFavor: roundMoney(Math.max(0, cob - apr)), programado: prog };
      const rep = pvReporteData(tipo, filtrado);
      rep.titulo = `${rep.titulo} · ${cli.nombre}`;
      rep.cliente = cli; rep.preventa = d.preventa;
      state.pv.repActual = rep;
      const out = qs("#pv-rep-out");
      if (out) out.innerHTML = `<h3>${esc(rep.titulo)}</h3>${pvFichaCliente(cli, d.preventa)}${pvTabla(rep.headers, rep.rows, rep.aligns)}`;
    } finally { showLoading(false); }
  }
  function pvReporteData(tipo, d) {
    const t = d.totales || {};
    const clientes = d.clientes || [], creditos = d.creditos || [], cuotas = d.cuotas || [], pagos = d.pagos || [], despachos = d.despachos || [];
    if (tipo === "general") return { titulo: "Reporte general de la preventa", headers: ["Concepto", "Valor"], aligns: ["", "r"], rows: [["Preventa", `${d.preventa.nombre} (${d.preventa.codigo})`], ["Vigencia", `${pvD(d.preventa.fechaInicio)} al ${pvD(d.preventa.fechaFin)}`], ["Estado", d.preventa.estado], ["Clientes participantes", String(t.clientes)], ["Crédito solicitado", money(t.solicitado)], ["Crédito aprobado", money(t.aprobado)], ["Total cobrado", money(t.cobrado)], ["Saldo pendiente", money(t.saldo)], ["Saldo a favor", money(t.saldoAFavor)], ["Total despachado", money(t.despachado)], ["Cuotas programadas", money(t.programado)]] };
    if (tipo === "conciliacion") {
      const porCli = {};
      for (const c of clientes) porCli[c.idCliente] = { nombre: c.nombre, aprobado: c.aprobado, pagado: c.pagado, saldo: c.saldo, programado: 0, porCobrar: 0, vencidas: 0 };
      for (const q of cuotas) { const x = porCli[q.idCliente]; if (!x) continue; x.programado += q.montoProgramado; x.porCobrar += Math.max(0, q.saldo); if (q.vencida) x.vencidas++; }
      return { titulo: "Conciliación por cliente (aprobado → programado → cobrado)", headers: ["Cliente", "Aprobado", "Programado", "Por programar", "Cobrado", "Saldo", "Saldo cuotas", "Vencidas"], aligns: ["", "r", "r", "r", "r", "r", "r", "r"], rows: Object.values(porCli).map(x => [x.nombre, money(x.aprobado), money(x.programado), money(Math.max(0, x.aprobado - x.programado)), money(x.pagado), money(x.saldo), money(x.porCobrar), String(x.vencidas)]) };
    }
    if (tipo === "clientes") return { titulo: PV_REPORTES.clientes, headers: ["Cliente", "DNI/RUC", "Vendedor", "Línea", "Solicitado", "Aprobado", "Abonado", "Saldo"], aligns: ["", "", "", "r", "r", "r", "r", "r"], rows: clientes.map(c => [c.nombre, c.dni || "—", c.vendedor || "—", money(c.lineaCredito), money(c.solicitado), money(c.aprobado), money(c.pagado), money(c.saldo)]) };
    if (tipo === "creditos" || tipo === "solapr") return { titulo: PV_REPORTES[tipo], headers: ["Cliente", "Marca", "N° pedido", "Solicitado", "Aprobado", "Diferencia", "Estado"], aligns: ["", "", "", "r", "r", "r", ""], rows: creditos.map(c => [c.clienteNombre, c.marca, c.numPedido || "—", money(c.montoSolicitado), money(c.montoAprobado), money(c.diferencia), c.estado]) };
    if (tipo === "lineas") return { titulo: PV_REPORTES.lineas, headers: ["Cliente", "DNI/RUC", "Línea de crédito"], aligns: ["", "", "r"], rows: clientes.map(c => [c.nombre, c.dni || "—", money(c.lineaCredito)]) };
    if (tipo === "cronogramas") return { titulo: PV_REPORTES.cronogramas, headers: ["Cliente", "#", "Vence", "Programado", "Abonado", "Saldo", "Estado"], aligns: ["", "", "", "r", "r", "r", ""], rows: cuotas.map(c => [c.clienteNombre, String(c.numCuota), pvD(c.fechaVencimiento), money(c.montoProgramado), money(c.pagado), money(c.saldo), c.estado]) };
    if (tipo === "pendientes") return { titulo: PV_REPORTES.pendientes, headers: ["Cliente", "#", "Vence", "Programado", "Abonado", "Saldo", "Estado"], aligns: ["", "", "", "r", "r", "r", ""], rows: cuotas.filter(c => !["PAGADO", "SOBREPAGO"].includes(c.estado)).map(c => [c.clienteNombre, String(c.numCuota), pvD(c.fechaVencimiento), money(c.montoProgramado), money(c.pagado), money(c.saldo), c.estado]) };
    if (tipo === "vencidas") return { titulo: PV_REPORTES.vencidas, headers: ["Cliente", "#", "Vence", "Saldo", "Estado"], aligns: ["", "", "", "r", ""], rows: cuotas.filter(c => c.vencida).map(c => [c.clienteNombre, String(c.numCuota), pvD(c.fechaVencimiento), money(c.saldo), c.estado]) };
    if (tipo === "cobranzas") return { titulo: PV_REPORTES.cobranzas, headers: ["Fecha", "Cliente", "Cuota", "Método", "N° op.", "Importe", "Estado"], aligns: ["", "", "", "", "", "r", ""], rows: pagos.map(p => [pvD(p.fechaPago), p.clienteNombre, "#" + p.numCuota, p.metodo, p.numOperacion || "—", money(p.importe), p.estado]) };
    if (tipo === "metodos") { const m = {}; pagos.filter(p => p.estado === "ACTIVO").forEach(p => { m[p.metodo] = (m[p.metodo] || 0) + p.importe; }); return { titulo: PV_REPORTES.metodos, headers: ["Método", "Total"], aligns: ["", "r"], rows: Object.entries(m).map(([k, v]) => [k, money(v)]) }; }
    if (tipo === "despachos") return { titulo: PV_REPORTES.despachos, headers: ["Despacho", "Fecha", "Cliente", "Marca", "Monto", "Estado"], aligns: ["", "", "", "", "r", ""], rows: [...despachos].sort((a, b) => String(a.fecha || "").localeCompare(String(b.fecha || "")) || (Number(a.numeroGrupo ?? a.numero ?? 0) - Number(b.numeroGrupo ?? b.numero ?? 0))).map(x => [`DESPACHO ${Number(x.numeroGrupo ?? x.numero ?? 0)}`, pvD(x.fecha), x.clienteNombre, x.marca, money(x.monto), x.estado]) };
    if (tipo === "saldos" || tipo === "deudores") return { titulo: PV_REPORTES[tipo], headers: ["Cliente", "Aprobado", "Abonado", "Saldo"], aligns: ["", "r", "r", "r"], rows: clientes.filter(c => tipo === "saldos" ? c.saldo !== 0 : c.saldo > 0.009).map(c => [c.nombre, money(c.aprobado), money(c.pagado), money(c.saldo)]) };
    if (tipo === "aldia") return { titulo: PV_REPORTES.aldia, headers: ["Cliente", "Aprobado", "Abonado", "Saldo"], aligns: ["", "r", "r", "r"], rows: clientes.filter(c => c.saldo <= 0.009).map(c => [c.nombre, money(c.aprobado), money(c.pagado), money(c.saldo)]) };
    return { titulo: "Reporte", headers: ["Concepto"], rows: [] };
  }
  function pvImprimirReporte() {
    const rep = state.pv.repActual; if (!rep) { toast("Genera primero el reporte.", 3000); return; }
    pvImprimir(rep.titulo, `<div class="hdr"><div><h1>DISTRIBUIDORA MUNDO ESCOLAR S.A.C.</h1><div class="sub">${esc(rep.titulo)}</div></div><div class="sub">${esc(rep.preventa?.nombre || "")}<br>${esc(rep.preventa?.codigo || "")}</div></div>${pvFichaClienteImpresion(rep.cliente, rep.preventa)}${pvTablaImpresion(rep.headers, rep.rows, rep.aligns)}${firmasImpresion()}`);
  }
  function pvExcelReporte() {
    const rep = state.pv.repActual; if (!rep) { toast("Genera primero el reporte.", 3000); return; }
    const c = rep.cliente || {}, p = rep.preventa || {};
    pvCSV(`reporte-${String(rep.titulo).toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${todayISO()}.csv`, [
      ["DISTRIBUIDORA MUNDO ESCOLAR S.A.C."], ["Reporte", rep.titulo],
      ["Cliente", c.nombre || "", c.idCliente || ""], ["DNI/RUC", c.dni || "00000000"], ["Teléfono", c.telefono || ""],
      ["Dirección", c.direccion || ""], ["Zona", c.zona || ""], ["Vendedor", c.vendedor || ""], ["Línea de crédito", c.lineaCredito ?? ""],
      ["Preventa", p.nombre || "", p.codigo || ""], ["Vigencia", p.fechaInicio || "", p.fechaFin || ""], [],
      rep.headers, ...rep.rows
    ]);
  }

  // Descarga de paquetes del sistema (completo y en blanco para venta): se hace desde
  // Respaldos > Zona del admin maestro (botones btn-maestro-sistema / btn-maestro-venta).
  // El servidor arma el paquete en el momento copiando los archivos vivos, asi siempre va actualizado.
  
  // ----- CONFIGURACION, PERMISOS Y AUDITORIA -----
  async function pvRenderConfiguracion() {
    const box = qs("#pv-sec-configuracion"); const d = state.pv.detalle; if (!box || !d) return;
    const p = d.preventa;
    box.innerHTML = `<div class="detail-cols"><div class="detail-col">
        <div class="card"><h3>Datos de la preventa</h3>
          <div class="route-header"><div><span class="label">Código</span><div class="value">${esc(p.codigo)}</div></div><div><span class="label">Estado</span><div class="value">${pvBadge(p.estado)}</div></div><div><span class="label">Inicio</span><div class="value">${esc(pvD(p.fechaInicio))}</div></div><div><span class="label">Fin</span><div class="value">${esc(pvD(p.fechaFin))}</div></div><div class="full"><span class="label">Descripción</span><div class="value">${esc(p.descripcion || "—")}</div></div><div class="full"><span class="label">Observaciones</span><div class="value">${esc(p.observaciones || "—")}</div></div><div><span class="label">Creada por</span><div class="value">${esc(p.creadoPor || "—")}</div></div></div>
          ${state.pv.maestro ? `<div class="form-actions compact"><button class="btn btn-primary" id="pv-cfg-editar" type="button">Editar preventa</button></div>` : ""}
        </div>
      </div><div class="detail-col">
        ${state.pv.maestro ? `<div class="card"><h3>Permisos de administradores</h3><p class="muted small" style="margin-top:0">Ver viene marcado por defecto para todo administrador con el módulo PRE VENTAS habilitado; desmárcalo para <strong>denegarle</strong> esta preventa. Administrar permite registrar y editar (sin él solo consulta). Todo cambio queda auditado.</p><div id="pv-perm-list"><span class="muted small">Cargando…</span></div></div>` : ""}
        ${state.pv.maestro ? `<div class="card"><h3>Auditoría</h3><div id="pv-audit-list"><span class="muted small">Cargando…</span></div></div>` : ""}
      </div></div>`;
    qs("#pv-cfg-editar")?.addEventListener("click", () => pvFormPreventa(p));
    if (state.pv.maestro) {
      try {
        const r = await API.preventaPermisos({ pin: state.session.pin, idPreventa: state.pv.id });
        const list = qs("#pv-perm-list");
        if (list) list.innerHTML = (r?.usuarios || []).map(u => `<div class="item" style="margin-bottom:8px"><div class="item-head"><div><div class="item-name">${esc(u.nombre)}</div><div class="item-addr">${esc(u.idUsuario)}${u.puedeVerModulo ? "" : ' · <strong>sin acceso al módulo PRE VENTAS</strong> (actívaselo en Usuarios)'}</div></div><div class="item-actions"><label class="check"><input type="checkbox" data-pv-perm-ver="${esc(u.idUsuario)}" ${u.puedeVer ? "checked" : ""}> Ver</label><label class="check"><input type="checkbox" data-pv-perm-adm="${esc(u.idUsuario)}" ${u.puedeAdministrar ? "checked" : ""}> Administrar</label></div></div></div>`).join("") || '<span class="muted small">No hay administradores activos.</span>';
        qsa("[data-pv-perm-ver], [data-pv-perm-adm]", list || document).forEach(chk => chk.addEventListener("change", async () => {
          const idU = chk.getAttribute("data-pv-perm-ver") || chk.getAttribute("data-pv-perm-adm");
          const ver = !!qs(`[data-pv-perm-ver="${CSS.escape(idU)}"]`)?.checked;
          const adm = ver && !!qs(`[data-pv-perm-adm="${CSS.escape(idU)}"]`)?.checked;
          try {
            showLoading(true);
            const res = await API.preventaPermisoGuardar({ pin: state.session.pin, idPreventa: state.pv.id, idUsuario: idU, puedeVer: ver, puedeAdministrar: adm });
            if (!res || !res.ok) throw new Error(res?.error || "No se pudo guardar el permiso.");
            toast("Permiso actualizado");
          } catch (e) { toast(e.message || String(e), 4500); }
          finally { showLoading(false); }
        }));
      } catch (e) { const list = qs("#pv-perm-list"); if (list) list.innerHTML = `<div class="msg err">${esc(e.message || String(e))}</div>`; }
      try {
        const a = await API.preventaAuditoria({ pin: state.session.pin, idPreventa: state.pv.id });
        const box2 = qs("#pv-audit-list");
        if (box2) box2.innerHTML = (a?.auditoria || []).map(x => `<div class="item" style="margin-bottom:6px"><div class="item-name" style="font-size:13px">${esc(x.accion)}</div><div class="item-addr">${esc(fmtFechaLocal(x.fechaHora, true))} · ${esc(x.usuario)}</div><div class="muted small">${esc(x.detalle)}</div></div>`).join("") || '<span class="muted small">Sin movimientos.</span>';
      } catch (e) { const box2 = qs("#pv-audit-list"); if (box2) box2.innerHTML = `<div class="msg err">${esc(e.message || String(e))}</div>`; }
    }
  }

  // ===== Estado de cuenta del cliente (deudas + abonos cronologicos con saldo corrido, imprimible) =====
  let _cuentaData = null;
  async function openEstadoCuenta(idCliente) {
    if (!idCliente) return;
    try {
      showLoading(true);
      const res = await API.clienteEstadoCuenta({ pin: state.session.pin, idCliente });
      if (!res || !res.ok) throw new Error(res?.error || "No se pudo cargar el estado de cuenta.");
      _cuentaData = res;
      const body = qs("#cuenta-body");
      if (!body) return;
      if (res.sinPermiso) {
        body.innerHTML = `<div class="msg err">No tienes permiso para ver deudas. Contacta al administrador.</div>`;
      } else {
        const cli = res.cliente || {};
        const puedeBorrarDeuda = !!(state.session?.usuario?.esAdminMaestro || state.session?.usuario?.puedeEliminarDeudas);
        const evRows = (res.eventos || []).map(e => `
          <div class="item" style="margin:0 0 8px"><div class="item-head"><div>
            <div class="item-name">${e.tipo === 'DEUDA' ? 'Deuda generada' : 'Abono de deuda'} <span class="muted small">· ${esc(e.idDeuda || '')}${e.idRuta ? ` · ${esc(e.idRuta)}` : ''}</span></div>
            <div class="item-addr">${esc(fmtFechaLocal(e.fechaHora, true))} · Usuario: <strong>${esc(e.usuario || '-')}</strong>${e.tipo === 'ABONO' ? ` · Ef ${money(e.efectivo || 0)} · Ya ${money(e.yape || 0)} · Tr ${money(e.transferencia || 0)}${e.vendedor ? ` · Vendedor: <strong>${esc(e.vendedor)}</strong>` : ''}` : ''}${e.vencimiento ? ` · Vence: ${esc(fmtFechaCorta(e.vencimiento))}` : ''}${e.tipo === 'DEUDA' && e.vendedor ? ` · Vendedor: <strong>${esc(e.vendedor)}</strong>` : ''}</div>
            ${e.observacion ? `<div class="muted small obs-strong"><strong>${esc(e.observacion)}</strong></div>` : ''}
          </div><div style="text-align:right"><div><strong class="${e.monto >= 0 ? 'text-danger' : 'text-success'}">${e.monto >= 0 ? '+' : '−'} ${money(Math.abs(e.monto))}</strong></div><div class="muted small">Saldo: <strong>${money(e.saldoResultante || 0)}</strong></div>${e.tipo === 'DEUDA' ? `<div class="muted small">Pendiente: <strong>${money(e.saldoActual ?? 0)}</strong></div>${puedeBorrarDeuda && Math.abs(num(e.saldoActual) - num(e.montoOriginal)) < 0.011 && String(e.estadoDeuda || '').toUpperCase() !== 'ANULADA' ? `<button type="button" class="btn btn-danger btn-small" style="margin-top:4px" data-del-deuda-cuenta="${esc(e.idDeuda)}" data-monto="${esc(e.montoOriginal)}">Eliminar</button>` : ""}` : ""}</div></div></div>`).join("") || `<div class="muted">Sin movimientos de deuda registrados.</div>`;
        const movRows = (res.movimientos || []).slice(0, 30).map(m => `<div class="item" style="margin:0 0 8px"><div class="item-head"><div><div class="item-name">${esc(m.tipo || '-')} <span class="muted small">· ${esc(m.resultado || '')}</span></div><div class="item-addr">${esc(fmtFechaLocal(m.fechaHora, true))} · Usuario: <strong>${esc(m.usuario || '-')}</strong> · ${money(m.montoAplicado || 0)}${m.idDeuda ? ` · ${esc(m.idDeuda)}` : ''}${m.idRuta ? ` · ${esc(m.idRuta)}` : ''}</div></div></div></div>`).join("");
        body.innerHTML = `
          <div class="card" style="margin-bottom:10px">
            <div class="item-name" style="font-size:17px">${esc(cli.nombre || idCliente)}</div>
            <div class="item-addr">${esc(cli.idCliente || idCliente)}${cli.direccion ? ` · ${esc(cli.direccion)}` : ''}${cli.zona ? ` · ${esc(cli.zona)}` : ''}${cli.telefono ? ` · Tel: ${esc(cli.telefono)}` : ''}${cli.vendedorNombre ? ` · Vendedor: <strong>${esc(cli.vendedorNombre)}</strong>` : ''}</div>
            <div class="item-addr" style="margin-top:6px;font-size:15px">Saldo pendiente actual: <strong class="${(res.saldoActual || 0) > 0 ? 'text-danger' : 'text-success'}">${money(res.saldoActual || 0)}</strong></div>
            <div class="muted small" style="margin-top:4px">Generado: ${money(res.totales?.generado || 0)} · Abonado: ${money(res.totales?.abonado || 0)} · ${res.eventos?.length || 0} movimiento(s) de deuda</div>
          </div>
          <h4 style="margin:12px 0 8px">Deudas y abonos (cronológico)</h4>
          ${evRows}
          <div id="cuenta-pv-block" class="mt"></div>
          <h4 style="margin:16px 0 8px">Todos los movimientos del cliente (últimos 30)</h4>
          ${movRows || `<div class="muted">Sin movimientos.</div>`}`;
        // Control completo en el mismo detalle: cuotas PRE VENTAS pendientes del cliente
        cargarDeudasVigentesCliente(idCliente).then(dv => {
          const bloque = qs("#cuenta-pv-block"); if (!bloque) return;
          const prevs = dv?.preventas || [];
          if (!prevs.length) { bloque.innerHTML = ""; return; }
          bloque.innerHTML = `<div class="card" style="margin:0"><h3 style="margin-bottom:6px">Deudas PRE VENTAS</h3>` + prevs.map(p => `
            <div class="muted small" style="margin:6px 0 2px"><strong>${esc(p.codigo || "PRE VENTAS")}</strong> · ${esc(p.nombre || "")} · ${money(p.total)}${p.vendedor ? ` · Vendedor: <strong>${esc(p.vendedor)}</strong>` : ""}</div>
            ${p.cuotas.map(c => `<div class="item" style="margin:0 0 6px"><div class="item-head"><div><div class="item-name">Cuota #${esc(c.numCuota)}${c.vencida ? ' <span class="badge st-RECHAZADO">VENCIDA</span>' : ''}</div><div class="item-addr">Vence: ${esc(fmtFechaCorta(c.fechaVencimiento) || "-")} · Programado: ${money(c.montoProgramado)} · Abonado: ${money(c.pagado)}</div></div><span class="badge st-CREDITO">Saldo ${money(c.saldo)}</span></div></div>`).join("")}`).join("")
            + `<div class="mt"><strong>Total PRE VENTAS pendiente: ${money(dv.totalPreventa)}</strong></div></div>`;
        }).catch(() => { const bloque = qs("#cuenta-pv-block"); if (bloque) bloque.innerHTML = ""; });
      }
      qsa("[data-del-deuda-cuenta]", body).forEach(b => b.addEventListener("click", async () => {
        const idDeuda = b.getAttribute("data-del-deuda-cuenta");
        const montoD = num(b.getAttribute("data-monto"));
        const pin = await openPinConfirm({ title: "Eliminar deuda", text: `Se eliminará la deuda ${idDeuda} por S/ ${montoD.toFixed(2)}.\n\nSolo se permite si NO tiene abonos ni pedido vinculado (para no perder historial); el borrado queda con constancia en Movimientos. Esta acción no se puede deshacer.`, okLabel: "Sí, eliminar deuda" });
        if (!pin) return;
        try {
          showLoading(true);
          const r = await API.adminDeleteDeuda({ pin: state.session.pin, idDeuda, confirmPin: pin });
          if (!r || !r.ok) throw new Error(r?.error || "No se pudo eliminar la deuda.");
          toast("Deuda eliminada");
          _dvCache = {};
          if (state.admin?.section === "deudas") { loadAdminDeudas({ silent: true }); loadAdminMovimientos({ silent: true }); }
          await openEstadoCuenta(idCliente);
        } catch (e) { toast(e.message || String(e), 5500); }
        finally { showLoading(false); }
      }));
      showLayer("cuenta-modal");
      const mb = qs("#cuenta-modal .modal-body"); if (mb) mb.scrollTop = 0;
    } catch (e) { toast(e.message || String(e), 4500); }
    finally { showLoading(false); }
  }
  function closeCuentaModal() { hideLayer("cuenta-modal"); }

  function printEstadoCuenta(data) {
    if (!data || !data.cliente) { toast("Abre primero el estado de cuenta de un cliente.", 3000); return; }
    const cli = data.cliente || {};
    const rows = (data.eventos || []).map((e, i) => `<tr>
      <td class="c">${i + 1}</td>
      <td class="c">${esc(fmtFechaLocal(e.fechaHora, true) || "-")}</td>
      <td><strong>${e.tipo === 'DEUDA' ? 'Deuda generada' : 'Abono de deuda'}</strong><div class="sm">${esc(e.idDeuda || "-")}${e.idRuta ? ` · ${esc(e.idRuta)}` : ""}</div></td>
      <td>${e.tipo === 'ABONO' ? `Ef ${money(e.efectivo || 0)} · Ya ${money(e.yape || 0)} · Tr ${money(e.transferencia || 0)}${e.vendedor ? ` · Vend: ${esc(e.vendedor)}` : ''}` : ((e.vencimiento ? `Vence: ${esc(fmtFechaCorta(e.vencimiento))}` : "-") + (e.vendedor ? ` · Vend: ${esc(e.vendedor)}` : ""))}</td>
      <td class="r"><strong>${e.monto >= 0 ? '+' : '−'} ${money(Math.abs(e.monto))}</strong></td>
      <td class="r"><strong>${money(e.saldoResultante || 0)}</strong></td>
      <td>${esc(e.usuario || "-")}</td>
    </tr>`).join("");
    const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Estado de cuenta - ${esc(cli.nombre || '')}</title>
      <style>
        @page { size: A4 landscape; margin: 10mm; }
        *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
        body{font-family:Arial,Helvetica,sans-serif;color:#111;margin:0;font-size:9.5pt;line-height:1.35;font-variant-numeric:tabular-nums}
        h1{margin:0;font-size:17pt} h2{margin:2pt 0 0;font-size:10pt;color:#444;font-weight:normal}
        .meta{display:flex;flex-wrap:wrap;gap:4pt 14pt;margin:8pt 0 10pt;font-size:9.5pt}
        table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:9pt}
        thead{display:table-header-group}
        th,td{border:0.6pt solid #333;padding:3pt 4pt;vertical-align:top;overflow-wrap:anywhere}
        th{background:#f2f2f2;font-size:8.5pt;text-align:left;hyphens:auto;-webkit-hyphens:auto}
        tbody tr{break-inside:avoid}
        .c{text-align:center} .r{text-align:right} .sm{font-size:8pt;color:#222;margin-top:1.5pt;line-height:1.3}
        .totals{margin-top:8pt;font-size:9.5pt;display:flex;justify-content:space-between;gap:12pt;flex-wrap:wrap}
        .foot{margin-top:10pt;font-size:9pt;display:flex;justify-content:space-between;gap:12pt;flex-wrap:wrap}
        .signs{display:flex;gap:20mm;margin-top:18mm}
        .sign{border-top:0.8pt solid #333;width:62mm;padding-top:3pt;font-size:9pt;break-inside:avoid}
        @media screen{body{margin:16px}}
        @media print{.noprint{display:none}}
      </style></head><body>
      <div class="noprint" style="margin-bottom:10px"><button onclick="window.print()" style="padding:8px 14px">Imprimir / Guardar PDF</button></div>
      <h1>DISTRIBUIDORA MUNDO ESCOLAR S.A.C.</h1><h2 style="margin-top:2pt">Estado de cuenta</h2>
      <h2>Deudas y abonos del cliente en orden cronológico, con saldo corrido y usuario responsable de cada movimiento.</h2>
      <div class="meta"><div><strong>Cliente:</strong> ${esc(cli.nombre || "-")}</div><div><strong>ID:</strong> ${esc(cli.idCliente || "-")}</div><div><strong>Dirección:</strong> ${esc(cli.direccion || "-")}</div><div><strong>Zona:</strong> ${esc(cli.zona || "-")}</div><div><strong>Teléfono:</strong> ${esc(cli.telefono || "-")}</div><div><strong>Vendedor:</strong> ${esc(cli.vendedorNombre || "-")}</div></div>
      <table><colgroup><col style="width:4%"><col style="width:16%"><col style="width:23%"><col style="width:22%"><col style="width:11%"><col style="width:12%"><col style="width:12%"></colgroup><thead><tr><th class="c">#</th><th class="c">Fecha y hora</th><th>Concepto</th><th>Detalle</th><th class="r">Monto</th><th class="r">Saldo</th><th>Usuario</th></tr></thead><tbody>${rows || `<tr><td colspan="7" class="c">Sin movimientos de deuda</td></tr>`}</tbody></table>
      <div class="totals"><div><strong>Total generado: ${money(data.totales?.generado || 0)}</strong></div><div><strong>Total abonado: ${money(data.totales?.abonado || 0)}</strong></div><div><strong>Saldo pendiente actual: ${money(data.saldoActual || 0)}</strong></div></div>
      <div class="foot"><div><strong>Generado:</strong> ${esc(fmtFechaLocal(new Date().toISOString(), true))}</div></div>
      <div class="signs"><div class="sign">Firma del cliente</div><div class="sign">Firma responsable</div></div>
      </body></html>`;
    const w = window.open("", "_blank");
    if (!w) { toast("Permite ventanas emergentes para imprimir el estado de cuenta.", 4000); return; }
    w.document.open(); w.document.write(html); w.document.close(); w.focus();
  }

  // ===== Registrar deuda anterior (modal: admin busca cliente; repartidor desde Deudores, cliente fijo) =====
  let _dmClienteId = "";
  async function closeDeudaModal(opts = {}) {
    const forzar = opts === true || opts?.force === true;
    if (!forzar && _modalesSucios.has("deuda-modal")) {
      const descartar = await confirmarDescarte("¿Cerrar y perder lo que llenaste?", "Hay datos sin guardar en el registro de deuda. Si cierras ahora se perderán. Puedes seguir editando o descartar los cambios.");
      if (!descartar) return false;
    }
    _modalesSucios.delete("deuda-modal");
    hideLayer("deuda-modal");
    return true;
  }
  async function openDeudaModal(opts = {}) {
    if (!qs("#deuda-modal")) return;
    _dmClienteId = String(opts.idCliente || "");
    const msg = qs("#dm-msg"); if (msg) { msg.textContent = ""; msg.className = "msg"; }
    const inp = qs("#dm-cliente"), hid = qs("#dm-idcliente"), montoEl = qs("#dm-monto"), obsEl = qs("#dm-obs");
    const fO = qs("#dm-fecha-origen"), fV = qs("#dm-fecha-vence");
    const hoyD = todayISO(); const mas7 = new Date(hoyD + "T12:00:00Z"); mas7.setUTCDate(mas7.getUTCDate() + 7);
    if (fO) fO.value = hoyD;
    if (fV) fV.value = mas7.toISOString().slice(0, 10);
    if (montoEl) montoEl.value = "";
    if (obsEl) obsEl.value = "";
    const sug = qs("#dm-suggestions"); if (sug) { sug.classList.add("hidden"); sug.innerHTML = ""; }
    // Cliente nuevo registrable aqui mismo (solo admin y cuando no viene un cliente fijo)
    const wrapN = qs("#dm-nuevo-wrap"); if (wrapN) wrapN.classList.toggle("hidden", !state.isAdmin || !!_dmClienteId);
    // (el cliente nuevo se registra con el modalito de alta rapida; no hay campos dm-nc-* en el HTML)
    // Vendedor responsable: se guarda con la deuda (según su fecha de origen) y se preselecciona el del cliente
    await llenarSelectVendedores("dm-vendedor");
    if (_dmClienteId) {
      let nombre = opts.clienteNombre || "";
      if (!nombre) { const c = getAdminClienteById(_dmClienteId); if (c) nombre = c.nombre || ""; }
      if (!nombre) nombre = (state.deudores || []).find(x => String(x.idCliente) === _dmClienteId)?.clienteNombre || "";
      if (inp) { inp.value = nombre; inp.readOnly = true; }
      if (hid) hid.value = _dmClienteId;
      const cSel = getAdminClienteById(_dmClienteId);
      const sv = qs("#dm-vendedor");
      if (cSel?.idVendedor && sv && !sv.value) sv.value = cSel.idVendedor;
    } else {
      if (inp) { inp.value = ""; inp.readOnly = false; }
      if (hid) hid.value = "";
    }
    _modalesSucios.delete("deuda-modal");
    showLayer("deuda-modal");
    setTimeout(() => { (montoEl || inp)?.focus({ preventScroll: true }); }, 80);
    if (!_dmClienteId && state.isAdmin && (!adminClientesCache || !adminClientesCache.length)) { try { await loadAdminClientes({ silent: true }); } catch (e) {} }
  }

  function printDeudoresReport(deudas) {
    const list = Array.isArray(deudas) ? deudas : [];
    if (!list.length) { toast("No hay deudas cargadas para imprimir.", 3000); return; }
    const rows = list.map((d,i)=>`<tr>
      <td class="c">${i+1}</td>
      <td><strong>${esc(d.clienteNombre||"-")}</strong><div class="sm">ID: ${esc(d.idCliente||"-")}</div><div class="sm">${esc(d.direccion||d.zona||"")}</div>${d.telefono?`<div class="sm">Tel: ${esc(d.telefono)}</div>`:""}</td>
      <td>${esc(d.vendedorNombre||"Sin vendedor")}</td>
      <td class="c">${esc(fmtFechaCorta(d.fechaOrigen) || "-")}</td>
      <td class="c">${esc(fmtFechaCorta(d.fechaVencimiento) || "-")}</td>
      <td class="r">S/ ${Number(d.montoOriginal||0).toFixed(2)}</td>
      <td class="r"><strong>S/ ${Number(d.saldoPendiente||0).toFixed(2)}</strong></td>
      <td>${esc(d.idRutaOrigen||"-")}</td>
      <td class="write"></td>
    </tr>`).join("");
    const total = list.reduce((a,d)=>a+Number(d.saldoPendiente||0),0);
    const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Reporte de Deudores</title>
      <style>
        @page { size: A4 landscape; margin: 10mm; }
        *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
        body{font-family:Arial,Helvetica,sans-serif;color:#111;margin:0;font-size:9.5pt;line-height:1.35;font-variant-numeric:tabular-nums}
        h1{margin:0;font-size:17pt}h2{margin:2pt 0 0;font-size:10pt;color:#444;font-weight:normal}
        .meta{display:flex;gap:4pt 14pt;flex-wrap:wrap;margin:8pt 0 10pt;font-size:9.5pt}
        table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:9pt}
        thead{display:table-header-group}
        th,td{border:0.6pt solid #333;padding:3pt 4pt;vertical-align:top;overflow-wrap:anywhere}
        th{background:#f2f2f2;font-size:8.5pt;text-align:left;hyphens:auto;-webkit-hyphens:auto}
        tbody tr{break-inside:avoid}
        .c{text-align:center}.r{text-align:right}
        .sm{font-size:8pt;color:#222;margin-top:1.5pt;line-height:1.3}
        .write{height:11mm}
        @media screen{body{margin:16px}}
        @media print{.noprint{display:none}}
      </style></head><body>
      <div class="noprint" style="margin-bottom:10px"><button onclick="window.print()" style="padding:8px 14px">Imprimir / Guardar PDF</button></div>
      <h1>DISTRIBUIDORA MUNDO ESCOLAR S.A.C.</h1><h2 style="margin-top:2pt">Reporte de deudores</h2><h2>Clientes con saldo pendiente, vendedor asignado y detalle de deuda</h2>
      <div class="meta"><div><strong>Fecha:</strong> ${esc(fmtFechaCorta(todayISO()))}</div><div><strong>Registros:</strong> ${list.length}</div><div><strong>Saldo total: S/ ${total.toFixed(2)}</strong></div></div>
      <table><colgroup><col style="width:4%"><col style="width:26%"><col style="width:12%"><col style="width:10%"><col style="width:10%"><col style="width:10%"><col style="width:10%"><col style="width:9%"><col style="width:9%"></colgroup><thead><tr><th class="c">#</th><th>Cliente / Dirección</th><th>Vendedor</th><th class="c">Origen</th><th class="c">Vence</th><th class="r">Original</th><th class="r">Saldo</th><th>Ruta</th><th>Obs. cobro</th></tr></thead><tbody>${rows}</tbody></table>
      ${firmasImpresion()}
      </body></html>`;
    const w = window.open("", "_blank");
    if (!w) { toast("Permite ventanas emergentes para imprimir el reporte.", 4000); return; }
    w.document.open(); w.document.write(html); w.document.close(); w.focus();
  }
  // Cierre de caja diario imprimible: rutas de la fecha + caja registrada hoy por movimientos
  function printCierreCaja(cierre) {
    const c = cierre || state.admin?.cierre;
    if (!c) { toast("Primero carga el Resumen del día.", 3500); return; }
    const fechaTxt = fmtFechaCorta(c.fecha || todayISO());
    const t = c.totales || {};
    const cob = c.cobrosHoy || {};
    const rows = (c.rutas || []).map((r, i) => `<tr><td class="c">${i + 1}</td><td><strong>${esc(r.conductor)}</strong> · ${esc(r.hoja || r.idRuta)}<div class="sm">${esc(r.idRuta)} · ${esc(r.estado || "")}</div></td><td class="r">S/ ${num(r.montoPedidos).toFixed(2)}</td><td class="r">S/ ${num(r.pagadoPedidos).toFixed(2)}</td><td class="r">S/ ${num(r.cobroDeudas).toFixed(2)}</td><td class="r">S/ ${num(r.autoventa).toFixed(2)}</td><td class="r">S/ ${num(r.efectivo).toFixed(2)}</td><td class="r">S/ ${num(r.yape).toFixed(2)}</td><td class="r">S/ ${num(r.transferencia).toFixed(2)}</td><td class="r tot-cell"><strong>S/ ${num(r.totalRuta).toFixed(2)}</strong></td></tr>`).join("");
    const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Cierre de caja ${esc(c.fecha || "")}</title>
      <style>
        @page { size: A4 landscape; margin: 10mm; }
        *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
        body{font-family:Arial,Helvetica,sans-serif;color:#111;margin:0;font-size:9.5pt;line-height:1.35;font-variant-numeric:tabular-nums}
        h1{margin:0;font-size:17pt} h2{margin:2pt 0 0;font-size:10pt;color:#444;font-weight:normal}
        .meta{display:flex;flex-wrap:wrap;gap:4pt 14pt;margin:8pt 0 10pt;font-size:9.5pt}
        table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:9pt}
        thead{display:table-header-group}
        th,td{border:0.6pt solid #333;padding:3pt 4pt;vertical-align:top;overflow-wrap:anywhere}
        th{background:#f2f2f2;font-size:8.5pt;text-align:left}
        tbody tr{break-inside:avoid}
        .c{text-align:center} .r{text-align:right} .sm{font-size:8pt;color:#222;margin-top:1.5pt;line-height:1.3}
        .tot-cell{font-weight:700}
        .foot{margin-top:10pt;font-size:9pt;display:flex;justify-content:space-between;gap:12pt;flex-wrap:wrap}
        .totals{margin-top:8pt;font-size:9.5pt;display:flex;justify-content:space-between;gap:12pt;flex-wrap:wrap}
        .sign{margin-top:18mm;border-top:0.8pt solid #333;width:62mm;padding-top:3pt;font-size:9pt;break-inside:avoid}
        @media screen{body{margin:16px}}
        @media print{.noprint{display:none}}
      </style></head><body>
      <div class="noprint" style="margin-bottom:10px"><button onclick="window.print()" style="padding:8px 14px">Imprimir / Guardar PDF</button></div>
      <h1>DISTRIBUIDORA MUNDO ESCOLAR S.A.C.</h1><h2 style="margin-top:2pt">Cierre de caja diario</h2>
      <h2>Control por ruta de la fecha y caja registrada hoy (pagos, cobros de deuda y autoventa).</h2>
      <div class="meta"><div><strong>Fecha:</strong> ${esc(fechaTxt)}</div><div><strong>Rutas:</strong> ${(c.rutas || []).length}</div><div><strong>Generado:</strong> ${esc(fmtFechaLocal(new Date().toISOString(), true))}</div></div>
      <h2 style="margin-top:10pt"><strong>POR RUTA DE LA FECHA</strong></h2>
      <table><colgroup><col style="width:4%"><col style="width:22%"><col style="width:11%"><col style="width:11%"><col style="width:10%"><col style="width:10%"><col style="width:9%"><col style="width:9%"><col style="width:9%"><col style="width:11%"></colgroup><thead><tr><th class="c">#</th><th>Repartidor / hoja</th><th class="r">Monto pedidos</th><th class="r">Pagado pedidos</th><th class="r">Cobro deudas</th><th class="r">Autoventa</th><th class="r">Efectivo</th><th class="r">Yape</th><th class="r">Transferencia</th><th class="r">Total ruta</th></tr></thead><tbody>${rows || `<tr><td colspan="10" class="c">Sin rutas en la fecha</td></tr>`}<tr><td colspan="2"><strong>TOTAL RUTAS DEL DÍA</strong></td><td class="r tot-cell"><strong>S/ ${num(t.montoPedidos).toFixed(2)}</strong></td><td class="r tot-cell"><strong>S/ ${num(t.pagadoPedidos).toFixed(2)}</strong></td><td class="r tot-cell"><strong>S/ ${num(t.cobroDeudas).toFixed(2)}</strong></td><td class="r tot-cell"><strong>S/ ${num(t.autoventa).toFixed(2)}</strong></td><td class="r tot-cell"><strong>S/ ${num(c.rutas?.reduce((a,r)=>a+num(r.efectivo),0)).toFixed(2)}</strong></td><td class="r tot-cell"><strong>S/ ${num(c.rutas?.reduce((a,r)=>a+num(r.yape),0)).toFixed(2)}</strong></td><td class="r tot-cell"><strong>S/ ${num(c.rutas?.reduce((a,r)=>a+num(r.transferencia),0)).toFixed(2)}</strong></td><td class="r tot-cell"><strong>S/ ${num(t.totalRutas).toFixed(2)}</strong></td></tr></tbody></table>
      <h2 style="margin-top:14pt"><strong>CAJA DEL DÍA (cobros registrados en la fecha)</strong></h2>
      <div class="totals"><div><strong>Pagos de pedidos: S/ ${num(cob.pagosPedidos).toFixed(2)}</strong></div><div><strong>Cobro de deudas: S/ ${num(cob.cobroDeudas).toFixed(2)}</strong></div><div><strong>Autoventa neto: S/ ${num(cob.autoventaNeta).toFixed(2)}</strong></div><div><strong>TOTAL CAJA DEL DÍA: S/ ${num(cob.total).toFixed(2)}</strong></div></div>
      <div class="totals"><div>Efectivo: S/ ${num(cob.efectivo).toFixed(2)}</div><div>Yape: S/ ${num(cob.yape).toFixed(2)}</div><div>Transferencia: S/ ${num(cob.transferencia).toFixed(2)}</div></div>
      <div class="sm" style="margin-top:4pt">Nota: la caja del día incluye cobros de deudas de días anteriores registrados hoy, por eso puede diferir del total por rutas de la fecha. El monto de pedidos es el valor vendido de la fecha (cobrado o por cobrar).</div>
      <div class="foot"><div><strong>Generado:</strong> ${esc(fmtFechaLocal(new Date().toISOString(), true))}</div></div>
      ${firmasImpresion()}
      </body></html>`;
    const w = window.open("", "_blank");
    if (!w) { toast("Permite ventanas emergentes para imprimir el cierre.", 4000); return; }
    w.document.open(); w.document.write(html); w.document.close();
    w.focus();
  }

  function printRouteSheet(route, entregas) {
    const r = route || state.route || {};
    const ents = Array.isArray(entregas) ? entregas : (state.entregas || []);
    const fecha = fmtFechaCorta(r.fecha || todayISO());
    const conductor = esc(r.conductor || "-");
    const idRuta = esc(r.idRuta || "-");
    const hoja = esc(r.hoja || "");
    const showAg = true; // mostrar detalle para admin y repartidor
    const rows = ents.map((e,i) => {
      const agItems = Array.isArray(e.agregados) ? e.agregados : [];
      const baseB = Number(e.baseBultos ?? e.totB ?? 0);
      const baseM = Number(e.baseMonto ?? e.montoCobrar ?? e.totMont ?? 0);
      const totalB = Number(e.totB ?? baseB);
      const totalM = Number(e.montoCobrar ?? e.totMont ?? baseM);
      let detalle = `<div class="sm"><strong>Total: ${esc(totalB)} bultos / S/ ${totalM.toFixed(2)}</strong></div>`;
      if (showAg) {
        detalle = `<div class="sm"><strong>Original: ${esc(baseB)} bultos / S/ ${baseM.toFixed(2)}</strong></div>`;
        if (agItems.length) {
          detalle += `<div class="sm"><strong>Agregados:</strong></div><ul class="ag-print">${agItems.map((a,idx)=>`<li>${esc(a.desc||`Agregado ${idx+1}`)}: ${esc(Number(a.bultos||0))} bultos / S/ ${Number(a.monto||0).toFixed(2)}</li>`).join("")}</ul>`;
        } else {
          detalle += `<div class="sm">Sin agregados</div>`;
        }
        if (num(e.ajusteMonto)) detalle += `<div class="sm"><strong>Monto inicial del pedido: S/ ${(totalM - num(e.ajusteMonto)).toFixed(2)}</strong></div><div class="sm"><strong>${e.ajusteTipo === 'CORRECCION' ? 'Corrección de precio' : 'Descuento/reclamo'}: ${num(e.ajusteMonto) > 0 ? '+' : '−'}S/ ${Math.abs(num(e.ajusteMonto)).toFixed(2)}</strong>${e.ajusteMotivo ? ` — Motivo: ${esc(e.ajusteMotivo)}` : ""}</div>`;
        if (num(e.vueltoMonto)) detalle += `<div class="sm">Pagó con S/ ${e.recibidoEfectivo != null ? num(e.recibidoEfectivo).toFixed(2) : '—'} · <strong>Vuelto S/ ${num(e.vueltoMonto).toFixed(2)}${e.vueltoVia ? ' ' + esc(VUELTO_VIA_LABEL[e.vueltoVia] || e.vueltoVia) : ''}</strong>${e.vueltoNota ? ` — ${esc(e.vueltoNota)}` : ""}</div>`;
        detalle += `<div class="sm"><strong>${num(e.ajusteMonto) ? 'Monto final a cobrar' : 'Total'}: ${num(e.ajusteMonto) ? '' : `${esc(totalB)} bultos / `}S/ ${totalM.toFixed(2)}</strong></div>`;
      }
      const zona = e.zona ? ` | Zona: ${esc(e.zona)}` : '';
      const tel = e.telefono ? ` | Tel: ${esc(e.telefono)}` : '';
      const vend = e.vend ? `<div class="sm"><strong>Vendedor: ${esc(e.vend)}</strong></div>` : `<div class="sm"><strong>Vendedor:</strong> -</div>`;
      const ef = Number(e.efectivo||0), ya = Number(e.yape||0), trf = Number(e.transferencia||0);
      const hasPay = (ef+ya+trf) > 0;
      return `<tr>
        <td class="c">${i+1}</td>
        <td><div><strong>${esc(e.cliente||"-")}</strong>${e.esSoloCobro ? ' <strong>· SOLO COBRO</strong>' : ''}</div><div class="sm">${esc(e.direccion||"-")}${zona}${tel}</div>${vend}<div class="sm">ID: ${esc(e.idCliente||"-")}</div>${e.observacion?`<div class="sm obs-print">OBS.: ${esc(e.observacion)}</div>`:""}</td>
        <td>${detalle}</td>
        <td class="c tot-cell"><strong>${esc(totalB)}</strong></td>
        <td class="r tot-cell"><strong>S/ ${totalM.toFixed(2)}</strong></td>
        <td class="write r">${hasPay && ef?`S/ ${ef.toFixed(2)}`:""}</td>
        <td class="write r">${hasPay && ya?`S/ ${ya.toFixed(2)}`:""}</td>
        <td class="write r">${hasPay && trf?`S/ ${trf.toFixed(2)}`:""}</td>
        <td class="write r">${hasPay ? `<strong>S/ ${(ef+ya+trf).toFixed(2)}</strong>` : ""}</td>
      </tr>`;
    }).join("");
    const totalMonto = ents.reduce((a,e)=>a+Number(e.montoCobrar ?? e.totMont ?? 0),0);
    const totalEf = ents.reduce((a,e)=>a+Number(e.efectivo||0),0);
    const totalYa = ents.reduce((a,e)=>a+Number(e.yape||0),0);
    const totalTr = ents.reduce((a,e)=>a+Number(e.transferencia||0),0);
    const totalPag = totalEf+totalYa+totalTr;
    const totalCobro = ents.reduce((a,e)=>a+Number(e.cobroDeudaEfectivo||0)+Number(e.cobroDeudaYape||0)+Number(e.cobroDeudaTransferencia||0),0);
    const avTotalesP = (r.autoventa?.totales) || (state.autoventa?.totales) || {};
    const avTotalPrint = Number(avTotalesP.totalVendido || 0);
    const totalGeneralPrint = totalPag + totalCobro + avTotalPrint;
    const cobEfP = ents.reduce((a,e)=>a+Number(e.cobroDeudaEfectivo||0),0);
    const cobYaP = ents.reduce((a,e)=>a+Number(e.cobroDeudaYape||0),0);
    const cobTrP = ents.reduce((a,e)=>a+Number(e.cobroDeudaTransferencia||0),0);
    const avEfP = Number(avTotalesP.efectivo || 0), avYaP = Number(avTotalesP.yape || 0), avTrP = Number(avTotalesP.transferencia || 0);
    const cuadrePrint = `<h2 style="margin-top:12pt"><strong>CUADRE DE CAJA</strong></h2><table><colgroup><col style="width:28%"><col style="width:18%"><col style="width:18%"><col style="width:18%"><col style="width:18%"></colgroup><thead><tr><th>Concepto</th><th class="r">Efectivo</th><th class="r">Yape</th><th class="r">Transferencia</th><th class="r">Total</th></tr></thead><tbody><tr><td>Pedidos</td><td class="r">S/ ${totalEf.toFixed(2)}</td><td class="r">S/ ${totalYa.toFixed(2)}</td><td class="r">S/ ${totalTr.toFixed(2)}</td><td class="r tot-cell"><strong>S/ ${totalPag.toFixed(2)}</strong></td></tr><tr><td>Cobro de deudas</td><td class="r">S/ ${cobEfP.toFixed(2)}</td><td class="r">S/ ${cobYaP.toFixed(2)}</td><td class="r">S/ ${cobTrP.toFixed(2)}</td><td class="r tot-cell"><strong>S/ ${totalCobro.toFixed(2)}</strong></td></tr>${avTotalPrint > 0 || (r.autoventa?.carga || state.autoventa?.carga || []).length ? `<tr><td>Autoventa (${esc(avTotalesP.nVentas || 0)} ventas)</td><td class="r">S/ ${avEfP.toFixed(2)}</td><td class="r">S/ ${avYaP.toFixed(2)}</td><td class="r">S/ ${avTrP.toFixed(2)}</td><td class="r tot-cell"><strong>S/ ${avTotalPrint.toFixed(2)}</strong></td></tr>` : ""}<tr><td><strong>TOTAL GENERAL A RENDIR</strong></td><td class="r"><strong>S/ ${(totalEf+cobEfP+avEfP).toFixed(2)}</strong></td><td class="r"><strong>S/ ${(totalYa+cobYaP+avYaP).toFixed(2)}</strong></td><td class="r"><strong>S/ ${(totalTr+cobTrP+avTrP).toFixed(2)}</strong></td><td class="r tot-cell"><strong>S/ ${totalGeneralPrint.toFixed(2)}</strong></td></tr></tbody></table>`;
    const detalleHeader = showAg ? "Detalle pedido (original + agregados)" : "Detalle pedido";
    const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Ruta ${idRuta}</title>
      <style>
        @page { size: A4 landscape; margin: 10mm; }
        *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
        body{font-family:Arial,Helvetica,sans-serif;color:#111;margin:0;font-size:9.5pt;line-height:1.35;font-variant-numeric:tabular-nums}
        h1{margin:0;font-size:17pt} h2{margin:2pt 0 0;font-size:10pt;color:#444;font-weight:normal}
        .meta{display:flex;flex-wrap:wrap;gap:4pt 14pt;margin:8pt 0 10pt;font-size:9.5pt}
        table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:9pt}
        thead{display:table-header-group}
        th,td{border:0.6pt solid #333;padding:3pt 4pt;vertical-align:top;overflow-wrap:anywhere}
        th{background:#f2f2f2;font-size:8.5pt;text-align:left;hyphens:auto;-webkit-hyphens:auto}
        tbody tr{break-inside:avoid}
        .c{text-align:center} .r{text-align:right} .sm{font-size:8pt;color:#222;margin-top:1.5pt;line-height:1.3}
        .ag-print{margin:1pt 0 1pt 10pt;padding:0}
        .ag-print li{margin:0.5pt 0}
        .write{height:11mm}
        .obs-print{font-size:8.5pt;font-weight:700;color:#000}
        .tot-cell{font-weight:700}
        .foot{margin-top:10pt;font-size:9pt;display:flex;justify-content:space-between;gap:12pt;flex-wrap:wrap}
        .totals{margin-top:8pt;font-size:9.5pt;display:flex;justify-content:space-between;gap:12pt;flex-wrap:wrap}
        .sign{margin-top:18mm;border-top:0.8pt solid #333;width:62mm;padding-top:3pt;font-size:9pt;break-inside:avoid}
        @media screen{body{margin:16px}}
        @media print{.noprint{display:none}}
      </style></head><body>
      <div class="noprint" style="margin-bottom:10px"><button onclick="window.print()" style="padding:8px 14px">Imprimir / Guardar PDF</button></div>
      <h1>DISTRIBUIDORA MUNDO ESCOLAR S.A.C.</h1><h2 style="margin-top:2pt">Hoja de ruta</h2>
      <h2>Detalle por entrega: zona/dirección, vendedor, pedido y pagos (si ya fueron registrados aparecen prellenados).</h2>
      <div class="meta"><div><strong>Ruta:</strong> ${idRuta}</div><div><strong>Fecha:</strong> ${fecha}</div><div><strong>Conductor:</strong> ${conductor}</div><div><strong>Hoja:</strong> ${hoja}</div><div><strong>Pedidos:</strong> ${ents.length}</div><div><strong>Estado:</strong> ${esc(r.estado||"-")}</div></div>
      <table><colgroup><col style="width:4%"><col style="width:24%"><col style="width:18%"><col style="width:5%"><col style="width:9%"><col style="width:10%"><col style="width:10%"><col style="width:10%"><col style="width:10%"></colgroup><thead><tr><th class="c">#</th><th>Cliente / Zona-Dirección / Vendedor</th><th>${detalleHeader}</th><th class="c">Bul<wbr>tos</th><th class="r">Monto</th><th class="r">Efectivo</th><th class="r">Yape</th><th class="r">Transfe<wbr>rencia</th><th class="r">Total pagado / Firma</th></tr></thead><tbody>${rows || `<tr><td colspan="9" class="c">Sin entregas</td></tr>`}</tbody></table>
      <div class="totals"><div><strong>Total ruta: S/ ${totalMonto.toFixed(2)}</strong></div><div><strong>Efectivo: S/ ${totalEf.toFixed(2)}</strong></div><div><strong>Yape: S/ ${totalYa.toFixed(2)}</strong></div><div><strong>Transferencia: S/ ${totalTr.toFixed(2)}</strong></div><div><strong>Total pagado pedidos: S/ ${totalPag.toFixed(2)}</strong></div><div><strong>TOTAL GENERAL A RENDIR: S/ ${totalGeneralPrint.toFixed(2)}</strong></div></div><div class="sm" style="margin-top:2pt">Incluye: pedidos S/ ${totalPag.toFixed(2)}${totalCobro ? ` · cobro de deudas S/ ${totalCobro.toFixed(2)}` : ""}${avTotalPrint ? ` · autoventa S/ ${avTotalPrint.toFixed(2)}` : ""}</div>${cuadrePrint}
      ${(() => { const av = r.autoventa || state.autoventa || {}; const cg = Array.isArray(av.carga) ? av.carga : []; if (!cg.length) return ""; const rowsAv = cg.map((it, i) => `<tr><td class="c">${i + 1}</td><td><strong>${esc(it.producto)}</strong></td><td class="c">${esc(it.cantidad)}</td><td class="r">S/ ${Number(it.precioUnitario || 0).toFixed(2)}</td><td class="c tot-cell"><strong>${esc(it.cantidadVendida)}</strong></td><td class="c tot-cell"><strong>${esc(it.quedan)}</strong></td><td class="r tot-cell"><strong>S/ ${(Number(it.precioUnitario || 0) * Number(it.cantidadVendida || 0)).toFixed(2)}</strong></td></tr>`).join(""); return `<h2 style="margin-top:14pt"><strong>AUTOVENTA — Productos a bordo para vender en ruta</strong></h2><table><colgroup><col style="width:5%"><col style="width:34%"><col style="width:12%"><col style="width:14%"><col style="width:11%"><col style="width:11%"><col style="width:13%"></colgroup><thead><tr><th class="c">#</th><th>Producto</th><th class="c">Llevados</th><th class="r">Precio unit.</th><th class="c">Vendidos</th><th class="c">Quedan</th><th class="r">Total vendido</th></tr></thead><tbody>${rowsAv}</tbody></table><div class="totals"><div><strong>Autoventa vendida: S/ ${Number(av.totales?.totalVendido || 0).toFixed(2)} (incluido en el TOTAL GENERAL A RENDIR)</strong></div><div><strong>Efectivo: S/ ${Number(av.totales?.efectivo || 0).toFixed(2)}</strong></div><div><strong>Yape: S/ ${Number(av.totales?.yape || 0).toFixed(2)}</strong></div><div><strong>Transferencia: S/ ${Number(av.totales?.transferencia || 0).toFixed(2)}</strong></div></div>`; })()}
      <div class="foot"><div><strong>Entregas:</strong> ${ents.length}</div><div><strong>Generado:</strong> ${esc(fmtFechaLocal(new Date().toISOString(), true))}</div></div>
      ${firmasImpresion()}
      </body></html>`;
    const w = window.open("", "_blank");
    if (!w) { toast("Permite ventanas emergentes para imprimir la ruta.", 4000); return; }
    w.document.open(); w.document.write(html); w.document.close();
    w.focus();
  }

  function aplicarFiltroListas(inputSel, contSel, itemSel = ".item") {
    const inp = qs(inputSel);
    const term = inp ? inp.value.trim().toLowerCase() : "";
    document.querySelectorAll(contSel).forEach(box => {
      box.querySelectorAll(itemSel).forEach(el => {
        const txt = (el.dataset.search || el.textContent || "").toLowerCase();
        el.classList.toggle("hidden", !!term && !txt.includes(term));
      });
    });
  }
  function bindListSearch(inputSel, contSel, itemSel) {
    const inp = qs(inputSel); if (!inp) return;
    inp.addEventListener("input", () => aplicarFiltroListas(inputSel, contSel, itemSel));
  }

  async function loadBackupList(force = false) {
    const box = qs("#admin-backup-list");
    if (!box || !state.session) return;
    if (!state.session.usuario?.esAdminMaestro) { box.textContent = "Los respaldos son exclusivos del admin maestro."; return; }
    if (!force && Date.now() - _lastBackupList < 60000) return;
    _lastBackupList = Date.now();
    try {
      const res = await API.adminBackupListar({ pin: state.session.pin });
      if (!res || !res.ok) { box.textContent = "No se pudieron listar los respaldos del servidor."; return; }
      const fmtF = f => f ? `${esc(fmtFechaLocal(f.fecha, true))} · ${esc(f.mb >= 0.01 ? f.mb + " MB" : Math.max(1, Math.round((f.bytes || 0) / 1024)) + " KB")}` : "—";
      const fila = (f, tipo) => f ? `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:4px 0;border-top:1px solid var(--border)"><span><strong>${tipo}</strong> · ${esc(f.archivo)}<br><span class="muted">${fmtF(f)}</span></span><button type="button" class="btn btn-light btn-small" data-backup-dl="${esc(f.archivo)}">Descargar</button></div>` : "";
      const mini = qs("#admin-backup-mini");
      if (mini) mini.innerHTML = `Último respaldo automático: <strong>${fmtF(res.ultimoJson)}</strong>`;
      box.innerHTML = `<div><strong>Último respaldo automático:</strong> ${fmtF(res.ultimoJson)}</div>`
        + (res.json || []).slice(0, 6).map(f => fila(f, 'JSON')).join("")
        + (!(res.json || []).length ? `<div class="muted" style="margin-top:4px">Aún no hay respaldos en el servidor.</div>` : "");
      qsa("[data-backup-dl]", box).forEach(b => b.addEventListener("click", async () => {
        try { await API.adminBackupDescargar(b.getAttribute("data-backup-dl")); toast("Descarga iniciada."); }
        catch (e) { toast(e.message || String(e), 4000); }
      }));
    } catch (e) { box.textContent = "No se pudieron listar los respaldos del servidor."; }
  }

  function bind() {
    initTheme();
    initScreenSecurity();
    loadMinimizedFromStorage();
    // Evitar que la rueda del mouse cambie montos/cantidades en inputs numéricos al hacer scroll
    document.addEventListener('wheel', (e) => {
      const el = e.target;
      if (el && el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'number' && el === document.activeElement) {
        e.preventDefault();
        el.blur();
      }
    }, { passive: false });
    // Campos numericos en cero (0 / 0.00): al darles clic o foco el cero se limpia, asi lo primero
    // que se escribe entra limpio en vez de quedar delante ("02"). (select() no aplica en Chromium
    // para type=number: selectionStart es null; limpiar el valor si funciona en todos los campos.)
    // Aplica tambien a inputs creados despues (modales) por delegacion. Un campo vacio vale 0 al guardar.
    document.addEventListener('focusin', (e) => {
      try {
        const el = e.target;
        if (!el || el.tagName !== 'INPUT') return;
        const esNumerico = String(el.type || '').toLowerCase() === 'number' || el.inputMode === 'decimal' || el.inputMode === 'numeric';
        if (!esNumerico) return;
        if (/^0+(\.0+)?$/.test(String(el.value || '').trim())) el.value = '';
      } catch (err) {}
    });
    // DNI/RUC: solo digitos, maximo 11. Lo pegado con espacios/guiones/letras se limpia al instante
    // para que ningun caracter extra exista y los numeros nunca queden escondidos.
    document.addEventListener('input', (e) => {
      try {
        const el = e.target;
        if (!el || el.tagName !== 'INPUT' || !/dni$/i.test(el.id || '')) return;
        const limpio = String(el.value || '').replace(/\D/g, '').slice(0, 11);
        if (el.value !== limpio) el.value = limpio;
      } catch (err) {}
    });

    const themeBtn = qs("#btn-theme"); if (themeBtn) themeBtn.addEventListener("click", () => applyTheme(document.body.classList.contains("dark") ? "light" : "dark"));
    qs("#btn-login").addEventListener("click", handleLogin);
    qs("#pin").addEventListener("keydown", (e) => { if (e.key === "Enter") handleLogin(); });
    qs("#btn-logout").addEventListener("click", logout);
    // Buscador global de secciones y acciones
    qs("#btn-cmd")?.addEventListener("click", abrirCmd);
    qsa("[data-cmd-close]").forEach(el => el.addEventListener("click", () => hideLayer("cmd-modal")));
    qs("#cmd-input")?.addEventListener("input", () => { _cmdIdx = 0; renderCmd(); });
    qs("#cmd-input")?.addEventListener("keydown", (ev) => {
      if (ev.key === "ArrowDown") { ev.preventDefault(); _cmdIdx = Math.min(_cmdIdx + 1, Math.max(0, _cmdItems.length - 1)); renderCmd(); }
      else if (ev.key === "ArrowUp") { ev.preventDefault(); _cmdIdx = Math.max(0, _cmdIdx - 1); renderCmd(); }
      else if (ev.key === "Enter") { ev.preventDefault(); ejecutarCmd(_cmdIdx); }
    });
    document.addEventListener("keydown", (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && String(ev.key).toLowerCase() === "k") { ev.preventDefault(); isLayerOpen("cmd-modal") ? hideLayer("cmd-modal") : abrirCmd(); }
    });
    qsa("[data-panel-close]").forEach(el => el.addEventListener("click", () => hideLayer("panel-modal")));
    qsa("[data-descartar-cancel]").forEach(el => el.addEventListener("click", () => cerrarDescarte(false)));
    qs("#btn-descartar-ok")?.addEventListener("click", () => cerrarDescarte(true));
    qsa("[data-modal-close]").forEach(el => el.addEventListener("click", closeModal));
    qsa("[data-form-close]").forEach(el => el.addEventListener("click", closeFormModal));
    // PRE VENTAS: lista, espacio de trabajo y modal de formularios
    qs("#btn-pv-refrescar")?.addEventListener("click", () => loadPreventas());
    qs("#btn-pv-nueva")?.addEventListener("click", () => pvFormPreventa(null));
    qsa("[data-pvws-close]").forEach(el => el.addEventListener("click", () => { pvCerrarWsModal(); loadPreventas({ silent: true }); }));
    // Filtro por fechas de la lista de preventas (calendario propio)
    qs("#btn-pv-filtro")?.addEventListener("click", () => { renderPvCalendario(); showLayer("pv-filtro-modal"); });
    qsa("[data-pvfiltro-close]").forEach(el => el.addEventListener("click", () => hideLayer("pv-filtro-modal")));
    // Altas rapidas: cada una guarda en su modal y devuelve el registro al flujo de origen
    qsa("[data-alta-close]").forEach(el => el.addEventListener("click", () => cerrarAltaRapida(null)));
    qs("#alta-c-save")?.addEventListener("click", async () => {
      const msg = qs("#alta-c-msg");
      try {
        showLoading(true);
        const nombre = qs("#alta-c-nombre")?.value.trim() || "";
        if (!nombre) throw new Error("Escribe el nombre del cliente.");
        const tel = qs("#alta-c-tel")?.value.trim() || "";
        const dir = qs("#alta-c-dir")?.value.trim() || "";
        const res = await API.adminSaveCliente({ pin: state.session.pin, nombre, dni: dniAuto("alta-c-dni"), telefono: tel, telefonos: tel ? [{ tipo: "movil", numero: tel }] : [], direccion: dir, direcciones: dir ? [{ tipo: "casa", direccion: dir }] : [], zona: qs("#alta-c-zona")?.value || "", activo: true, notas: "Registrado desde alta rápida" });
        if (!res || !res.ok) throw new Error(res?.error || "No se pudo registrar el cliente.");
        try { await loadAdminClientes({ silent: true }); } catch (e) {}
        toast(res.duplicado ? "El cliente ya existía: se usará su ficha" : "Cliente registrado");
        cerrarAltaRapida({ ...res, nombre });
      } catch (e) { if (msg) { msg.textContent = e.message || String(e); msg.className = "msg err"; } }
      finally { showLoading(false); }
    });
    qs("#alta-v-save")?.addEventListener("click", async () => {
      const msg = qs("#alta-v-msg");
      try {
        showLoading(true);
        const nombre = qs("#alta-v-nombre")?.value.trim() || "";
        if (!nombre) throw new Error("Escribe el nombre del vendedor.");
        const res = await API.adminSaveVendedor({ pin: state.session.pin, nombre, dni: dniAuto("alta-v-dni"), telefono: qs("#alta-v-tel")?.value || "" });
        if (!res || !res.ok) throw new Error(res?.error || "No se pudo registrar el vendedor.");
        try { await loadAdminVendedores({ silent: true }); } catch (e) {}
        toast("Vendedor registrado");
        cerrarAltaRapida({ ...res, nombre });
      } catch (e) { if (msg) { msg.textContent = e.message || String(e); msg.className = "msg err"; } }
      finally { showLoading(false); }
    });
    qs("#alta-u-save")?.addEventListener("click", async () => {
      const msg = qs("#alta-u-msg");
      try {
        showLoading(true);
        const nombre = qs("#alta-u-nombre")?.value.trim() || "";
        if (!nombre) throw new Error("Escribe el nombre del repartidor.");
        const res = await API.adminSaveUsuario({ pin: state.session.pin, nombre, userPin: qs("#alta-u-pin")?.value.trim() || "", rol: "REPARTIDOR", dni: dniAuto("alta-u-dni"), telefono: qs("#alta-u-tel")?.value || "", activo: true });
        if (!res || !res.ok) throw new Error(res?.error || "No se pudo registrar el repartidor.");
        try { await loadAdminUsuarios({ silent: true }); } catch (e) {}
        toast("Repartidor registrado");
        cerrarAltaRapida({ ...res, nombre });
      } catch (e) { if (msg) { msg.textContent = e.message || String(e); msg.className = "msg err"; } }
      finally { showLoading(false); }
    });
    // Calendario modal reutilizable: cualquier campo de fecha abre el suyo (encima de todo)
    qsa("[data-fecha-close]").forEach(el => el.addEventListener("click", () => hideLayer("fecha-modal")));
    qs("#fecha-prev")?.addEventListener("click", () => moverMesFecha(-1));
    qs("#fecha-next")?.addEventListener("click", () => moverMesFecha(1));
    ["fecha-mes", "fecha-anio"].forEach(id => qs("#" + id)?.addEventListener("change", () => { _fechaMes = pvLeerSelectsCal("fecha", _fechaMes); renderFechaCal(); }));
    ["pv-cal-mes", "pv-cal-anio"].forEach(id => qs("#" + id)?.addEventListener("change", () => { state.pv.calMes = pvLeerSelectsCal("pv-cal", state.pv.calMes || todayISO().slice(0, 7)); renderPvCalendario(); }));
    qs("#fecha-hoy")?.addEventListener("click", fechaElegirHoy);
    qs("#fecha-limpiar")?.addEventListener("click", fechaLimpiar);
    qs("#fecha-eventos")?.addEventListener("click", (ev) => {
      const b = ev.target.closest ? ev.target.closest("[data-fecha-ir]") : null;
      if (!b) return;
      const e = state.fechaEvActual[Number(b.getAttribute("data-fecha-ir"))];
      if (e) irAEventoFecha(e);
    });
    document.addEventListener("focusin", (ev) => {
      const el = ev.target;
      if (el && el.tagName === "INPUT" && el.type === "date" && !el.disabled) el.readOnly = true; // impide el selector del navegador
    });
    document.addEventListener("click", (ev) => {
      const el = ev.target.closest ? ev.target.closest("input[type=date]") : null;
      if (!el || el.disabled) return;
      el.readOnly = true;
      ev.preventDefault();
      abrirFechaModal(el, el.getAttribute("data-me-cal") || "Elegir fecha");
    });
    document.addEventListener("keydown", (ev) => {
      const el = ev.target;
      if (el && el.tagName === "INPUT" && el.type === "date" && !el.disabled && (ev.key === "Enter" || ev.key === " ")) {
        ev.preventDefault(); ev.stopPropagation();
        abrirFechaModal(el, el.getAttribute("data-me-cal") || "Elegir fecha");
      }
    }, true);
    qs("#pv-cal-prev")?.addEventListener("click", () => pvMoverMesCal(-1));
    qs("#pv-cal-next")?.addEventListener("click", () => pvMoverMesCal(1));
    qsa("[data-pv-preset]").forEach(b => b.addEventListener("click", () => {
      const hoy = todayISO(); const [y, m] = hoy.split("-").map(Number);
      if (b.getAttribute("data-pv-preset") === "mes") {
        const ultimo = new Date(Date.UTC(y, m, 0)).getUTCDate();
        state.pv.filtro = { desde: `${y}-${String(m).padStart(2, "0")}-01`, hasta: `${y}-${String(m).padStart(2, "0")}-${String(ultimo).padStart(2, "0")}` };
      } else state.pv.filtro = { desde: `${y}-01-01`, hasta: `${y}-12-31` };
      state.pv.calMes = hoy.slice(0, 7);
      renderPvCalendario(); renderPreventasLista();
    }));
    qs("#btn-pv-filtro-limpiar")?.addEventListener("click", () => { state.pv.filtro = { desde: "", hasta: "" }; renderPvCalendario(); renderPreventasLista(); });
    qsa("#pv-nav [data-pv-sec]").forEach(b => b.addEventListener("click", () => {
      if (b.getAttribute("data-pv-sec") === "clientes") { state.pv.filtroCli = ""; state.pv.filtroCliNom = ""; }
      pvSeccion(b.getAttribute("data-pv-sec"));
    }));
    qsa("[data-pv-close]").forEach(el => el.addEventListener("click", pvCerrarForm));
    qs("#pv-modal-save")?.addEventListener("click", pvGuardarModal);
    qsa("[data-pvsec-close]").forEach(el => el.addEventListener("click", pvCerrarSeccionModal));
    // Busqueda y navegacion rapida dentro de PRE VENTAS (del lado del cliente, sin recargar la seccion)
    document.addEventListener("input", (ev) => {
      const inp = ev.target.closest ? ev.target.closest("[data-pv-filtro]") : null;
      if (!inp) return;
      const sec = inp.getAttribute("data-pv-filtro");
      state.pv.busq[sec] = inp.value;
      const raw = state.pv.raw?.[sec];
      if (!raw) return;
      if (sec === "clientes") pvRenderClientes(raw);
      else if (sec === "creditos") pvRenderCreditos(raw);
      else if (sec === "cronogramas") pvRenderCronogramas(raw);
      else if (sec === "cobranzas") pvRenderCobranzas(raw);
      else if (sec === "despachos") pvRenderDespachos(raw);
      else if (sec === "estados") pvRenderEstados(raw).catch(() => {});
      setTimeout(() => { const el = qs(`[data-pv-filtro="${sec}"]`); if (el) { el.focus(); try { el.setSelectionRange(el.value.length, el.value.length); } catch (e) {} } }, 0);
    });
    document.addEventListener("click", (ev) => {
      const b = ev.target.closest ? ev.target.closest("[data-pv-ir]") : null;
      if (b) { pvIrASeccion(b.getAttribute("data-pv-ir"), b.getAttribute("data-cli") || "", b.getAttribute("data-cli-nom") || ""); return; }
      const v = ev.target.closest ? ev.target.closest("[data-pv-volver-rel]") : null;
      if (v) { state.pv.filtroCli = ""; state.pv.filtroCliNom = ""; pvSeccion("clientes"); return; }
      const x = ev.target.closest ? ev.target.closest("[data-pv-extra]") : null;
      if (x) { pvAbrirExtra(x.getAttribute("data-pv-extra")); return; }
      const q = ev.target.closest ? ev.target.closest("[data-pv-quitar-filtro]") : null;
      if (q) { state.pv.filtroCli = ""; state.pv.filtroCliNom = ""; pvSeccion(q.getAttribute("data-pv-quitar-filtro")); }
    });
    qs("#btn-adm-c-vend-nuevo")?.addEventListener("click", async () => {
      const r = await altaRapida("vendedor");
      if (r && r.idVendedor) {
        await loadAdminVendedores({ silent: true });
        const sv = qs("#adm-c-vendedor"); if (sv) sv.value = r.idVendedor;
      }
    });
    // Vendedor y repartidor rapidos desde Crear ruta: cada uno en su modalito, sin salir
    qs("#btn-admin-show-quick-vend")?.addEventListener("click", async () => {
      const r = await altaRapida("vendedor");
      if (r && (r.idVendedor || r.nombre)) {
        qsa(".ar-vend").forEach(sel => { const cur = sel.value; sel.innerHTML = getVendedorOptions(cur); sel.value = cur; });
        const ult = qsa(".ar-vend").pop();
        if (ult && r.nombre) ult.value = r.nombre;
      }
    });
    qs("#btn-admin-show-quick-user")?.addEventListener("click", async () => {
      const r = await altaRapida("usuario");
      if (r && r.idUsuario) { ensureAdminRouteForm(); const sel = qs("#adm-r-usuario"); if (sel) sel.value = r.idUsuario; }
    });
    // Ojito: muestra u oculta el PIN en los campos de contraseña
    qsa("[data-ver-pin]").forEach(b => b.addEventListener("click", () => {
      const el = qs("#" + b.getAttribute("data-ver-pin")); if (!el) return;
      const ver = el.type === "password";
      el.type = ver ? "text" : "password";
      b.setAttribute("aria-pressed", ver ? "true" : "false");
      b.setAttribute("aria-label", ver ? "Ocultar PIN" : "Mostrar PIN");
      b.title = ver ? "Ocultar PIN" : "Mostrar PIN";
      try { el.focus({ preventScroll: true }); } catch (e) {}
    }));
    // Boton "Sin DNI" (delegado): rellena 00000000 y funciona también en formularios creados al vuelo
    document.addEventListener("click", (ev) => {
      const b = ev.target.closest ? ev.target.closest("[data-dni-cero]") : null;
      if (!b) return;
      const el = qs("#" + b.getAttribute("data-dni-cero"));
      if (el) { el.value = "00000000"; el.dispatchEvent(new Event("input", { bubbles: true })); el.focus(); }
    });
    qsa("[data-detail-close]").forEach(el => el.addEventListener("click", () => closeDetailModal()));
    qsa("[data-pin-close]").forEach(el => el.addEventListener("click", () => closePinModal(null)));
    qsa("[data-cal-close]").forEach(el => el.addEventListener("click", () => closeCalModal()));
    qsa("[data-backup-close]").forEach(el => el.addEventListener("click", () => closeBackupModal()));
    qsa("[data-info-close]").forEach(el => el.addEventListener("click", () => closeInfoModal()));
    qs("#btn-admin-backup-open")?.addEventListener("click", () => openBackupModal());
    qs("#btn-print-cierre")?.addEventListener("click", () => printCierreCaja(state.admin?.cierre));
    qs("#btn-pin-ok")?.addEventListener("click", pinModalSubmit);
    qs("#pin-confirm-input")?.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); pinModalSubmit(); } });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && anyModalOpen()) { e.preventDefault(); closeTopModal(); } });
    qs("#btn-refresh").addEventListener("click", () => {
      if (state.isAdmin && qs("#view-admin") && !qs("#view-admin").classList.contains("hidden")) return loadAdminSection();
      if (qs("#view-deudores") && !qs("#view-deudores").classList.contains("hidden")) return loadDeudores();
      if (isViewingHistory() && state.route) return openHistoricalRoute(state.route.idRuta);
      return loadRoute({ silent: !!state.route });
    });
    const adminBtn = qs("#btn-admin"); if (adminBtn) adminBtn.addEventListener("click", loadAdminDashboard);
    const adminLoad = qs("#btn-admin-load"); if (adminLoad) adminLoad.addEventListener("click", () => loadAdminSection());
    qs("#admin-fecha")?.addEventListener("change", () => loadAdminSection());
    qsa(".admin-nav-btn[data-admin-sec]").forEach(btn => btn.addEventListener("click", () => loadAdminSection(btn.getAttribute("data-admin-sec"))));
    const adminBuscarCli = qs("#btn-admin-buscar-cliente"); if (adminBuscarCli) adminBuscarCli.addEventListener("click", () => loadAdminClientes());
    const btnNewCliente = qs("#btn-admin-new-cliente"); if (btnNewCliente) btnNewCliente.addEventListener("click", openNewClienteForm);
    const btnNewUsuario = qs("#btn-admin-new-user"); if (btnNewUsuario) btnNewUsuario.addEventListener("click", openNewUsuarioForm);
    const btnNewVendedor = qs("#btn-admin-new-vendedor"); if (btnNewVendedor) btnNewVendedor.addEventListener("click", openNewVendedorForm);
    const btnNewRuta = qs("#btn-admin-new-ruta"); if (btnNewRuta) btnNewRuta.addEventListener("click", openNewRutaForm);
    const btnReloadRutas = qs("#btn-admin-reload-rutas"); if (btnReloadRutas) btnReloadRutas.addEventListener("click", () => loadAdminSection("rutas"));
    let admCliTimer=null; const admCQ = qs("#adm-c-q"); if (admCQ) admCQ.addEventListener("input", () => { clearTimeout(admCliTimer); admCliTimer=setTimeout(()=>loadAdminClientes({silent:true}), 250); });
    const adminSaveUser = qs("#btn-admin-save-user"); if (adminSaveUser) adminSaveUser.addEventListener("click", saveAdminUsuario);
    qs("#adm-u-rol")?.addEventListener("change", aplicarRolSecciones);
    const adminSaveCli = qs("#btn-admin-save-cliente"); if (adminSaveCli) adminSaveCli.addEventListener("click", saveAdminCliente);
    const adminSaveVend = qs("#btn-admin-save-vendedor"); if (adminSaveVend) adminSaveVend.addEventListener("click", saveAdminVendedor);
    const cancelCli = qs("#btn-admin-cancel-cliente"); if (cancelCli) cancelCli.addEventListener("click", async () => { if (!(await closeFormModal())) return; resetClienteForm(); });
    const cancelUser = qs("#btn-admin-cancel-user"); if (cancelUser) cancelUser.addEventListener("click", async () => { if (!(await closeFormModal())) return; resetUsuarioForm(); });
    const cancelVend = qs("#btn-admin-cancel-vendedor"); if (cancelVend) cancelVend.addEventListener("click", async () => { if (!(await closeFormModal())) return; resetVendedorForm(); });
    bindEnterToSave(qs("#form-pane-cliente"), "#btn-admin-save-cliente");
    bindEnterToSave(qs("#form-pane-usuario"), "#btn-admin-save-user");
    bindEnterToSave(qs("#form-pane-vendedor"), "#btn-admin-save-vendedor");
    bindEnterToSave(qs("#form-pane-ruta"), "#btn-admin-create-ruta", { excludeSelector: ".admin-entrega-row, .quick-client" });
    bindEnterToSave(qs("#admin-quick-client-body"), "#btn-admin-quick-save-client");
    const adminReloadVend = qs("#btn-admin-reload-vendedores"); if (adminReloadVend) adminReloadVend.addEventListener("click", () => loadAdminVendedores());
    const btnNewEmpleado = qs("#btn-asist-new-empleado"); if (btnNewEmpleado) btnNewEmpleado.addEventListener("click", openNewEmpleadoForm);
    const adminSaveEmp = qs("#btn-admin-save-empleado"); if (adminSaveEmp) adminSaveEmp.addEventListener("click", saveAdminEmpleado);
    const cancelEmp = qs("#btn-admin-cancel-empleado"); if (cancelEmp) cancelEmp.addEventListener("click", async () => { if (!(await closeFormModal())) return; resetEmpleadoForm(); });
    bindEnterToSave(qs("#form-pane-empleado"), "#btn-admin-save-empleado");
    const asistFecha = qs("#asist-fecha"); if (asistFecha) asistFecha.addEventListener("change", () => { openAsistDiaModal(); loadAsistReporte({ silent: true }).catch(() => {}); });
    const btnAsistAbrirDia = qs("#btn-asist-abrir-dia"); if (btnAsistAbrirDia) btnAsistAbrirDia.addEventListener("click", openAsistDiaModal);
    qsa("[data-asistdia-close]").forEach(el => el.addEventListener("click", closeAsistDiaModal));
    qsa("[data-asistrep-close]").forEach(el => el.addEventListener("click", closeAsistReporteModal));
    const btnAsistGuardar = qs("#btn-asist-f-guardar"); if (btnAsistGuardar) btnAsistGuardar.addEventListener("click", saveAsistModal);
    const btnAsistEliminarReg = qs("#btn-asist-f-eliminar"); if (btnAsistEliminarReg) btnAsistEliminarReg.addEventListener("click", deleteAsistModal);
    qsa("[data-asist-close]").forEach(el => el.addEventListener("click", closeAsistModal));
    const asistEstadoSel = qs("#asist-f-estado"); if (asistEstadoSel) asistEstadoSel.addEventListener("change", updateAsistEstadoUI);
    const asistJusEl = qs("#asist-f-jus"); if (asistJusEl) asistJusEl.addEventListener("change", updateAsistEstadoUI);
    ["asist-f-hi", "asist-f-hib", "asist-f-hfb", "asist-f-hs"].forEach(id => { const el = qs("#" + id); if (el) el.addEventListener("input", updateAsistEstadoUI); });
    const btnAsistFerAdd = qs("#btn-fer-add"); if (btnAsistFerAdd) btnAsistFerAdd.addEventListener("click", guardarFeriadoUI);
    const btnFerDel = qs("#btn-fer-del"); if (btnFerDel) btnFerDel.addEventListener("click", eliminarFeriadoUI);
    qsa("[data-fer-close]").forEach(el => el.addEventListener("click", closeFeriadosModal));
    qsa("[data-emp-close]").forEach(el => el.addEventListener("click", () => hideLayer("empleados-modal")));
    const btnFerPrev = qs("#fer-prev"); if (btnFerPrev) btnFerPrev.addEventListener("click", () => moverMesFeriados(-1));
    const btnFerNext = qs("#fer-next"); if (btnFerNext) btnFerNext.addEventListener("click", () => moverMesFeriados(1));
    const btnRevisarFeriados = qs("#btn-asist-feriados"); if (btnRevisarFeriados) btnRevisarFeriados.addEventListener("click", openFeriadosModal);
    const btnVerEmpleados = qs("#btn-asist-empleados"); if (btnVerEmpleados) btnVerEmpleados.addEventListener("click", () => { const m = qs("#empleados-modal"); if (m) { m.classList.remove("hidden"); m.setAttribute("aria-hidden", "false"); subirCapa(m.id); syncModalBody(); } });
    const btnAsistReporte = qs("#btn-asist-reporte"); if (btnAsistReporte) btnAsistReporte.addEventListener("click", () => loadAsistReporte().then(() => openAsistReporteModal()).catch(e => toast(e.message || String(e), 4000)));
    const btnAsistPrint = qs("#btn-asist-print"); if (btnAsistPrint) btnAsistPrint.addEventListener("click", printAsistenciasReporte);
    ["btn-asist-excel", "btn-asist-excel-modal"].forEach(id => { const b = qs("#" + id); if (b) b.addEventListener("click", exportarAsistReporteExcel); });
    const btnAsistBorrarDia = qs("#btn-asist-borrar-dia"); if (btnAsistBorrarDia) btnAsistBorrarDia.addEventListener("click", () => { const f = qs("#asist-fecha")?.value || todayISO(); eliminarRegistrosAsistUI(f, f); });
    const btnAsistDelRango = qs("#btn-asist-del-rango"); if (btnAsistDelRango) btnAsistDelRango.addEventListener("click", () => eliminarRegistrosAsistUI(qs("#asist-desde")?.value || todayISO(), qs("#asist-hasta")?.value || todayISO()));
    bindListSearch("#adm-u-q", "#admin-users-list");
    bindListSearch("#adm-v-q", "#admin-vendedores-list");
    bindListSearch("#adm-deudas-q", "#admin-deudas");
    bindListSearch("#adm-movs-q", "#admin-movs");
    bindListSearch("#hist-q", "#history-list", ".history-item");
    ["#adm-rutas-q", "#adm-rutas-q2"].forEach(sel => {
      const inp = qs(sel); if (!inp) return;
      inp.addEventListener("input", () => {
        ["#adm-rutas-q", "#adm-rutas-q2"].forEach(s2 => { const o = qs(s2); if (o && o !== inp) o.value = inp.value; });
        aplicarFiltroListas(sel, "#admin-rutas, #admin-rutas-sec");
      });
    });
    const wireAddTel = (ids, boxId) => ids.forEach(id => { const b = qs("#"+id); if (b) b.addEventListener("click", ()=>addPhoneRow(boxId,{tipo:"movil",numero:""},{focus:true})); });
    const wireAddDir = (ids, boxId) => ids.forEach(id => { const b = qs("#"+id); if (b) b.addEventListener("click", ()=>addAddressRow(boxId,{tipo:"casa",direccion:""},{focus:true})); });
    wireAddTel(["btn-adm-v-add-tel","btn-adm-v-add-tel-b"], "adm-v-tels");
    wireAddTel(["btn-adm-c-add-tel","btn-adm-c-add-tel-b"], "adm-c-tels");
    wireAddTel(["btn-adm-u-add-tel","btn-adm-u-add-tel-b"], "adm-u-tels");
    wireAddDir(["btn-adm-v-add-dir","btn-adm-v-add-dir-b"], "adm-v-dirs");
    wireAddDir(["btn-adm-c-add-dir","btn-adm-c-add-dir-b"], "adm-c-dirs");
    wireAddDir(["btn-adm-u-add-dir","btn-adm-u-add-dir-b"], "adm-u-dirs");
    ensurePhoneRows("adm-v-tels",[]); ensurePhoneRows("adm-c-tels",[]); ensurePhoneRows("adm-u-tels",[]);
    ensureAddressRows("adm-v-dirs",[]); ensureAddressRows("adm-c-dirs",[]); ensureAddressRows("adm-u-dirs",[]);
    const btnPrintDeudores = qs("#btn-print-deudores"); if (btnPrintDeudores) btnPrintDeudores.addEventListener("click", () => { const d = state.admin?.deudas || []; if (!d.length) { toast("No hay deudas cargadas para imprimir. Abre Deudas/Mov. y espera que carguen.", 3500); return; } printDeudoresReport(d); });
    const movDesde = qs("#mov-desde"), movHasta = qs("#mov-hasta");
    if (movDesde && !movDesde.value) { const d30 = new Date(todayISO() + "T12:00:00Z"); d30.setUTCDate(d30.getUTCDate() - 30); movDesde.value = d30.toISOString().slice(0, 10); }
    if (movHasta && !movHasta.value) movHasta.value = todayISO();
    qs("#btn-mov-ver")?.addEventListener("click", () => loadAdminMovimientos());
    qs("#btn-mov-descargar")?.addEventListener("click", async () => {
      const desde = movDesde?.value || todayISO();
      const hasta = movHasta?.value || desde;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) { toast("Selecciona las fechas desde y hasta.", 3500); return; }
      if (hasta < desde) { toast("La fecha hasta no puede ser anterior a la fecha desde.", 3500); return; }
      try {
        showLoading(true);
        await API.adminMovimientosDescargar({ desde, hasta, archivo: `movimientos-${desde}-a-${hasta}.csv` });
        toast("Movimientos descargados.");
      } catch (e) { toast(e.message || String(e), 4500); }
      finally { showLoading(false); }
    });
    // Eliminacion masiva de movimientos (SOLO admin maestro; el servidor vuelve a verificar rol maestro + PIN)
    const eliminarMovimientosMasivo = async (todos) => {
      const desde = movDesde?.value || todayISO();
      const hasta = movHasta?.value || desde;
      if (!todos) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) { toast("Selecciona las fechas desde y hasta para eliminar un rango.", 3500); return; }
        if (hasta < desde) { toast("La fecha hasta no puede ser anterior a la fecha desde.", 3500); return; }
      }
      const texto = todos
        ? "Esto eliminará TODOS los registros del historial de movimientos.\n\nSolo quedará la constancia de esta eliminación. La caja del día y los reportes se recalcularán sin esos movimientos."
        : `Esto eliminará TODOS los movimientos del ${fmtFechaCorta(desde)} al ${fmtFechaCorta(hasta)} (hora de Perú).\n\nSolo quedará una constancia de esta eliminación. La caja del día y los reportes se recalcularán sin esos movimientos.`;
      if (!confirm(texto + "\n\n¿Seguro que deseas continuar? Esta acción no se puede deshacer.")) return;
      const pin = await openPinConfirm({ title: todos ? "Eliminar todos los movimientos" : "Eliminar movimientos del rango", text: texto + "\n\nSolo el admin maestro puede hacer esto.\n\nIngresa tu contraseña para continuar.", okLabel: "Sí, eliminar" });
      if (!pin) return;
      try {
        showLoading(true);
        const res = await API.adminDeleteMovimientosRango({ pin: state.session.pin, confirmPin: pin, todos, desde, hasta });
        if (!res || !res.ok) throw new Error(res?.error || "No se pudieron eliminar los movimientos.");
        toast(`Se eliminaron ${res.eliminados} registro(s). Quedó la constancia de auditoría.`, 4500);
        await loadAdminMovimientos({ silent: true });
        try { await loadAdminDashboard({ silent: true }); } catch (e) {}
        if (state.admin?.section === "deudas") { try { await loadAdminSection("deudas"); } catch (e) {} }
      } catch (e) { toast(e.message || String(e), 4500); }
      finally { showLoading(false); }
    };
    qs("#btn-mov-del-rango")?.addEventListener("click", () => eliminarMovimientosMasivo(false));
    qs("#btn-mov-del-todos")?.addEventListener("click", () => eliminarMovimientosMasivo(true));
    // Accesos delegados: estado de cuenta (Clientes/Deudores) y deuda manual desde Deudores
    document.addEventListener("click", async (ev) => {
      const bv = ev.target.closest("[data-av-vender]");
      if (bv) {
        const row = bv.closest(".av-item");
        if (!row || !state.route) return;
        const idCarga = row.getAttribute("data-idcarga");
        const precioIt = num((state.autoventa?.carga || []).find(c => String(c.idCarga) === String(idCarga))?.precioUnitario);
        const cantidad = roundMoney(num(row.querySelector(".av-cant")?.value));
        const pagoAv = { efectivo: roundMoney(num(row.querySelector(".av-ef")?.value)), yape: roundMoney(num(row.querySelector(".av-ya")?.value)), transferencia: roundMoney(num(row.querySelector(".av-tr")?.value)) };
        const clienteNombre = (row.querySelector(".av-cliente")?.value || "").trim();
        const idClienteAv = row.dataset.clienteId || "";
        if (!clienteNombre && !idClienteAv) { toast("El nombre del cliente es obligatorio para registrar la venta de autoventa.", 3500); row.querySelector(".av-cliente")?.focus({ preventScroll: true }); return; }
        if (!(cantidad > 0)) { toast("Ingresa una cantidad mayor que cero.", 3000); return; }
        const montoV = roundMoney(cantidad * precioIt);
        const sumaPago = roundMoney(pagoAv.efectivo + pagoAv.yape + pagoAv.transferencia);
        if (Math.abs(sumaPago - montoV) > 0.011) { toast(`El pago mixto suma ${money(sumaPago)} y la venta es ${money(montoV)}. Completa Efectivo/Yape/Transferencia hasta cubrir el total.`, 4500); return; }
        if (!confirm(`Registrar venta de autoventa por ${money(montoV)} a ${clienteNombre || "cliente registrado"}? (Efectivo ${money(pagoAv.efectivo)} · Yape ${money(pagoAv.yape)} · Transferencia ${money(pagoAv.transferencia)})`)) return;
        try {
          showLoading(true);
          const res = await API.registrarVentaAutoventa({ pin: state.session.pin, idRuta: state.route.idRuta, idCarga, cantidad, idCliente: idClienteAv, clienteNombre, direccion: (row.querySelector(".av-dir")?.value || "").trim(), zona: (row.querySelector(".av-zona")?.value || "").trim(), telefono: (row.querySelector(".av-tel")?.value || "").trim(), pagoHoy: pagoAv });
          if (!res || !res.ok) throw new Error(res?.error || "No se pudo registrar la venta.");
          toast("Venta de autoventa registrada.");
          await loadRoute({ silent: true, quiet: true });
        } catch (e) { toast(e.message || String(e), 4500); }
        finally { showLoading(false); }
        return;
      }
      const ba = ev.target.closest("[data-av-anular]");
      if (ba) {
        if (!confirm("¿Anular esta venta de autoventa? El stock volverá a estar disponible.")) return;
        try {
          showLoading(true);
          const res = await API.anularVentaAutoventa({ pin: state.session.pin, idVenta: ba.getAttribute("data-av-anular") });
          if (!res || !res.ok) throw new Error(res?.error || "No se pudo anular la venta.");
          toast("Venta anulada.");
          await loadRoute({ silent: true, quiet: true });
        } catch (e) { toast(e.message || String(e), 4500); }
        finally { showLoading(false); }
        return;
      }
      const bc = ev.target.closest("[data-cuenta]");
      if (bc) { openEstadoCuenta(bc.getAttribute("data-cuenta")); return; }
      const bd = ev.target.closest("[data-deuda-manual]");
      if (bd) { const idc = bd.getAttribute("data-deuda-manual"); const d = (state.deudores || []).find(x => String(x.idCliente) === String(idc)); openDeudaModal({ idCliente: idc, clienteNombre: d?.clienteNombre || "" }); }
    });
    qs("#btn-admin-deuda-manual")?.addEventListener("click", () => openDeudaModal({}));
    qsa("[data-cuenta-close]").forEach(el => el.addEventListener("click", () => closeCuentaModal()));
    qsa("[data-deuda-close]").forEach(el => el.addEventListener("click", () => closeDeudaModal()));
    qs("#btn-cuenta-print")?.addEventListener("click", () => printEstadoCuenta(_cuentaData));
    qs("#btn-cuenta-excel")?.addEventListener("click", async () => {
      const idc = _cuentaData?.cliente?.idCliente;
      if (!idc) { toast("Abre primero el estado de cuenta de un cliente.", 3000); return; }
      try {
        showLoading(true);
        await API.clienteEstadoCuentaDescargar({ idCliente: idc, archivo: `estado-cuenta-${idc}.csv` });
        toast("Estado de cuenta descargado (Excel/CSV).");
      } catch (e) { toast(e.message || String(e), 4500); }
      finally { showLoading(false); }
    });
    // Buscador de cliente en el modal de deuda manual (solo admin elige; repartidor llega con cliente fijo)
    const dmInp = qs("#dm-cliente"), dmSug = qs("#dm-suggestions");
    if (dmInp && dmSug && !dmInp.dataset.bound) {
      dmInp.dataset.bound = "1";
      let dmTimer = null;
      dmInp.addEventListener("input", () => {
        _dmClienteId = "";
        const hidDm = qs("#dm-idcliente"); if (hidDm) hidDm.value = "";
        clearTimeout(dmTimer);
        dmTimer = setTimeout(() => {
          if (document.activeElement !== dmInp || dmInp.dataset.sugDismissed) return;
          const term = dmInp.value.toLowerCase().trim();
          if (!term) { dmSug.classList.add("hidden"); dmSug.innerHTML = ""; return; }
          const matches = adminClientesCache.filter(c => (`${c.nombre} ${c.idCliente} ${c.direccion || ''} ${c.zona || ''} ${c.vendedorNombre || ''}`).toLowerCase().includes(term)).slice(0, 6);
          dmSug.innerHTML = matches.length ? matches.map(c => `<button type="button" class="ar-sug-item" data-dm-cid="${esc(c.idCliente)}"><strong>${esc(c.nombre)}</strong><span>${esc(c.idCliente)} · ${esc(c.direccion || '-')}${c.vendedorNombre ? ` · Vend: ${esc(c.vendedorNombre)}` : ''}</span></button>`).join("") : `<div class="ar-sug-empty">Sin coincidencias.</div><button type="button" class="ar-sug-item" data-dm-nuevo="${esc(dmInp.value.trim())}"><strong>+ Registrar cliente nuevo</strong><span>“${esc(dmInp.value.trim())}” no está en el sistema</span></button>`;
          hideOtherSuggestions(dmSug); dmSug.classList.remove("hidden");
          qsa("[data-dm-cid]", dmSug).forEach(b => b.addEventListener("click", () => {
            const c = getAdminClienteById(b.getAttribute("data-dm-cid")); if (!c) return;
            _dmClienteId = c.idCliente || "";
            dmInp.value = c.nombre || "";
            const hid2 = qs("#dm-idcliente"); if (hid2) hid2.value = _dmClienteId;
            // Preselecciona el vendedor responsable del cliente elegido (se puede cambiar)
            const sV = qs("#dm-vendedor"); if (c.idVendedor && sV) sV.value = c.idVendedor;
            dmSug.classList.add("hidden"); dmSug.innerHTML = "";
            qs("#dm-monto")?.focus({ preventScroll: true });
          }));
          qsa("[data-dm-nuevo]", dmSug).forEach(b => b.addEventListener("click", async () => {
            const nom = b.getAttribute("data-dm-nuevo") || "";
            dmSug.classList.add("hidden"); dmSug.innerHTML = "";
            // El registro nuevo se hace en su propio modalito y al volver queda elegido
            const r = await altaRapida("cliente", { nombre: nom });
            if (r && r.idCliente) {
              _dmClienteId = r.idCliente;
              const hN = qs("#dm-idcliente"); if (hN) hN.value = _dmClienteId;
              const iN = qs("#dm-cliente"); if (iN) iN.value = r.nombre || nom;
              const cN = getAdminClienteById(r.idCliente); const sV = qs("#dm-vendedor");
              if (cN?.idVendedor && sV && !sV.value) sV.value = cN.idVendedor;
              qs("#dm-monto")?.focus({ preventScroll: true });
            }
          }));
        }, 160);
      });
      bindSugAutoClose(dmInp, dmSug, () => { dmSug.classList.add("hidden"); dmSug.innerHTML = ""; });
    }
    qs("#dm-nuevo-toggle")?.addEventListener("click", async () => {
      const r = await altaRapida("cliente", { nombre: (qs("#dm-cliente")?.value || "").trim() });
      if (r && r.idCliente) {
        _dmClienteId = r.idCliente;
        const hN = qs("#dm-idcliente"); if (hN) hN.value = _dmClienteId;
        const iN = qs("#dm-cliente"); if (iN) iN.value = r.nombre || "";
        const cN = getAdminClienteById(r.idCliente); const sV = qs("#dm-vendedor");
        if (cN?.idVendedor && sV && !sV.value) sV.value = cN.idVendedor;
        qs("#dm-monto")?.focus({ preventScroll: true });
      }
    });
    qs("#dm-vend-nuevo")?.addEventListener("click", async () => {
      const r = await altaRapida("vendedor");
      if (r && r.idVendedor) await llenarSelectVendedores("dm-vendedor", r.idVendedor);
    });
    qs("#dm-save")?.addEventListener("click", async () => {
      const msgDm = qs("#dm-msg");
      const montoDm = roundMoney(num(qs("#dm-monto")?.value));
      if (!_dmClienteId) {
        // Si escribió el nombre exacto de un cliente existente, se usa su ficha
        const nm = (qs("#dm-cliente")?.value || "").trim().toLowerCase();
        const found = adminClientesCache.find(c => String(c.nombre || "").trim().toLowerCase() === nm);
        if (found) { _dmClienteId = found.idCliente; const hid3 = qs("#dm-idcliente"); if (hid3) hid3.value = _dmClienteId; }
      }
      if (!_dmClienteId) { if (msgDm) { msgDm.textContent = "Selecciona un cliente de la lista o regístralo con el botón de cliente nuevo."; msgDm.className = "msg err"; } return; }
      const idVend = qs("#dm-vendedor")?.value || "";
      if (!idVend) { if (msgDm) { msgDm.textContent = "Selecciona el vendedor responsable de la deuda."; msgDm.className = "msg err"; } return; }
      if (!(montoDm > 0)) { if (msgDm) { msgDm.textContent = "Ingresa el monto de la deuda mayor que cero."; msgDm.className = "msg err"; } return; }
      try {
        showLoading(true);
        const res = await API.registrarDeudaManual({ pin: state.session.pin, idCliente: _dmClienteId, idVendedor: idVend, monto: montoDm, fechaOrigen: qs("#dm-fecha-origen")?.value || "", vencimiento: qs("#dm-fecha-vence")?.value || "", observacion: qs("#dm-obs")?.value || "", idRutaOrigen: state.route?.idRuta || "" });
        if (!res || !res.ok) throw new Error(res?.error || "No se pudo registrar la deuda.");
        toast("Deuda registrada: " + money(montoDm) + (res.vendedor ? ` · Vendedor: ${res.vendedor}` : ""));
        await closeDeudaModal({ force: true });
        if (state.isAdmin) { await loadAdminDeudas({ silent: true }); loadAdminDashboard({ silent: true }); }
        else await loadDeudores();
      } catch (e) { if (msgDm) { msgDm.textContent = e.message || String(e); msgDm.className = "msg err"; } }
      finally { showLoading(false); }
    });
    qs("#btn-admin-backup-crear")?.addEventListener("click", async () => {
      const msg = qs("#admin-backup-msg");
      try {
        if (msg) { msg.textContent = "Creando respaldo en el servidor..."; msg.className = "msg muted"; }
        showLoading(true);
        const res = await API.adminBackupCrear({ pin: state.session.pin });
        if (!res || !res.ok) throw new Error(res?.error || "No se pudo crear el respaldo.");
        if (msg) { msg.textContent = `Respaldo creado en el servidor: ${res.creado?.archivo || ""}`; msg.className = "msg ok"; }
        toast("Respaldo creado en el servidor.");
        loadBackupList(true);
      } catch (e) { if (msg) { msg.textContent = e.message || String(e); msg.className = "msg err"; } }
      finally { showLoading(false); }
    });
    qs("#btn-admin-backup")?.addEventListener("click", async () => {
      const msg = qs("#admin-backup-msg");
      try {
        if (msg) { msg.textContent = "Generando respaldo..."; msg.className = "msg muted"; }
        showLoading(true);
        const res = await API.adminBackup({ pin: state.session.pin });
        if (!res || !res.ok) throw new Error(res?.error || "No se pudo generar el respaldo.");
        const blob = new Blob([JSON.stringify(res.backup)], { type: "application/json" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `mundo-escolar-respaldo-${todayISO()}.json`;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 3000);
        if (msg) { msg.textContent = "Respaldo descargado correctamente."; msg.className = "msg ok"; }
      } catch (e) { if (msg) { msg.textContent = e.message || String(e); msg.className = "msg err"; } }
      finally { showLoading(false); }
    });
    qs("#btn-maestro-sistema")?.addEventListener("click", async () => {
      const msg = qs("#admin-backup-msg");
      try {
        if (msg) { msg.textContent = "Armando el sistema completo (código + datos + configuración)..."; msg.className = "msg muted"; }
        showLoading(true);
        await API.adminSistemaCompleto({ archivo: `mundo-escolar-SISTEMA-COMPLETO-${todayISO()}.tar.gz` });
        if (msg) { msg.textContent = "Sistema completo descargado. Guárdalo en tu USB o disco externo en un lugar seguro."; msg.className = "msg ok"; }
        toast("Sistema completo descargado.");
      } catch (e) { if (msg) { msg.textContent = e.message || String(e); msg.className = "msg err"; } }
      finally { showLoading(false); }
    });
    qs("#btn-maestro-venta")?.addEventListener("click", async () => {
      const msg = qs("#admin-backup-msg");
      try {
        if (msg) { msg.textContent = "Armando el sistema en blanco para venta (código sin datos, sin credenciales)..."; msg.className = "msg muted"; }
        showLoading(true);
        await API.adminSistemaVenta({});
        if (msg) { msg.textContent = "Plantilla para venta descargada. Incluye guía de instalación paso a paso (LEEME-VENTA.txt)."; msg.className = "msg ok"; }
        toast("Plantilla para venta descargada.");
      } catch (e) { if (msg) { msg.textContent = e.message || String(e); msg.className = "msg err"; } }
      finally { showLoading(false); }
    });
    qs("#btn-maestro-reset")?.addEventListener("click", async () => {
      if (!confirm("REINICIAR EL SISTEMA: se borrarán TODOS los registros (usuarios excepto tu cuenta maestra, clientes, rutas, pedidos, deudas, movimientos, sesiones y autoventa). Antes se creará un respaldo previo en el servidor. ¿Continuar?")) return;
      const pin = await openPinConfirm({ title: "Reiniciar sistema", text: "Esto dejará el sistema LIMPIO, como el primer día, conservando únicamente tu cuenta de admin maestro.\n\nSe creará automáticamente un respaldo previo en el servidor antes de borrar. Esta acción no se puede deshacer.\n\nIngresa tu contraseña para continuar.", okLabel: "Sí, reiniciar todo" });
      if (!pin) return;
      const msg = qs("#admin-backup-msg");
      try {
        if (msg) { msg.textContent = "Reiniciando el sistema..."; msg.className = "msg muted"; }
        showLoading(true);
        const res = await API.adminResetSistema({ pin: state.session.pin, confirmPin: pin });
        if (!res || !res.ok) throw new Error(res?.error || "No se pudo reiniciar el sistema.");
        toast(`Sistema reiniciado y limpio. Respaldo previo: ${res.respaldoPrevio || "—"}. Inicia sesión nuevamente.`, 5000);
        setTimeout(() => logout(), 1200);
      } catch (e) { if (msg) { msg.textContent = e.message || String(e); msg.className = "msg err"; } }
      finally { showLoading(false); }
    });
    qs("#btn-admin-restore")?.addEventListener("click", () => qs("#backup-file-input")?.click());
    qs("#backup-file-input")?.addEventListener("change", async (ev) => {
      const file = ev.target.files && ev.target.files[0];
      ev.target.value = "";
      if (!file) return;
      const msg = qs("#admin-backup-msg");
      let backup = null;
      try { backup = JSON.parse(await file.text()); } catch (e) { if (msg) { msg.textContent = "El archivo no es un respaldo válido."; msg.className = "msg err"; } return; }
      const pin = await openPinConfirm({ title: "Restaurar respaldo", text: "Esto REEMPLAZA TODOS los datos actuales (usuarios, clientes, rutas, pedidos, deudas y movimientos) por los del archivo seleccionado.\n\nEsta acción no se puede deshacer. Se recomienda descargar un respaldo actual antes de restaurar. Ingresa tu contraseña para continuar.", okLabel: "Sí, restaurar todo" });
      if (!pin) return;
      try {
        if (msg) { msg.textContent = "Restaurando..."; msg.className = "msg muted"; }
        showLoading(true);
        const res = await API.adminRestore({ pin: state.session.pin, confirmPin: pin, backup });
        if (!res || !res.ok) throw new Error(res?.error || "No se pudo restaurar el respaldo.");
        toast("Respaldo restaurado. Inicia sesión nuevamente.", 3500);
        setTimeout(() => logout(), 900);
      } catch (e) { if (msg) { msg.textContent = e.message || String(e); msg.className = "msg err"; } }
      finally { showLoading(false); }
    });
    ["btn-admin-add-entrega","btn-admin-add-entrega-b"].forEach(id => { const b = qs("#"+id); if (b) b.addEventListener("click", () => addOrFillAdminEntregaRow({}, { focus: true })); });
    ["btn-admin-add-cobranza","btn-admin-add-cobranza-b"].forEach(id => { const b = qs("#"+id); if (b) b.addEventListener("click", () => addAdminCobranzaRow({ focus: true })); });
    qs("#btn-admin-add-avc")?.addEventListener("click", () => addAutoventaRow({}));
    const adminCreateRutaBtn = qs("#btn-admin-create-ruta"); if (adminCreateRutaBtn) adminCreateRutaBtn.addEventListener("click", createAdminRuta);
    const adminClearRuta = qs("#btn-admin-clear-ruta"); if (adminClearRuta) adminClearRuta.addEventListener("click", clearAdminRutaForm);
    const showQuickClient = () => { const b = qs("#admin-quick-client-body"); if (!b) return; b.classList.remove("hidden"); b.scrollIntoView({ behavior: "smooth", block: "center" }); setTimeout(() => qs("#adm-qc-nombre")?.focus({ preventScroll: true }), 280); };
    ["btn-admin-show-quick-client","btn-admin-show-quick-client-b"].forEach(id => { const b = qs("#"+id); if (b) b.addEventListener("click", showQuickClient); });
    const quickHide = qs("#btn-admin-hide-quick-client"); if (quickHide) quickHide.addEventListener("click", () => { qs("#admin-quick-client-body")?.classList.add("hidden"); qcClienteExistente = null; const b = qs("#btn-admin-quick-save-client"); if (b) b.textContent = "Guardar y agregar a ruta"; const s0 = qs("#adm-qc-suggestions"); if (s0) { s0.classList.add("hidden"); s0.innerHTML = ""; } });
    const quickSave = qs("#btn-admin-quick-save-client"); if (quickSave) quickSave.addEventListener("click", saveQuickClienteAndAddToRuta);
    const qcNombre = qs("#adm-qc-nombre");
    bindSugAutoClose(qcNombre, qs("#adm-qc-suggestions"), () => { const s = qs("#adm-qc-suggestions"); if (s) { s.classList.add("hidden"); s.innerHTML = ""; } });
    if (qcNombre) qcNombre.addEventListener("input", () => {
      if (qcClienteExistente && qcNombre.value.trim() !== qcClienteExistente.nombre) { qcClienteExistente = null; const b = qs("#btn-admin-quick-save-client"); if (b) b.textContent = "Guardar y agregar a ruta"; }
      clearTimeout(_qcTimer);
      const term = qcNombre.value.trim();
      const sug = qs("#adm-qc-suggestions");
      if (!sug) return;
      if (term.length < 2) { sug.classList.add("hidden"); sug.innerHTML = ""; return; }
      _qcTimer = setTimeout(async () => {
        if (document.activeElement !== qcNombre || qcNombre.dataset.sugDismissed) return;
        try {
          const res = await API.adminListClientes({ pin: state.session.pin, q: term });
          if (document.activeElement !== qcNombre || qcNombre.dataset.sugDismissed) return;
          qcSugerencias = (res && res.ok && Array.isArray(res.clientes)) ? res.clientes : [];
          if (!qcSugerencias.length) { sug.innerHTML = `<div class="ar-sug-empty">Sin coincidencias. Se creará un cliente nuevo.</div>`; hideOtherSuggestions(sug); sug.classList.remove("hidden"); return; }
          sug.innerHTML = qcSugerencias.slice(0, 6).map(c => `<button type="button" class="ar-sug-item" data-qcid="${esc(c.idCliente)}"><strong>${esc(c.nombre)}</strong><span>${esc(c.idCliente)} · ${esc(c.direccion || "-")}${c.zona ? ` · ${esc(c.zona)}` : ""}</span></button>`).join("");
          hideOtherSuggestions(sug); sug.classList.remove("hidden");
          qsa("[data-qcid]", sug).forEach(btn => btn.addEventListener("click", () => {
            const c = qcSugerencias.find(x => String(x.idCliente) === String(btn.getAttribute("data-qcid")));
            if (!c) return;
            qcClienteExistente = c;
            qcNombre.value = c.nombre || "";
            const tel = qs("#adm-qc-tel"); if (tel) tel.value = c.telefono || "";
            const dir = qs("#adm-qc-dir"); if (dir) dir.value = c.direccion || "";
            const zn = qs("#adm-qc-zona"); if (zn) zn.value = c.zona || "";
            const b = qs("#btn-admin-quick-save-client"); if (b) b.textContent = "Usar este cliente y agregar a ruta";
            sug.classList.add("hidden"); sug.innerHTML = "";
            const msg = qs("#admin-quick-client-msg"); if (msg) { msg.textContent = `Cliente existente seleccionado: ${c.nombre} (${c.idCliente}). No se creará duplicado.`; msg.className = "msg ok"; }
          }));
        } catch (e) { sug.classList.add("hidden"); }
      }, 300);
    });
    qs("#btn-deudores").addEventListener("click", loadDeudores);
    qs("#btn-back-deudores").addEventListener("click", () => setView("route"));
    const finBtn = qs("#btn-finalizar-ruta"); if (finBtn) finBtn.addEventListener("click", finalizarRutaActual);
    const hBtn = qs("#btn-history"); if (hBtn) hBtn.addEventListener("click", loadRouteHistory);
    const hClose = qs("#btn-history-close"); if (hClose) hClose.addEventListener("click", () => backToActiveRoute());
    qsa(".route-nav-btn[data-route-sec]").forEach(btn => btn.addEventListener("click", () => { const sec=btn.getAttribute("data-route-sec"); if(sec==="historial") return loadRouteHistory(); return backToActiveRoute(); }));
    const btnPrintRoute = qs("#btn-print-route"); if (btnPrintRoute) btnPrintRoute.addEventListener("click", () => printRouteSheet(state.route, state.entregas));
    document.addEventListener("click", (ev) => {
      const openBtn = ev.target.closest ? ev.target.closest("[data-cal-open]") : null;
      if (openBtn) { openCalendar(openBtn.getAttribute("data-cal-open") === "adm" ? "adm" : "rep"); return; }
      const inCal = ev.target.closest ? ev.target.closest("#cal-modal") : null;
      if (!inCal) return;
      const which = state.calScope || "rep";
      if (!state.cal || !state.cal[which]) return;
      const todayBtn = ev.target.closest("[data-cal-today]");
      if (todayBtn) {
        const t = todayISO(); state.cal[which].cursor = t.slice(0, 7);
        closeCalModal();
        if (which === "rep") { const de = qs("#route-date"); if (de) de.value = t; state.routeDate = t; loadRoute({ fecha: t, idRuta: null }); }
        else { const af = qs("#admin-fecha"); if (af) af.value = t; state.admin.fecha = t; loadAdminSection(state.admin.section === "dashboard" ? "dashboard" : "rutas"); }
        return;
      }
      const nav = ev.target.closest("[data-cal-nav]");
      if (nav) { state.cal[which].cursor = calShift(state.cal[which].cursor, Number(nav.getAttribute("data-cal-nav") || 0)); loadCalendar(which); return; }
      const dayBtn = ev.target.closest("[data-cal-day]");
      if (!dayBtn) return;
      const day = dayBtn.getAttribute("data-cal-day"); if (!day) return;
      closeCalModal();
      if (which === "rep") { const de = qs("#route-date"); if (de) de.value = day; state.routeDate = day; loadRoute({ fecha: day, idRuta: null }); }
      else { const af = qs("#admin-fecha"); if (af) af.value = day; state.admin.fecha = day; loadAdminSection(state.admin.section === "dashboard" ? "dashboard" : "rutas"); }
    });
    const routePicker = qs("#route-picker"); if (routePicker) routePicker.addEventListener("change", async () => { const idRuta = routePicker.value; if (idRuta) await loadRoute({ idRuta, fecha: qs("#route-date")?.value || state.routeDate || todayISO() }); });
    const routeDate = qs("#route-date"); if (routeDate) { routeDate.value = state.routeDate || savedRouteDateLS() || todayISO(); routeDate.addEventListener("change", async () => { state.routeDate = routeDate.value || todayISO(); await loadRoute({ fecha: state.routeDate, idRuta: null, forceToday: false }); }); }
    const btnRouteToday = qs("#btn-route-today"); if (btnRouteToday) btnRouteToday.addEventListener("click", async () => { const t=todayISO(); const de=qs("#route-date"); if(de) de.value=t; state.routeDate=t; await loadRoute({ fecha:t, idRuta:null, forceToday:true }); });
    const btnRouteLoadDate = qs("#btn-route-load-date"); if (btnRouteLoadDate) btnRouteLoadDate.addEventListener("click", async () => { const d=qs("#route-date")?.value || todayISO(); state.routeDate=d; await loadRoute({ fecha:d, idRuta:null }); });
    qs("#btn-geo")?.addEventListener("click", () => pedirUbicacionManual());
    const sd=qs("#search-deudores"); if(sd) sd.addEventListener("input", renderDeudores);
    const searchEl = qs("#search"); if (searchEl) searchEl.addEventListener("input", renderList);
    const fq = qs("#f-q"); if (fq) fq.addEventListener("input", renderList);
    const fe = qs("#f-estado"); if (fe) fe.addEventListener("change", renderList);
    const estEl = qs("#estado-entrega");
    if (estEl) estEl.addEventListener("change", () => {
      const v = String(estEl.value || "PENDIENTE").toUpperCase();
      const de = qs("#detail-estado"); if (de) de.innerHTML = badgeEstado(v);
      applyDetailMode(); updateCalcs();
    });
    ["p-efectivo","p-yape","p-transferencia","p-recibido","genera-deuda","cd-efectivo","cd-yape","cd-transferencia","cd-recibido"].forEach(id => {
      const el = qs(`#${id}`);
      if (!el) return;
      el.addEventListener("input", updateCalcs);
      el.addEventListener("change", updateCalcs);
    });
    qs("#btn-save").addEventListener("click", saveCurrent);
    _syncMetodosPago = initMetodoChips("p-metodos-chips", "p");
    _syncMetodosCobro = initMetodoChips("cd-metodos-chips", "cd");
    qs('#p-metodos-chips [data-metodo="credito"]')?.addEventListener("click", () => setTimeout(sincronizarCredito, 0));
    qs("#btn-toggle-detalle-pedido")?.addEventListener("click", () => {
      const box = qs("#detalle-pedido-top"); if (!box) return;
      const abrir = box.classList.contains("hidden");
      box.classList.toggle("hidden", !abrir);
      const b = qs("#btn-toggle-detalle-pedido");
      if (b) { b.setAttribute("aria-expanded", String(abrir)); b.classList.toggle("abierto", abrir); const s = b.querySelector("span"); if (s) s.textContent = abrir ? "Ocultar detalle del pedido" : "Ver detalle del pedido"; }
    });
    qs("#btn-ajuste-toggle")?.addEventListener("click", () => {
      const w = qs("#ajuste-wrap"); if (!w) return;
      const abrir = w.classList.contains("hidden");
      w.classList.toggle("hidden", !abrir);
      const b = qs("#btn-ajuste-toggle"); if (b) b.textContent = abrir ? "− Descuento / corrección de precio" : "+ Descuento / corrección de precio";
      if (!abrir) {
        // Al cerrar: si el ajuste venia guardado se RESTAURA (nunca se borra por cerrar el bloque);
        // si fue digitado en esta sesion, se limpia.
        let restaurado = false;
        try {
          const g = w.dataset.guardado ? JSON.parse(w.dataset.guardado) : null;
          if (g) { const tEl = qs("#adj-tipo"); if (tEl) tEl.value = g.tipo || ""; const mEl = qs("#adj-monto"); if (mEl) mEl.value = g.monto || ""; const moEl = qs("#adj-motivo"); if (moEl) moEl.value = g.motivo || ""; restaurado = true; }
        } catch (e) {}
        if (!restaurado) ["adj-tipo", "adj-monto", "adj-motivo"].forEach(id => { const el = qs("#" + id); if (el) el.value = ""; });
        updateCalcs();
      }
    });
    // Destino del abono (pedidos / PRE VENTAS): al cambiarlo se redistribuye el monto ingresado
    qs("#cd-destino-abono")?.addEventListener("change", () => { updateCalcs(); });
    qs("#cd-incluir-otras")?.addEventListener("change", (ev) => {
      const on = !!ev.target.checked;
      qsa(".cobro-otras").forEach(box => box.classList.toggle("hidden", !on));
      if (!on) qsa(".cobro-otras .cd-monto, .cobro-otras .cdpv-monto").forEach(x => { x.value = ""; x.dataset.manual = ""; });
      updateCalcs();
    });
    ["btn-add-agregado","btn-add-agregado-bottom"].forEach(id => { const b = qs("#"+id); if (b) b.addEventListener("click", () => { addAgregadoRow({}, (qsa(".ag-row").length+1), { focus: true }); updateAgregadosTotals(); }); });
    ["ag-base-bultos","ag-base-monto"].forEach(id => { const el=qs("#"+id); if (el) el.addEventListener("input", updateAgregadosTotals); });

    // Actualizacion inteligente de version:
    // - Si hay manipulacion/uso (toques, teclas, escritura, scroll, modal activo reciente o datos
    //   sin guardar) NUNCA recarga: solo muestra el aviso y reintenta.
    // - Si no hay manipulacion (30s sin actividad; 90s si hay un modal abierto), recarga sola una
    //   vez por version nueva. Nunca recarga en segundo plano ni al volver a la app: al retomarla
    //   el reloj de inactividad vuelve a cero y recien cuenta desde ahi.
    // - El usuario tambien puede tocar "Actualizar ahora" (inmediato, salvo datos sin guardar)
    //   o "Ahora no" (descarta esa version en esta sesion).
    let pendingReloadVersion = null;
    let _ultimaActividad = Date.now();
    const _marcarActividad = () => { _ultimaActividad = Date.now(); };
    ["pointerdown", "keydown", "touchstart", "input", "change", "wheel", "scroll"].forEach(tn => window.addEventListener(tn, _marcarActividad, { passive: true }));
    const puedeRecargarAuto = () => {
      try {
        if (document.visibilityState !== "visible") return false; // en segundo plano, jamas
        if (_modalesSucios && _modalesSucios.size) return false; // datos sin guardar: jamas recargar encima
        const saveBtn = qs("#btn-save"); if (saveBtn && saveBtn.disabled && saveBtn.textContent.includes("Guardando")) return false;
        if (document.querySelector("#loading:not(.hidden)")) return false;
        const inactivoMs = Date.now() - _ultimaActividad;
        if (anyModalOpen()) return inactivoMs >= 90000; // modal abierto: exige 90s sin tocar nada
        return inactivoMs >= 30000; // sin manipulacion hace 30s (aunque quede un campo enfocado)
      } catch (e) { return false; }
    };
    const mostrarBannerVersion = (ver) => {
      const b = qs("#update-banner"); if (!b) return;
      pendingReloadVersion = ver;
      const vEl = qs("#update-banner-ver"); if (vEl) vEl.textContent = ver ? `(${ver})` : "";
      b.classList.remove("hidden");
    };
    const ocultarBannerVersion = () => { const b = qs("#update-banner"); if (b) b.classList.add("hidden"); };
    const reloadOnce = (ver) => {
      try {
        const lastFor = sessionStorage.getItem("me_reload_for_version") || "";
        if (ver && lastFor === ver) return;
        const last = Number(sessionStorage.getItem("me_sw_reload_ts") || 0);
        if (Date.now() - last < 15000) return;
        sessionStorage.setItem("me_sw_reload_ts", String(Date.now()));
        if (ver) sessionStorage.setItem("me_reload_for_version", ver);
      } catch (e) {}
      if (window.__meSwReloaded) return;
      window.__meSwReloaded = true;
      window.location.reload();
    };
    const checkAppVersion = async () => {
      try {
        const res = await API.ping();
        if (res && res.ok && res.version && res.version !== APP_VERSION) {
          let yaIntentado = "", descartada = "";
          try { yaIntentado = sessionStorage.getItem("me_reload_for_version") || ""; descartada = sessionStorage.getItem("me_update_dismissed") || ""; } catch (e) {}
          if (yaIntentado === res.version || descartada === res.version) { pendingReloadVersion = null; ocultarBannerVersion(); return; }
          // Aviso + recarga automatica SOLO si no hay manipulacion (ver puedeRecargarAuto).
          // El SW ya se actualizo solo en segundo plano; esta pagina sigue en la version actual
          // mientras el usuario este usando el sistema.
          if (pendingReloadVersion !== res.version) mostrarBannerVersion(res.version);
          else pendingReloadVersion = res.version;
          if (puedeRecargarAuto()) { pendingReloadVersion = null; reloadOnce(res.version); }
        } else if (res && res.ok) {
          pendingReloadVersion = null; ocultarBannerVersion();
        }
      } catch (e) {}
    };
    checkAppVersion();
    setInterval(checkAppVersion, 60 * 1000);
    setInterval(() => { if (pendingReloadVersion) checkAppVersion(); }, 10000);
    window.addEventListener("focus", () => { _marcarActividad(); checkAppVersion(); });
    window.addEventListener("pageshow", () => { _marcarActividad(); checkAppVersion(); });
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { _marcarActividad(); checkAppVersion(); } });
    qs("#btn-update-now")?.addEventListener("click", () => {
      const ver = pendingReloadVersion; if (!ver) return;
      try { if (_modalesSucios && _modalesSucios.size) { toast("Guarda o cierra primero el formulario abierto y luego toca Actualizar.", 5000); return; } } catch (e) {}
      reloadOnce(ver);
    });
    qs("#btn-update-later")?.addEventListener("click", () => {
      try { if (pendingReloadVersion) sessionStorage.setItem("me_update_dismissed", pendingReloadVersion); } catch (e) {}
      pendingReloadVersion = null;
      ocultarBannerVersion();
    });
    // (La sincronizacion en vivo de presencia/usuarios/dashboard la hace startLiveSync cada 10s)
    // Año del pie: siempre el año actual del dispositivo (se actualiza solo al cambiar de año, sin recargar)
    function actualizarAnioFooter() {
      const anio = String(new Date().getFullYear());
      document.querySelectorAll(".footer-year-auto").forEach(el => { el.textContent = anio; });
    }
    actualizarAnioFooter();
    setInterval(actualizarAnioFooter, 60000);
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("sw.js").then((reg) => {
        try { reg.update(); } catch (e) {}
        setInterval(() => { try { reg.update(); } catch (e) {} }, 60 * 1000);
        window.addEventListener("focus", () => { try { reg.update(); } catch (e) {} });
        if (reg.waiting) reg.waiting.postMessage({ type: "SKIP_WAITING" });
        reg.addEventListener("updatefound", () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener("statechange", () => {
            if (nw.state === "installed" && navigator.serviceWorker.controller) {
              nw.postMessage({ type: "SKIP_WAITING" });
            }
          });
        });
      }).catch(() => {});
      navigator.serviceWorker.addEventListener("controllerchange", () => { checkAppVersion(); });
    }
  }

  function saveScrollPos() {
    try {
      if (anyModalOpen()) return;
      const view = !qs("#view-admin")?.classList.contains("hidden") ? "admin" : !qs("#view-deudores")?.classList.contains("hidden") ? "deudores" : !qs("#view-route")?.classList.contains("hidden") ? "route" : "login";
      sessionStorage.setItem("me_scroll", JSON.stringify({ y: Math.round(window.scrollY || 0), view, admSec: state.admin?.section || "dashboard" }));
    } catch (e) {}
  }
  function restoreScrollPos() {
    try {
      const s = JSON.parse(sessionStorage.getItem("me_scroll") || "null");
      if (!s) return;
      if (s.view === "admin" && state.isAdmin && s.admSec) state.admin.section = s.admSec;
      setTimeout(() => { try { window.scrollTo(0, s.y || 0); } catch (e) {} }, 900);
    } catch (e) {}
  }

  function init() {
    window.__meStarted = true;
    console.info("[ME] Mundo Escolar", APP_VERSION);
    bind();
    loadSession();
    window.__meOnSessionClosed = () => {
      if (!state.session) return;
      logout();
      toast("Tu sesión fue cerrada o iniciada en otro dispositivo. Ingresa tu PIN nuevamente.", 5000);
    };
    let _scrollT = null;
    window.addEventListener("scroll", () => { if (_scrollT) return; _scrollT = setTimeout(() => { _scrollT = null; saveScrollPos(); }, 300); }, { passive: true });
    window.addEventListener("beforeunload", saveScrollPos);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") saveScrollPos(); });
    const savedMe = (() => { try { return JSON.parse(sessionStorage.getItem("me_scroll") || "null"); } catch (e) { return null; } })();
    if (state.session && state.session.pin && state.session.usuario && state.session.usuario.token) {
      prepararSeguimiento();
      if (state.isAdmin) { if (savedMe && savedMe.view === "admin" && savedMe.admSec) state.admin.section = savedMe.admSec; loadAdminDashboard(); }
      else loadRoute();
    } else {
      state.session = null;
      try { localStorage.removeItem("me_session"); } catch (e) {}
      setView("login");
    }
    startLiveSync();
    restoreScrollPos();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
