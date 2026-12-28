# Changelog

## Sin publicar

- **Script de despliegue en Docker Desktop** (`scripts/desplegar.ps1` en PowerShell, o doble clic en `desplegar.cmd`): copia la base de datos, construye la imagen, arranca, comprueba salud y número de rutas, y vuelve sola a la versión anterior si algo falla

---

## v2.24.2 — 2026-11-17

- **Gráficas del tiempo con margen**: muestran desde 2 h antes de la salida (tiempo en el punto de inicio) hasta 4 h después de la llegada (en el punto final), con esas zonas sombreadas y la salida y la llegada marcadas con una línea; al pasar el ratón se indica «antes de salir» o «tras llegar». Más separación entre las partes de la pestaña Tiempo
- **Flechas del mapa más fáciles de distinguir**: las de sentido de la ruta son pequeñas cápsulas blancas con una flecha, encajadas en el track; las del viento son flechas curvas azul oscuro con la cola difuminada y un halo blanco, a unos 34 px a un lado y otro del track, más largas cuanto más viento

---

## v2.24.1 — 2026-11-17

- **Sentido de la ruta** en el mapa de la ficha: flechas sobre el track cada ~100 px en pantalla (se recalculan al hacer zoom) que indican el sentido de la marcha; se pueden ocultar en el selector de capas («Sentido de la ruta») y el navegador lo recuerda
- La pestaña «Subidas» ya no lleva el número de subidas en el título
- La previsión de la salida se limita a los próximos 7 días

---

## v2.24.0 — 2026-11-16

- **Ficha de ruta: previsión de la salida**. La pestaña Tiempo deja de ser el tiempo de hoy en el punto de salida y pasa a ser la previsión de una salida por la ruta:
  - Se elige el **día** (tira con los próximos 16 días, con icono, máxima/mínima y probabilidad de lluvia) y la **hora de salida**; la **llegada** sale de la duración del track (el tiempo registrado o, si no hay, una estimación por distancia y desnivel según la actividad), que se puede cambiar a mano
  - Se pide a Open-Meteo la previsión horaria en 6–20 puntos repartidos por la ruta (una sola petición) y cada uno se lee a la hora en que se pasaría por él, a ritmo constante
  - **Avisos** (lluvia probable desde una hora, rachas fuertes, sensación térmica bajo cero, calor) o «Condiciones estables durante toda la salida»; **indicadores** de temperatura y sensación, precipitación (probabilidad e intensidad) y viento (medio y rachas); **hora a hora** con cielo, temperatura y viento; **viento respecto a la marcha** (a favor, lateral, en contra)
  - **Gráficas** de temperatura y sensación térmica, precipitación y nubosidad, viento y rachas (con flechas de dirección) y humedad y punto de rocío; al pasar el ratón o el dedo se ven los valores y el punto de la ruta en el mapa
  - **Calidad del aire** (API de calidad del aire de Open-Meteo, índice europeo con las categorías del ICA): valor máximo con su hora y categoría, contaminante principal y gráfica por ICA general, PM2.5, PM10, ozono y NO₂ con las franjas de color; cubre los próximos 5 días
  - Unidades métricas; funciona también en las páginas públicas sin sesión. `track-weather.js`
- **Capa «Viento en la ruta»** en el mapa de la ficha: botón «Ver viento en el mapa» en la pestaña Tiempo, y también en el selector de capas. Colorea la ruta según el viento respecto a la marcha (verde a favor, naranja lateral, rojo en contra, gris en calma), pone flechas de dirección con tamaño según la velocidad (más o menos según el zoom; al pasar el ratón: hora, velocidad, rachas y de dónde viene) y una leyenda con el día y el horario; se actualiza al cambiar el día o la hora
- **Navegación en el móvil**: por debajo de 720 px los enlaces del menú y el cambio de tema pasan a un desplegable; ya no hay scroll horizontal a 320 px
- **Docker**: la comprobación de salud usa el nuevo `GET /api/health` (sin sesión; comprueba la base de datos), porque `/api/admin/version` pide sesión y el contenedor salía siempre «unhealthy»

## v2.23.0 — 2026-11-10

- **Visor: filtros nuevos y mejorados**
  - **Duración** (tiempo en marcha: menos de 2 h, 2–4 h, 4–6 h, más de 6 h)
  - **Atajos** en Distancia y Desnivel («10–20 km», «Más de 1500 m»…) además de los deslizadores
  - En «Más filtros»: rutas **con fotos**, de **varios días** (la misma regla que Admin → Varios días), **valoración** (★ 4 o más, ★ 3 o más) y, con sesión, **mis rutas guardadas** (en mis listas, la he hecho, pendientes de hacer)
  - **Dificultad de las ferratas**: si la actividad elegida es Ferratas, el filtro pasa a la escala F–ED (el grado indicado por el autor) en lugar del IBP
  - **Zonas y usuarios** sin desbordarse: primero las más usadas (como mucho 16) y un buscador cuando hay más
  - **Orden**: por defecto «Más recientes» (antes «Nombre A–Z»); nuevos «Mejor valoradas», «Desnivel ↑», «Duración ↑» y «Más cerca», que se elige solo al buscar un lugar y se quita al quitarlo
  - **Los filtros quedan en la dirección** (`/?act=MTB&tmin=120&tmax=240…`): se puede compartir una búsqueda o volver a ella
  - **Móvil**: un botón «Filtros · N» que despliega todos los filtros en un panel, en lugar de una fila que se salía de la pantalla
  - El filtro de año ya no muestra años imposibles; la ruta con fecha «1899» (fecha cero de Excel) queda sin fecha
  - Servidor: `/api/search` acepta `tmin`/`tmax` (minutos), `fgmin`/`fgmax`, `photos=1`, `multi=1`, `rmin`, `my=saved|done|todo` y los órdenes `near`, `rating`, `ele-asc`, `time-asc`; migración `029` (duración y dificultad en `track_search`)
