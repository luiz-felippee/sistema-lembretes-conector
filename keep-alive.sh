#!/usr/bin/env bash
# Keep-alive OPCIONAL do conector no Render free.
# Ping a GET /health a cada 10 minutos, para o serviço não dormir
# após 15 min sem tráfego. Ver KEEP-ALIVE.md — o recomendado é usar
# cron-job.org ou UptimeRobot (não dependem do seu computador ligado).
#
# Uso:
#   1. Edite URL abaixo com a URL real do seu serviço no Render.
#   2. bash keep-alive.sh
# Para parar: Ctrl+C.
set -u

URL="${CONECTOR_URL:-https://conector-sistema-lembretes.onrender.com/health}"
INTERVALO="${INTERVALO_SEGUNDOS:-600}" # 10 minutos

if [ "$URL" = "https://conector-sistema-lembretes.onrender.com/health" ]; then
  echo "AVISO: edite a variável CONECTOR_URL com a URL real do seu serviço no Render."
  echo "Exemplo: CONECTOR_URL=https://meu-servico.onrender.com/health bash keep-alive.sh"
fi

echo "Keep-alive do conector: ping em $URL a cada ${INTERVALO}s (Ctrl+C para parar)"
while true; do
  DATA="$(date '+%Y-%m-%d %H:%M:%S')"
  CODIGO="$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 "$URL" || echo 'falha')"
  echo "[$DATA] /health -> HTTP $CODIGO"
  sleep "$INTERVALO"
done
