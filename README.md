# SimpleCut

Editor de video local, sencillo como CapCut, pensado para clips de Geometry Dash. Es una app web que corre en tu navegador con un pequeño servidor local (Python, sin dependencias) que usa ffmpeg. Funciona en **Windows 11** (principal) y en Linux.

## Requisitos (Windows)

```powershell
winget install Python.Python.3.13
winget install Gyan.FFmpeg
```

Con una GPU NVIDIA, la exportación puede usar NVENC; si no, usa x264.

## Ejecutar

**Acceso directo (recomendado):** créalo una vez y SimpleCut aparece en el Escritorio y en el menú Inicio, con su icono:

```powershell
powershell -ExecutionPolicy Bypass -File tools\install-shortcut.ps1
```

Al abrir el acceso directo se arranca el servidor sin ventana de consola y el editor se abre en tu navegador. Si vuelves a abrirlo con el editor ya abierto, solo se abre otra pestaña.

**Al cerrar la última pestaña del editor, el servidor se cierra solo a los ~8 segundos** (recargar la página no lo cierra, y nunca se cierra durante una exportación). Si el navegador se cierra de golpe, sin avisar, el servidor se cierra a los 2,5 minutos. El registro queda en `%LOCALAPPDATA%\simplecut\simplecut.log`. Para quitar los accesos directos: `tools\install-shortcut.ps1 -Remove`. Si mueves el repo, vuelve a ejecutar el script.

**Con consola** (para ver los mensajes): doble clic en `SimpleCut.cmd`, o en una terminal:

```powershell
py -3 -m simplecut.app
```

Abre http://127.0.0.1:8765. En Linux: `./run.sh`.

## Carpetas

| Carpeta | Uso |
|---|---|
| `Videos\GD\01_Clips-NVIDIA`, `00_Raw-OBS` | Clips de origen. Aparecen en el inicio como «Clips recientes». |
| `Videos\GD\02_Proyectos\<nombre-del-proyecto>\` | **Cada proyecto es una carpeta**: `proyecto.json` + `exports\` (allí se exporta por defecto). |
| `%LOCALAPPDATA%\simplecut\cache` | Audio por pista, formas de onda, miniaturas y proxys. Se puede borrar. |

La carpeta del proyecto sigue su nombre (en kebab-case). Al renombrar el proyecto, la carpeta se renombra. Al eliminarlo, la carpeta va a la **Papelera de reciclaje**. Los clips originales nunca se tocan.

Variables opcionales: `SIMPLECUT_ROOT` (raíz en lugar de `Videos\GD`), `SIMPLECUT_PROJECTS`, `SIMPLECUT_PORT`.

## Inicio

Pantalla al estilo CapCut: barra lateral con el uso de la biblioteca, una tarjeta **Crear proyecto**, «Desde el último clip», «Importar archivo…», los clips recientes con miniatura y la cuadrícula de proyectos.

| Tecla | Acción |
|---|---|
| ← → ↑ ↓ | moverse entre tarjetas |
| Enter | abrir el proyecto; en un clip, abrir su proyecto (o crear uno si aún no tiene) |
| N / L / I / O | nuevo · desde el último clip · importar · abrir .scut |
| R / D / E / Supr | renombrar · duplicar · abrir carpeta · papelera (pulsa dos veces) |
| Shift+Enter | en un clip que ya está en un proyecto: crear otro proyecto nuevo |
| / | buscar |

## Editor

- Importa MP4, MKV, MOV, WebM y audio. **Cada pista de audio** de un clip (juego y micrófono de NVIDIA u OBS) es un carril propio, con volumen, silencio y fades.
- Timeline magnético: dividir (`S`), **`Q` corta todo lo que está antes del cursor y `W` todo lo que está después** (como CapCut), recortar arrastrando los bordes, reordenar, eliminar (`Supr`). La rueda del ratón desplaza el timeline en horizontal; `Ctrl+rueda` hace zoom.
- **Shorts en un paso**: en el inicio eliges *Short 9:16* o *Video 16:9* (se recuerda). Cualquier proyecto nuevo, sea vacío, desde el último clip o desde una tarjeta, ya nace en ese formato. Un clip horizontal en un lienzo vertical usa *Desenfoque* automáticamente, y al exportar se preselecciona el preset Reels/TikTok/Shorts.
- Lienzo 16:9, 9:16, 1:1, 4:5. Al cambiar de horizontal a vertical, o al revés, el encuadre de los clips horizontales se ajusta solo. Encuadre por clip: *Ajustar*, *Rellenar* o *Desenfoque*.
- **Zoom y posición por clip**: la rueda sobre la vista previa acerca y alejar, y arrastrar mueve el video. También hay deslizadores *Zoom*, *Horizontal* y *Vertical* y el botón *Centrar*. La exportación usa exactamente el mismo encuadre.
- Textos con fuente, color, contorno, caja, posición y fades.
- Deshacer y rehacer, y autoguardado. `Ctrl+Shift+H` vuelve al inicio.

## Diseño

Tema oscuro donde todos los acentos salen de una sola variable `--hue`, que GSAP hace girar por la rueda de color cada 90 s (video = hue, audio = +120°, música = +200°, texto = +300°). Las transiciones (inicio ↔ editor, tarjetas, diálogo de exportación, progreso, toasts) usan GSAP 3.13 (`simplecut/web/vendor/`). Los iconos son de [Lucide](https://lucide.dev) (licencia ISC), empaquetados en `vendor/icons.svg` solo con los que se usan. Los acentos tienen una luminosidad fija para que el texto oscuro sobre ellos (por ejemplo, en el botón Exportar) cumpla un contraste de 4.5:1 con cualquier tono. Con «reducir movimiento» activado en Windows, todo es instantáneo y el color queda fijo.

## Presets de exportación (MP4, H.264 + AAC)

| Preset | Detalles |
|---|---|
| **WhatsApp** (recomendado) | 720p, 30 fps, H.264 High 3.1, ~2 Mbps máx, AAC 128k, `faststart`. |
| WhatsApp (tamaño máximo) | Ajusta el bitrate para no pasar de los MB que indiques; baja a 480p si hace falta. |
| Reels / TikTok / Shorts | 1080p, hasta 60 fps. |
| Alta calidad 1080p | Para YouTube o archivo. |
| Máxima calidad | Resolución del lienzo, casi sin pérdida. |
| Borrador rápido | 480p para revisar. |

## Cómo funciona

- `simplecut/osutil.py`: todo lo que depende del sistema operativo (diálogos nativos de Windows, Explorador, Papelera, carpetas, búsqueda de ffmpeg instalado con winget).
- `simplecut/media.py`: la vista previa usa el **archivo original** si el navegador lo decodifica. Extrae el audio de cada pista, la forma de onda y la miniatura. Solo genera un proxy VP8 para códecs que el navegador no abre (HEVC…).
- `simplecut/export.py`: arma un único `ffmpeg -filter_complex` desde el proyecto JSON.
- `simplecut/server.py`: servidor solo en 127.0.0.1, biblioteca de proyectos por carpetas y resumen de `Videos\GD`.
- `tests/test_export.py`: prueba de punta a punta sin interfaz.
