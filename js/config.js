(function () {
  var isLocal = /^(localhost|127\.0\.0\.1)$/i.test(location.hostname);
  window.APP_CONFIG = {
    APP_NAME: "Mundo Escolar - Rutas",
    // Local: API Node en localhost. VPS/produccion: mismo origen detras de Nginx (/api).
    API_URL: isLocal ? "http://localhost:3001/api" : (location.origin + "/api"),
    TIMEZONE: "America/Lima",
    DEFAULT_DATE: "today",
    REQUEST_MODE: "auto"
  };
})();