- **Filtros del catálogo renovados**: «Ubicación» en dos pasos, comunidad autónoma y luego sierra o zona (solo las de esa comunidad); las zonas salen ordenadas por número de rutas, como mucho 16, con un buscador cuando hay más (pensado para cientos de zonas). Se quita el filtro de provincia; nuevos **Visibilidad** (públicas, privadas, planeadas), **Revisar** (rutas sin actividad o zona, con la etiqueta «revisar», sin descripción, sin portada o con enlace a otra web sin confirmar; se pueden marcar varios) y **Anomalías** (pendientes, quitadas, ignoradas, sin anomalías); Dificultad y Recorrido pasan a «Más filtros». Cada opción muestra cuántas rutas saldrían
- **Catálogo → Editar** abre el mismo formulario de edición que la ficha de la ruta (`/subir?edit=ID`) en lugar de la fila de edición en línea
- **Vías ferratas: grado de dificultad en vez de IBP**. Al subir o editar una ruta de actividad «Ferratas», el selector de dificultad pasa a ser el grado de ferrata (F, PD, AD, D, TD, ED, o «Sin indicar») y no se muestra el IBP; en la ficha aparece «Grado de la ferrata» con su descripción y escala, y en las tarjetas del visor, la ventana del mapa y los perfiles públicos sale el grado elegido (sin grado, sin etiqueta). Se guarda en `tracks.difficulty` (0–5), sin migración. `grades.js`
- **Mapas**: se quitan las capas de Google (sus condiciones no permiten usarlas así) y se añade el satélite del IGN (PNOA, solo España); las capas están ahora en un único fichero (`map-layers.js`) que usan todas las páginas. Nota: las capas de CARTO ya piden clave, por lo que no se ofrecen; el mapa por defecto sigue siendo OpenStreetMap (para mucho tráfico habría que usar un proveedor con clave)
- **Móvil**: el aviso de novedades ocupa dos líneas, se quitan los botones de zoom (se pellizca) y «Crear ruta» es más pequeño, y las tarjetas de ruta son compactas (caben dos o tres en lugar de una)
- **Rendimiento**: imágenes de actividad reducidas de 1020 KB a unos 350 KB; los ficheros de `assets/` se guardan en caché una semana y los scripts y estilos un minuto; fuente Inter con preconexión; ficha de ruta sin la hoja de estilos del editor de texto (no se usaba)
- Ficha de ruta: al terminar de dibujar el perfil de elevación se vuelve a encuadrar el recorrido para que no quede debajo del perfil
- **Arrastrar un GPX al visor abre Upload Trail**: al arrastrar un archivo sobre la página aparece «Suelta el GPX para subirlo» y, al soltarlo, se abre el asistente de subida ya con ese archivo en la vista previa. Si sueltas varios se usa el primero (se avisa); si no es un .gpx, se avisa. `gpx-drop.js` guarda el archivo un momento en IndexedDB (aguanta ficheros grandes) para pasarlo de una página a otra
- **Fotos HEIC/HEIF (iPhone)** al subir o editar una ruta: se aceptan y se convierten a JPEG en el navegador antes de enviarlas (conversor heic2any, que solo se descarga cuando eliges una foto HEIC); en el servidor siempre queda un JPEG (≤1600 px más miniatura). Funciona en Chrome y Firefox, que no abren HEIC
- **Etiquetas al subir y al editar ruta**: el campo de etiquetas se ve también al subir una ruta nueva (antes solo al editar) y, bajo el campo, se muestran las 5 etiquetas que más usas en tus rutas (con cuántas rutas las llevan); un clic la añade, y desaparecen de la lista las que la ruta ya tiene. `GET /api/profile/top-tags?limit=5` (la etiqueta interna «revisar» no cuenta)
- **Subir / editar ruta**: la actividad y la comunidad autónoma se eligen con listas desplegables (en vez de cajas de texto con sugerencias) (comunidades españolas más las ya presentes en la biblioteca, o «Sin asignar»); ambas se ven también al subir una ruta nueva. Se quita el campo «Provincia» del formulario
- **Admin → Limpiar tracks**: nuevo botón **Simular** (muestra qué pasaría con cada ruta sin cambiar nada) y **Limpiar** ahora simula primero, enseña el resumen (rutas y puntos antes → después) y pide confirmación antes de aplicar. Una simulación ya no lanza el recálculo de geometrías
- «Limpiar tracks» respeta las rutas a las que ya se quitaron los puntos anómalos: parte de los puntos sin anomalías, así que las estrellas no vuelven

---

## v2.22.1 — 2026-11-04

- **Excursiones fantasma** (detector de anomalías): tramos rectos de pasos iguales y mismo rumbo que van y vuelven (el dispositivo perdió la señal y rellenó con puntos interpolados). Se avisan y se quitan como las paradas con ruido. En la ruta 1002 son 5 (los saltos de 600 m en zigzag); en las otras 447 rutas no hay ninguna. «Ignorar» solo vale para lo que había al ignorar: si un nuevo análisis encuentra más, vuelve a avisar
- **Subir ruta**: botones **Atrás** y **Cancelar** en las tres fases. Cancelar, o elegir otro archivo después de importar, elimina la ruta importada a medias (con su confirmación); una ruta que ya existía no se borra nunca

---

## v2.22.0 — 2026-11-04

- **Detección de puntos GPS anómalos** (`domain/anomalies.js`): al importar avisa de las paradas en las que el GPS dibuja una estrella o un ovillo (cientos de puntos que se mueven en un círculo pequeño y suman kilómetros falsos) y de los saltos aislados fuera de la línea. **Solo avisa**: no quita nada solo. El aviso queda en el log de la importación (y como insignia en Admin → Trabajos) y en la ficha de la ruta, visible solo para el dueño y los administradores, con «Ver en el mapa», «Quitar puntos anómalos» (confirma antes; conserva el primer y último punto de cada parada, recalcula distancia y desnivel), «Ignorar» y «Restaurar el original». El GPX original nunca se toca. `POST /api/tracks/:id/anomalies {action: clean|restore|dismiss}`; migración `028` (`tracks.anomalies`)
- `scripts/scan-anomalies.js [--missing|--all|--ids|--owner|--dry-run]` analiza las rutas ya existentes (en la biblioteca actual: 101 de 428 con anomalías, unos 25 km inflados)
- **Admin → Gestión de Tracks → Puntos GPS anómalos**: elige un usuario o todos y pulsa **Analizar** (solo avisa), **Simular** (qué se limpiaría) o **Quitar anomalías** (trabajo `clean-anomalies`, con confirmación y resumen: rutas limpiadas, puntos quitados, km corregidos). Se saltan las que su dueño ignoró y las ya limpiadas; `GET /api/admin/anomaly-stats` da las pendientes por usuario
- **Subir ruta**: tras importar, el paso de detalles avisa de los puntos anómalos y pregunta si quitarlos ahora («Quitar puntos anómalos» / «Dejarla como está»)
- Quitar anomalías funciona también en rutas ya simplificadas con «Limpiar tracks»: la distancia se recalcula sin las estrellas, se conserva la simplificación y se guarda la geometría anterior para restaurarla
- **Admin → Estadísticas** (nueva): cifras de toda la biblioteca (rutas públicas/privadas, km, desnivel, usuarios, fotos, listas, comentarios, valoraciones, seguimientos), tabla de usuarios ordenable (rutas, km, fotos, listas, seguidores, actividad social, puntos de autor, última ruta, alta), rutas por actividad, por origen (Wikiloc, Garmin, otra web, sin enlace) y por año, y rutas subidas y altas de los últimos 12 meses; `GET /api/admin/insights`
- **Admin → Varios días** reorganizada: explicación arriba y cifras por motivo que filtran; lista con una sola columna de tiempo que dice de dónde sale, el motivo explicado y los días editables por ruta («1 día» la saca de la lista); buscador «¿Falta alguna?» para declarar una ruta no detectada; ajustes de detección plegados abajo con «Probar sin guardar»
- Corregido: «h total» absurda (p. ej. 195 989 h) cuando las horas del GPX no son fiables; ahora solo se muestra si lo son. Números con formato uniforme
- `/multidia` redirige a Admin → Varios días (la página duplicada se elimina)
- Admin → Logs registra los cambios de datos personales (qué cambia, sin el texto de la bio), los cambios de contraseña y los intentos con contraseña incorrecta, y los cambios de foto de perfil

---

## v2.21.0 — 2026-11-04

- **Admin ve todas las rutas en el visor**: también las privadas de cualquier usuario (antes solo las públicas y las propias). Un usuario normal sigue viendo solo las públicas y las suyas
- **Catálogo → Cambiar dueño** vuelve a funcionar: el modal no se abría porque se mostraba con el atributo `hidden` en lugar de la clase `open`

---

## v2.20.0 — 2026-11-04

