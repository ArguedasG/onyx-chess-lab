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

## 3. Decisiones de diseño propuestas

1. **Un «motor humano» con varios modelos.** En lugar de `local.find(isMaiaEngine)` (el primer
   Maia que aparezca), Onyx resuelve qué modelo usar según la función y el nivel:

   | Uso | Modelo preferido | Respaldo |
   | --- | --- | --- |
   | Gemelos y bots hasta ~1300 | Maia 79M | Maia 5M |
   | Gemelos y bots desde ~1300 | DSC-79M, calibrada | Maia 79M → Maia 5M |
   | Bots de más de 2400 | DSC-79M (en lugar de «Maia 2400 + filtro de Stockfish»), si gana la comparación | lo actual |
   | Gemelo de un maestro, «máxima fidelidad» | Toby 2 (Windows/Linux, opcional) | DSC |
   | Tareas en lote (generador, posiciones clave, dificultad, Táctica) | el mejor instalado, leyendo la política | Maia 5M |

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

| Función | Cambio | Riesgo |
| --- | --- | --- |
| Gemelos | Modelo por nivel, rating convertido, autoajuste sin estilo por defecto, «Evaluar» con la primera opción, las 3 primeras y la tira | Migración del archivo de gemelos |
| Bots del catálogo, ligas y torneos | DSC calibrada (y por encima de 2400, en lugar del filtro) | Recalibrar; ratings de liga por versión |
| Generador de repertorios | Política en una consulta; mejor modelo instalado | Los repertorios generados antes y después no son comparables (se dice en el informe) |
| Posiciones clave y dificultad del repertorio | Igual que el generador | Bajo |
| Candidatas de Táctica | Política en una consulta | Bajo |
| Panel humano del análisis (`MaiaWdl`, `EmpiricalWdlPanel`) | Sin cambio en la primera entrega | — |
| Entrenamiento de finales contra el bot | Usa el motor humano por nivel | Bajo |
| macOS | DSC y Maia 79M funcionan; Toby no | Probar la instalación de DSC en Apple Silicon e Intel |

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

## 8. Preguntas para el autor

1. ¿Los modelos nuevos se descargan solo a pedido, o se ofrecen en la instalación inicial?
2. ¿El usuario ve qué modelo usa cada bot (y puede elegirlo), o Onyx lo decide y solo lo muestra
   en un detalle?
3. ¿Toby entra como opción avanzada o se deja fuera por ahora (1 GB, sin Mac, lento)?
4. ¿Se empieza por el paso 1 (política en una consulta), que no depende de lo demás?
