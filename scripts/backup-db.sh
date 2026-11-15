#!/usr/bin/env bash
# Copies the backend's SQLite database out of the running Docker Compose stack, online and consistent.
#
#   scripts/backup-db.sh
#
# Run it on the server, from any directory: it changes to the repository root, where docker-compose.yml is. Inside
# the running backend container it takes a snapshot with SQLite's `VACUUM INTO` (one read transaction, so the copy is
# consistent and includes what is still in the -wal file; the backend keeps running and writing), checks the snapshot
# with `PRAGMA integrity_check`, and streams it out. The copy lands in backups/<UTC time>.sqlite, for example
# backups/2026-11-15T031500Z.sqlite, with mode 600 in a directory with mode 700. Then only the newest BACKUP_KEEP
# copies with such a name are kept; other files in the directory are never touched.
#
# Settings (environment variables):
#   BACKUP_DIR   where the copies go (default: backups/ in the repository root; *.sqlite is git-ignored)
#   BACKUP_KEEP  how many copies to keep (default 14)
#
# Exit status: 0 copy written; 1 the copy failed (nothing written); 2 bad settings; 3 Docker does not answer or the
# backend container is not running (it refuses to run then).
#
# The copy holds the dialog, alerts, telemetry, spend and device-secret hashes: keep a copy off the server, encrypted.
# This script prints only file names, sizes and errors, never configuration or secrets. Restoring a copy:
# README.md, «Production operations».
set -euo pipefail
umask 077
export LC_ALL=C

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"
# docker compose finds docker-compose.yml (and the .env it interpolates) in the current directory.
cd "$repo_root"

backup_dir="${BACKUP_DIR:-$repo_root/backups}"
keep="${BACKUP_KEEP:-14}"
if ! [[ "$keep" =~ ^[1-9][0-9]{0,3}$ ]]; then
  echo "backup-db: BACKUP_KEEP must be a whole number from 1 to 9999" >&2
  exit 2
fi

# Runs inside the backend container (Node 22, node:sqlite). DATABASE_PATH comes from docker-compose.yml. The source
# is opened read-only, so a missing database is reported, never created. The snapshot is made in the container's own
# temporary directory (not on the data volume) and removed whatever happens.
read -r -d '' copy_js <<'JS' || true
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const source = process.env.DATABASE_PATH;
let dir = null;
try {
  if (!source || !fs.existsSync(source)) throw new Error('no database file at DATABASE_PATH');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-backup-'));
  const copy = path.join(dir, 'copy.sqlite');
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    db.prepare('VACUUM INTO ?').run(copy);
  } finally {
    db.close();
  }
  const check = new DatabaseSync(copy);
  let result;
  try {
    result = check.prepare('PRAGMA integrity_check').get();
  } finally {
    check.close();
  }
  if (!result || result.integrity_check !== 'ok') throw new Error('the snapshot failed PRAGMA integrity_check');
  process.stdout.write(fs.readFileSync(copy));
} catch (error) {
  const message = error && error.message ? error.message : String(error);
  process.stderr.write('backup-db (in the container): ' + message + '\n');
  process.exitCode = 1;
} finally {
  if (dir !== null) fs.rmSync(dir, { recursive: true, force: true });
}
JS

if ! running="$(docker compose ps --status running --services)"; then
  echo "backup-db: docker compose could not list the running services (see above); run this on the server" >&2
  exit 3
fi
if ! grep -qx 'backend' <<<"$running"; then
  echo "backup-db: the backend container is not running; start it with 'docker compose up -d' and try again" >&2
  exit 3
fi

mkdir -p "$backup_dir"
chmod 700 "$backup_dir"
stamp="$(date -u +%Y-%m-%dT%H%M%SZ)"
target="$backup_dir/$stamp.sqlite"
partial="$backup_dir/.$stamp.partial.sqlite"
trap 'rm -f "$partial"' EXIT

# -T: no pseudo-terminal, so the bytes on stdout arrive unchanged. Node 22 marks node:sqlite experimental; the
# warning it prints for that on every run is switched off.
if ! docker compose exec -T backend node --disable-warning=ExperimentalWarning -e "$copy_js" > "$partial"; then
  echo "backup-db: the copy failed inside the backend container; nothing was written" >&2
  exit 1
fi
if [ "$(head -c 15 "$partial")" != "SQLite format 3" ]; then
  echo "backup-db: what came out of the container is not an SQLite database; nothing was written" >&2
  exit 1
fi
chmod 600 "$partial"
mv -f "$partial" "$target"
echo "backup-db: wrote $target ($(wc -c < "$target" | tr -d ' ') bytes)"

# Keep the newest $keep copies. The names sort by time; only names this script makes are considered.
shopt -s nullglob
copies=("$backup_dir"/[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z.sqlite)
shopt -u nullglob
if [ "${#copies[@]}" -gt "$keep" ]; then
  for old in "${copies[@]:0:${#copies[@]}-keep}"; do
    rm -f -- "$old"
    echo "backup-db: removed the older copy $(basename "$old")"
  done
fi
echo "backup-db: copies in $backup_dir: $(( ${#copies[@]} < keep ? ${#copies[@]} : keep )) (BACKUP_KEEP=$keep)"
