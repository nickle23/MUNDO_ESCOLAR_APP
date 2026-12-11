// Configuración del frontend
// Apunta a la API Node.js + SQL Server 2022.
// - Local (misma PC): http://localhost:3001/api
// - Desde GitHub Pages / repartidores en calle: usa la URL HTTPS de tu túnel (Cloudflare Tunnel/ngrok)
//   Ejemplo: https://api-mundoescolar.tudominio.com/api

window.APP_CONFIG = {
  APP_NAME: "Mundo Escolar - Rutas",
  API_URL: "http://localhost:3001/api",
  TIMEZONE: "America/Lima",
  DEFAULT_DATE: "today",
  REQUEST_MODE: "auto"
};