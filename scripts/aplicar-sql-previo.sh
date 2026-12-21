#!/bin/sh
# Aplica los SQL de prisma/sql-previo/ (en orden alfabético) ANTES de `prisma db push`.
#
# Sirve para cambios de esquema que `prisma db push` no aplica solo (p. ej. columnas
# nuevas con índice único, que exigen --accept-data-loss). Cada archivo debe ser
# IDEMPOTENTE (comprobar en INFORMATION_SCHEMA antes de cada ALTER), porque se
# ejecutan en cada arranque del contenedor.
set -e

dir="prisma/sql-previo"
[ -d "$dir" ] || exit 0

# Prisma 7 toma la conexión de prisma.config.ts; Prisma 6 necesita --schema
schema_arg=""
[ -f prisma.config.ts ] || schema_arg="--schema prisma/schema.prisma"

for f in "$dir"/*.sql; do
  [ -e "$f" ] || continue
  echo "[sql-previo] Aplicando $f"
  # shellcheck disable=SC2086
  npx prisma db execute --file "$f" $schema_arg
done