### Navegación en móvil
- Por debajo de 720 px los enlaces de texto (Visor, Catálogo, Comparar, Admin, Actividad) y el cambio de tema pasan a un menú desplegable; quedan visibles logo, Upload Trail, campana y avatar. Sin scroll horizontal a 320 px (también en la cabecera de la ruta y la búsqueda del catálogo)

### Perfil reorganizado
- Cabecera: rutas, seguidores, seguidos, bloqueados y puntos de autor (sin km ni desnivel); cada cifra lleva a su lista
- Comunidad: seguidores, seguidos y bloqueados en la misma pestaña (desaparece la pestaña Bloqueados)
- Estadísticas: filtro por año arriba («Rutas en el año XXXX»; también pulsando una barra de «Por año») y tabla por actividad (rutas, km, desnivel, tiempo en movimiento) con su fila de total; `GET /api/profile/stats?year=YYYY`
- «Logros y puntos» en una sola pestaña; los enlaces antiguos `/perfil#puntos` y `#bloqueados` siguen funcionando

### Copias de seguridad
- Corregido: el backup fallaba («Provided value cannot be bound to SQLite parameter 57») porque fechas y booleanos de las rutas no se convertían para SQLite
- Corregido: las copias no se podían restaurar (los enteros se guardaban como «1238.0»); ahora se guardan como enteros y al restaurar cada valor se convierte al tipo de su columna en Postgres, así que también se restauran las copias antiguas. Probado ida y vuelta: 400 rutas, km y 1.190.720 puntos idénticos
- El backup automático diario también queda en Admin → Logs (antes solo en la consola)

### Más detalle en los logs
- Admin → Logs: «Ver detalle» en cada entrada con datos extra (error, código, detalle de Postgres, traza, salida del proceso, últimas líneas, usuario…); el buscador busca también dentro
- Un error no capturado en cualquier petición se registra con método, ruta, usuario y traza y responde 500, en vez de tumbar el servidor; también las promesas rechazadas sin capturar del servidor y del worker
- Los trabajos fallidos guardan sus últimas 15 líneas; el backup fallido, la salida del volcado
- `db-copy.js` dice tabla, fila y columna cuando una fila no se puede copiar
- `appendLog(…, { error: e })` guarda mensaje, código y traza (`errorInfo()` en `scripts/applog.js`)

---

## v2.19.0 — 2026-11-04

- **Avatar del dueño** en las fichas del visor, el catálogo y el detalle de ruta (la inicial si no tiene foto)
- **Detalle de ruta**: la descripción ya no se edita desde la ficha (solo desde «Editar ruta»); nueva sección «Puntos de autor» con los puntos que da la ruta y de dónde salen
- **Guardar en lista**: modal centrado y más grande, común al visor y a la ficha (`lists-picker.js`): icono de cada lista, estado añadida/quitar, crear lista con icono; la ficha usa el mismo marcador que el visor (relleno si la ruta ya está en alguna lista)
- **Iconos de listas** configurables por el dueño (migración `027`, `user_lists.icon`): en Perfil → Mis listas, al crear una lista y en el modal; se ven en `/lista?id=` y en el perfil público
- `GET /api/lists?track=N` dice qué listas contienen ya la ruta (antes una petición por lista)
- Corregido: «Denunciar» en la ficha de ruta no abría el diálogo y, tras enviar, fallaba por un aviso inexistente

---

## v2.18.0 — 2026-11-03

### Puntos de autor
- Los dueños ganan puntos por cada ruta pública (no planeada): por publicarla (+3), descripción de 80+ caracteres (+5), puntos de paso (+1, máx. 10), fotos (+3, máx. 5), portada (+2) y etiquetas (+2)
- Y por lo que hacen otros usuarios: cada estrella de una valoración (+2), cada «la he hecho» (+5), cada persona que comenta (+2, comentarios visibles) y cada seguidor (+5)
- Perfil → Puntos: total, desglose por concepto (contenido y comunidad), puntos por ruta y cómo se ganan; cifra en la cabecera del perfil
- Perfil público `/u/`: solo el total
- Pesos y topes editables en Admin → Gamificación → Puntos de autor; `GET /api/profile/points`

---

## v2.17.0 — 2026-11-03

Fase 4 bloque F (notificaciones), con lo que la fase 4 queda cerrada, y nuevo diseño en todas las páginas de contenido.

### Fase 4 · bloque F: notificaciones
- Campana en la barra (`theme.js`) con contador de no leídas y panel desplegable: comentarios, valoraciones, «la he hecho» y nuevos seguidores, con tiempo relativo
- `GET /api/notifications` (40 más recientes) y `POST /api/notifications/read`; se actualiza cada 60 s y se marcan como leídas al abrir el panel
- Se genera una notificación al comentar, valorar por primera vez, marcar como hecha por primera vez o empezar a seguir

### Nuevo diseño
- Componentes compartidos en `shared.css`: `.hero` (portada, avatar y cifras), `.pill-tabs`, `.page-hero`, `.ico-head`, `input.switch`, `.empty-state`, `.bar-chart`, `body.auth`; token `--cover` para las portadas (más oscuro en modo oscuro)
- `/perfil`: portada, cifras (rutas, km, desnivel, seguidores), pestañas fijas con iconos y enlace directo (`/perfil#logros`), ajustes en dos columnas con interruptores
- `/u/{usuario}`: mismo diseño que el perfil propio, rutas en tarjetas con foto; las pestañas ya no heredan el estilo de la barra de navegación
- Admin: menú lateral agrupado con iconos, título de la sección y estado de la BD en mosaicos
- Actividad, Varios días, Lista y Upload Trail con cabecera de icono; login, registro y restablecer con panel de marca
- `docs/page-template.html` actualizado con los nuevos componentes

### Trabajos
- Admin → Trabajos: panel lateral con log completo y botón para cancelar; tabla compacta con iconos de ver, cancelar y repetir
- Worker con 3 trabajos en paralelo; corregidas las líneas de log duplicadas al reintentar

### Correcciones
- Valoración y «la he hecho» se conservan al volver a la ruta (`rr.mine` y `GET /api/tracks/:id/done`, que faltaba) y muestran cuántas personas la han hecho
- La consulta de notificaciones leía la columna inexistente `avatar_url`
- `package-lock.json` alineado con la versión

---

## v2.16.0 — 2026-10-30

Fase 4 bloques B, C, D, E y G: función social completa (seguir, comentarios, valoraciones, feed de actividad y moderación).

### Fase 4 · bloque B: perfil público `/u/{usuario}`
- Página pública del perfil con rutas, estadísticas y bio visible sin cuenta
- Botón «Seguir / Dejar de seguir» en perfiles ajenos (seguidores sin aceptación)

### Fase 4 · bloque C: seguir y feed de actividad
- `/actividad`: página de actividad reciente de las personas que sigues (comentarios, valoraciones, marcas «la he hecho»); paginación por cursor; accesible para todos los usuarios
- `/api/feed?cursor=`: devuelve notificaciones de los seguidos con cursor ISO

### Fase 4 · bloque D: comentarios en rutas
- Cualquier usuario con cuenta puede comentar rutas públicas (hasta 2000 caracteres, límite 10/hora)
- Indicador de caracteres en el formulario; indicador «editado» en comentarios modificados
- El autor puede editar su comentario hasta 15 min después de publicarlo (`PATCH /api/comments/:id`)
- El autor, el dueño de la ruta y los administradores pueden eliminar comentarios
- Botón «Denunciar» por comentario (para moderar)
- El dueño puede desactivar los comentarios de su ruta (`comments_enabled`)

