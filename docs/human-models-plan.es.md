# Plan: modelos humanos v2 (Maia 79M, DSC y Toby)

> Borrador del 2026-12-01. Sale del estudio de mercado 3 (`docs/market-study-3.es.md`, I-67 e
> I-82 a I-85), donde están las mediciones. Es una propuesta hasta que el autor la pase al roadmap.

## 1. Qué sabemos (resumen de las mediciones)

- **Predicción** (banco `twin_bench`, 13 jugadores de ~1000 a ~3160, blitz de chess.com y
  clásicas presenciales):
  - **DSC-79M** empata con Maia 3 79M alrededor de 1000 y gana desde ~1300, siempre que se le
    ajuste el rating.
  - **Maia 79M** gana a la 5M (la actual) en todos los niveles.
  - **Toby 2** es el más fiel en clásicas de maestros, pero en amateurs de blitz no gana y es
    ~10 veces más lento.
- **Rating de entrada:** con Maia, el rating de chess.com casi nunca es el mejor. A ~1000 conviene
  +500/+700; a ~2300, −200. DSC también necesita un ajuste (+400 abajo, −300 con un 2300 de 3+0).
  El estilo (agresión y simplificación) no ayudó a predecir a nadie.
- **Fuerza como bot** (duelo `model_duel`, contra Maia 5M al mismo rating): DSC es −108 a 1200,
  +35 a 1600, +147 a 2000 y +285 a 2400. **Su escala no es la de Maia** y necesita su propia
  calibración. Maia 79M parece la misma escala que 5M (muestra chica).
- **Velocidad en CPU** (8 hilos), por posición:
  - Maia 5M: ~0,05 s;
  - DSC-79M: ~0,12 s;
  - Maia 79M: ~0,25 s;
  - Toby: ~1,5 s.
- **Disco:**
  - Maia gestionada hoy: ~660–745 MB, de los que 528 MB son PyTorch y el modelo 5M solo 21 MB.
  - Pesos de Maia 79M: 316 MB.
  - DSC como ejecutable independiente: 756 MB, porque trae su propio PyTorch.
  - Toby: 1 GB.

## 2. Hallazgo del código que cambia el plan

El generador de repertorios, las posiciones clave, la dificultad del repertorio y las candidatas
de Táctica no leen las probabilidades de Maia. **Le piden la jugada 16 veces por posición**
(`MaiaSampler` y `move_sampler.rs`, `MAIA_SAMPLES = 16`) y cuentan las repeticiones.

El envoltorio de política de Onyx (`bot_candidates::policy_launch`) y DSC (`OutputMode
likelihood`) ya dan la distribución completa en una sola consulta. Leerla directamente:

- es **~16 veces más rápido**. Aun con Maia 79M (5 veces más lenta por consulta) quedaría unas 3
  veces más rápido que hoy, y con DSC unas 6 veces;
- da **probabilidades exactas** en vez de frecuencias con ruido (16 muestras dan saltos de 6 %).

Este cambio vale por sí solo, aunque no se cambie de modelo, y es lo primero que conviene hacer.

**Hecho (2026-12-01, paso 1):**

- Comando nuevo `engine_move_policy` (`src-tauri/src/move_sampler.rs`): lee la política con el
  envoltorio y comparte las sesiones de `sample_engine_moves`. Devuelve `null` si el motor no es un
  lanzador de Maia 3 con su Python.
- `MaiaSampler` intenta primero la política y, si no se puede, vuelve a las 16 muestras sin
  volver a intentarlo. Lo usan el generador, las posiciones clave, la dificultad del repertorio y
  las candidatas de Táctica.
- La dificultad indica su origen: «probabilidades de Maia» (`basis: "maiaPolicy"`) o «Maia, N
  muestras».
- **Medición** (`policy_vs_sampling`, Maia 3 5M en CPU, 30 posiciones de una Ruy López):
  - 16 muestras: 35,1 s;
  - política: 3,2 s, **11 veces más rápido**;
  - misma jugada más frecuente en 26 de 30; las 4 restantes son ruido del muestreo.
