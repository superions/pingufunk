#!/bin/sh
set -e

fail() {
    echo "ERROR: $*" >&2
    exit 1
}

# Keep runtime temp/home paths writable under read_only: true rootfs (requires tmpfs on /tmp).
export HOME=/tmp
export TMPDIR=/tmp

CURRENT_UID=$(id -u)
CURRENT_GID=$(id -g)

if [ "$CURRENT_UID" = 0 ]; then
    PUID=${PUID:-1001}
    PGID=${PGID:-1001}
    case "$PUID" in ''|*[!0-9]*) fail "Invalid PUID" ;; esac
    case "$PGID" in ''|*[!0-9]*) fail "Invalid PGID" ;; esac
    echo "Starting with numeric UID: $PUID, GID: $PGID (read-only rootfs compatible)"
else
    PUID="$CURRENT_UID"
    PGID="$CURRENT_GID"
    echo "Starting directly as non-root UID: $PUID, GID: $PGID"
fi

run_as_target() {
    if [ "$CURRENT_UID" = 0 ]; then
        su-exec "$PUID:$PGID" "$@"
    else
        "$@"
    fi
}

# Resolve DATABASE_URL_FILE before dropping privileges so root-only Docker secrets
# remain readable without making them world-readable. Never echo the resolved value.
DATABASE_PROVIDER=$(node /app/scripts/resolve-database-url.mjs --provider) || fail "Database configuration unavailable"
export DATABASE_PROVIDER
DATABASE_URL=$(node /app/scripts/resolve-database-url.mjs) || fail "Database configuration unavailable"
export DATABASE_URL
unset DATABASE_URL_FILE

if [ "$DATABASE_PROVIDER" = sqlite ]; then DEFAULT_WRITES=1; else DEFAULT_WRITES=0; fi
case "${PINGUFUNK_WRITES_ENABLED:-$DEFAULT_WRITES}" in
    0) export PINGUFUNK_WRITES_ENABLED=0; unset PINGUFUNK_BOOT_QUEUE NEXT_MANUAL_SIG_HANDLE ;;
    1) export PINGUFUNK_WRITES_ENABLED=1; export PINGUFUNK_BOOT_QUEUE=1; export NEXT_MANUAL_SIG_HANDLE=1 ;;
    *) fail "Invalid write gate configuration" ;;
esac

case "${PINGUFUNK_AUTO_MIGRATE:-0}" in
    0|false|FALSE)
        echo "Checking selected database schema without applying migrations..."
        ;;
    1|true|TRUE)
        echo "Applying pending database migrations (PINGUFUNK_AUTO_MIGRATE enabled)..."
        run_as_target node /app/scripts/database-auto-migrate.mjs || fail "Automatic database migration failed"
        ;;
    *)
        fail "Invalid PINGUFUNK_AUTO_MIGRATE configuration"
        ;;
esac

run_as_target node /app/scripts/check-database-schema.mjs || fail "Database schema check failed"

if [ "$PINGUFUNK_WRITES_ENABLED" = 1 ]; then
    # Only newly created required directories acquire the execution user's owner.
    # Existing media, adjacent paths and volume permissions remain untouched.
    node /app/scripts/download-directories.mjs prepare "$PUID" "$PGID" || fail "Download directory initialization failed"
    run_as_target node /app/scripts/download-directories.mjs check || fail "Download directories are not writable by the configured execution user"
fi

if [ "$CURRENT_UID" = 0 ]; then
    exec su-exec "$PUID:$PGID" "$@"
fi
exec "$@"
