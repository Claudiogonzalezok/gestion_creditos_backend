# Backups de la base de producción

Producción: VPS DonWeb (`api.productcred.com.ar`), Postgres 16 nativo, base `finflow`.

| | |
|---|---|
| **Qué** | `pg_dump -Fc` de `finflow`, cifrado con gpg (AES256, passphrase) |
| **Cuándo** | Todos los días a las 03:00 (cron de root) |
| **Dónde** | `/var/backups/finflow` en el VPS (7 días) + Google Drive `finflow-backups` (30 días) |
| **RPO** | 24 h: en el peor caso se pierde lo cargado desde el último backup |
| **RTO** | ~1 h: bajar el dump, descifrar, restaurar, reiniciar la app |

Scripts: [`scripts/backup/backup-db.sh`](../scripts/backup/backup-db.sh) (VPS) y
[`scripts/backup/restore-test.sh`](../scripts/backup/restore-test.sh) (PC, Docker).

> **La passphrase es la única forma de abrir los backups.** Si se pierde, los backups no sirven.
> Guardala en un gestor de contraseñas, fuera del VPS.

## Instalación en el VPS (una sola vez, como root)

1. Copiar el script y crear la passphrase:

   ```bash
   mkdir -p /opt/finflow-backup
   cp <repo>/scripts/backup/backup-db.sh /opt/finflow-backup/ && chmod 700 /opt/finflow-backup/backup-db.sh
   apt install -y rclone gnupg
   openssl rand -base64 32 > /root/.finflow-backup-passphrase && chmod 600 /root/.finflow-backup-passphrase
   cat /root/.finflow-backup-passphrase   # copiarla al gestor de contraseñas
   ```

2. Conectar Google Drive. El VPS no tiene navegador: el token se genera en la PC.

   ```bash
   # En la PC (con rclone instalado): abre el navegador y devuelve un token JSON
   rclone authorize "drive"
   # En el VPS: crear el remote "gdrive" pegando ese token
   rclone config create gdrive drive scope=drive.file config_token='<token JSON>'
   rclone mkdir gdrive:finflow-backups
   ```

   `scope=drive.file` limita a rclone a los archivos que él mismo crea: no ve el resto del Drive.

3. Configuración en `/etc/finflow-backup.env` (`chmod 600`):

   ```bash
   DB_NAME=finflow
   PG_AS_USER=postgres
   RCLONE_REMOTE=gdrive:finflow-backups
   KEEP_LOCAL_DAYS=7
   KEEP_REMOTE_DAYS=30
   HEALTHCHECK_URL=https://hc-ping.com/<uuid>   # ver paso 5
   ```

4. Primera corrida a mano y cron:

   ```bash
   /opt/finflow-backup/backup-db.sh && rclone ls gdrive:finflow-backups
   ( crontab -l 2>/dev/null; echo '0 3 * * * /opt/finflow-backup/backup-db.sh' ) | crontab -
   ```