- Pruebas: `engines.test.ts` (política y respaldo).
- **Validación en la app instalada (2026-12-02, log de la versión NSIS):**
  - Dificultad del repertorio: 40 posiciones en 4 consultas de política, ~1,6 s en total
    (~37 ms por posición frente a ~1,2 s con 16 muestras).
  - Candidatas de Táctica: 1 posición en 35 ms.
  - Generador: el comentario «probabilidades de Maia» aparece donde la base tiene pocas
    partidas; donde tiene muchas, la dificultad sale de las partidas («según N partidas») y no se
    consulta a Maia.
  - Posiciones clave: en esa ficha no hizo falta Maia (todas tenían partidas propias).
  - Siempre se usó la Maia gestionada (`managed\maia3`), gracias a la preferencia por la Maia
    gestionada (`src/utils/maiaChoice.ts`).

**Hecho (2026-12-02, paso 2: lector común y reconocimiento de DSC):**

- **Rust** (`bot_candidates.rs`):
  - `policy_launch` reconoce DSC (`dsc-…`) y lo lanza tal cual, porque imprime sus propias
    probabilidades.
  - `prepare_policy_output` lo pone en salida de probabilidades, `MultiPV` 20 y escala de Maia
    (`RatingSystem lichess`, `TimeControl blitz`) salvo que el llamador fije esas opciones.
  - `wait_for_maia_move` lee tanto la línea del envoltorio de Maia como las líneas `(P: …%)` de
    DSC.
  - Lo usan las partidas de bots (`game.rs`), la medición del gemelo (`player_style.rs`) y la
    política en lote (`move_sampler.rs`).
- **Frontend:**
  - `isDscEngine`; `isMaiaEngine` reconoce también DSC, así que nunca se usa como motor de
    análisis.
  - La elección automática (`maiaChoice.ts`) **deja DSC fuera** salvo que se pida
    (`includeDsc`), y la lista al final: todavía no está calibrada y necesita el historial.
  - Hoy DSC solo se usa si el usuario la elige a mano como motor de un bot.
- **Pruebas:**
  - Rust: líneas de DSC y lanzamiento sin envoltorio, más una prueba ignorada con DSC real
    (`dsc_policy_is_read`).
  - Frontend: `maiaChoice.test.ts`.
  - DSC acepta `--use-uci-history` y `--seed`, los argumentos que Onyx añade a los bots.
- **Hallazgo:**
  - **DSC con historial predice mucho peor desde un FEN solo.** En la misma posición, Ba4 tiene
    73 % con las jugadas previas y no aparece ni primera desde el FEN.
  - Las funciones que solo tienen el FEN (generador, posiciones clave, dificultad, Táctica)
    deben usar la variante **`-fen`** de DSC, o pasar las jugadas desde el inicio.
  - Bots y gemelos sí tienen el historial.

**Hecho (2026-12-02, paso 3: descargas opcionales en Motores):**

- **Rust** (`src-tauri/src/managed_addons.rs`): comandos `get_managed_addons_status`,
  `install_managed_addon` y `remove_managed_addon`.
  - **Maia 3 79M:** solo los pesos, con `maia3-cache`, revisión fijada `a107d6ce…` y SHA-256
    `3fc6181d…` (verificado contra Hugging Face).
  - **DSC-79M:**
    - Paquete `chessds-dsc` fijado por commit (`229ef42…`) más `safetensors==0.8.0`, instalados
      en el **mismo entorno** con un `uv` nuevo y verificado, que se borra al terminar.
    - Los pesos los baja `dsc-cache` (verifica sus hashes) y Onyx los vuelve a verificar con su
      propio pin.
  - Cada mejora escribe su manifiesto solo después del apretón UCI. Quitarla borra sus pesos;
    el paquete, que es pequeño, queda.
- **Prueba previa en un entorno aparte (G:):**
  - Con las mismas versiones fijadas que Onyx, `chessds-dsc` se instala junto a Maia sin
    cambiar nada.
  - DSC desde el entorno compartido tarda **116 ms** por posición, frente a 139 ms del
    ejecutable aparte, con las mismas probabilidades.
  - Ocupa ~300 MB en lugar de 756 MB.
- **Interfaz:**
  - Sección «Mejoras opcionales» dentro de la tarjeta de Maia en Motores, visible cuando Maia
    está instalada, con textos llanos, tamaño, licencias y créditos (DSC exige atribución).
  - Cada mejora es su propia entrada de motor (`managed.kind` `maia3-79m` / `dsc-79m`). Así la
    reinstalación de Maia no las borra; desinstalar Maia las quita también.
