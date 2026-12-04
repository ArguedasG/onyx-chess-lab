# Estudio de mercado 3 — bots humanos, búsqueda por patrones y explicaciones

> Documento de trabajo, **ajeno al roadmap**. Todo es propuesta hasta que el autor lo pase al
> roadmap. La numeración sigue a los estudios anteriores; la I-66 está reservada para el explorador
> de planes, así que aquí se empieza en la I-67.
>
> Inicio: 2026-11-27. Última actualización: 2026-11-29.

## 0. Qué se revisó

| Herramienta                                                                         | Qué es                                                          | Qué aportó                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [ChessRocket](https://chessrocket.com/)                                             | Entrenamiento por niveles, bot que conversa, modos de táctica   | Vídeos cortos en la web, adivinar la jugada, sesión diaria, pistas CCT                                                                                                                                         |
| [whatsthisposition](https://www.whatsthisposition.com/)                             | Explicación de posiciones, código abierto (GPL-3.0, TypeScript) | Referencia para hechos y explicaciones; puzzle desde el lado del rival                                                                                                                                         |
| [Out of Book](https://outofbookchess.com/es)                                        | Repertorio frente a partidas reales                             | Casi todo ya está en I-19; olvido en partida real → fallo FSRS                                                                                                                                                 |
| [CQLi](https://cql64.com/)                                                          | Lenguaje de consultas por patrones sobre PGN (BSD)              | Búsqueda por patrones y biblioteca de consultas                                                                                                                                                                |
| [Kibitz de Vidit](https://kibitzchess.app/hackathon-submission) (el FIDE Predictor) | Predicción de la jugada humana de un GM                         | Es la política de una red de Lc0 ya existente: ~59 % primera opción, ~86 % entre las 3 primeras, en 2.500 jugadas de jugadores de 2500 o más. Su red propia daba ~45 %                                         |
| [Kibitz de avienu](https://kibitzchess.org/) (otro proyecto)                        | App Tauri/Rust parecida a Onyx                                  | Prueba del autor (2026-11-29): interfaz y software peores que Onyx, ideas ya cubiertas. Explicar da demasiados planes, a veces incorrectos. Solo sirve como referencia de código (BSD-3) para hechos estáticos |

## Orden acordado (2026-11-29)

1. Bots: I-67, I-82, I-83, I-68 (I-69 si las mediciones lo justifican) y la mejora pequeña I-72.
2. Web (I-73) y guías dentro de Onyx (I-81).
3. Pipeline de datos y el resto, con orden por definir.

## 1. Prioridad actual: bots humanos

Decisión del autor (2026-11-29): la mejora de los gemelos y los bots de élite **se separa de la
Fase 10**. I-43 versión 2 (Maia ajustada por red, al estilo Maia4All) sigue aplazada. Primero se
mide y se prueba lo que no requiere entrenar redes.

### I-67. Banco de evaluación del gemelo — Aceptada, S

- Herramienta de medición en Rust (prueba ignorada, como `structure_model_games_bench`), sin tocar
  la interfaz. Entrada: partidas de un jugador en PGN. Salida: una tabla en Markdown o CSV.
- Mismo corte que hoy: jugadas de la 11 a la 40 del jugador, entrenamiento en las antiguas y
  prueba en el 20 % más reciente.
- Por configuración: **primera opción, entre las 3 primeras y log-verosimilitud**.
- Configuraciones:
  - Maia sola en un barrido de ratings (por ejemplo ±400 en pasos de 100);
  - estilo y temperatura al mejor rating;
  - Stockfish como referencia;
  - libro del gemelo, medido aparte.
- Pregunta clave del autor: **¿basta con elegir bien el rating?** El rating de referencia cambia
  según la plataforma y el ritmo. El banco separa lo que gana el rating de lo que gana el estilo.
- Muestra: 5–10 amigos del autor. Cada jugador cuesta una pasada de Maia por rating (~1–2 min), así
  que se hace en tandas de 10–15 min (dos o tres jugadores por tanda).
- **Hecho (2026-11-29):** `src-tauri/src/db/player_style/bench.rs`, prueba ignorada
  `twin_bench`. Instrucciones en su cabecera. Guarda las respuestas de Maia por rating, así que las
  tandas se acumulan. Maia 3 responde en ~0,06 s por posición, de modo que 2.000 posiciones × 9
  ratings son ~17 min.
- **Prueba de humo** (300 partidas de blitz de chess.com, solo 50 jugadas de prueba, así que es
  pura orientación):
  - Maia sola acierta ~50 % en la primera opción; Stockfish, 40 %.
  - La verosimilitud mejora al subir el rating por encima del de chess.com (+300 es lo mejor).
  - Esto apoya la hipótesis del autor de que el rating de referencia importa, y quizá haga falta
    convertir el rating de chess.com a la escala de Lichess, que es la de Maia.
- **Primer jugador real** (GaboCamposGonzalez, 497 partidas de blitz de chess.com, mediana 1336,
  500 jugadas de prueba):
  - Maia al rating de chess.com: 59,8 % en la primera opción y −1,337 de log-verosimilitud.
  - Subiendo el rating: la primera opción tope en ~62,2 % a 1638–1738 (+300/+400, lo que da la
    conversión de chess.com a Lichess de ChessGoals). La verosimilitud sigue subiendo hasta el
    borde del barrido (1938: +0,114 ± 0,019 por jugada).
  - **El estilo y la temperatura no aportaron nada.** Toda la ganancia vino del rating.
- Después, a la interfaz solo pasa lo útil: probablemente «Evaluar» con primera opción y top 3
  frente a Maia, y la tira «acertó / entre las 3 primeras / falló».

### I-68. Bots de élite con una red de Leela — Propuesta, M

- La política de una red de Lc0, leída sin búsqueda, predice bien a los jugadores fuertes: es lo
  que hace el Kibitz de Vidit.
- **«classic2» (verificado el 2026-11-29 en el foro de PicoChess):** es una red transformer de
  Lc0 (768x15x24h) ajustada con ~200.000 partidas clásicas de 1993–2023 entre jugadores de 2550
  o más.
  - Es decir, una «Maia de élite clásica»; eso explica el 59 %.
  - Se reparte por Google Drive, sin autor ni licencia claros, así que Onyx no la puede
    redistribuir. Como mucho, el usuario la carga por su cuenta.
  - El «maia3» de esa lista es otra red de la comunidad, no el Maia 3 de CSSLab que usa Onyx.
- **Alternativas con licencia GPL-3.0:** las redes de
  [CallOn84/LeelaNets](https://github.com/CallOn84/LeelaNets): Elite Leela v2 (transformer
  entrenado con la base Lichess Elite) y Maia 2200.
- **Vía técnica más simple:** Lc0 como motor UCI, leyendo la política con `VerboseMoveStats` y un
  nodo por jugada. Así no hace falta convertir a ONNX; el Maia de Onyx tampoco usa `rten`, corre en
  su entorno de Python. Lc0 necesita una versión para CPU: la que está instalada es la de CUDA.
- Usos:
  - gemelos de más de 2600, donde se acaba Maia;
  - bots no gemelos muy precisos que no son Stockfish, para cualquier nivel;
  - partidas modelo jugadas por bots.
- CPU: la precisión es la misma que con GPU; solo cambia la velocidad. Sin búsqueda es una pasada
  de la red por jugada. La fuerza táctica la sigue poniendo el filtro de Stockfish (I-48).
- Por verificar: el tiempo por posición en CPU (red mediana frente a grande) y la precisión de
  cada red con el banco de I-67.
- Prueba de referencia: las partidas del Mundial 2026 desde la jugada 11, con Leela sola, Stockfish
  y el gemelo de Gukesh o Sindarov (red de Leela con libro y estilo). Se compara con el 72 % de la
  partida publicada.

### I-82. Convertir el rating de la plataforma a la escala de Maia — Propuesta, S

Maia se entrenó con ratings de Lichess, y Onyx le pasa el de chess.com tal cual. Con las tablas
públicas de ChessGoals (las que usa Toby en `toby_rating_convert.py`), un 1336 de blitz de
chess.com equivale a ~1650 de blitz en Lichess. La conversión es casi gratis y es la mejora más
grande medida hasta ahora. El autoajuste del rating puede seguir afinando a partir de ahí.

### I-83. Toby como motor humano opcional — Propuesta, M

[Toby 2](https://toby.tribychess.org/) (Yosha Iglesias, AGPL-3.0, noviembre de 2026):

- Motor UCI: una red de Leela BT4 ajustada con partidas reales, más Stockfish 19 como cálculo.
- Recibe ratings, fuente del rating (FIDE, Lichess, chess.com) y ritmo, y los convierte él mismo.
- Da la probabilidad de cada jugada y el resultado esperado (ganar, tablas, perder) para esos
  jugadores.
- **Resultados que publica:** en 2.201 partidas clásicas presenciales apartadas del
  entrenamiento, 65,8 % de acierto en la primera opción frente a 58,7 % de Maia-3, en todos los
  niveles. También dice que sus errores graves tienen la frecuencia real (Maia los tiene
  demasiado altos arriba).
- **Contras:**
  - solo Windows y Linux, sin macOS;
  - 0,63 GB sin GPU;
  - ~1 s por posición en CPU;
  - la versión con NVIDIA es más precisa en clásicas;
  - proyecto de 7 semanas con 11 estrellas.
- **Encaje en Onyx:** descarga opcional gestionada, como Maia. Base de los gemelos y bots donde
  esté disponible, y Maia como respaldo en macOS. Toby ya tiene «Alter Ego», que hace lo mismo que
  el gemelo de Onyx.
- **Primera medición (2026-11-30, banco de I-67, Gabo, mismas 500 jugadas de prueba):**
  - Toby 2 Standard en CPU, sin ningún ajuste, con su rating de chess.com tal cual: **64,4 %** en
    la primera opción, 86,2 % entre las 3 primeras y −1,150 de log-verosimilitud.
  - Maia 3 al mejor rating del autoajuste: 61,8 %, 85,4 % y −1,223.
  - Ganancia emparejada: +0,074 ± 0,026 por jugada sobre la mejor Maia y +0,188 ± 0,032 sobre
    Maia al rating de chess.com.
  - Tiempo: ~1,7 s por posición en CPU (8 hilos).
  - **Segundo jugador** (KevinQG, 500 partidas de blitz de chess.com, mediana 1310, 500 jugadas
    de prueba):
    - Toby: 52,6 % / 81,8 % / −1,431.
    - Mejor Maia: 1810, es decir +500, con un óptimo interior en el barrido: 53,8 % / 81,2 % /
      −1,454.
    - Ganancia de Toby sobre la mejor Maia: +0,023 ± 0,028, **un empate**. Frente a Maia al rating
      de chess.com: +0,077 ± 0,034.
    - El estilo volvió a no aportar: +0,25 de agresión sin ganancia de verosimilitud y con menos
      acierto en la primera opción.
  - **Tercer jugador** (I_NewPlayer, 474 partidas de blitz de chess.com, mediana 1075):
    - Toby: 51,6 % / 77,6 % / −1,552, en 490 de las 500 jugadas.
    - Mejor Maia: 1775, es decir +700: 52,6 % / 80,2 % / −1,463.
    - **Toby pierde con la mejor Maia:** −0,080 ± 0,033. Frente a Maia al rating de chess.com:
      +0,032 ± 0,041.
  - **Con tres jugadores, Toby frente a la mejor Maia da +0,074, +0,023 y −0,080:** gana arriba
    y pierde en el nivel más bajo. Para amateurs de blitz, Maia3-5M con un buen ajuste del rating
    rinde igual que Toby, siendo 30 veces más rápida y funcionando en macOS. La ventaja de Toby
    probablemente esté en niveles más altos y en clásicas, donde se midió.
  - **El rating óptimo de Maia quedó entre +500 y +700 sobre el de chess.com.** Es más de lo que
    da la tabla de ChessGoals (~+300–400). El autoajuste del rating necesita un barrido amplio.
  - **Cuarto jugador** (cuak2, 468 partidas de blitz de chess.com, mediana 1045):
    - Toby: 51,2 % / 81,7 % / −1,488, en 480 jugadas.
    - Mejor Maia: 1745, es decir +700: 55,2 % / 81,0 % / −1,450.
    - Toby frente a la mejor Maia: −0,026 ± 0,031.
    - Aquí el autoajuste completo eligió temperatura 0,8, que en la prueba rindió algo peor que
      ajustar solo el rating: un pequeño sobreajuste.
  - **Balance de los cuatro** (Toby frente a la mejor Maia): +0,074, +0,023, −0,080 y −0,026, con
    media ≈ 0.
    - En amateurs de blitz de chess.com, **Toby empata con Maia3-5M bien ajustada**, y es ~30
      veces más lento.
    - El rating óptimo de Maia fue +500 a +700 sobre el de chess.com en los cuatro.
    - El estilo no aportó en ninguno.
  - Velocidad de Maia 3 en CPU (lanzador directo, sin el envoltorio de política): 5M, 95 ms por
    posición; 23M, 222 ms; 79M, 592 ms. Los pesos de 23M y 79M quedaron en
    `G:\Ajedrez ssd2\Onyx\Motores\huggingface` (I-85).
  - **Quinto jugador** (Josueprq11, 500 partidas de blitz de chess.com, mediana 1733):
    - Maia 5M rinde mejor cerca de su rating: 1733–2033 (+0/+300), no con +500/+700. Cuanto más
      alto el rating, menor la diferencia que hay que sumar.
    - Toby frente a la mejor Maia 5M: +0,016 ± 0,028, un empate.
    - Aquí la temperatura 0,8 sí ayudó (+0,026 ± 0,009); es el primer caso.
  - **Tamaños de Maia 3** (jugadas de prueba, al mejor rating de 5M, ganancia frente a 5M):

    | Jugador            | 23M    | 79M    | Toby   |
    | ------------------ | ------ | ------ | ------ |
    | Gabo (1336)        | +0,045 | +0,060 | +0,074 |
    | Kevin (1310)       | +0,032 | +0,060 | +0,023 |
    | I_NewPlayer (1075) | +0,034 | +0,061 | −0,080 |
    | cuak2 (1045)       | +0,021 | +0,037 | −0,026 |
    | Josueprq11 (1733)  | +0,029 | +0,039 | +0,016 |
    - **Maia 79M es lo mejor para este público:** mejora a 5M en los cinco y le gana o empata a
      Toby en todos, con 0,25 s por posición, macOS incluido, en el mismo entorno que ya instala
      Onyx.
    - El acierto en la primera opción casi no cambia; la mejora está en entre las 3 primeras
      (+1–3 puntos) y en la verosimilitud.

  - **Rápidas (2026-11-30, tres jugadores):** solo las partidas recientes (`ONYX_BENCH_LAST_GAMES`),
    porque su nivel cambió mucho con el tiempo. Sin Toby.

    | Jugador                                     | Rápidas: rating reciente → mejor Maia 5M | Blitz: rating → mejor Maia 5M | 79M frente a 5M (rápidas) |
    | ------------------------------------------- | ---------------------------------------- | ----------------------------- | ------------------------- |
    | cuak2 (150 partidas, 250 jugadas de prueba) | 1010 → 1710–1910 (+700/+900)             | 1045 → 1745                   | +0,071 ± 0,024            |
    | Josueprq11 (120, 220)                       | 1855 → 2055 (+200)                       | 1733 → 1733–2033              | +0,116 ± 0,025            |
    | I_NewPlayer (300, 492)                      | 1352 → 1852–2052 (+500/+700)             | 1075 → 1775                   | +0,041 ± 0,017            |
    - **El mejor rating de Maia es casi el mismo en los dos ritmos** para cada jugador (~1750–1900,
      ~2050, ~1800–2050). Lo que cambia es la diferencia con el rating de chess.com de cada ritmo.
      Maia parece medir la fuerza del jugador, y el rating de la plataforma por ritmo es lo que
      hay que convertir.
    - Maia 79M mejora a 5M también en rápidas, y más que en blitz.
    - Son muestras pequeñas (220–250 jugadas de prueba en dos de los tres jugadores).

  - **Maestros (2026-11-30, cuatro jugadores, clásicas presenciales y blitz de chess.com):**
    - Parámetros: 250 partidas recientes (173 para Cabezas) y 300 jugadas de prueba.
    - Maia 5M y 79M a 2600, su tope; con Maia 5M, 2600 fue siempre su mejor rating.
    - DSC-79M y Toby con el rating real de cada partida.

    | Jugador                       | Maia 5M         | Maia 79M                | DSC-79M         | Toby 2              |
    | ----------------------------- | --------------- | ----------------------- | --------------- | ------------------- |
    | Cabezas, clásicas (~2200)     | −1,448 (51,0 %) | −1,398 (52,0 %, a 2300) | −1,136 (60,7 %) | **−0,947 (70,0 %)** |
    | Ávila, clásicas (~2500)       | −1,460 (52,3 %) | −1,278 (56,7 %)         | −1,157 (62,7 %) | **−0,918 (69,0 %)** |
    | Henríquez, clásicas (~2600)   | −1,572 (49,0 %) | −1,372 (52,3 %)         | −1,221 (59,0 %) | **−1,025 (65,7 %)** |
    | Martínez, clásicas (~2617)    | −1,390 (53,7 %) | −1,266 (56,3 %)         | −1,103 (60,7 %) | **−0,873 (68,3 %)** |
    | KbzasDavid16, blitz (~2650)   | −1,281 (54,3 %) | −1,165 (59,0 %)         | −1,157 (59,7 %) | **−1,111 (62,0 %)** |
    | Caracternin123, blitz (~2870) | −1,343 (53,7 %) | −1,139 (58,0 %)         | −1,129 (61,7 %) | **−1,112 (62,3 %)** |
    | Kurufzugun, blitz (~3080)     | −1,452 (51,0 %) | −1,228 (55,7 %)         | −1,066 (59,3 %) | **−1,063 (63,7 %)** |
    | Jospem, blitz (~3160)         | −1,587 (49,7 %) | −1,374 (54,7 %)         | −1,259 (55,7 %) | **−1,226 (57,6 %)** |

    (Log-verosimilitud por jugada, más alto es mejor; entre paréntesis, el acierto en la primera
    opción.)
    - **Clásicas presenciales:** Toby gana con mucha diferencia (65–70 %), luego DSC (59–63 %),
      Maia 79M (52–57 %) y Maia 5M (49–54 %).
      - **Posible contaminación:** Toby y DSC entrenaron con partidas presenciales de TWIC (DSC,
        hasta agosto de 2026), y estas partidas pueden estar en su entrenamiento.
      - Aun así, el 61 % que DSC publica en partidas posteriores a su entrenamiento coincide con
        el nuestro, y el 65,8 % del test sellado de Toby está cerca del nuestro.
    - **Blitz de chess.com** (prueba limpia: nadie entrenó con chess.com): Toby queda arriba, pero
      por poco sobre DSC (+0,003 a +0,05). DSC y Maia 79M empatan en dos de los cuatro jugadores.
      Maia 5M queda claramente abajo.
    - **Conclusión:**
      - Desde ~2200 (y en blitz de maestros), Maia 5M e incluso 79M se quedan cortas.
      - DSC es la mejor relación calidad/costo: 0,12 s por posición, macOS incluido, pesos
        CC BY 4.0.
      - Toby es el más fiel, pero tarda ~1,5 s por posición en CPU y no tiene versión para Mac.
      - Con amateurs (≤ ~1700 de blitz en chess.com), Maia 79M empata con Toby.
      - Queda sin medir la zona intermedia (~1800–2200).

  - **Zona media y DSC en amateurs (2026-12-01):**
    - Jeferson (blitz de chess.com, ~1976) y Daniel (~2316).
    - DSC también con los cinco amateurs: rating real y +400; ±300 en la zona media
      (`ONYX_DSC_OFFSET`).
    - Log-verosimilitud por jugada en las jugadas de prueba; para cada modelo, su mejor rating:

    | Jugador (blitz de chess.com) | Maia 5M | Maia 79M   | DSC-79M (mejor ajuste) | Toby 2               |
    | ---------------------------- | ------- | ---------- | ---------------------- | -------------------- |
    | cuak2 (1045)                 | −1,450  | **−1,413** | −1,417 (+400)          | −1,488               |
    | I_NewPlayer (1075)           | −1,463  | **−1,402** | −1,424 (+400)          | −1,552               |
    | Kevin (1310)                 | −1,454  | −1,394     | **−1,389** (+400)      | −1,431               |
    | Gabo (1336)                  | −1,223  | −1,163     | **−1,124** (real)      | −1,150               |
    | Josueprq11 (1733)            | −1,274  | −1,235     | **−1,191** (real)      | −1,258               |
    | Jeferson (1976)              | −1,238  | −1,151     | **−1,069** (real)      | −1,113               |
    | Daniel (2316)                | −1,456  | −1,332     | **−1,308** (−300)      | −1,412 (241 jugadas) |
    - **DSC empata con Maia 79M en los amateurs más bajos (~1000) y gana desde ~1300.** Aunque se
      entrenó con jugadores de 2200 o más, con el rating bien puesto predice igual de bien abajo.
      Además es el doble de rápido que Maia 79M (~0,12 s) y no necesita Python.
    - **El rating de entrada de DSC también hay que ajustarlo:** +400 en los amateurs, −300 con
      Daniel (casi todo 3+0, sin incremento). Un barrido corto con DSC es barato.
    - Con Daniel, el mejor rating de Maia 5M también quedó por debajo del suyo (2116 frente a
      2316).
    - Toby no ganó en ningún jugador de la zona media ni de amateurs, salvo empatar con Gabo.

  - Resultados completos en `G:\Ajedrez ssd2\Onyx\Experimentos\Banco gemelo`; Toby 2 en
    `G:\Ajedrez ssd2\Onyx\Motores\Toby-2.0`.

- **Antes de decidir:** medirlo con el banco de I-67 en las mismas partidas que Maia. El resultado
  publicado es en clásicas presenciales; los usuarios de Onyx juegan sobre todo blitz en línea.

### I-84. DSC (ChessDS) para bots y gemelos de élite, también en macOS — Propuesta, S–M

[DSC](https://github.com/ChessDS/chessds-dsc) (Albert Hamood, ChessDS, versión 0.1.0, noviembre de
2026):

- Reimplementa la arquitectura de Maia-3 (Chessformer) y añade ritmo, sistema de rating, lugar
  (presencial o en línea) e historial.
- Entrenada con partidas de Lichess de 2200 o más y de TWIC, y ajustada con clásicas presenciales.
- Tres tamaños: 23M, 79M y 150M, con o sin historial.
- **Licencia:** código GPL-3.0; pesos CC BY 4.0. Onyx los puede redistribuir citando la autoría.
- **Plataformas:** ejecutables UCI para Windows, Linux y macOS (Apple silicon e Intel).
- **Sin búsqueda:** solo la red, igual de rápida que Maia. Usa las mismas opciones UCI (`Elo`,
  `SelfElo`, `OppoElo`) y el mismo formato de salida que Maia-3, así que entra casi directamente
  donde hoy va Maia.
- **Resultados que publica** (81.939 clásicas presenciales de 2400 o más, apartadas):
  - DSC-150M: 62,7 % en la primera opción y 89,6 % entre las 3 primeras;
  - DSC-23M: 60,6 %;
  - Maia-3 79M: 57,6 %.
- **Límite declarado:** solo se evaluó en clásicas de 2400 o más. Para amateurs en blitz no sirve
  sin medirla, y probablemente sea peor que Maia.
- **Encaje:** base de bots y gemelos de élite (más de 2200–2400), y la opción natural en macOS,
  donde no hay Toby. Se mide con el banco en partidas de élite (el Mundial) junto a Toby y
  classic2.
- **Ideas de ChessDS que vale la pena mirar después:**
  - XPA («puntos de expectativa añadidos»): el rendimiento frente a lo esperado de un jugador
    típico de ese nivel;
  - probabilidades de resultado que tienen en cuenta los ratings;
  - reglas de anotación automáticas.

### I-85. Maia 3 más grande — Propuesta, S

Onyx instala **Maia3-5M**, el modelo más pequeño (el banco midió ese). El entorno ya trae los
lanzadores `maia3-23m` y `maia3-79m`; solo faltan los pesos (descarga de Hugging Face). Toby y DSC
se comparan con Maia-3 79M, así que parte de su ventaja puede deberse al tamaño. Antes de decidir
entre Toby y Maia, conviene medir 23M y 79M con el banco: velocidad en CPU y acierto.

### I-69. Ajuste del gemelo con más rasgos — En duda, M

Hoy el autoajuste prueba 9 × 9 pesos × 5 temperaturas para cada uno de los 5 ratings: unas 2.000
configuraciones. Lo caro es la pasada de Maia por rating; cada configuración cuesta casi nada. El
límite no es el tiempo sino **el ruido**: con pocas partidas de prueba, probar muchas combinaciones
hace que alguna gane por azar. Por eso existe el umbral de 0,002.

La alternativa es usar 10–20 rasgos (pieza que mueve, capturas, avances de peón, cambios de dama,
retiradas…) con una regresión regularizada. Solo se hace si I-67 muestra margen sobre Maia al mejor
rating.

### Plan: bots humanos, versión 2 (I-82 a I-85) — borrador del 2026-11-30

**Qué pesa Maia en Onyx.** La instalación gestionada ocupa ~660 MB:

- el modelo 5M son ~20 MB;
- el resto es Python, PyTorch para CPU y sus dependencias;
- los ~1.500 MB libres solo se piden durante la instalación (descargas y caché temporales, que
  se borran al terminar).

Los pesos de 79M son 316 MB más (23M: 92 MB) y reusan el mismo entorno. Con 79M, Maia ocuparía
~980 MB; añadirla a una instalación existente necesita ~0,5 GB libres.

**Dónde usa Onyx a Maia** (revisado en el código):

- **Jugar:** bots del catálogo, gemelos, ligas y torneos de bots, entrenamiento de finales contra
  el bot.
- **Análisis:** probabilidades humanas y tablas/victoria empíricas (`MaiaWdl`,
  `EmpiricalWdlPanel`).
- **Ficha de jugador:**
  - gemelo (estilo, autoajuste, fidelidad);
  - posiciones clave;
  - práctica;
  - dificultad del repertorio.
- **Generador de repertorios:** respuestas probables del rival, muchas consultas por línea.
- **Táctica:** jugadas candidatas con Maia.
- **Estructuras y panel de aperturas.**

**Efectos de cambiar a 79M:**

- Cada consulta tarda ~2,5–5 veces más (en el banco, ~0,05 → 0,25 s por posición).
- Jugar no se nota: el bot ya simula tiempo de reflexión.
- Se nota en lo que hace muchas consultas seguidas:
  - generador de repertorios;
  - dificultad del repertorio;
  - posiciones clave;
  - autoajuste del gemelo;
  - el análisis que consulta Maia en cada jugada.
- Más RAM por proceso de Maia (estimado: unos cientos de MB más; por medir).
- **La fuerza de los bots del catálogo cambia:** su calibración (`bot_strength.rs`, ratings de
  ligas) se hizo con 5M. Pasar el catálogo a 79M exige recalibrar.

**Propuesta (actualizada el 2026-11-30 con las mediciones de amateurs, rápidas y maestros):**

1. **Un modelo humano por nivel, elegido por Onyx:**

   | Nivel del bot o gemelo (en escala de Maia/Lichess) | Modelo                                   | Por qué                                                                                |
   | -------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------- |
   | Hasta ~2000                                        | **Maia 3 79M** (5M si no está instalada) | Empata con Toby en amateurs, ~0,25 s por posición, todas las plataformas               |
   | Desde ~2200                                        | **DSC-79M**                              | Supera a las dos Maias en todos los maestros, ~0,12 s, macOS incluido, pesos CC BY 4.0 |
   | Desde ~2200, opción «máxima fidelidad»             | **Toby 2** (Windows y Linux)             | El más fiel, sobre todo en clásicas, pero ~1,5 s por posición en CPU y 1 GB            |
   | ~2000–2200                                         | DSC-79M (medido el 2026-12-01)           | DSC gana desde ~1300 de blitz en chess.com                                             |

   **Actualización (2026-12-01):** DSC empató o ganó a Maia 79M en todos los niveles medidos (de
   ~1000 a ~3160), con un barrido corto de su rating. Si eso se confirma, **DSC podría ser el modelo
   único para gemelos y bots**: Maia 79M solo haría falta como respaldo, y Toby como opción de
   máxima fidelidad en clásicas. Antes hay que medir cómo juega DSC como bot (fuerza real por
   rating, ligas de bots), porque predecir bien no garantiza que el bot tenga la fuerza pedida.

   **Fuerza como bot (duelo del 2026-12-01, `src-tauri/src/model_duel.rs`):**
   - DSC-79M contra Maia 3 5M al mismo rating, ambos muestreando como los bots del catálogo
     (temperatura y top-p de `sampling`), sin Stockfish.
   - 40 partidas por rating.
   - Resultados en `G:\Ajedrez ssd2\Onyx\Experimentos\Duelo modelos`.

   | Rating pedido | Puntuación de DSC | Diferencia (IC 95 %) |
   | ------------- | ----------------- | -------------------- |
   | 1200          | 35,0 %            | −108 (−231 a −6)     |
   | 1600          | 55,0 %            | +35 (−66 a +142)     |
   | 2000          | 70,0 %            | +147 (+49 a +276)    |
   | 2400          | 83,8 %            | +285 (+197 a +422)   |
   - **La escala de DSC está «estirada» respecto a la de Maia:** con el mismo rating pedido es más
     débil abajo y bastante más fuerte arriba. Un bot con DSC necesita su propia tabla de
     calibración (rating pedido → fuerza real), como la que ya tiene el filtro de Stockfish (I-48).
     Cuadra con la predicción, donde a los amateurs les convenía pedirle +400.
   - A 2400 parte de la diferencia puede ser el techo de Maia, que deja de mejorar ahí. Por arriba
     de 2400, **DSC podría reemplazar a «Maia 2400 + filtro de Stockfish»** con un bot que es
     fuerte por sí mismo y sigue siendo humano. Hay que compararlo con los bots filtrados actuales.
   - Maia 79M contra Maia 5M (muestras chicas: 20 partidas a 1200 y 10 a 2000): −35 y +70.
     Parece la misma escala que 5M, quizá algo estirada. Hay que confirmarlo antes de cambiar el
     catálogo.

   - El usuario puede forzar un modelo a mano.
   - El gemelo guarda con qué modelo se midió y se ajustó.

2. **Descargas opcionales gestionadas**, como Maia hoy, en el disco de datos de Onyx:
   - Maia 3 79M: +316 MB, reusa el entorno de Python.
   - DSC-79M: ~450 MB, ejecutable propio, sin Python.
   - Toby 2: ~1 GB, solo Windows y Linux.

   Cada una con checksum verificado y su licencia y créditos visibles. La de DSC exige citar a
   Albert W. Hamood / ChessDS; la de Toby exige conservar «Toby © Yosha Iglesias,
   toby.tribychess.org» y no presentar una versión modificada como Toby.

3. **Rating de entrada:**
   - **Maia:** convertir el rating de la plataforma por fuente y ritmo (tabla de ChessGoals). En
     las mediciones, el mejor rating de Maia fue casi el mismo en blitz y en rápidas para cada
     jugador. Después, el autoajuste barre un rango amplio (−200 a +800 en pasos de 100) con 5M,
     que es rápida, y la configuración final se evalúa con el modelo que va a jugar.
   - **DSC:** recibe el rating real con su sistema (`fide`, `lichess` u `other`) y el ritmo.
   - **Toby:** recibe el rating real con su fuente (FIDE, Lichess o chess.com) y el ritmo, y lo
     convierte él mismo.
   - DSC y Toby no necesitaron barrido para ganar; un barrido corto alrededor del rating real
     queda como mejora posible.

4. **Autoajuste más simple:**
   - Sin pesos de estilo por defecto: no aportaron en ningún jugador. «Medir el estilo» queda como
     descripción.
   - Temperatura solo si gana con margen.
   - «Evaluar» muestra la primera opción, las 3 primeras y la tira por jugada.

5. **Qué pasa con cada función:**
   - **Gemelos:** primero, con el modelo por nivel.
   - **Bots del catálogo, ligas y torneos:** después de recalibrar su fuerza, porque la
     calibración actual (`bot_strength.rs`, ratings de ligas) se hizo con Maia 5M. Los bots de más
     de 2200 pasan a DSC o Toby.
   - **Tareas en lote** (generador de repertorios, dificultad, posiciones clave, Táctica, panel
     humano del análisis): siguen con Maia 5M. Solo pasan a 79M si una medición muestra una mejora
     significativa que compense el tiempo.
   - **Juego en tiempo real:** con Toby hay que limitar su tiempo por jugada al reloj simulado del
     bot.

6. **Mediciones pendientes:**
   - **la zona ~1800–2200** (jugadores de club fuertes y candidatos a maestro), para fijar el
     cambio de modelo;
   - **jugadores de 2700 o más** (élite), como planeó el autor;
   - el tiempo y la ganancia del generador de repertorios y de las posiciones clave con 79M;
   - RAM por proceso de cada modelo;
   - classic2 queda descartada por ahora: licencia incierta, y Toby y DSC ya cubren la élite.

## 2. Para evaluar (importantes)

### I-70. Hechos y explicaciones — Propuesta, L

- Base para I-60 e I-24. Referencias:
  - whatsthisposition: sondeos con el motor, «por qué es brillante»;
  - Kibitz de avienu: desequilibrios estáticos en Rust, plantillas como datos.
- Lección de la prueba del autor con Kibitz: **pocos planes y verificados, mejor que muchos**. Si
  no hay certeza, no se dice nada.
- Implementación «reservada»: experimental, oculta o marcada como beta. Se valida con un conjunto
  de posiciones revisadas a mano antes de mostrarla.

### I-71. Búsqueda por patrones con CQLi — Propuesta, M

- CQLi es un ejecutable gratuito con licencia BSD. Lee PGN desde archivo (no desde stdin) y puede
  escribir el resultado a stdout.
- Funcionamiento propuesto:
  - Descarga opcional gestionada, como Maia.
  - Se aplica antes el filtro actual de SQLite.
  - Las partidas se exportan a PGN temporal por bloques, con una etiqueta `[OnyxId]` para volver
    a la partida.
  - Los temporales se borran al terminar.
  - Las consultas de la biblioteca y las generadas por una IA se ejecutan con `--secure`.
- **Velocidad real (dato de un usuario de CQLi, 2026-11-29):** 10,5 M de partidas y 829 M de
  posiciones en 89 s con 24 hilos (118.000 partidas por segundo), con una consulta de finales de
  alfiles del mismo color.
  - Los ~9 min de ChessBase son de su implementación, no de CQL.
  - En un equipo de 8 hilos, como el del autor, serían unos 4–5 min para la base completa
    (inferido).
  - En Onyx, lo que hay que medir es el costo de exportar a PGN.
- Uso real de ese usuario:
  - finales concretos para estudiar, con `--matchcount` para exigir un mínimo de posiciones y
    quedarse solo con finales que se jugaron de verdad;
  - las consultas las escribe ChatGPT a partir de lenguaje natural, sin entender CQL a fondo.
- Formas de acelerarlo:
  - filtrar antes;
  - para patrones del final de la partida (mates), exportar solo las últimas jugadas con un FEN de
    inicio;
  - guardar los resultados de la biblioteca por base, para que la segunda vez sea instantánea.
- Para que se use:
  - biblioteca de consultas en español, con parámetros (por ejemplo, el capítulo de patrones de
    mate del manual);
  - resultados con acciones: crear set táctico, crear estudio, abrir en Partidas;
  - editor de CQL solo en una pestaña «Avanzado».
- Más adelante, el coach traduce lenguaje natural a CQL con `llms-full.txt`.

## 3. Pequeñas y validadas

### I-72. Puzzle desde el lado del rival en Mis errores — Aceptada, S

El error del usuario se convierte en un ejercicio desde el lado contrario: encontrar cómo se
castiga.

### I-73. Web: demostración interactiva, vídeos y FAQ — Aceptada, S–M

En el sitio: una demostración interactiva con datos de ejemplo en lugar de capturas (como el
informe de muestra de Out of Book), vídeos cortos de cada función (como ChessRocket) y preguntas
frecuentes. El autor le dará más cuidado cuando llegue su turno.

### I-81. Guías dentro de Onyx — Aceptada, M

Inspirada en el recorrido de primer uso de Kibitz (avienu), que señala cada parte de la interfaz con
ventanas emergentes:

- **Ayuda por subpágina:** el botón de ayuda cambia según la pantalla. Por ejemplo, uno para
  Repertorios y otro distinto dentro de «Gestionar repertorios». Puede llevar imágenes.
- **Recorridos guiados opcionales:** ventanas que señalan botones y explican qué se puede hacer,
  solo en las pantallas más confusas.
- **Prioridad:** la deciden al menos 3 usuarios habituales, a los que el autor preguntará qué les
  confundió al empezar. Se suman las dudas ya anotadas (por ejemplo, el número del botón
  «Aprender»).

## 4. Anotadas, sin validar

| ID   | Idea                                                                                                                                                                                                                     | Origen                                               | Esfuerzo |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- | -------- |
| I-74 | Adivina la jugada en el medio juego: en estudios o partidas analizadas, sin notación, se para solo en jugadas únicas o momentos clave. Variante «contra la IA»: Maia o el gemelo dejan fijada su predicción antes que tú | ChessRocket, Kibitz de Vidit                         | M        |
| I-75 | Panel «Hoy»: sesión diaria corta con datos reales; sin datos no hay panel                                                                                                                                                | ChessRocket, Kibitz de avienu                        | M        |
| I-76 | Olvidar una jugada del repertorio en una partida real cuenta como fallo («Again») en FSRS                                                                                                                                | Out of Book                                          | S        |
| I-77 | Pistas CCT en táctica: jaques, capturas, amenazas                                                                                                                                                                        | ChessRocket                                          | S        |
| I-78 | Radar de seguridad, solo si se enlaza con la fuga «Pieza colgada»                                                                                                                                                        | ChessRocket                                          | S        |
| I-79 | Puzzles de tu repertorio (requiere añadir las etiquetas de apertura a la tabla de puzzles)                                                                                                                               | ChessRocket                                          | M        |
| I-80 | Táctica a ciegas «visible pero congelada» y plantilla de mates escalonados                                                                                                                                               | ChessRocket                                          | S        |
| I-86 | Nivel de juego estimado a partir de las jugadas con DSC (ficha de jugador, rendimiento por partida, rating del gemelo); amplía I-16. Resumen para retomarla: `docs/rating-from-moves-idea.es.md`                         | Publicaciones de DSC y Toby (XPAR, nivel por torneo) | M        |

**Descartadas:**

- niveles o progresión lineal;
- Tempo, porque contamina el Elo de táctica;
- modos que ya existen (Rocket, Survival, Ascent);
- puzzles de estrategia, comunidad, premios y radio;
- bots que conversan;
- un modelo propio entrenado desde cero para predecir a GMs: el propio Vidit lo descartó por
  rendir menos que Leela.
