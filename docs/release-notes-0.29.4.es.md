# Onyx Chess Lab 0.29.4

El botón Reparar de Maia 3 vuelve a funcionar cuando una instalación anterior se detuvo antes de descargar el modelo, y Ver la solución en Táctica ahora reproduce la línea en el tablero principal.

## Maia 3

- Si una instalación anterior de Maia 3 se detuvo antes de terminar de descargar el modelo (se cerró la app, se canceló la descarga o se cortó la conexión), Reparar fallaba al instante con "El sistema no puede encontrar la ruta especificada" y seguía fallando. Ahora vuelve a instalar Maia 3 desde cero.
- El aviso de reparación ahora dice cuándo una instalación anterior no terminó, en vez de culpar siempre al cambio de carpeta de datos.

## Táctica

- Ver la solución mostraba un tablero sin tamaño: se oían las jugadas pero no se veía nada. Ahora el diálogo solo pide confirmar, y la línea se reproduce en el tablero de la sesión, jugada a jugada y con sonido.
- El panel lateral muestra la línea con la jugada actual (puedes saltar a cualquiera), botones para volver al inicio, jugada anterior, reproducir o pausar y jugada siguiente, y Practicar la solución, que vuelve a la posición del ejercicio.
- Mientras se ve la solución, Pista y Ver la solución quedan desactivados. Los comentarios del PGN de la solución aparecen al confirmar, no con solo abrir el diálogo.

Tus repertorios, estudios, libros, progreso de entrenamiento, bases, análisis y ajustes se conservan.