- **Sin cambio de comportamiento todavía:** ninguna función las elige sola (paso 4 en adelante).
  Se pueden elegir a mano como motor de un bot.
- **Validado en la app instalada (2026-12-02):** las dos mejoras se instalan y aparecen como
  motores. La tarjeta de Maia quedaba muy alta con 3 columnas: «Agregar motor» pasa a 2 por fila
  y sin barra de desplazamiento propia (la del diálogo basta).
- **Tutorial «Básica» / «Completa» (2026-12-02):**
  - En «Motores recomendados» (diálogo de instalación, inicio, Motores y «Agregar motor»), antes
    de instalar Maia aparecen dos tarjetas sin nombres de modelos: «Básica» (~700 MB, bots
    humanos y preparación) y «Completa» (~1,3 GB, bots y gemelos más realistas desde nivel de
    club; preparación más rápida).
  - Se recomienda la Completa si hay al menos 5 GB libres en el disco de Maia (comando nuevo
    `get_managed_maia_free_space`); si no, o si el sistema no lo dice, la Básica. Debajo, el
    «¿Cuál elijo?», el espacio libre y «Detalles» con los nombres de los modelos.
  - Con la Completa, el mismo botón instala Stockfish, Maia y después DSC y Maia 3 79M, con una
    fila «Instalación Completa» que muestra el progreso, permite cancelar y conserva el error.
    Si falla, la Básica sigue funcionando y el botón pasa a «Terminar la instalación Completa».
  - A quien ya tiene la Maia gestionada sin las mejoras se le ofrece, en una línea discreta,
    «Pasar a la Completa (unos 600 MB)». A quien no la eligió no se le insiste.
  - DSC ya no cuenta como «Maia instalada» para el asistente (solo funciona junto a Maia).
- **Pendiente:**
  - probar en macOS (Intel: PyTorch 2.2.2 con el parche de `RMSNorm`);
  - validar el tutorial en la app instalada (con una instalación limpia o tras desinstalar Maia).

**Hecho (2026-12-02, paso 4: gemelos v2):**

- **Archivo de gemelos:** sigue siendo `twins-v1.json`, versión 1, con campos nuevos opcionales.
  Así una versión anterior de Onyx lo sigue leyendo en vez de apartarlo como inválido; si lo
  vuelve a guardar, los campos nuevos se pierden y el perfil vuelve a Maia 5M.
  - `play.model` (`maia3`, `maia3-79m`, `dsc-79m`; sin él, Maia 5M, como todo gemelo anterior).
  - `platform` del perfil (chess.com, Lichess u otra), deducida del sitio de las partidas.
  - En cada evaluación, `top3` y las tiras por partida.
- **Modelo por nivel** (`src/utils/preparation/humanModels.ts`, `resolvePlay`):
  - Un perfil en «Automático» (antes «Maia a su rating») juega con DSC desde nivel de club
    (~1300 de chess.com) o si falta Maia 79M; con Maia 79M por debajo; con Maia 5M sin la
    instalación Completa. Mejora solo al instalar la Completa.
  - Un perfil ajustado o hecho a mano conserva su modelo. Si ese modelo ya no está instalado,
    juega con Maia 5M al nivel del jugador y el editor lo avisa.
- **Rating convertido:** tablas propias del banco (no las de ChessGoals) para chess.com. Maia:
  +700 a 1000, +550 a 1300, +200 a 1700, 0 a 2000, −200 a 2300. DSC (escala Lichess): +400 hasta
  1200, +100 a 1500, 0 de 1700 a 2000, −300 a 2300. Lichess y las presenciales se toman tal cual
  (sin medir).
- **Autoajuste v2** (`twinFit.ts`, `measure_player_style`):
  - Sin pesos de estilo (`fitStyle: false`); «Medir el estilo» los sigue midiendo aparte.
  - Barre el rating del modelo del perfil alrededor del convertido: 7 pasadas con Maia 5M
    (±300), 3 con Maia 79M (±200 de 200 en 200) y 5 con DSC (±200).
  - Una temperatura distinta de 1 debe ganar `MIN_GAIN` en las partidas antiguas.
  - La comparación es con el mismo modelo al rating convertido («los ajustes automáticos»).
  - DSC recibe el ritmo del perfil (`TimeControl`).
