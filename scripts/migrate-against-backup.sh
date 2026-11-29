#!/usr/bin/env bash
# Prueba las migraciones pendientes contra una copia del backup de producción (issue #148).
#
# Restaura el backup en un Postgres descartable (contenedor Docker con nombre único y
# puerto libre en 127.0.0.1), corre `pnpm run migration:run` apuntando SOLO a ese
# contenedor y, con --with-tests, los tests de integración sobre un clon TEMPLATE
# (nunca sobre la base restaurada: los tests hacen TRUNCATE). Nunca toca producción
# ni se conecta a otro host: el backup ya tiene que estar descifrado en esta máquina.
#
# Uso (desde la raíz del repo, en la PC autorizada):
#   scripts/migrate-against-backup.sh [--with-tests] [--keep] <ruta-backup>
#
# Formatos: custom (`pg_dump -Fc`, .dump/.backup u otro) con pg_restore, y plano
# (.sql o .sql.gz) con psql. Un .dump.gpg se descifra antes con gpg (ver docs/backups.md).
#
#   --with-tests  además corre los tests de integración sobre <db>_bk_test (clon TEMPLATE)
#   --keep        no borra el contenedor al terminar (imprime cómo conectarse)
set -euo pipefail

IMAGE="${MIGRATE_BACKUP_IMAGE:-postgres:16-alpine}"
CONTAINER="finflow-migrate-backup-$$-$RANDOM"
DB="finflow"
TEST_DB="${DB}_bk_test"   # debe terminar en _test (tests/integration/helpers/testDbGuard.js)
PG_PASSWORD="migrate_backup"

usage() { echo "Uso: $0 [--with-tests] [--keep] <ruta-backup>" >&2; exit 2; }

WITH_TESTS=0
KEEP=0
BACKUP=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --with-tests) WITH_TESTS=1; shift ;;
    --keep) KEEP=1; shift ;;
    -h|--help) usage ;;
    -*) echo "Opción desconocida: $1" >&2; usage ;;
    *) [[ -z "$BACKUP" ]] || usage; BACKUP="$1"; shift ;;
  esac
done
[[ -n "$BACKUP" ]] || usage
[[ -f "$BACKUP" ]] || { echo "No existe $BACKUP" >&2; exit 1; }
[[ "$BACKUP" != *.gpg ]] || { echo "El backup está cifrado: descifralo antes con gpg (docs/backups.md)" >&2; exit 1; }

# Guarda: si el entorno trae un DB_HOST, tiene que ser local. Evita correr con un
# shell que tenga exportadas variables de producción por error.
if [[ -n "${DB_HOST:-}" && "$DB_HOST" != "127.0.0.1" && "$DB_HOST" != "localhost" ]]; then
  echo "✗ Abortado: DB_HOST=\"$DB_HOST\" no es local (solo 127.0.0.1/localhost). No se ejecutó nada." >&2
  exit 1
fi

cd "$(dirname "$0")/.."

cleanup() {
  if (( KEEP )); then
    echo "→ --keep: contenedor $CONTAINER sigue vivo (docker rm -f $CONTAINER para borrarlo)"
  else
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

t0=$(date +%s)
elapsed() { echo "$(( $(date +%s) - $1 )) s"; }
q() { docker exec "$CONTAINER" psql -U postgres -d "$1" -tAc "$2"; }

echo "→ Levantando $IMAGE descartable ($CONTAINER)"
# -p 127.0.0.1::5432 → Docker elige un puerto libre, solo en loopback.
docker run -d --name "$CONTAINER" -e POSTGRES_PASSWORD="$PG_PASSWORD" -e POSTGRES_DB="$DB" \
  -p 127.0.0.1::5432 "$IMAGE" >/dev/null
# Por TCP: durante el init la imagen levanta un server temporal solo en el socket Unix.
for _ in $(seq 1 30); do
  docker exec "$CONTAINER" pg_isready -h 127.0.0.1 -U postgres -d "$DB" >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$CONTAINER" pg_isready -h 127.0.0.1 -U postgres -d "$DB" >/dev/null || { echo "Postgres no arrancó" >&2; exit 1; }
PORT="$(docker port "$CONTAINER" 5432/tcp | head -1 | sed 's/.*://')"
echo "  Escuchando en 127.0.0.1:$PORT"

echo "→ Restaurando $BACKUP"
t_restore=$(date +%s)
# El dump entra por stdin (sin docker cp: Git Bash reescribe las rutas del contenedor).
# Los OWNER TO del dump plano se descartan: el rol de producción no existe acá.
strip_owner() { sed -E '/^ALTER .* OWNER TO /d'; }
case "$BACKUP" in
  *.sql.gz) gzip -dc "$BACKUP" | strip_owner | docker exec -i "$CONTAINER" psql -q -v ON_ERROR_STOP=1 -U postgres -d "$DB" >/dev/null ;;
  *.sql)    strip_owner < "$BACKUP" | docker exec -i "$CONTAINER" psql -q -v ON_ERROR_STOP=1 -U postgres -d "$DB" >/dev/null ;;
  *)
    docker exec -i "$CONTAINER" pg_restore -l < "$BACKUP" >/dev/null 2>&1 \
      || { echo "✗ $BACKUP no es un dump custom (pg_restore -l falló) ni .sql/.sql.gz" >&2; exit 1; }
    docker exec -i "$CONTAINER" pg_restore --exit-on-error --no-owner --no-acl -U postgres -d "$DB" < "$BACKUP"
    ;;
