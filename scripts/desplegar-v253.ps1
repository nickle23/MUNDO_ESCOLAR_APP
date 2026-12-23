# Despliegue v253 al VPS - ejecutar desde la raiz del repo:
#   powershell -ExecutionPolicy Bypass -File scripts\desplegar-v253.ps1
# Te pedira la contrasena SSH de tu VPS (varias veces: es OpenSSH).
# Hace: 1) descubre la carpeta de la app en el servidor, 2) guarda respaldo de los
# archivos actuales en deploy-backups/ (dentro de la app, en el servidor),
# 3) sube los archivos v253, 4) reinicia la API con PM2, 5) verifica /api/ping = v253.
$ErrorActionPreference = 'Stop'

$Server   = '77.216.245.160'
$User     = 'root'   # <-- SI tu usuario SSH no es root, cambialo aqui (ej. 'ubuntu')
$Remote   = "$User@$Server"
$AppLocal = Split-Path -Parent $PSScriptRoot   # scripts/ vive en la raiz del repo
Set-Location $AppLocal

$Files = @(
  'index.html',
  'css/styles.css',
  'js/app.js',
  'js/api.js',
  'sw.js',
  'api/src/index.js',
  'api/src/services/admin.js',
  'api/src/services/debts.js',
  'api/src/services/preventas.js',
  'api/src/services/saveEntrega.js',
  'api/src/services/auth.js'
)

Write-Host "Conectando a $Remote para ubicar la app..."
$found = ssh $Remote "find /opt /srv /home /root /var/www -maxdepth 5 -path '*/api/src/index.js' 2>/dev/null | head -n 1"
$AppRoot = (($found | Select-Object -First 1) -join '').Trim() -replace '/api/src/index\.js$', ''
if ([string]::IsNullOrWhiteSpace($AppRoot)) {
  throw "No se encontro api/src/index.js en el VPS. Revisa el usuario SSH ($User) o la ruta de la app a mano y vuelve a intentar."
}
Write-Host "Raiz de la app en el VPS: $AppRoot"

Write-Host "Subiendo script remoto..."
scp scripts/remoto-desplegar-v253.sh "${Remote}:/tmp/remoto-desplegar-v253.sh"
if ($LASTEXITCODE -ne 0) { throw "Fallo al subir el script remoto." }

foreach ($f in $Files) {
  $dir = Split-Path -Parent $f
  if ($dir) { ssh $Remote "mkdir -p '$AppRoot/$dir'" }
  scp $f "${Remote}:$AppRoot/$f"
  if ($LASTEXITCODE -ne 0) { throw "Fallo al subir $f" }
  Write-Host "  subido $f"
}

Write-Host "Respaldo previo + reinicio de la API en el VPS..."
ssh $Remote "bash /tmp/remoto-desplegar-v253.sh '$AppRoot'"

Write-Host "Verificando version en produccion..."
Start-Sleep -Seconds 3
$ping = Invoke-RestMethod -Uri "https://$Server.nip.io/api/ping" -TimeoutSec 30
Write-Host "Ping produccion: $($ping | ConvertTo-Json -Compress)"
if ($ping.version -ne 'v253') {
  Write-Warning "OJO: la version en produccion aun no es v253. Revisa los logs de PM2 en el VPS (pm2 logs) y vuelve a ejecutar este script."
  exit 1
}
Write-Host ""
Write-Host "DESPLIEGUE v253 OK. Abre https://$Server.nip.io y pulsa Ctrl+F5 (en el celular, cierra y vuelve a abrir la app instalada) para ver la version nueva."