### Fase 4 · bloque E: valoraciones y «la he hecho»
- Widget de 5 estrellas en la ficha de cada ruta; media y recuento visibles; trigger SQL sincroniza `track_search`
- Botón «La he hecho» con fecha; cada usuario puede registrar su propia marca y quitarla
- El dueño de la ruta no puede valorar su propia ruta

### Fase 4 · bloque G: moderación, bloqueos y denuncias
- Cualquier usuario puede bloquear a otro (se excluyen mutuamente de perfiles, comentarios y búsquedas)
- Sistema de denuncias de rutas, fotos, usuarios y comentarios; cola de moderación en Admin → Moderación con resolución y notas
- El dueño de una ruta puede denunciar contenido relacionado; pestaña «Bloqueados» en Perfil

### Otras mejoras (bloques B–G)
- Asistente Upload Trail: editor de texto enriquecido (Quill) para la descripción de la ruta
- `repo/postgres.js#getTrack` devuelve `owner_username` y `owner_profile_public`
- `lista.js`: capa de mapa cambiada a OpenStreetMap
- Migraciones 023 (follows), 024 (track_comments), 025 (blocks/reports), 026 (ratings/done/notifications)

### Fase 4 · bloque A: páginas públicas y buscadores
- Las rutas públicas se pueden ver sin cuenta en `/ruta/{id}-{nombre}`: es la misma ficha de la app (mismas capas de mapa, perfil y pestañas), en modo lectura y con la zona de privacidad aplicada; descargar el GPX pide entrar. Los perfiles (`/u/{usuario}`) y las listas públicas (`/lista/{id}-{nombre}`) también
- Cada página lleva título, descripción, URL canónica, vista previa para WhatsApp y redes (Open Graph) y datos estructurados; hay `sitemap.xml` y `robots.txt`
- Nuevos ajustes en Perfil → Privacidad: «Mostrar mis rutas públicas fuera de GPX Library» (activado) y «Perfil público»; aviso de una sola vez a cada usuario. Política de privacidad actualizada
- Las rutas con enlace a otra web (p. ej. Wikiloc) no se ven sin cuenta hasta que su dueño marca «Esta ruta es mía» al editarlas; las rutas sin dueño tampoco
- Botón «Compartir» en la ficha de la ruta, que abre la página pública
- `privacy-check.js` comprueba también la página pública y lo que lee sin sesión: 105 comprobaciones

---

## v2.15.0 — 2026-10-29

Cierre de la fase 3: los siete criterios de aceptación cumplidos y una corrección de privacidad.

### Criterios de aceptación de la fase 3
- **Privacidad (corrección):** la zona de privacidad podía dejar ver puntos a menos del radio elegido (el círculo se desplazaba más de lo que se agrandaba). Ahora siempre cubre el radio completo alrededor del inicio y del final reales. Ningún usuario real tenía zona activa, así que no hubo que recalcular nada
- `scripts/privacy-check.js`: prueba de punta a punta con dos cuentas temporales (búsqueda, ficha, detalle, GPX, exportación y ruta privada); 79 comprobaciones correctas
- **Búsqueda tolerante a erratas:** si un texto no encuentra nada, se repite por similitud («pealara» → Peñalara, «gredoz» → Gredos) y el visor avisa «Resultados aproximados»
- **Tabla `track_search`** (migración 020), estrecha y mantenida por triggers: con 100.000 rutas, recuentos sin caché y radio de 25 km por debajo de 125 ms en el p95 (antes hasta 290 ms). `scripts/bench-search.js` para medirlo

---

## v2.14.0 — 2026-10-29

Fase 3 (escala) completa: el visor deja de descargar el catálogo entero y pide al servidor solo lo que se ve. La primera carga pasa de unos 920 KB a unos 18 KB, y está medido con 100.000 rutas sintéticas.

### Visor: qué rutas enseña el mapa
- Por defecto el mapa solo enseña los iconos de las rutas de la página de la lista; al cambiar de página o mover el mapa cambian con ella. Si las rutas de la zona con los filtros caben en 3 páginas (45), las enseña todas. La línea aparece solo al pasar el ratón
- Cada usuario puede elegir en Perfil → Mi perfil → Visor: solo la página, la página más un punto en el inicio de las demás rutas de la zona, o todas (migración 017, `users.prefs`)

### Fase 3 · bloque 6: limpieza
- Los selectores de rutas de Comparar y Trazar buscan en el servidor mientras escribes, en lugar de descargar la lista entera de rutas
- La búsqueda de texto exige todas las palabras en cualquier orden y también mira la actividad («mtb pedriza»)
- Retirados `GET /api/catalog`, la columna `catalog_pts` (migración 019), `scripts/backfill-catalog-pts.js` y su mantenimiento en la limpieza de rutas
- `scripts/search-check.js` toma su referencia directamente de la base; `synth-tracks.js` copia también las geometrías derivadas

### El visor ya no descarga el catálogo
- El visor alimentado por el servidor sustituye al anterior en `/` (`/visor2` redirige allí). La primera carga pasa de unos 920 KB a unos 18 KB
- Los colores de ruta elegidos en el visor anterior se conservan
- La página de listas y Comparar dejan de pedir el catálogo entero; el enlace «volver» de la ficha de una ruta abre el visor con esa ruta (`?id=`)

### Fase 3 · bloque 5: visor alimentado por el servidor (en pruebas en `/visor2`)
- `/visor2` usa `/api/search` en lugar de descargar el catálogo entero: la primera carga pasa de unos 920 KB a unos 18 KB. Convive con el visor actual hasta que lo iguale
- `/api/search?meta=1` (años, dueños, máximos de los deslizadores y zona donde están la mayoría de las rutas) y `GET /api/tracks/:id/preview` (ficha y línea de una ruta, con las mismas reglas de privacidad)
- Bloque 4 (teselas): cubierto por `/api/search?starts=1` y `/preview` con el mapa por página; las teselas vectoriales quedan aplazadas

### Fase 3 · bloque 3: búsqueda en el servidor
- Nuevo `GET /api/search` (`repo/search.js`): una página de rutas de la zona visible con los mismos filtros, orden y recuentos en cascada que el visor, más el punto de inicio y la línea simplificada de cada ruta para el resaltado. Los recuentos se guardan en caché por filtros y versión de datos
- Con el mapa muy alejado cuenta hasta 1.000 rutas («más de 1.000») y no suma km ni desnivel
- `scripts/search-check.js` compara la búsqueda con el visor actual: 0 diferencias en 400 búsquedas aleatorias, salvo dos mejoras (el texto también busca en la provincia y el radio mide la distancia a toda la línea)
- Con 100.000 rutas sintéticas: 10–40 ms de mediana y menos de 150 ms en el p95 en casi todos los casos (radio 25 km: 270 ms). Índices para el orden por nombre y fecha (migración 018); `track-derive` genera `geom_s1/s2` también para las rutas que la zona de privacidad oculta enteras (solo las ve su dueño)
- Docker: Postgres con 256 MB de memoria compartida (`shm_size`); con 64 MB fallaban las consultas en paralelo sobre tablas grandes
- La búsqueda de texto también mira el campo `zone`

