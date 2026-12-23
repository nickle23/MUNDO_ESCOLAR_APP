(function () {
  const cfg = () => window.APP_CONFIG || {};

  function getApiUrl() {
    const url = (cfg().API_URL || "").trim();
    if (!url) throw new Error("Configura API_URL en web/js/config.js");
    return url;
  }

  function toQuery(params) {
    const usp = new URLSearchParams();
    Object.keys(params || {}).forEach((k) => {
      const v = params[k];
      if (v === undefined || v === null) return;
      usp.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
    });
    return usp.toString();
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = 20000) {
    const ctrl = new AbortController();
    const tm = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: ctrl.signal });
    } catch (e) {
      if (e && e.name === "AbortError") throw new Error("La solicitud tardó demasiado. Verifica tu conexión o el servidor API.");
      if (e instanceof TypeError) throw new Error("No se pudo conectar con el servidor API. Verifica que la API esté encendida y la URL de configuración.");
      throw e;
    } finally { clearTimeout(tm); }
  }

  function checkSessionClosed(json, action) {
    try {
      if (json && json.ok === false && action !== "login" && /sesi[oó]n cerrada/i.test(String(json.error || "")) && window.__meOnSessionClosed) window.__meOnSessionClosed();
    } catch (e) {}
  }

  async function request(action, payload = {}, method = "POST") {
    const base = getApiUrl();
    const mode = (cfg().REQUEST_MODE || "auto").toLowerCase();
    try {
      const sess = JSON.parse(localStorage.getItem("me_session") || "null");
      const token = sess && (sess.token || (sess.usuario && sess.usuario.token));
      if (token && action !== "login") payload = { ...payload, token };
    } catch (e) {}

    // Prefer GET for simple actions or when forced, to reduce CORS/preflight issues in some deployments
    // Seguridad: las credenciales (PIN/token) nunca viajan en la URL; todo va por POST (solo ping es GET)
    const preferGet = method === "GET" || mode === "get";

    if (preferGet) {
      const qs = toQuery({ action, ...payload });
      const url = base + (base.includes("?") ? "&" : "?") + qs;
      const res = await fetchWithTimeout(url, { method: "GET", redirect: "follow" });
      const text = await res.text();
      const __j = parseResponse(text);
      checkSessionClosed(__j, action);
      return __j;
    }

    // POST: send as text/plain to avoid preflight where possible; Apps Script reads e.postData.contents
    // Restaurar/reiniciar tardan mas que una consulta normal: se les da timeout amplio
    const timeoutMs = (action === "adminRestore" || action === "adminResetSistema") ? 180000 : 20000;
    const body = JSON.stringify({ action, ...payload });
    const res = await fetchWithTimeout(base, {
      method: "POST",
      redirect: "follow",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body,
    }, timeoutMs);
    const text = await res.text();
    const __j = parseResponse(text);
    checkSessionClosed(__j, action);
    return __j;
  }

  function parseResponse(text) {
    try {
      return JSON.parse(text);
    } catch (e) {
      // Some deployments may return HTML (error/login page) if misconfigured
      const snippet = (text || "").slice(0, 200);
      throw new Error("Respuesta no válida del API. Verifica la URL /exec y permisos. Detalle: " + snippet);
    }
  }

  // Descarga de archivos del servidor (respaldos JSON/.bak): POST autenticado que devuelve el archivo binario
  async function descargarArchivo(action, payload = {}) {
    const base = getApiUrl();
    let token = "", pinSesion = "";
    try { const sess = JSON.parse(localStorage.getItem("me_session") || "null"); token = (sess && (sess.token || (sess.usuario && sess.usuario.token))) || ""; pinSesion = (sess && sess.pin) || ""; } catch (e) {}
    const res = await fetchWithTimeout(base, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ action, ...payload, token, pin: pinSesion }) }, 60000);
    const disp = String(res.headers.get("content-disposition") || "");
    const ctDl = String(res.headers.get("content-type") || "");
    if (!res.ok || (!disp.includes("attachment") && !ctDl.includes("text/csv") && !ctDl.includes("octet-stream"))) {
      let msg = "No se pudo descargar el archivo.";
      try { const j = await res.json(); msg = (j && j.error) || msg; } catch (e) {}
      throw new Error(msg);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = String(payload.archivo || "respaldo").split("/").pop();
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    return true;
  }

  const api = {
    ping: () => request("ping", {}, "GET"),
    login: (pin, dispositivo) => request("login", { pin, dispositivo: dispositivo || "" }),
    logout: (data) => request("logout", data),
    reportarUbicacion: (data) => request("reportarUbicacion", data),
    sessionPing: (data) => request("sessionPing", data || {}),
    registrarEventoSeguridad: (data) => request("registrarEventoSeguridad", data),
    getRouteToday: (params) => request("getRouteToday", params),
    listRoutes: (params) => request("listRoutes", params),
    listRouteDates: (params) => request("listRouteDates", params),
    getRouteById: (params) => request("getRouteById", params),
    getClientDebts: (params) => request("getClientDebts", typeof params === "string" ? { idCliente: params } : (params || {})),
    saveEntrega: (data) => request("saveEntrega", data),
    finalizarRuta: (data) => request("finalizarRuta", data),
    listDeudores: (params) => request("listDeudores", params),
    cobrarDeudas: (data) => request("cobrarDeudas", data),
    registrarDeudaManual: (data) => request("registrarDeudaManual", data),
    clienteEstadoCuenta: (data) => request("clienteEstadoCuenta", data),
    clienteEstadoCuentaDescargar: (data) => descargarArchivo("clienteEstadoCuentaDescargar", data),
    adminDashboard: (params) => request("adminDashboard", params),
    adminListRutas: (params) => request("adminListRutas", params),
    adminRouteDetail: (params) => request("adminRouteDetail", params),
    adminDeudas: (params) => request("adminDeudas", params),
    adminDeleteDeuda: (params) => request("adminDeleteDeuda", params),
    adminMovimientos: (params) => request("adminMovimientos", params),
    adminListUsuarios: (params) => request("adminListUsuarios", params),
    adminSaveUsuario: (data) => request("adminSaveUsuario", data),
    adminKickUsuario: (data) => request("adminKickUsuario", data),
    adminBackup: (data) => request("adminBackup", data),
    adminPresencia: (data) => request("adminPresencia", data),
    adminBackupListar: (data) => request("adminBackupListar", data),
    adminBackupCrear: (data) => request("adminBackupCrear", data),
    adminBackupDescargar: (archivo) => descargarArchivo("adminBackupDescargar", { archivo }),
    adminMovimientosDescargar: (data) => descargarArchivo("adminMovimientosDescargar", data),
    adminRestore: (data) => request("adminRestore", data),
    adminResetSistema: (data) => request("adminResetSistema", data),
    adminDeleteMovimiento: (data) => request("adminDeleteMovimiento", data),
    adminDeleteMovimientosRango: (data) => request("adminDeleteMovimientosRango", data),
    adminDeleteUsuario: (data) => request("adminDeleteUsuario", data),
    adminDeleteVendedor: (data) => request("adminDeleteVendedor", data),
    adminActivarCobrosRuta: (data) => request("adminActivarCobrosRuta", data),
    adminCajaDetalle: (params) => request("adminCajaDetalle", params),
    asistenciasEmpleados: (data) => request("asistenciasEmpleados", data),
    asistenciasGuardarEmpleado: (data) => request("asistenciasGuardarEmpleado", data),
    asistenciasEliminarEmpleado: (data) => request("asistenciasEliminarEmpleado", data),
    asistenciasDia: (data) => request("asistenciasDia", data),
    asistenciasGuardarDia: (data) => request("asistenciasGuardarDia", data),
    asistenciasReporte: (data) => request("asistenciasReporte", data),
    asistenciasFeriados: (data) => request("asistenciasFeriados", data),
    asistenciasGuardarFeriado: (data) => request("asistenciasGuardarFeriado", data),
    asistenciasEliminarFeriado: (data) => request("asistenciasEliminarFeriado", data),
    asistenciasEliminarRegistros: (data) => request("asistenciasEliminarRegistros", data),
    // PRE VENTAS
    preventasListar: (params) => request("preventasListar", params),
    preventaGuardar: (data) => request("preventaGuardar", data),
    preventaCerrar: (data) => request("preventaCerrar", data),
    preventaReabrir: (data) => request("preventaReabrir", data),
    preventaDetalle: (params) => request("preventaDetalle", params),
    preventaClientes: (params) => request("preventaClientes", params),
    preventaClienteResumen: (params) => request("preventaClienteResumen", params),
    preventaClienteAgregar: (data) => request("preventaClienteAgregar", data),
    preventaClienteCrearAgregar: (data) => request("preventaClienteCrearAgregar", data),
    preventaClienteGuardar: (data) => request("preventaClienteGuardar", data),
    preventaCreditos: (params) => request("preventaCreditos", params),
    preventaCreditoGuardar: (data) => request("preventaCreditoGuardar", data),
    preventaCreditoAnular: (data) => request("preventaCreditoAnular", data),
    preventaCronograma: (params) => request("preventaCronograma", params),
    preventaCuotaGuardar: (data) => request("preventaCuotaGuardar", data),
    preventaCuotaEliminar: (data) => request("preventaCuotaEliminar", data),
    preventaPagos: (params) => request("preventaPagos", params),
    preventaPagoRegistrar: (data) => request("preventaPagoRegistrar", data),
    preventaPagoAnular: (data) => request("preventaPagoAnular", data),
    preventaDespachos: (params) => request("preventaDespachos", params),
    preventaDespachoRegistrar: (data) => request("preventaDespachoRegistrar", data),
    preventaDespachoAnular: (data) => request("preventaDespachoAnular", data),
    preventaEstadoCuenta: (params) => request("preventaEstadoCuenta", params),
    preventaReporteGeneral: (params) => request("preventaReporteGeneral", params),
    preventaPermisos: (params) => request("preventaPermisos", params),
    preventaPermisoGuardar: (data) => request("preventaPermisoGuardar", data),
    preventaAuditoria: (params) => request("preventaAuditoria", params),
    eventosCalendario: (params) => request("eventosCalendario", params),
    preventaDespachoEditar: (data) => request("preventaDespachoEditar", data),
    preventaEliminar: (data) => request("preventaEliminar", data),
    preventaClienteQuitar: (data) => request("preventaClienteQuitar", data),
    deudasVigentesCliente: (params) => request("deudasVigentesCliente", params),
    preventaCreditoEliminar: (data) => request("preventaCreditoEliminar", data),
    adminSistemaCompleto: (data) => descargarArchivo("adminSistemaCompleto", data),
    adminSistemaVenta: (data) => descargarArchivo("adminSistemaVenta", data),
    adminListClientes: (params) => request("adminListClientes", params),
    adminSaveCliente: (data) => request("adminSaveCliente", data),
    adminDeleteCliente: (data) => request("adminDeleteCliente", data),
    adminDeleteRuta: (data) => request("adminDeleteRuta", data),
    adminReopenRuta: (data) => request("adminReopenRuta", data),
    adminListVendedores: (params) => request("adminListVendedores", params),
    adminSaveVendedor: (data) => request("adminSaveVendedor", data),
    adminCreateRuta: (data) => request("adminCreateRuta", data),
    adminUpdateRuta: (data) => request("adminUpdateRuta", data),
    adminSaveCargaAutoventa: (data) => request("adminSaveCargaAutoventa", data),
    registrarVentaAutoventa: (data) => request("registrarVentaAutoventa", data),
    anularVentaAutoventa: (data) => request("anularVentaAutoventa", data),
    buscarClientes: (params) => request("buscarClientes", params),
    adminAddEntrega: (data) => request("adminAddEntrega", data),
    adminDeleteEntrega: (data) => request("adminDeleteEntrega", data),
    adminReorderEntregas: (data) => request("adminReorderEntregas", data),
    adminFinalizarRuta: (data) => request("adminFinalizarRuta", data),
  };

  window.API = api;
})();