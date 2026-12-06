#!/bin/sh
set -e

# The image has no npx, so the prisma CLI starts through node.
prisma() { node node_modules/prisma/build/index.js "$@"; }

echo "[MIGRATE] Starting safe migration process..."

if DEPLOY_RESULT=$(prisma migrate deploy 2>&1); then
  echo "$DEPLOY_RESULT" | tail -3
  echo "[MIGRATE] ✓ Database is up to date"
  exit 0
fi

# Both images start through this. P3005: the database has tables but no migration history (an install from before
# migrations were tracked). Its tables are the init schema, so only init is marked applied and deploy runs every
# migration after it. The few migrations dated before init check what exists, so running them again is safe.
if echo "$DEPLOY_RESULT" | grep -q "P3005"; then
  echo "[MIGRATE] Database exists without migration history (P3005); marking the init migration applied..."
  # P3008: another container starting at the same time marked it first.
  if ! RESOLVE_RESULT=$(prisma migrate resolve --applied 20251130000000_init 2>&1) \
    && ! echo "$RESOLVE_RESULT" | grep -q "P3008"; then
    echo "[MIGRATE] ✗ Could not mark the init migration applied:"
    echo "$RESOLVE_RESULT" | tail -20
    exit 1
  fi

  if DEPLOY_RESULT=$(prisma migrate deploy 2>&1); then
    echo "$DEPLOY_RESULT" | tail -3
    echo "[MIGRATE] ✓ Database is up to date"
    exit 0
  fi
fi

# Starting on a half-migrated database corrupts data; stop here instead.
echo "[MIGRATE] ✗ Migration failed:"
echo "$DEPLOY_RESULT" | tail -20
exit 1
