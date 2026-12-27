# Onyx Chess Lab 0.32.3

Construir repertorios a mano es mucho más rápido y cómodo, y se corrigen fallos reportados por usuarios en el AppImage de Linux, al preparar partidas y en la ventana.

## Construir repertorios

- La cobertura se calcula leyendo la base una sola vez, en lugar de una vez por cada posición. En una base de 13 millones de partidas, un repertorio de 53 posiciones pasa de casi dos minutos a unos 9 segundos, y cada jugada nueva tarda unos 2 segundos o nada, porque Onyx adelanta las respuestas más jugadas.
- El panel de «Construir» aprovecha mejor el espacio: las jugadas del rival van en una línea cada una, y la siguiente laguna, la mayor laguna y la cobertura quedan siempre a la vista.
- Después de elegir tu respuesta, las demás jugadas de la base siguen en «Otras opciones».
- Hay 20 inicios rápidos: 8 con blancas, 6 contra 1.e4 y 6 contra 1.d4.
- Hay un solo aviso para guardar los cambios, en lugar de dos.
- Construir un repertorio con jugadas hechas a mano ya no puede terminar en una pantalla de error.
- Un repertorio que empieza con un inicio rápido ya no aparece como completo sin tener ninguna respuesta preparada.

## Linux (AppImage)

- Onyx vuelve a abrir en distribuciones con controladores gráficos recientes, como Manjaro y Arch. Antes se cerraba con el error EGL_BAD_PARAMETER.
- Instalar Maia 3 desde el AppImage ya no falla: Onyx le pasaba variables del propio AppImage que impedían arrancar su Python.
- La ventana ya no se cierra al mostrar un emoji en sistemas con fuentes de color COLRv1. Si es la única fuente de emojis del sistema, se ven como cuadros.

## Partidas y ventana

- Al preparar una partida contra un motor, abrir una lista ya no mueve ni encoge los paneles, y los formularios de blancas y negras caben uno al lado del otro en menos espacio.
- Los botones de minimizar y maximizar cambian de color al pasar el ratón, igual que las filas de Jugadores, Torneos y el generador de repertorios.
- La pantalla de error solo enlaza al GitHub de Onyx. El servidor de Discord que aparecía no era de este proyecto.

Tus repertorios, estudios, libros, progreso de entrenamiento, bases, análisis, gemelos y ajustes se conservan.