### Fase 3 · bloque 2: geometrías derivadas
- Migración 016: `geom_view` (lo que ven los demás: geometría limpia o original menos la zona de privacidad del dueño), `geom_s1` (simplificada a 15 m), `geom_s2` (150 m), `start_point`, `search_text` (sin acentos) y `derived_at`, con índices GIST, trigram y btree
- `domain/derive.js` con tests y trabajo `track-derive` (`--ids`, `--all`, `--owner`, `--missing`), que se encola tras importar, tras limpiar y al cambiar la zona de privacidad; `search_text` se actualiza al editar la ruta. Tolerancias en metros reales (corregidas por la latitud en 3857). El visor sigue recortando al vuelo hasta los bloques 3 y 4

### Fase 3 · bloque 1: datos sintéticos y banco de pruebas
- `scripts/synth-tracks.js --count N [--reset]` crea (si no existe) la base `gpxlibrary_bench` en el mismo Postgres, le aplica las migraciones y la llena con N rutas sintéticas: copias de las reales (lectura) trasladadas a puntos aleatorios de la península, con usuarios sintéticos (1 por 50 rutas, ~90 % públicas, `privacy_radius` en el 20 % de los usuarios). Inserta por lotes en SQL (100.000 rutas en ~4 min, 5,9 GB). No toca S3 ni la base real
- `scripts/bench.js [--db bench|real] [--runs 30]` mide el catálogo actual (tamaño sin comprimir y brotli q5, tiempo), la lista paginada por caja visible con totales y facetas, teselas `ST_AsMVT` con simplificación al vuelo (5/15/50/150/400 m) o precalculada (`geom_s1`/`geom_s2`, columnas solo en la base bench), la búsqueda trigram sobre `name` y los puntos por ruta y el error visual en píxeles de cada tolerancia. Informe en `data/bench/bench-<fecha>-<n>rutas.json`

### Fase 3 · bloque 0: compresión
- Las respuestas de texto (JSON, HTML, CSS, JS, GPX) se envían comprimidas con brotli o gzip cuando el navegador lo acepta (`http/compress.js`, sin dependencias). El catálogo del visor pasa de 3,1 MB a 0,92 MB y `visor.js` de 76 KB a 21 KB. Las respuestas con ETag se comprimen una vez y se guardan en una caché de 64 MB

---

## v2.13.0 — 2026-10-29

### Listo para abrir a otros usuarios
- **Registro abierto** en `/registro` con aceptación de la nueva **política de privacidad** (`/privacidad`); el admin puede cerrarlo en Admin → Usuarios
- **Recuperar contraseña** en `/restablecer`: enlace de un solo uso que caduca en 1 hora, enviado por email con un cliente SMTP propio sin dependencias (`SMTP_*` y `PUBLIC_URL` en `.env`); sin SMTP el enlace queda en Admin → Logs. Botón de email de prueba en Admin → Usuarios
- **Límite de intentos**: 5 logins fallidos por cuenta en 15 minutos bloquean temporalmente; también registros y peticiones de enlace por conexión
- **Zona de privacidad** (Perfil → Mi perfil): 200 m a 2 km alrededor del inicio y el final de tus rutas que los demás no ven, ni en el mapa ni en el GPX descargado ni en los puntos de paso. El círculo se desplaza y agranda para no delatar el punto real
- **Descargar mis datos** (ZIP con cuenta, rutas en GPX, listas y fotos) y **Borrar mi cuenta** desde el perfil
- **Fotos en S3**: fotos de rutas, imágenes e iconos de actividad pasan al almacén S3 (`photos/…`); `scripts/photos-to-s3.js` copia las existentes. La app ya no guarda nada en disco
- **Enlace directo a listas**: página `/lista?id=N` con mapa y rutas; botones «Abrir» y «Copiar enlace» en Mis listas
- **Logros sin datos imposibles**: las rutas con velocidad media, desnivel por km o km/desnivel por día imposibles no cuentan (límites en Admin → Gamificación) y se listan en Perfil → Logros
- Los registros de la aplicación se borran a los 30 días

### Seguridad
- `POST /api/tracks/export-gpx` exportaba rutas privadas de otros usuarios si se conocía su id: ahora solo exporta las rutas que puedes ver
- Las listas compartidas ya no muestran los nombres de rutas privadas ajenas
- El login solo redirige a páginas de la propia aplicación (`next`)

---

## v2.12.0 — 2026-10-28

### Visor y detalle
- Lista del visor rediseñada: fichas más grandes con icono y actividad, nombre, distancia, desnivel y dificultad, foto y dueño con avatar; panel de 480 px
- «Guardar en lista» desde cada ficha: ventana centrada que indica en qué listas está ya la ruta, permite crear una lista nueva y avisa al guardar; el botón queda marcado
- Trazado al estilo de las aplicaciones de navegación: línea de color con borde negro en el detalle y gris en el visor, más fina

---

## v2.11.0 — 2026-10-28

### Iconos PNG ilustrados por actividad

- **Migración 014**: nueva columna `icon_img text` en `config_activities`
- **Servidor**: `POST /api/config/activities/:id/icon-image` (guarda en `PHOTOS_DIR/act-icons/`), `DELETE` para eliminar, `GET /api/activity-icons/:file` para servir; `USER_API` incluye la ruta de lectura
- **`icons.js`**: `gpxIcon()` ahora renderiza `<img>` cuando la clave empieza por `/`; el estilo inline se elimina para que cada página controle la presentación
- **`shared.css`**: clase base `.gi-img` con `object-fit:contain; border-radius:3px`
- **Visor — lista**: icono PNG cuadrado (30×30), sin fondo de color, sin radio circular cuando hay `icon_img`; fallback a SVG si no hay icono
- **Visor — mapa**: marcador PNG redondo en B&N (`filter:grayscale(1)`) sin fondo de color ni borde blanco cuando hay `icon_img`; fallback al marcador de color habitual
- **`visor.js`**: `actConfig` incluye `icon_img`; `makeActivityIcon` usa `act-marker-img` y `background:transparent` cuando hay icono PNG; `actIconInner` prioriza `icon_img`
- **`ACT_PHOTOS`** ampliado para cubrir todas las actividades con las fotos stock disponibles
- **Admin → Actividades**: tabla muestra solo el icono PNG (28 px) sin el dot SVG de color; formulario elimina el selector SVG, mantiene los campos «Imagen por defecto» e «Icono PNG ilustrado»

### Tarjeta flotante en el mapa al hacer hover en la lista

- Al pasar el ratón por encima de una ruta en el panel lateral, aparece una tarjeta sobre el mapa junto al punto de inicio
- La tarjeta muestra: foto de portada (o foto stock de actividad), nombre de la ruta, sierra/provincia, badge de dificultad IBP con sus colores y distancia + tiempo en movimiento
- Delay de 120 ms para evitar parpadeos en hover rápido; se oculta al salir o al activar la ruta
- Posicionamiento adaptativo: se desplaza a la izquierda si la tarjeta no cabe a la derecha de la pantalla

---

## v2.6.0 — 2026-10-26

### Solo PostgreSQL + S3 (eliminado SQLite y almacén local)
- **SQLite eliminado**: el motor de base de datos es siempre PostgreSQL + PostGIS; `repo/sqlite.js`, `scripts/db.js` y toda la lógica de selección de motor han sido eliminados. Tag `v2.5-con-sqlite` preserva la versión anterior por si se necesita volver
- **Almacén local eliminado**: los GPX originales están siempre en S3 (Garage en local, R2/AWS en producción); `blob/local.js`, `scripts/blob-copy.js` y `STORAGE_DRIVER` han sido eliminados
- `config.js` simplificado: expone solo `DATABASE_URL`, `S3` y `LOCAL_SYNC_DIR`
- `repo/sql.js` ahora es solo Postgres; mantiene la conversión `?` → `$N` para compatibilidad con los scripts
- Admin → Base de datos: eliminados los cards de cambio de motor (SQLite↔Postgres) y de almacén (local↔S3); queda solo estado S3, sincronización local, estadísticas y mantenimiento
- `scripts/migrate-store.js` eliminado (migración ya completada en todas las instalaciones)
- 29 tests pasan