5. Aviso si el backup deja de correr: crear un check gratis en [healthchecks.io](https://healthchecks.io)
   (período 1 día, gracia 2 h, aviso por mail) y poner su URL en `HEALTHCHECK_URL`. El script
   lo pinguea al terminar bien y pinguea `/fail` al fallar; si un día no llega nada, también avisa.

Log: `/var/log/finflow-backup.log`. Una corrida buena termina en `Listo`; una con error deja
`ERROR: ...` (también las fallas inesperadas). Desde cron, todo lo que imprimen pg_dump, gpg y rclone va al mismo log.

## Verificar que el backup corre

```bash
tail -5 /var/log/finflow-backup.log
rclone ls gdrive:finflow-backups | sort -k2 | tail -3
```

## Ensayo de restore (no toca producción)

En la PC, con Docker y gpg (Git Bash trae gpg):

1. Bajar el último `finflow_*.dump.gpg` desde Google Drive.
2. Desde la raíz del repo:

   ```bash
   bash scripts/backup/restore-test.sh ~/Downloads/finflow_AAAA-MM-DD_HHMM.dump.gpg
   ```

   Pide la passphrase, restaura en un Postgres 16 descartable y muestra los conteos de tablas clave
   y la última migración. Termina en `✓ Restore OK` o falla con el motivo. El contenedor se borra al final.
3. Comparar los conteos con lo que muestra la app (clientes, créditos) y anotar el ensayo abajo.

## Restaurar producción (emergencia)

Solo si la base de producción se perdió o se corrompió. Restaurar en una base nueva y recién
después cambiarla, así la base vieja queda para analizar.

Como root. El bloque corta en el primer error (no renombra nada si el restore falló). El dump
descifrado queda en una carpeta privada (solo root y postgres) y se borra al terminar. No se
restaura desde un pipe: `pg_restore` necesita poder saltar dentro del archivo.

```bash
export BACKUP=/var/backups/finflow/finflow_<fecha>.dump.gpg   # o el bajado de Drive
export BROKEN="finflow_broken_$(date +%Y%m%d_%H%M)"
bash -euo pipefail <<'EOF'
umask 077
work="$(mktemp -d -p /var/backups)"; trap 'rm -rf "$work"' EXIT
chown postgres "$work"
gpg --batch --decrypt --passphrase-file /root/.finflow-backup-passphrase --output "$work/db.dump" "$BACKUP"
chown postgres "$work/db.dump"
pm2 stop finflow-backend
sudo -u postgres dropdb --if-exists finflow_restored
sudo -u postgres createdb -O finflow_user finflow_restored
sudo -u postgres pg_restore --exit-on-error --no-owner --role=finflow_user -d finflow_restored "$work/db.dump"
sudo -u postgres psql -v ON_ERROR_STOP=1 -c "ALTER DATABASE finflow RENAME TO $BROKEN"
sudo -u postgres psql -v ON_ERROR_STOP=1 -c "ALTER DATABASE finflow_restored RENAME TO finflow"
pm2 start finflow-backend
EOF
```

Si falla antes del primer `RENAME`, producción sigue intacta: `pm2 start finflow-backend` y revisar.
El `RENAME` de `finflow` falla si quedan conexiones abiertas: cerrarlas (o esperar) y repetir.

Todo lo cargado después del backup se pierde (RPO): avisar a quien opere el sistema.

## Registro de ensayos

| Fecha | Backup usado | Resultado | Quién |
|---|---|---|---|
| 2026-11-25 | Base de test (ensayo del script, no producción) | OK, restore en 3 s | — |

## Probar migraciones contra una copia del backup (antes de cada deploy con migraciones nuevas)

Una migración que choca con datos reales (NOT NULL sobre filas con nulos, constraints nuevas,
duplicados) no aparece en CI, que migra una base vacía. Antes de cada deploy que incluya
migraciones nuevas, correrlas contra una copia del último backup:

1. Conseguir el último backup **en la PC autorizada** (fuera del repo). Hay dos fuentes:

   - El backup diario: `finflow_*.dump.gpg` en Google Drive, cifrado. Descifrarlo:

   ```bash
   gpg --pinentry-mode loopback --output ~/finflow-backups/ultimo.dump --decrypt finflow_<fecha>.dump.gpg
   ```

   - El que hace `deploy-backend.sh` en el VPS antes de cada deploy: `~/backups/db/gestion_creditos_<fecha>.dump`,
     sin cifrar. Se usa directo, sin gpg.

2. Desde la raíz del repo, en la rama que se va a deployar:

   ```bash
   scripts/migrate-against-backup.sh ~/finflow-backups/ultimo.dump
   scripts/migrate-against-backup.sh --with-tests ~/finflow-backups/ultimo.dump   # + tests de integración
   ```

El script ([`scripts/migrate-against-backup.sh`](../scripts/migrate-against-backup.sh)):

- Levanta un Postgres descartable con nombre único y puerto libre, solo en `127.0.0.1`. La versión sale
  del backup (`Dumped by pg_dump version`): `pg_restore` no lee dumps de un `pg_dump` más nuevo, y el VPS
  corre PostgreSQL 18. Si no la puede leer usa 18. `MIGRATE_BACKUP_IMAGE=postgres:<N>-alpine` la fuerza.
- Restaura el backup: formato custom (`pg_dump -Fc`) con `pg_restore`, o plano `.sql` / `.sql.gz` con `psql`.
- Corre `pnpm run migration:run` con todas las `DB_*` apuntando a ese contenedor.
- Con `--with-tests`, corre los tests de integración sobre un clon `TEMPLATE` (`finflow_bk_test`),
  nunca sobre la base restaurada (los tests hacen `TRUNCATE`). Ojo: prueba el **esquema** migrado, no los
  datos. Cada test vacía las tablas antes de correr, así que "tests OK" no significa "funciona con las
  filas reales"; para eso está la corrida de migraciones sobre la restaurada.
- Reporta las migraciones aplicadas, la que falló con su error, y los tiempos. Sale con código ≠ 0 si algo falla.
- Borra el contenedor al terminar, aun si falla. `--keep` lo deja vivo para inspeccionarlo.

Si una migración falla: corregirla (o agregar una migración previa que limpie los datos) y repetir
hasta que pase. No deployar con el script en rojo.

### Reglas de seguridad

- El backup **nunca sale de la máquina autorizada**: no se sube al repo, a CI, a issues ni a chats.
- Guardar los dumps descifrados fuera del repo y borrarlos al terminar. `.gitignore` ignora
  `*.dump`, `*.dump.gpg`, `*.backup` y `*.sql.gz` como red de seguridad, no como permiso.
- El script nunca se conecta a otro host: si el shell tiene `DB_HOST` con un valor que no sea
  `127.0.0.1`/`localhost`, aborta sin ejecutar nada.