- **«Evaluar»:** primera opción, las 3 primeras y la tira por partida (las 12 partidas de prueba
  más recientes; verde primera opción, amarillo segunda, naranja tercera, gris más abajo).
- **Reajustar:** si un perfil ajustado usa otro modelo que el que Onyx elegiría hoy (por ejemplo,
  ajustado con Maia 5M antes de instalar la Completa), un aviso ofrece «Reajustar con DSC-79M».
  El reajuste con el modelo nuevo se adopta aunque su rating inicial sea el mejor.
- **Editor:** selector «Motor humano» (Automático o un modelo instalado) y rating en la escala del
  modelo, con el de la plataforma como referencia. Con DSC no hay pesos de estilo.
- **Partidas** (`BoardGame.tsx`):
  - El gemelo juega con el motor de su modelo, sea cual sea el motor elegido al lanzarlo.
  - Con DSC: `RatingSystem lichess`, `TimeControl` del reloj, su propio muestreo con la
    temperatura del perfil, sin estilo ni filtro de Stockfish (también por encima de 2400).
  - Etiqueta nueva `WhiteTwinModel` / `BlackTwinModel`.
  - El rating mostrado del gemelo (y el de los torneos) es el del jugador en su plataforma, no el
    de la escala del modelo.
- **Comprobado con DSC real:** con historial (6 posiciones previas), a 1450 Bxc6 53 % y Ba4 39 %;
  a 2200 Ba4 81 %. Con temperatura 1 muestrea (6 semillas: Ba4 ×4, Bxc6, Bc4).
- **Pruebas:** `humanModels.test.ts` (conversión, modelo por nivel, barrido, `resolvePlay`,
  tiras) y en Rust la tira, el top 3 y el autoajuste sin estilo.
- **Pendiente:**
  - probarlo en la app instalada con gemelos reales (autoajuste con DSC y Maia 79M, partida);
  - medir cuánto tarda de verdad cada autoajuste (las estimaciones son 0,5, 2 y 1 min por pasada);
  - la zona ~1800–2200 y las presenciales siguen sin medir para la conversión.

**Hecho (2026-12-02, paso 5: DSC como bot del catálogo):**

- **Calibración** (`model_duel.rs`, resultados en `Experimentos/Duelo modelos/Calibración DSC`):
  - DSC-79M contra el bot del catálogo de cada nivel, sin estilo y con el muestreo del catálogo:
    hasta 2400, Maia 3 5M a ese nivel; por encima, Maia 3 5M 2400 con el filtro de Stockfish.
  - El arnés acepta `nivel@rating` por punto (`ONYX_DUEL_ELOS`), `ONYX_DUEL_TAG` y el bot filtrado
    como referencia (`ONYX_STOCKFISH_PATH`). ~4 partidas/min por duelo; 4 lotes de 12 min con 3
    duelos en paralelo.
  - Puntuación de DSC (40 partidas salvo indicación):

    | Nivel | Rating de DSC → diferencia                             | Tabla |
    | ----- | ------------------------------------------------------ | ----- |
    | 800   | 980 −179 · 1120 −44 · 1180 +74 (19)                    | 1150  |
    | 1200  | 1280 −44 · 1320 −9                                     | 1325  |
    | 1600  | 1580 +26                                               | 1560  |
    | 2000  | 1740 +9 · 1880 +203                                    | 1735  |
    | 2400  | 1900 +35 · 1980 +53 · 2040 +215 · 2080 +147 · 2180 +80 | 1880  |
    | 2600  | 2330 −61                                               | 2375  |
    | 2800  | 2480 −89 (32) · 2550 ±0 (26)                           | 2550  |

  - La escala de Maia se aplana cerca de 2400: su bot de 2400 pide a DSC poco más que el de 2000,
    y los bots filtrados de encima son mucho más fuertes. Entre 2040 y 2180 DSC gana siempre al
    bot de 2400 (ruido de ±100), así que se acotó por debajo; 2800@2550 se confirmó (50 %).
  - **DSC alcanza 2800 sin filtro** (rating ~2550, dentro de su rango): reemplaza al filtro de
    Stockfish por encima de 2400, como proponía la decisión de diseño 1.

