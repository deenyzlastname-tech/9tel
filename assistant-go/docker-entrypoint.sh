#!/bin/sh
# Mounted disks (Render, Docker volumes) are owned by root, so start as root,
# hand the data directory to the unprivileged user, then drop privileges.
set -e
DIR="${CLAW_DATA_DIR:-/data}"
mkdir -p "$DIR"
chown -R claw:claw "$DIR"
exec su-exec claw "$@"
