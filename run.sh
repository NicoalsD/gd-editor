#!/usr/bin/env bash
# Inicia SimpleCut y lo abre en el navegador (http://127.0.0.1:8765).
# --no-open: solo inicia el servidor.
cd "$(dirname "$(readlink -f "$0")")" && exec python3 -m simplecut.app "$@"