- **Juego** (`bot_strength::bot_strength_plan`, `game.rs`): un bot con DSC usa el rating de sus
  opciones y juega sin filtro; conserva el muestreo de su nivel y la verificación del estilo.
- **Frontend:**
  - `botModelScale.ts` (tabla) y `botModel.ts` (`resolveBotModel`): «Automático» usa DSC si está
    instalada y Maia 3 si no; se puede fijar uno.
  - `buildHumanBotEngineSettings` con DSC: `Elo`/`SelfElo` de la tabla, `OppoElo` en la escala de
    Maia, `RatingSystem lichess` y `TimeControl blitz` (la escala de la calibración).
  - Motores: sección «Motor humano de los bots» (Automático (recomendado) / Maia 3 / DSC).
  - Formulario del bot: línea «Motor humano: DSC (alta precisión)»; el selector de Maia se oculta
    cuando juega DSC; aviso descartable «Este bot es más realista con la instalación Completa».
  - Etiqueta `BotModel` (`maia3` o `dsc-79m`) y su versión; el modelo queda también en las
    mediciones de bots y en los eventos de rating del usuario.
  - Torneos: las partidas del usuario usan el modelo resuelto en el tablero. Ligas: el motor
    elegido puede ser DSC y entonces usa la tabla.
- **Pruebas:** `botModel.test.ts`, el plan de fuerza de DSC en Rust y el parseo `nivel@rating`.

### Hecho (2026-12-03): bots de 2850 a 3000

Cuatro bots nuevos (Alonso 2850, Bianca 2900, Cristóbal 2950, Dalia 3000); la escalera del catálogo,
el explorador, los jugadores generados y los torneos llegan a 3000 (`BOT_MAX_ELO`). Medidos con el
arnés de duelos contra el bot 2800 actual (Maia 2400 + filtro de 140 cp), `ONYX_DUEL_REF=2800`,
cinco lotes de 13 min (`Calibración 3000` en la carpeta de experimentos):

- **DSC sola no pasa de ~2800**: pedida a 2640, 2730 y 2900 empata o pierde contra el bot 2800
  (±0, −48, −64; 19–22 partidas). Por encima de 2800 DSC se queda en 2550 y la fuerza la pone el
  filtro de Stockfish, con márgenes propios (los candidatos siguen siendo de DSC).
- **DSC 2550 + filtro** (`dscbot`): 140 cp +76, 137 cp +141, 120 cp +221, 119 cp +265, 100 cp +280,
  80 cp +432 (13–16 partidas cada uno). Ajuste lineal (~5,2 Elo por cp): 2850 → 152, 2900 → 142,
  2950 → 132, 3000 → 123 cp.
- **Maia 2400 + filtro** (Básica, `bot`): 110 cp ±0 (29), 100 cp +191, 97 cp +176, 80 cp +354
  (13–16). Tabla `MARGINS`: 2900 → 114, 3000 → 97 cp.
- Comprobación: DSC 137 cp → ~2940 (esperado 2900), DSC 119 cp → ~3065 (3000), Maia 97 cp → ~2975
  (3000); todo dentro del intervalo. Precisión de cada nivel: unos ±100 Elo.
- El arnés ordena ahora la política de DSC (la daba a veces de menor a mayor y el filtro verificaba
  las peores jugadas; el juego ya la ordenaba y el muestreo no depende del orden).
- En rápida y clásica (fórmula de ritmos): 3000 → 2760 y 2525.
- **Pendiente:** probarlo en la app instalada (partida
  contra un bot con la Completa y con la Básica, sección de Motores, aviso).

## 3. Decisiones de diseño propuestas

