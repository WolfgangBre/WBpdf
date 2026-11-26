# WBpdf

A PDF reader for Windows, for taking notes and studying mathematical texts.

**WBpdf is a modified version of [SumatraPDF](https://github.com/sumatrapdfreader/sumatrapdf)**,
with changes made by Wolfgang Breytmann since November 2026. It is not the
official version and is not endorsed by its authors. Problems with WBpdf should be
reported in this repository, not in the original project.

If the owners of the original project ask for it, this repository will be deleted.

---

Lector de PDF para tomar notas y estudiar textos matemáticos en Windows.

**WBpdf es una versión modificada de [SumatraPDF](https://github.com/sumatrapdfreader/sumatrapdf)**,
con cambios hechos por Wolfgang Breytmann desde noviembre de 2026. No es la
versión oficial ni está respaldada por sus autores. Los problemas de WBpdf deben
informarse en este repositorio, no en el proyecto original.

Si los propietarios del proyecto original lo solicitan, este repositorio se
borrará.

## Funciones añadidas

Se abren desde la paleta de comandos (`Ctrl+K`) escribiendo su nombre.

| Función | Comandos |
|---|---|
| Margen de notas en los cuatro lados: se arrastran ocho puntos, hasta el 50% del ancho a cada lado y 35 mm arriba y abajo | Add Notes Margin, Add Notes Margin To Current Page, Remove Notes Margin |
| Margen en blanco, con líneas o con cuadrícula | Notes Margin: Blank, Lines, Grid |
| Lápiz de notas, que sigue activo entre trazos | Notes Pen (`Ctrl+H`) |
| Goma que borra trazos completos | Ink Eraser (`Ctrl+J`) |
| Página en blanco después de la actual | Insert Blank Page After Current Page |
| Diccionario: al pasar el mouse sobre un término se muestra su definición | Add Definition (`Ctrl+Shift+D`), Remove Definition |
| Ventana con todas las definiciones del documento | Show Dictionary |

Todo queda guardado dentro del PDF al guardar los cambios. Las definiciones solo
se muestran en WBpdf.

### Crear una definición

1. Marca el término arrastrando con `Ctrl` y pulsa `Ctrl+Shift+D`.
2. Marca el área de su definición y pulsa `Ctrl+Shift+D` otra vez.
3. Pasa el mouse sobre otra mención del término.

## Diferencias con el original

- No busca actualizaciones, para no reemplazar WBpdf por la versión oficial.
- Las funciones añadidas son solo para Windows; no están en la versión para
  Linux y macOS (`src/ng/`).
- El programa todavía se muestra como SumatraPDF en sus ventanas.

## Compilar

Se necesitan [Bun](https://bun.sh) y las herramientas de compilación de C++ de
Visual Studio 2026, con `MSBuild` en el `PATH`.

```powershell
bun cmd/build.ts -all
```

El ejecutable portátil queda en `out/rel64/SumatraPDF-static.exe`.

## Licencia

Como SumatraPDF, WBpdf se distribuye bajo la licencia (A)GPLv3 (ver
[COPYING](COPYING)), con partes bajo la licencia BSD (ver
[COPYING.BSD](COPYING.BSD)). MuPDF, de Artifex Software, usa la AGPLv3. Los
autores del código original figuran en [AUTHORS](AUTHORS).

Se entrega sin ninguna garantía.
