#!/bin/sh
set -eu

fail() {
  printf '%s\n' "Backup preflight failed: $1" >&2
  exit 78
}

[ -n "${BACKUP_DB_HOST-}" ] || fail "BACKUP_DB_HOST is required"
[ -n "${BACKUP_DB_PORT-}" ] || fail "BACKUP_DB_PORT is required"
[ -n "${BACKUP_DB_USER-}" ] || fail "BACKUP_DB_USER is required"
[ -n "${BACKUP_DB_NAME-}" ] || fail "BACKUP_DB_NAME is required"
[ -n "${PGPASSWORD-}" ] || fail "PGPASSWORD is required"
[ -n "${BACKUP_DIR-}" ] || fail "BACKUP_DIR is required"
case "$BACKUP_DB_PORT" in *[!0-9]*|'') fail "BACKUP_DB_PORT must be numeric" ;; esac
case "$BACKUP_DIR" in /*) ;; *) fail "BACKUP_DIR must be absolute" ;; esac
[ -d "$BACKUP_DIR" ] && [ ! -L "$BACKUP_DIR" ] || fail "BACKUP_DIR must be an existing directory, not a symlink"
[ "$(stat -c %a "$BACKUP_DIR")" = 700 ] || fail "BACKUP_DIR must have mode 0700"
[ "$(stat -c %u "$BACKUP_DIR")" = "$(id -u)" ] || fail "BACKUP_DIR must be owned by the backup process user"

umask 077
partial=$(mktemp "$BACKUP_DIR/.partial.XXXXXXXX")
trap 'rm -f "$partial"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

PGHOST=$BACKUP_DB_HOST PGPORT=$BACKUP_DB_PORT PGUSER=$BACKUP_DB_USER PGDATABASE=$BACKUP_DB_NAME \
  pg_dump -Fc --no-owner --file "$partial"
pg_restore --list "$partial" >/dev/null

stamp=$(date -u +%Y%m%dT%H%M%SZ)
final="$BACKUP_DIR/backup-$stamp-${partial##*.}.dump"
ln "$partial" "$final"
rm "$partial"
trap - EXIT HUP INT TERM
printf '%s\n' "Backup created: ${final##*/}"