1. **Un «motor humano» con varios modelos.** En lugar de `local.find(isMaiaEngine)` (el primer
   Maia que aparezca), Onyx resuelve qué modelo usar según la función y el nivel:

   | Uso                                                               | Modelo preferido                                                                | Respaldo           |
   | ----------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------ |
   | Gemelos y bots hasta ~1300                                        | Maia 79M                                                                        | Maia 5M            |
   | Gemelos y bots desde ~1300                                        | DSC-79M, calibrada                                                              | Maia 79M → Maia 5M |
   | Bots de más de 2400                                               | DSC-79M (en lugar de «Maia 2400 + filtro de Stockfish»), si gana la comparación | lo actual          |
   | Gemelo de un maestro, «máxima fidelidad»                          | Toby 2 (Windows/Linux, opcional)                                                | DSC                |
   | Tareas en lote (generador, posiciones clave, dificultad, Táctica) | el mejor instalado, leyendo la política                                         | Maia 5M            |

   El usuario puede fijar un modelo a mano en Motores. Cada partida y cada gemelo guardan qué
   modelo usaron (ya existe la etiqueta `BotModel`).

2. **DSC dentro del entorno de Maia, no como ejecutable aparte.** DSC es un paquete de Python (GPL)
   con pesos en Hugging Face (CC BY 4.0) y pide Python ≥ 3.10 y PyTorch ≥ 2.1, que el entorno
   gestionado ya tiene. Instalarlo ahí cuesta ~310 MB (pesos) en lugar de 756 MB y reusa el mismo
   PyTorch. Por verificar: que sus versiones fijadas sean compatibles con las de Maia, y en macOS.

3. **Lectura de política para todos los modelos**, en Rust:
   - Maia: el envoltorio actual.
   - DSC: líneas `info string <jugada> (P: …%)` más la línea de resumen.
   - Toby: `Display Full`, líneas `info string toby move … prob …`.

   El banco ya tiene los tres lectores; se pasan a `bot_candidates`.

4. **Calibración de fuerza de DSC** (como la del filtro de Stockfish, I-48): una tabla de «fuerza
   pedida → rating que se le pasa a DSC», medida con duelos contra Maia 5M (hasta 2400) y contra
   los bots filtrados actuales (más de 2400).

5. **Rating de entrada de los gemelos:** se convierte el de la plataforma (tablas públicas de
   ChessGoals, por fuente y ritmo) y se hace un barrido corto con el modelo elegido. Barrer es
   barato con DSC y con Maia 5M; con 79M, menos posiciones.

## 4. Migración para quien ya tiene Maia instalada

- **Nadie pierde nada.** Maia 5M sigue instalada y es el respaldo. Los modelos nuevos son
  descargas opcionales desde la tarjeta de Maia en Motores, con el tamaño a la vista:
  - «Mejorar bots humanos»: +316 MB (Maia 79M) y +310 MB (DSC);
  - Toby queda aparte, como opción avanzada.
- **Sin reinstalar Python:** los pesos nuevos van al mismo `model-cache`, con su revisión y su
  SHA-256 fijados, como hoy el 5M. La reparación y la verificación se extienden a cada modelo.
- **Aviso único:** al actualizar Onyx, una tarjeta en Motores explica la mejora y ofrece la
  descarga. No se descarga nada sin permiso.
- **Gemelos guardados** (`twins-v1.json`):
  - Siguen jugando igual. Cada perfil queda marcado como «ajustado con Maia 5M».
  - Un botón «Reajustar con el modelo nuevo» repite el autoajuste.
  - Se necesita la versión 2 del archivo, con el modelo por perfil y la migración automática
    desde la versión 1.
- **Bots del catálogo, ligas y torneos:**
  - Las partidas viejas conservan su etiqueta de modelo.
  - Los ratings de los bots se recalculan por versión de modelo, para no mezclar escalas.
  - La primera entrega cambia solo los gemelos; el catálogo pasa cuando su calibración esté
    medida.
- **Instalaciones nuevas:**
  - Por decidir: ofrecer en el primer uso «Maia (rápida, ~700 MB)» o «Maia + modelos mejorados
    (~1,3 GB)».
  - Recomendación: empezar con la primera y sugerir la mejora después.

## 5. Efecto en cada función