### Cola de trabajos propia
- Operaciones largas (importar, OSM, IBP, limpiar…) ya no bloquean el servidor ni mueren si cierras la página: se ponen en una **cola en la base de datos** y las ejecuta un **worker** que sigue corriendo en segundo plano
- Tablas `jobs` + `job_logs` en PostgreSQL (migración automática al arrancar); el worker reclama trabajos con `SELECT … FOR UPDATE SKIP LOCKED`
- Reintento con backoff exponencial (30 s·2^n), recuperación de trabajos huérfanos tras 90 s sin heartbeat, limpieza automática de más de 30 días
- El worker está **integrado en el servidor** por defecto; en Docker corre como **contenedor independiente** (`worker` en `docker-compose`) con `EMBEDDED_WORKER=0` en `app`; se puede escalar: `docker compose up -d --scale worker=2`
- `queue/index.js` — `createQueue(db)`: API completa (`enqueue`, `claim`, `heartbeat`, `log`, `complete`, `fail`, `release`, `cancel`, `retry`, `get`, `list`, `logs`, `activeCount`, `dataVersion`, `recoverStale`, `prune`)
- `queue/worker.js` — `createWorker(opts)`: lanza el script como proceso hijo, transmite la salida línea a línea, mata en `cancelling`, housekeeping cada 30 s
- `queue/jobs.js` — catálogo de tipos de trabajos con `label`, `maxAttempts` y `scriptOf(type)`
- Admin → **Trabajos**: tabla de los últimos 60 trabajos con estado, duración, última línea, Ver (stream SSE en vivo o histórico), Cancelar y Repetir; auto-refresco cada 3 s mientras el panel está abierto
- La caché del catálogo (`/api/catalog`) se invalida con `dataVersion` al terminar cualquier trabajo, incluyendo los del worker externo
- Tests: `queue/queue.test.js` (6 escenarios)

### Copia local organizada en carpetas
- `scripts/export-folders.js` usa `LOCAL_SYNC_DIR` como destino por defecto (además de `--dest`): exporta todos los tracks a `Actividad/Zona/Nombre.gpx` con los metadatos actuales, sin tocar los originales en S3
- La exportación se **encola automáticamente** tras cada importación exitosa (import-from-temp, wikiloc-import, komoot-import)
- Admin → Base de datos → **Almacén de GPX**: campo de carpeta destino configurable y botón «Exportar ahora»
- En Docker, `LOCAL_SYNC_DIR` del host se monta en `/sync` del contenedor; configurar la ruta en `.env` antes de `docker compose up`
- `scripts/sync-local.js` eliminado (reemplazado por export-folders, que produce una estructura navegable en lugar de ficheros planos con nombre uid)

---

## v2.5.0 — 2026-10-25

### La aplicación en Docker
- `Dockerfile` (Node 24.21, usuario sin privilegios, healthcheck) y servicio `app` en `docker-compose`: `docker compose up -d --build` levanta la aplicación, PostgreSQL y Garage → http://localhost:8081
- El contenedor no guarda datos propios: usa siempre PostgreSQL y S3 (`DATABASE_HOST=db:5432`, `S3_ENDPOINT=http://storage:3900`); copias, logs, caché OSM, ajustes, clave IBP y `_TEMP_` van al volumen `appdata`
- Dentro del contenedor el motor y el almacén los fija el despliegue: los botones de cambio de Admin quedan desactivados
- El servidor acepta `HOST` (0.0.0.0 en el contenedor) y se cierra limpiamente con `docker stop`

### Seguridad
- El servidor ya **no sirve ficheros privados**: antes cualquiera con acceso al puerto, incluida cualquier web abierta en el navegador, podía descargar `.env`, `osm-settings.json`, `ibp.key` o la base de datos. Ahora solo se sirven las páginas, los estilos, los scripts del navegador y `assets/`
- Fuera la cabecera `Access-Control-Allow-Origin: *`, y se rechazan las peticiones que modifican datos si vienen de otra web

---

## v2.4.0 — 2026-10-25

### Almacén de GPX en S3 (Garage) o carpeta local
- Nueva capa `blob/` con dos almacenes intercambiables para los GPX originales: **carpeta local** (`TracksGps/store`, por defecto) y **S3** (Garage en local; Cloudflare R2 o AWS S3 en la nube), elegidos con `STORAGE_DRIVER`
- Cliente S3 propio (firma AWS SigV4 con `node:crypto`), sin dependencias nuevas
- Importar, descargar, borrar, IBP, URLs, exportar en carpetas y almacén leen y escriben a través de esta capa; la importación solo borra el original de `_TEMP_` cuando la ruta ya está en la base de datos
- Garage v2.4.1 en `docker-compose` (servicio `storage`); `scripts/storage-setup.js` genera los secretos en `.env` y crea los buckets y la clave
- `scripts/blob-copy.js` copia los ficheros entre almacenes y comprueba cada uno con su huella SHA-256
- Admin → Base de datos → **Almacén de GPX**: muestra los dos almacenes y cambia de uno a otro sin reiniciar, tras copiar y comprobar; el anterior se conserva
- Tests de contrato contra los dos almacenes (35 tests en total)
- El cambio de motor de base de datos encuentra Docker Desktop también cuando está instalado por usuario

---

## v2.3.0 — 2026-10-25

### Todas las operaciones funcionan con PostgreSQL
- Nueva capa SQL neutra `repo/sql.js` (`openSql()`): consultas asíncronas con `?`, transacciones, marcas de tiempo (`NOW`, `NOW_TEXT`), orden byte a byte (`BIN`) y lectura/escritura de puntos GPS (filas en SQLite, geometría PostGIS en PostgreSQL)
- Portados a ella todos los scripts: **importar** (y por tanto Wikiloc y Komoot), **IBP**, **limpiar**, **tipos de camino OSM** (enriquecer, precaché y las tres estrategias), **ubicación** (Nominatim), **URLs**, **catálogo** (`backfill-catalog-pts`, ahora con la función de `domain/`), **exportar en carpetas** y **almacén** (`migrate-store`)
- Admin con PostgreSQL: estadísticas, caché OSM, recuento por actividad, **optimizar** (`VACUUM (ANALYZE)`) y **comprobar integridad** (geometrías válidas y que altitudes y recuentos coinciden con los puntos)
- Verificado ejecutando cada operación en los dos motores con los mismos datos: resultados idénticos campo a campo, mismas exportaciones y mismas respuestas del servidor
- Solo la exportación heredada a `catalog-data.js` (`/api/db/export`, que no usa ninguna página) sigue siendo exclusiva de SQLite

### Copias de seguridad con los dos motores
- Las copias son siempre un fichero SQLite comprimido (`data/backups/tracks-….db.gz`); con PostgreSQL se vuelcan con `db-copy.js`, que comprueba la copia antes de guardarla
- Cualquier copia se puede restaurar en cualquiera de los dos motores
- La copia diaria automática al arrancar se hace también con PostgreSQL

