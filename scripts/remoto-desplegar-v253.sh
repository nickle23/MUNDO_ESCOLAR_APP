#!/usr/bin/env bash
# Lado servidor del despliegue v253: respaldo previo + reinicio PM2 + ping local.
# Recibe la raiz de la app como $1. Lo ejecuta scripts/desplegar-v253.ps1.
set -e

APP_ROOT="$1"
if [ -z "$APP_ROOT" ] || [ ! -f "$APP_ROOT/api/src/index.js" ]; then
  echo "ERROR: raiz de app invalida: '$APP_ROOT'"
  exit 1
fi

# 1) Respaldo de los archivos que se van a reemplazar (por si hay que volver atras)
STAMP=$(date +%Y%m%d-%H%M%S)
BK="$APP_ROOT/deploy-backups/v253-$STAMP"
mkdir -p "$BK"
for f in index.html css/styles.css js/app.js js/api.js sw.js api/src/index.js api/src/services/admin.js api/src/services/debts.js api/src/services/preventas.js api/src/services/saveEntrega.js api/src/services/auth.js; do
  if [ -f "$APP_ROOT/$f" ]; then
    mkdir -p "$BK/$(dirname "$f")"
    cp "$APP_ROOT/$f" "$BK/$f"
  fi
done
echo "Respaldo previo guardado en: $BK"

# 2) Reinicio de la API (PM2 si esta; si no, se avisa para reinicio manual)
cd "$APP_ROOT/api"
if command -v pm2 >/dev/null 2>&1; then
  NAME=$(pm2 jlist 2>/dev/null | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{const a=JSON.parse(d);const p=a.find(x=>/index\\.js/.test((x.pm2_env&&x.pm2_env.pm_exec_path)||''));console.log(p?p.name:'')}catch(e){console.log('')}})")
  if [ -n "$NAME" ]; then
    echo "Reiniciando proceso PM2: $NAME"
    pm2 restart "$NAME"
  else
    echo "Sin proceso PM2 identificado; reiniciando todos:"
    pm2 restart all
  fi
else
  echo "AVISO: pm2 no encontrado en el PATH. Reinicia el servicio de la API manualmente"
  echo "       (systemctl restart <servicio> o el comando que uses en este servidor)."
fi

# 3) Verificacion local del ping (la confirmacion final la hace el script de Windows contra produccion)
sleep 2
echo "Ping local:"
curl -s http://127.0.0.1:3001/api/ping || echo "(sin respuesta en 3001: si tu API usa otro PORT, verifica ese puerto)"
echo ""
echo "Listo."
