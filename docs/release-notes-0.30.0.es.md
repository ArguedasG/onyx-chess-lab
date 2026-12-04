# Onyx Chess Lab 0.30.0

Bots y gemelos que juegan más como personas con la nueva instalación Completa (DSC-79M y Maia 3 79M), bots hasta 3000, tus propias fortalezas y debilidades en Preparación, y varias correcciones en Táctica, Finales y partidas contra bots.

## Instalación Completa

- Motores recomendados ofrece ahora dos opciones: Básica (unos 700 MB, Maia 3) y Completa (unos 1,3 GB, añade Maia 3 79M y DSC-79M, modelos humanos más realistas sobre todo desde nivel de club). Se recomienda la Completa si tienes al menos 5 GB libres; «Detalles» muestra los modelos y sus licencias.
- Si ya tienes Maia 3, una línea discreta ofrece «Pasar a la Completa (unos 600 MB)». Si la Completa falla o la cancelas, la Básica sigue funcionando y el botón pasa a «Terminar la instalación Completa».
- En Motores, la tarjeta de Maia tiene una sección «Mejoras opcionales» para instalar o quitar cada modelo por separado. Reinstalar Maia no los borra.
- El generador de repertorios, las posiciones clave, la dificultad del repertorio y las candidatas de Táctica leen directamente las probabilidades de Maia: unas 11 veces más rápido y con probabilidades exactas en lugar de 16 muestras. La dificultad indica «probabilidades de Maia».

## Bots

- Con la instalación Completa, los bots del catálogo juegan con DSC-79M, calibrada para cada nivel; por encima de 2400 DSC sustituye al filtro de Stockfish. Sin ella siguen jugando con Maia 3.
- Nueva sección en Motores, «Motor humano de los bots»: Automático (recomendado), Maia 3 o DSC. El formulario del bot muestra con qué motor juega y, si la Completa lo haría más realista, un aviso que puedes descartar.
- Cuatro bots nuevos: Alonso (2850), Bianca (2900), Cristóbal (2950) y Dalia (3000). El catálogo, el explorador, los jugadores generados y los torneos llegan ahora hasta 3000.
- Al pedir la revancha, la notación de la partida nueva mostraba el resultado de la anterior (por ejemplo «Ganan las negras 0-1») desde la primera jugada. Ahora cada partida empieza sin resultado. En una revancha con colores cambiados contra un gemelo, la partida ya no conserva los datos del gemelo del color anterior.

## Gemelos

- Un perfil en «Automático» juega con el modelo instalado más fiel para el nivel del jugador: DSC desde nivel de club (unos 1300 de chess.com), Maia 3 79M por debajo, y Maia 3 5M sin la instalación Completa.
- El editor tiene un selector «Motor humano» y muestra el rating en la escala del modelo, con el de la plataforma como referencia. El autoajuste busca el rating del modelo alrededor del rating convertido del jugador.
- «Evaluar estos ajustes» muestra la primera opción, las 3 primeras y una tira partida por partida con el lugar que ocupó la jugada real. Si un perfil se ajustó con otro modelo, un aviso ofrece «Reajustar con DSC-79M».
- Si el modelo de un perfil ya no está instalado, el gemelo juega con Maia 3 5M al nivel del jugador y el editor lo avisa. Los gemelos guardados siguen abriéndose en versiones anteriores.

## Jugadores

- Tus propias cuentas tienen ahora «Fortalezas y debilidades» en Preparación: las aperturas por encima y por debajo de lo que predicen los ratings con cada color, estructuras, tipos de partida y fases. Antes solo aparecía para los rivales.
- Entrenamiento → Prioridades enlaza a esa sección con «Todas las fortalezas y debilidades».

## Táctica

- En los sets Woodpecker, al terminar un ciclo la tarjeta se quedaba en «Siguiente: 1» y «Continuar en el problema 1» en vez de ofrecer el ciclo siguiente, y cada visita al set volvía a registrar el mismo ciclo. Ahora el ciclo terminado queda cerrado, y los ciclos repetidos que ya se guardaron se corrigen al abrir la app.
- El botón «Configurar» de las tarjetas ya no se corta: Revisar y Configurar se reparten el ancho y el botón de borrar solo ocupa su espacio.

## Finales

- El rival práctico decía «Maia no instalado» aunque estuviera instalada, si la habías desactivado en el panel de análisis. Ahora ese interruptor solo afecta al análisis, y lo mismo vale para Stockfish en la mejor defensa, la verificación de objetivos, los torneos y las candidatas de Táctica.
- El rival práctico usa siempre Maia 3 y nunca DSC, que tiene otra escala de rating y necesita el historial de la partida.

Tus repertorios, estudios, libros, progreso de entrenamiento, bases, análisis, gemelos y ajustes se conservan.