esac
echo "  Restaurado en $(elapsed "$t_restore")"

before="$(q "$DB" "SELECT filename FROM _migrations ORDER BY 1" 2>/dev/null || true)"
echo "  Última migración del backup: $(tail -1 <<<"$before")"

echo "→ Corriendo migraciones (pnpm run migration:run)"
t_mig=$(date +%s)
log="$(mktemp)"
set +e
# Entorno explícito: todas las DB_* apuntan al contenedor; dotenv no pisa variables ya definidas.
DB_HOST=127.0.0.1 DB_PORT="$PORT" DB_NAME="$DB" DB_USER=postgres DB_PASSWORD="$PG_PASSWORD" \
  pnpm run --silent migration:run >"$log" 2>&1 &
mig_pid=$!
# migration.run.js no termina tras un error (pool.end() espera un cliente que nunca
# se libera): si aparece el error, se corta el proceso y se reporta como falla.
mig_status=""
while kill -0 "$mig_pid" 2>/dev/null; do
  if grep -q 'Error en ' "$log"; then
    sleep 1; kill "$mig_pid" 2>/dev/null; mig_status=1; break
  fi
  sleep 1
done
wait "$mig_pid"; rc=$?
mig_status="${mig_status:-$rc}"
set -e
after="$(q "$DB" "SELECT filename FROM _migrations ORDER BY 1" 2>/dev/null || true)"
applied="$(comm -13 <(echo "$before") <(echo "$after"))"

echo ""
echo "══ Reporte ══"
echo "Migraciones aplicadas: $(grep -c . <<<"$applied" || true)"
[[ -z "$applied" ]] || sed 's/^/  ✓ /' <<<"$applied"
if (( mig_status != 0 )); then
  echo "✗ FALLÓ la migración:"
  grep -E 'Error en |❌' "$log" | sed 's/^ */  /' || tail -20 "$log"
  echo "Tiempo migraciones: $(elapsed "$t_mig") · total: $(elapsed "$t0")"
  rm -f "$log"
  exit 1
fi
rm -f "$log"
echo "Tiempo migraciones: $(elapsed "$t_mig")"

if (( WITH_TESTS )); then
  echo "→ Tests de integración sobre $TEST_DB (clon TEMPLATE de $DB; la restaurada no se toca)"
  t_tests=$(date +%s)
  q postgres "CREATE DATABASE \"$TEST_DB\" TEMPLATE \"$DB\"" >/dev/null
  set +e
  NODE_ENV=test DB_HOST=127.0.0.1 DB_PORT="$PORT" DB_NAME="$TEST_DB" DB_USER=postgres DB_PASSWORD="$PG_PASSWORD" \
    pnpm run --silent test:integration
  test_status=$?
  set -e
  echo "Tests de integración: $([[ $test_status -eq 0 ]] && echo OK || echo FALLARON) en $(elapsed "$t_tests")"
  (( test_status == 0 )) || { echo "Tiempo total: $(elapsed "$t0")"; exit 1; }
fi

(( KEEP )) && echo "Conexión: postgres://postgres:$PG_PASSWORD@127.0.0.1:$PORT/$DB"
echo "✓ OK · tiempo total: $(elapsed "$t0")"
