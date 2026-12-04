# Idea: nivel de juego estimado a partir de las jugadas (I-86)

Anotada el 2026-12-04 para retomarla en otra sesión. No hay nada implementado. Amplía **I-16
«Rendimiento estimado calibrado»** (`docs/market-study.es.md`), aplazada hasta ahora porque solo
existían fórmulas heurísticas sobre el ACPL.

## Qué la motiva

Los autores de DSC (ChessDS) y de Toby publican en sus cuentas de X/Twitter cosas como:

- tablas del nivel al que jugó cada jugador el último año;
- un indicador llamado «XPAR» por jugador;
- el nivel al que están jugando los participantes de un torneo en curso (la Copa del Mundo).

Parece que mejoran el método con el tiempo. La pregunta es si Onyx podría hacer lo mismo con DSC,
que ya está integrada (instalación Completa).

## Para qué serviría en Onyx

1. **Ficha de jugador:** «nivel de juego estimado» por ritmo, con intervalo y tendencia (por
   ejemplo, los últimos 12 meses o un torneo concreto).
2. **Análisis de una partida:** un «rendimiento estimado» como el del Game Review de Chess.com, con
   un intervalo mucho más ancho. Con una sola partida puede ser tan impreciso que no merezca
   mostrarse; hay que medirlo antes de decidir.
3. **Gemelos:** elegir automáticamente el rating al que DSC imita mejor a la persona, en vez de la
   tabla de conversión desde el rating de la plataforma (paso 4 del plan de modelos humanos).
4. **Bots:** comparar el nivel de los bots con el de personas reales en la misma escala.

## Lo que ya tenemos y sirve

- **DSC en la app**, con las opciones `Elo`/`SelfElo`/`OppoElo`, `RatingSystem`
  (fide/lichess/other), `TimeControl` y la salida de probabilidades (`OutputMode likelihood`).
- **El banco del gemelo** (`G:\Ajedrez ssd2\Onyx\Experimentos\Banco gemelo`, `bench.rs`) ya hace
  una versión de esto: busca el desplazamiento de rating con el que DSC predice mejor las jugadas
  de una persona (máxima verosimilitud). Resultados útiles como punto de partida:
  - maestros en partidas presenciales: con su FIDE real, en modo fide/clásica, DSC acierta la
    primera opción el 59–63 % de las veces, sin ajustes;
  - jugadores de blitz en chess.com: el mejor rating no era el suyo (+400 hacia ~1000–1300, ±0
    hacia ~2000, −300 hacia 2300). La escala de cada plataforma pide calibración propia.
- **El arnés de duelos** (`model_duel.rs`) mide la fuerza de un modelo a un rating dado, que sirve
  para validar la escala.

## Método probable (hipótesis, por confirmar)

1. Para cada jugada del jugador, sin contar las del libro de aperturas ni las forzadas, pedir a DSC
   la probabilidad de la jugada que hizo, para una rejilla de ratings (por ejemplo, de 600 a 3200 de
   100 en 100), con el rating del rival, el sistema de rating y el ritmo de la partida.
2. Sumar los logaritmos: la curva L(R). Su máximo es el rating estimado; la curvatura da el
   intervalo. Con una distribución previa (la población, o el rating conocido del jugador) se obtiene
   una estimación bayesiana. Con una sola partida, esa distribución previa es imprescindible.
3. Agregar por periodo, por torneo o por ritmo, sumando las curvas de varias partidas.

Hay que separar dos cosas que se confunden fácilmente:

- **Parecido:** a qué nivel se parecen tus jugadas. Es lo que da la verosimilitud.
- **Fuerza:** cuánto valían tus jugadas, medido con Stockfish (pérdida de probabilidad de ganar).

Una partida tranquila con muchas jugadas obvias da poca información de las dos. Ken Regan ya
publicó un enfoque clásico de este tipo, el IPR («Intrinsic Performance Rating»), que conviene
comparar.

## Qué investigar al retomarla

- Qué es exactamente el **XPAR** y cómo calculan DSC y Toby el nivel de un jugador: publicaciones
  en X/Twitter, artículos o repositorios de ChessDS y de Toby. Ver si DSC tiene una salida que
  estime el rating directamente, en vez de recorrer una rejilla.
- **Coste:** una consulta a DSC por jugada y por rating de la rejilla. ¿Cuánto tarda una partida y un
  año de partidas? ¿Se puede hacer por lotes?
- **Precisión**, medida con partidas de Lichess de rating conocido, antes de mostrar nada:
  - error por partida, por 10 y por 50 partidas;
  - por ritmo y por nivel;
  - en presenciales FIDE, con las partidas de los maestros del banco.

  Principio de I-16: si no supera un umbral útil, no se muestra.

- **Escalas:** cómo pasar el resultado a FIDE, Lichess o chess.com. Se enlaza con la medición
  pendiente de la fórmula de rápida y clásica: DSC en modo FIDE clásica contra los bots.
- **Licencia y atribución** de DSC para mostrar un rating derivado de ella.
- **Presentación:** siempre con intervalo y número de partidas; nada de cifras exactas sin
  respaldo.

## Siguiente paso sugerido

Un experimento en Rust, como los anteriores (un test ignorado o un banco): la curva L(R) con DSC
para las partidas del banco del gemelo y un lote de Lichess. Medir el error por número de partidas.
Solo si el resultado es útil, diseñar la interfaz de la ficha y del análisis.