| Función                                                    | Cambio                                                                                                                            | Riesgo                                                                               |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Gemelos                                                    | Modelo por nivel, rating convertido, autoajuste sin estilo por defecto, «Evaluar» con la primera opción, las 3 primeras y la tira | Migración del archivo de gemelos                                                     |
| Bots del catálogo, ligas y torneos                         | DSC calibrada (y por encima de 2400, en lugar del filtro)                                                                         | Recalibrar; ratings de liga por versión                                              |
| Generador de repertorios                                   | Política en una consulta; mejor modelo instalado                                                                                  | Los repertorios generados antes y después no son comparables (se dice en el informe) |
| Posiciones clave y dificultad del repertorio               | Igual que el generador                                                                                                            | Bajo                                                                                 |
| Candidatas de Táctica                                      | Política en una consulta                                                                                                          | Bajo                                                                                 |
| Panel humano del análisis (`MaiaWdl`, `EmpiricalWdlPanel`) | Sin cambio en la primera entrega                                                                                                  | —                                                                                    |
| Entrenamiento de finales contra el bot                     | Usa el motor humano por nivel                                                                                                     | Bajo                                                                                 |
| macOS                                                      | DSC y Maia 79M funcionan; Toby no                                                                                                 | Probar la instalación de DSC en Apple Silicon e Intel                                |

## 6. Orden propuesto

1. **Política en una consulta para las tareas en lote** (con Maia 5M, sin cambiar de modelo).
   Medir el tiempo y la diferencia en el generador y las posiciones clave. Mejora inmediata y sin
   riesgo.
2. **Lectores de política y «motor humano»** con resolución por función y nivel; `isMaiaEngine`
   pasa a reconocer también DSC.
3. **Descargas opcionales**: Maia 79M y DSC en el entorno gestionado, con checksum, licencias y
   créditos.
4. **Gemelos v2**: modelo por nivel, conversión de rating, autoajuste simplificado, «Evaluar» con
   la tira y migración de `twins-v1.json`.
5. **Calibración de DSC como bot** y comparación con los bots filtrados por encima de 2400;
   después, el catálogo, las ligas y los torneos.
6. **Toby como opción avanzada** (Windows/Linux), si el autor lo quiere.

## 7. Mediciones que faltan

- Duelos de calibración de DSC con varios ratings pedidos por nivel. Primero una cuadrícula
  gruesa y luego afinar.
- DSC frente a los bots filtrados actuales a 2500, 2600, 2700 y 2800.
- Maia 79M contra 5M con más partidas (hoy 20 y 10).
- El generador y las posiciones clave: política frente a 16 muestras (tiempo y resultado).
- RAM por proceso de cada modelo.
- Instalación de DSC dentro del entorno gestionado (compatibilidad de versiones; macOS).

## 8. Decisiones (2026-12-01)

Criterio del autor: 100 % amigable para usuarios casuales sin limitar a los avanzados.

1. **Instalación inicial:** en el tutorial, dos tarjetas en lenguaje llano, sin nombres de modelos
   a la vista:
   - **«Básica»** (~700 MB): «bots humanos y herramientas de preparación».
   - **«Completa»** (~1,3 GB): «bots y gemelos más realistas, sobre todo desde nivel de club;
     preparación más rápida».

   Se recomienda la Completa si hay espacio libre de sobra; si no, la Básica. Debajo, un
   «¿Cuál elijo?» de una línea. Los nombres de los modelos van en «Detalles». Se puede pasar de
   Básica a Completa después, desde Motores, sin reinstalar.

2. **Qué modelo usa cada bot:**
   - Onyx decide por defecto («Automático»).
   - En la ficha o el detalle de un bot, una línea discreta: «Motor humano: DSC (alta
     precisión)».
   - En Motores, una sección «Motor humano» con «Automático (recomendado)» y, para los avanzados,
     la opción de fijar un modelo.
   - Si un bot jugaría mejor con un modelo no instalado, un aviso pequeño y descartable: «Este bot
     es más realista con la instalación Completa».
   - El modelo queda en las etiquetas de la partida.
3. **Toby:** fuera de la primera versión (hay que calibrarlo, pesa 1 GB y no tiene Mac). La v1 usa
   Maia y DSC.
4. **Empezar por el paso 1** (probabilidades en una consulta para las tareas en lote).

## 9. Preguntas originales para el autor

1. ¿Los modelos nuevos se descargan solo a pedido, o se ofrecen en la instalación inicial?
2. ¿El usuario ve qué modelo usa cada bot (y puede elegirlo), o Onyx lo decide y solo lo muestra
   en un detalle?
3. ¿Toby entra como opción avanzada o se deja fuera por ahora (1 GB, sin Mac, lento)?
4. ¿Se empieza por el paso 1 (política en una consulta), que no depende de lo demás?
