# SimpleCut

Editor de video local para Linux, sencillo como CapCut. Es una app web que corre en tu navegador, con un pequeño servidor local (Python, sin dependencias) que usa ffmpeg.

## Ejecutar

```bash
./run.sh
```

Abre http://127.0.0.1:8765 en tu navegador (puedes guardarlo en favoritos). Si ya estaba abierto, solo abre otra pestaña. El servidor se cierra solo unos 2 minutos después de cerrar la última pestaña (nunca durante una exportación), o con Ctrl+C si lo lanzaste desde la terminal.

Para tenerlo en el menú de aplicaciones:

```bash
cp simplecut.desktop ~/.local/share/applications/
```

### Recomendado: ffmpeg completo

Fedora trae `ffmpeg-free`, que **no abre videos HEVC/H.265** y no incluye x264. Como ya tienes RPM Fusion:

```bash
sudo dnf swap ffmpeg-free ffmpeg --allowerasing
```

Sin eso funciona igual con H.264 y AV1 (exporta con la GPU NVIDIA vía NVENC o, si no, con OpenH264).

## Qué hace

- Importa MP4, MKV, MOV, WebM y audio (MP3, WAV, M4A…). **Cada pista de audio de un MKV** (por ejemplo micrófono + escritorio de OBS) aparece como un carril propio con volumen, silencio y fades por clip ("Aplicar a todos los clips" copia el ajuste).
- Timeline magnético: dividir (`S`), recortar arrastrando los bordes, reordenar arrastrando, eliminar (`Supr`).
- Lienzo 16:9, 9:16, 1:1, 4:5. Encuadre por clip: *Ajustar*, *Rellenar* o *Desenfoque* (video horizontal sobre fondo desenfocado en vertical).
- Textos con fuente, color, contorno, caja, posición (arrastrables en la vista previa) y fades.
- Fade in / fade out de video (a negro) y de audio.
- Audio extra (música, voz) en carriles libres.
- **Hub de proyectos**: al abrir la app ves tus proyectos (miniatura, duración, última edición) y eliges cuál editar, o creas uno nuevo. Renombrar, duplicar y eliminar desde la tarjeta (eliminar no toca los videos originales). "‹ Proyectos" en la barra superior vuelve al hub. Si recargas la pestaña del editor vuelves al mismo proyecto.
- Deshacer/rehacer y autoguardado por proyecto (en `~/.local/share/simplecut/projects/`). Los archivos `.scut` siguen funcionando: "Guardar" escribe el `.scut` y "Abrir archivo…" lo agrega al hub.

## Presets de exportación (MP4, H.264 + AAC)

| Preset | Detalles |
|---|---|
| **WhatsApp** (recomendado) | 720p (1280 de lado largo), 30 fps, H.264 High nivel 3.1, ~2 Mbps máx, AAC 128k, `faststart`. Es lo que WhatsApp entrega igual, así que casi no lo recomprime. |
| WhatsApp (tamaño máximo) | Igual, pero calcula el bitrate para no pasar de los MB que pongas (16 por defecto); baja a 480p si hace falta. |
| Reels / TikTok / Shorts | 1080p, hasta 60 fps. |
| Alta calidad 1080p | Para YouTube o archivo. |
| Máxima calidad | Resolución del lienzo, casi sin pérdida. |
| Borrador rápido | 480p para revisar. |

Opción "Mantener cada pista por separado" para que el MP4 lleve las pistas de audio sin mezclar.

## Cómo funciona

- `simplecut/media.py`: al importar, la vista previa usa el **archivo original** si el navegador lo decodifica (H.264, VP8/VP9, AV1), como CapCut, así que está lista en ~1 s. Solo extrae el audio de cada pista (copiado sin recodificar si ya es Opus), la forma de onda y la miniatura en `~/.cache/simplecut`. Para códecs que el navegador no abre (HEVC, MPEG-2…) o si falla la reproducción directa, genera un proxy VP8 en segundo plano.
- `simplecut/export.py`: arma un único `ffmpeg -filter_complex` desde el proyecto JSON (corte con `-ss/-t` por clip, escalado al lienzo, fades, `drawtext`, `amix normalize=0`).
- `simplecut/server.py`: servidor local solo en 127.0.0.1 (no accesible desde otras máquinas ni desde otras webs).
- `tests/test_export.py`: prueba de punta a punta sin interfaz.
