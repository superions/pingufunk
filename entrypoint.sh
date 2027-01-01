#!/bin/sh
set -e

fail() {
    echo "ERROR: $*" >&2
    exit 1
}

PUID=${PUID:-1001}
PGID=${PGID:-1001}

case "$PUID" in ''|*[!0-9]*) fail "Invalid PUID" ;; esac
case "$PGID" in ''|*[!0-9]*) fail "Invalid PGID" ;; esac

if [ -n "${UMASK:-}" ]; then
    case "$UMASK" in
        [0-7][0-7][0-7]|0[0-7][0-7][0-7]) ;;
        *) fail "Invalid UMASK" ;;
    esac
fi

echo "Starting with UID: $PUID, GID: $PGID"

READ_ONLY_ROOTFS=0
# Create passwd/group entries when rootfs is writable; on read_only rootfs,
# su-exec drops privileges directly using numeric "$PUID:$PGID".
if [ -w /etc/group ] && [ -w /etc/passwd ]; then
    GROUP_NAME=$(getent group "$PGID" | cut -d: -f1 || true)
    if [ -z "$GROUP_NAME" ]; then
        echo "Creating group 'appgroup' with GID $PGID"
        addgroup -g "$PGID" appgroup
        GROUP_NAME="appgroup"
    else
        echo "Using existing group '$GROUP_NAME' for GID $PGID"
    fi

    USER_NAME=$(getent passwd "$PUID" | cut -d: -f1 || true)
    if [ -z "$USER_NAME" ]; then
        echo "Creating user 'appuser' with UID $PUID in group $GROUP_NAME"
        # Use -H -h /tmp so BusyBox adduser never creates/chmod's /home/appuser (which fails
        # with EPERM under cap_drop: [ALL] without CAP_FOWNER/CAP_FSETID).
        adduser -H -h /tmp -u "$PUID" -G "$GROUP_NAME" -s /bin/sh -D appuser
        USER_NAME="appuser"
    else
        echo "Using existing user '$USER_NAME' for UID $PUID"
    fi

    echo "Running as user: $USER_NAME ($(id "$USER_NAME"))"
else
    READ_ONLY_ROOTFS=1
    echo "Read-only rootfs detected; running directly as numeric $PUID:$PGID (HOME=/tmp)"
fi

if [ -n "${UMASK:-}" ]; then
    umask "$UMASK"
    echo "Using UMASK: $UMASK"
fi

# The database URL is resolved before dropping privileges so Docker secrets
# need not be world-readable. Never echo the resolved value.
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
        su-exec "$PUID:$PGID" node /app/scripts/database-auto-migrate.mjs || fail "Automatic database migration failed"
        ;;
    *)
        fail "Invalid PINGUFUNK_AUTO_MIGRATE configuration"
        ;;
esac

su-exec "$PUID:$PGID" node /app/scripts/check-database-schema.mjs || fail "Database schema check failed"

if [ "$PINGUFUNK_WRITES_ENABLED" = 1 ]; then
    # Resolve configured paths as PUID:PGID so UID 0 never opens SQLite (WAL/SHM sidecars).
    # Only newly created required directories acquire the execution user's owner.
    # Existing media, adjacent paths and volume permissions remain untouched.
    DOWNLOAD_PATHS_JSON=$(su-exec "$PUID:$PGID" node /app/scripts/download-directories.mjs resolve) || fail "Download directory resolution failed"
    printf '%s' "$DOWNLOAD_PATHS_JSON" | node /app/scripts/download-directories.mjs prepare "$PUID" "$PGID" --from-stdin || fail "Download directory initialization failed"
    su-exec "$PUID:$PGID" node /app/scripts/download-directories.mjs check || fail "Download directories are not writable by the configured execution user"
fi

if [ "$READ_ONLY_ROOTFS" = 1 ]; then
    # ncopa/su-exec overwrites HOME from passwd (or '/'); re-apply HOME=/tmp after privilege drop.
    exec su-exec "$PUID:$PGID" env HOME=/tmp "$@"
fi
exec su-exec "$PUID:$PGID" "$@"