### Otros
- Eliminada la opción **«Borrar todo»** (diálogo del editor y endpoint `/api/tracks/delete-all`)
- `clean-tracks --reset` recalcula la vista previa del catálogo con los puntos originales
- `NO_OPEN=1` arranca el servidor sin abrir el navegador
- Los mensajes «Solo disponible con SQLite» de Admin se sustituyen por el error real si lo hay

---

## v2.2.0 — 2026-10-25

### Cambiar de motor de base de datos desde Admin
- Nueva tarjeta **Motor de base de datos** en Admin → Base de datos: muestra SQLite y PostgreSQL con sus rutas, cuál está en uso y si PostgreSQL responde
- Botón **Cambiar a PostgreSQL / Cambiar a SQLite** con el progreso en pantalla:
  1. comprueba PostgreSQL y, si no responde, arranca el contenedor de Docker
  2. al volver a SQLite, hace antes una copia de seguridad
  3. copia los datos del motor actual al nuevo y compara los dos consulta a consulta
  4. cambia de motor sin reiniciar el servidor y lo guarda en `.env` para los siguientes arranques
- Si algo falla o los motores no coinciden, se mantiene el motor anterior
- La copia hacia SQLite se escribe en un fichero temporal y solo sustituye la base principal tras comprobarla
- No se permite cambiar mientras hay una importación u otro proceso en marcha

### Otros
- Con PostgreSQL, estadísticas, copias de seguridad y caché OSM indican «Solo disponible con SQLite» en vez de mostrar errores
- La copia de seguridad diaria automática solo se hace cuando SQLite es el motor activo

---

## v2.1.0 — 2026-10-25

Fase 1 hacia la nube: **la aplicación funciona igual con SQLite o con PostgreSQL + PostGIS.**

### Dos motores de base de datos intercambiables
- Nueva capa de acceso a datos `repo/` con una implementación para **SQLite** y otra para **PostgreSQL + PostGIS**; se elige con `DB_DRIVER=sqlite|postgres` en `.env` (por defecto SQLite, sin cambios para quien no lo toque)
- El visor, el catálogo, el detalle, editar / mover / borrar rutas (una o en bloque), las etiquetas, las zonas y la configuración de actividades y sierras pasan por esta capa
- Verificado con los datos reales: las respuestas del servidor son **idénticas byte a byte** con los dos motores (391 rutas, 1.092.850 puntos)
- Con PostgreSQL, las operaciones aún no portadas (importar, enriquecer con OSM, IBP, limpiar, copias de seguridad, exportar en carpetas) responden «aún no disponible con PostgreSQL» en lugar de fallar

### PostgreSQL en local con Docker
- `docker-compose.yml` con PostgreSQL 17 + PostGIS 3.5, accesible solo desde el propio equipo
- Esquema en `repo/pg/001_init.sql` aplicado con migraciones numeradas; los puntos se guardan como geometría PostGIS más un array de altitudes
- Configuración en `.env` (plantilla `.env.example`); `.env` no va a git

### Copiar datos entre motores
- `scripts/db-copy.js --to postgres` y `--to sqlite` (a un fichero nuevo; nunca sobrescribe la base principal sin `--replace`), conservando los identificadores de las rutas
- Al terminar compara los dos motores consulta a consulta; `--verify` hace solo la comparación
- Atajos: `npm run db:copy-to-postgres`, `db:copy-to-sqlite`, `db:compare`

### Calidad
- 16 tests nuevos que ejecutan las mismas comprobaciones contra SQLite y PostgreSQL (`npm test`: 27 en total)
- Orden de listas totalmente determinista en los dos motores (desempate por id; rutas sin fecha al final)
- «Acerca de» indica qué motor de base de datos está en uso

### Dependencias
- Primera dependencia npm: `pg` (cliente de PostgreSQL), solo se carga con `DB_DRIVER=postgres`

---

## v2.0.0 — 2026-10-24

Primera versión de la fase 1 hacia la nube (rama `cloud/fase-1`). **Cambia cómo se guardan los ficheros.**

### Almacén inmutable de GPX
- Los originales se guardan en `TracksGps/store/{uid}.gpx` y **no se mueven ni se reescriben nunca**; nombre, actividad, sierra, notas y URL viven solo en la base de datos
- Nuevas columnas `uid` (clave estable del fichero) y `sha256` (huella del contenido)
- Editar, mover o editar en bloque ya no mueve ficheros entre carpetas
- `scripts/migrate-store.js` migra la biblioteca existente (`--dry-run` para simular, `--revert <manifiesto>` para deshacer); también desde Admin → Gestión de Tracks → «Almacén de ficheros»

### Importación
- **Duplicados**: si el fichero es idéntico a uno ya guardado se avisa («Ya existe … id=N») y se descarta la copia
- Las rutas de baja confianza ya no se apartan a `_TEMP_/_REVIEW_`: se importan con la etiqueta **revisar**

### Exportar
- **Exportar en carpetas** (Admin → Gestión de Tracks): genera `Actividad/Sierra/Nombre.gpx` en la carpeta que elijas, con los datos actuales de cada ruta y sin sobrescribir nada
- Descargar el GPX original usa el nombre de la ruta y aplica los metadatos actuales al vuelo
- El ZIP «en árbol» se genera desde la base de datos

### Retirado
- «Reorganizar carpetas» y «Escribir atributos a GPX» (contradicen el almacén inmutable)
- `TracksGps/` deja de versionarse en git (datos personales, como la base de datos)

### Limpieza de datos
- Eliminadas 3 rutas cuyo GPX ya no existía en disco (ids 406, 615, 756)

---

## v1.8.0 — 2026-10-24

### Nueva página: Trazar (`/trazar`)
- **Dibujar rutas** haciendo clic en el mapa, en línea recta o **siguiendo caminos** (a pie / en bici, vía BRouter)
- **Editar** puntos: arrastrar, insertar pulsando en la línea, borrar con clic derecho; **recortar** quedándose con el inicio o el final
- **Puntos de paso**: añadir, renombrar, mover y borrar; se guardan como `<wpt>` en el GPX
- **Unir rutas**: buscador "Añadir otra ruta al final" que orienta el tramo y rellena el hueco; desde Comparar, botón **Unir**
- Invertir, cerrar en circular, **simplificar** (RDP 5 m), deshacer/rehacer (Ctrl+Z / Ctrl+Y)
- Distancia, subida, bajada y **perfil de elevación** en vivo; altitudes con Open-Meteo y botón **Recalcular altitudes** para corregir saltos del GPS
- Guardar reutiliza la importación (ubicación, sierra, OSM, IBP) y abre el detalle. **Editar un track existente crea una copia**: el GPX original nunca se modifica
- Accesos: "Trazar" en la barra, "Nueva ruta" en el catálogo y "Editar trazado" en el detalle

### Modo oscuro
- Tokens oscuros en `shared.css` (sigue al sistema o se elige con el botón ☀/☾ de la barra; se recuerda)
- Colores fijos sustituidos por variables; badges, IBP y logs legibles en ambos temas
- Capas de mapa **Claro** y **Oscuro** (lienzo gris de Esri; CARTO pasó a exigir API key)

### Admin + Config unificados
- Actividades, Sierras / Zonas, Provincias & CCAA y Parámetros son ahora pestañas de **Admin**; cada pestaña tiene enlace propio (`/admin#params`)
- `/config` redirige a Admin y el retorno OAuth de Wikiloc vuelve a la pestaña Parámetros

