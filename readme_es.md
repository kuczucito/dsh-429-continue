# dsh-429-continue

[English](README.md) | [Polski](readme_pl.md) | **Español**

Un pequeño plugin que se ejecuta solo en el host para [DeepSeekRuntime (DSH)](https://github.com/deepseek-ai). Cuando una sesión recibe un error HTTP 429 / de límite de velocidad, espera **60 segundos** y luego envía este prompt a esa misma sesión:

```text
continue
```

## Requisitos

- DSH `0.4.0-rc.2` o posterior dentro de la línea `0.4.x`
- Node.js 20 o posterior

## Instalación desde GitHub

### Opción A — instalar desde la interfaz gráfica de DeepSeekRuntime (recomendada)

1. Abre DeepSeekRuntime y ve a **Plugins** en la barra lateral.
2. Haz clic en **Add plugin**. El menú contiguo también ofrece **Install a third-party plugin**.
3. En **Package name or address**, pega:

   ```text
   https://github.com/kuczucito/dsh-429-continue.git
   ```

4. Haz clic en **Install**, confirma en el diálogo **Install plugin** y vuelve a hacer clic en **Install**.
5. Si aparece **Enable now**, haz clic en él.
6. Comprueba que `dsh-429-continue` aparezca en la lista y que su componente muestre **Running**.

### Opción B — instalar el bundle directamente mediante el gestor de plugins

Instala este repositorio mediante el gestor de plugins de DSH:

```text
plugin_manager install_bundle https://github.com/kuczucito/dsh-429-continue.git
```

Si prefieres la forma abreviada:

```text
plugin_manager install_bundle github:kuczucito/dsh-429-continue
```

El gestor de plugins instala el paquete en el perfil activo, aplica el parche del bundle y activa la fila `dsh-429-continue`.

### Opción C — clonar en local e instalar el directorio

```powershell
git clone https://github.com/kuczucito/dsh-429-continue.git
```

Después, instala ese directorio local mediante DSH:

```text
plugin_manager install_bundle C:\path\to\dsh-429-continue
```

### Comprueba que está activo

En la interfaz gráfica, el paquete `dsh-429-continue` debe aparecer en la página **Plugins** y su componente debe mostrar **Running**.

En el gestor de plugins, busca la entrada:

```text
include:dsh-429-continue  moduleName=dsh-429-continue  enabled=true  fiberPhase=active
```

Una vez activo, no se necesita ninguna configuración adicional.

### Desinstalar

En la interfaz gráfica, abre **Plugins**, selecciona `dsh-429-continue`, haz clic en **Uninstall** y confirma.

Mediante el gestor de plugins:

```text
plugin_manager remove_bundle dsh-429-continue
```

## Comportamiento

- Escucha `agent/error` y reconoce HTTP 429, códigos de límite de velocidad y mensajes habituales de rate limit, incluidas causas anidadas.
- Mantiene un solo temporizador pendiente por sesión. Los 429 duplicados reinician la espera de 60 segundos desde el error más reciente, por lo que solo se envía un `continue`.
- Un error posterior que no sea 429 cancela el temporizador pendiente.
- Si la sesión ya no está activa, la reanuda mediante el controlador de sesiones de DSH antes de entregar el prompt, de modo que cambiar a otra sesión no pierde el mensaje pendiente.
- Omite el prompt si la sesión está archivada, es una sesión de subagente o lateral, está en ejecución, ya tiene trabajo pendiente en la bandeja de entrada o ha habido actividad nueva del usuario o del asistente desde el error.
- El mensaje generado lleva la fuente `dsh-429-continue`, por lo que se distingue de un prompt humano.
- Si el `continue` automático recibe a su vez un 429, comienza otra espera de 60 segundos. No hay un límite fijo de intentos.
- El listener es global, por lo que las sesiones nuevas y existentes se siguen de forma independiente.
- Las recuperaciones pendientes se guardan en `$DSH_HOME/dsh-429-continue/pending.json`, por lo que sobreviven a un reinicio de DSH o del equipo.
- Tras un reinicio, las entradas pendientes se restauran; las que ya vencieron se entregan poco después de cargar el plugin.
- La entrada pendiente se elimina cuando su temporizador se dispara, la reemplaza un 429 más reciente o la cancela un error posterior distinto de 429.

## Archivos

- `index.js` — implementación del plugin y funciones auxiliares exportadas.
- `cordis.patch.yml` — parche del bundle que inserta la fila del plugin.
- `test/continue.test.mjs` — pruebas unitarias con un reloj determinista.
- `README.md` — documentación en inglés.
- `readme_pl.md` — documentación en polaco.

## Desarrollo y pruebas

```powershell
npm test
```

O ejecuta el archivo de pruebas directamente, sin el subproceso del runner:

```powershell
node .\test\continue.test.mjs
```

Las pruebas cubren la detección de 429, el retraso de 60 segundos, la combinación de temporizadores, la supresión de temporizadores obsoletos, la reanudación de sesiones inactivas, el filtrado de sesiones archivadas y subagentes, el seguimiento de varias sesiones, la persistencia entre reinicios de DSH y del equipo, y la liberación de recursos.

## Licencia

MIT