### Rendimiento
- El servidor escucha también en IPv6 (`::1`): elimina ~200 ms de espera en cada petición a `localhost`
- `ETag`/304 en ficheros estáticos y en `/api/catalog` (3 MB): no se vuelven a descargar si no han cambiado
- Checkpoint del WAL de SQLite al arrancar y tras cada script (pasaba de 74 MB a 0)
- Admin: la lista de caché OSM usa la fecha del fichero en vez de leer los JSON completos (11 s → milisegundos); las estadísticas ya no escanean el disco
- Visor: la lista no se reconstruye si el resultado del filtro no cambia
- Log `[slow]` en consola para peticiones de más de 80 ms

### Importación
- Aplica automáticamente los datos OSM de la caché por sierra al importar
- Al terminar: con un track abre su **detalle**; con varios, el **visor filtrado** por los importados (`/?ids=…`)
- Se muestra solo el resumen, sin el log en bruto de fondo

### Visor y catálogo
- **Agrupación de marcadores** en clústeres; encuadre inicial en la zona donde están la mayoría de rutas
- Columna **#** (ID de importación) en el catálogo y orden "Última importación" en el visor; se quita la columna Notas
- Iconos SVG para circular / lineal

### Detalle de track
- Panel reorganizado: cifras principales, franja con cotas, tiempo en marcha y tipo de recorrido; sin datos duplicados
- Etiquetas como chips con "+ Añadir"; archivo y fuente en un bloque plegable; botón de fuente original en la cabecera
- Pestañas cortas en una sola fila

### Comparar
- Tarjetas por ruta con distancia y desnivel en **barras comparativas**, IBP y tiempo
- Buscador para **añadir rutas del catálogo** sin salir; botones con texto (Encuadrar, Ocultar, Vaciar, Perfiles)
- Recuerda las rutas al volver a la página

### Correcciones
- El filtro Circular / Lineal del visor no funcionaba (faltaba el campo en el catálogo)
- Comparar: al quitar una ruta, el clic en el mapa resaltaba la equivocada; colores repetidos; error al ocultar la ruta del perfil abierto
- Admin: "Reducción pts" mostraba 100% sin tracks limpiados
- Etiquetas y nombres con comillas o `<` rompían el HTML (ahora se escapan)

---

## v1.7.0 — 2026-10-23

- **Detección de cuestas recalibrada** contra los puntos simplificados de `/api/tracks/:id`; recorte de inicio y final de cada cuesta y métricas sobre elevación bruta
- Nuevos valores por defecto de cuestas (`minGain` 70 m, `minGrad` 3,5 %) y clave `gpx-climb-params-v2`
- **Importar desde Komoot** (tours públicos)
- **Arrastrar y soltar GPX** al comparador o al catálogo
- Comparar: panel de altimetría flotante sincronizado con el mapa y pestaña "∥ Todos"
- Resumen de importación con el recuento real
- Fix: `/api/import/wikiloc` fallaba sin URL

---

## v1.6.0 — 2026-10-23

### Nuevas páginas
- **Comparar tracks** (`/compare?ids=1,2,3`) — mapa Leaflet con N rutas en colores distintos, panel izquierdo compacto (nombre, actividad, distancia, ojo), botón "Altimetría" que abre panel inferior con pestañas por track, columna izquierda de stats (dist, desnivel, tiempo) y perfil SVG con área rellena, grid y tooltip hover
- "Comparar" añadido al `<nav>` de todas las páginas

### Editor (Catálogo)
- Botón **"Comparar (N)"** en la barra de selección, visible cuando hay ≥ 2 tracks seleccionados; abre `/compare` en pestaña nueva
- **Exportar GPX**: nuevo modo "GPX individual" descarga un fichero por track de forma secuencial (el anterior modo "GPX único mezclado" se elimina); ZIP sigue igual

### Visor — perfil de elevación
- Stats reorganizadas como columna izquierda del SVG (en vez de fila superior):
  - 📏 distancia
  - ↗ desnivel+ &nbsp; ↘ desnivel−
  - ⏱ tiempo en movimiento · tiempo total (nuevo — catálogo incluye `movingTime`/`stoppedTime`)
- `white-space: nowrap` para evitar partición en dos líneas
- **Fix:** al seleccionar un tramo arrastrando en el perfil, el track principal permanece visible (antes se ponía a opacidad 0.1); el resaltado del tramo se dibuja encima
- **Fix:** al cerrar el tramo (✕) o el perfil, el track ya no desaparece del mapa

### Admin
- **Pestaña Logs**: visor de `data/operations.log` (NDJSON, auto-rotación 256 KB) con filtros por nivel (info/warn/error), búsqueda, descarga y borrado
- Logging automático de inicio de servidor, arranque/fin/error de cada script ejecutado vía SSE
- **OSM — botón "Solo enriquecer"**: enriquece sin re-descargar datos de Overpass (para tracks ya descargados)
- **OSM — TTL 365 días**: los datos OSM descargados se reutilizan durante un año antes de expirar
- **OSM pre-caché por sierra**: descarga datos Overpass y enriquece todos los tracks de una sierra en un solo paso
- **Fix**: `osm-download` y `osm-precache` no respondían desde Admin (se colgaban sin actualizar el progreso)
- **Pestaña "Acerca de"**: muestra versión actual y enlace al historial de cambios

### Config — Wikiloc
- Flujo **OAuth 2.0** completo (Authorization Code): botón "Conectar con Wikiloc", callback `/auth/wikiloc/callback`, intercambio de código por token, almacenado en `osm-settings.json`
- Sección de credenciales (Client ID / Client Secret) en `<details>` plegable
- Estado de conexión visual ("✓ Conectado" / "Credenciales configuradas" / "No conectado")

### Import Wikiloc
- **Log amigable** con iconos y colores (ok/warn/error/progreso) en vez de texto plano
- Múltiples estrategias de descarga pública antes de recurrir al token API

---

## v1.5.0 — 2026-10-21

- Sistema de estrategias OSM intercambiables
- Pre-caché OSM por sierra (descarga + enriquece en un paso)
- Catálogo: campo `hasOsm` + badge en lista de tracks
- Fix: enriquecimiento batch bloqueado por exceso de vías

## v1.4.0 — 2026-10-20

- Catálogo con `catalog_pts` pre-simplificados en BD
- Endpoint descarga GPX simplificado (`?pts=N`)
- Admin: backup/restore/vacuum/integrity

## v1.3.0 — 2026-10-19

- Waypoints GPX (`<wpt>`) — importación, almacenaje, visualización en `/track`
- Tipos de camino OSM en mapa (coloreado por segmento)
- Subidas detectadas automáticamente en pestaña "Subidas"

## v1.2.0 — 2026-10-18

- Editor CRUD con selección múltiple, exportar GPX/ZIP, enriquecimiento OSM batch
- Importación desde Wikiloc (URL o ID)
- Página de configuración (`/config`) con actividades y parámetros de subida

## v1.1.0 — 2026-10-17

- Visor con perfiles de elevación y selección de tramos
- Filtros avanzados: actividad, sierra, CCAA, distancia, desnivel, IBP, año, tags
- Limpieza/suavizado de tracks (`clean-tracks.js`)

## v1.0.0 — 2026-10-16

- Servidor Node.js puro, SQLite (`node:sqlite`), sin dependencias npm de runtime
- Importación de GPX desde `TracksGps/`, geocodificación inversa (Nominatim)
- Visor Leaflet con mapa de tracks, marcadores por actividad
