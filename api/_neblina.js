import { MUNICIPIOS } from './_municipios.js';
import { loadOpenMeteoNeblina, HORARIAS_NEBLINA, MODELOS } from './_openmeteo.js';

// Sección "NEBLINA" de /api/resumen-frio (madrugada de mañana, 00:00 a 10:00 h) y /api/resumen-pronostico
// (de la hora actual a las 10:00 h de hoy). Un municipio se marca si en alguna hora de la ventana se cumple:
//   - weather_code 45 o 48 (niebla o niebla con escarcha), o
//   - visibilidad menor a 1000 m, o
//   - humedad de 97 % o más, con temperatura - punto de rocío de 1 °C o menos y viento menor a 8 km/h.
// Confianza: Alta si 2 o más modelos lo marcan; Baja si solo uno. Dos series idénticas (best match suele ser el mismo
// GFS en Sonora) cuentan como un solo modelo.

const TZ = 'America/Hermosillo';
const HORA_FIN = 10;
export const AVISO_NEBLINA = "La neblina es muy local y los modelos la pronostican con menos precisión que la temperatura. Mencionarla como 'posible neblina'.";
export const SIN_NEBLINA = 'Sin condiciones de neblina.';
export const NO_DISPONIBLE = 'Dato de neblina no disponible';

const FUENTES = [{ id: 'best_match', nombre: 'best match' }, ...MODELOS.map(m => ({ id: m.id, nombre: m.nombre }))];

const CARRETERAS = [
  [['Santa Ana', 'Magdalena', 'Ímuris', 'Benjamín Hill'], 'carretera federal 15 (Nogales–Hermosillo)'],
  [['Hermosillo', 'Carbó'], 'federal 15 (Santa Ana–Hermosillo / Hermosillo–Guaymas)'],
  [['Guaymas', 'Empalme'], 'federal 15 (Hermosillo–Guaymas–Obregón)'],
  [['Cajeme', 'Navojoa', 'Bácum', 'Etchojoa', 'Huatabampo'], 'federal 15 (Obregón–Navojoa)'],
  [['Caborca', 'Altar', 'Pitiquito'], 'federal 2 (Caborca–Santa Ana)'],
  [['General Plutarco Elías Calles', 'San Luis Río Colorado'], 'federal 2 (San Luis–Sonoyta)'],
  [['Agua Prieta', 'Fronteras', 'Naco', 'Cananea'], 'federal 2 (Agua Prieta–Cananea)'],
  [['Ures', 'Mazatán', 'Moctezuma'], 'carretera a la sierra (Hermosillo–Ures–Moctezuma)']
];
export const carreteraDe = municipio => (CARRETERAS.find(([lista]) => lista.includes(municipio)) || [null, 'caminos locales'])[1];
const NOMBRE_COMUN = { 'General Plutarco Elías Calles': 'General Plutarco Elías Calles (Sonoyta)' };

// ---------- ventanas de tiempo (hora de Sonora) ----------
const fechaSonora = ms => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
const horaSonora = ms => Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(new Date(ms)));
const dosDigitos = n => String(n).padStart(2, '0');
const horasDe = (fecha, desde, hasta) => Array.from({ length: Math.max(0, hasta - desde + 1) }, (_, i) => `${fecha}T${dosDigitos(desde + i)}:00`);
const fechaCorta = f => new Intl.DateTimeFormat('es-MX', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(f + 'T12:00:00Z'));

export function ventanaMadrugadaDeManana(ahoraMs = Date.now()) {
  const manana = new Date(Date.parse(fechaSonora(ahoraMs) + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10);
  return { titulo: `madrugada de mañana (${fechaCorta(manana)}, 00:00 a ${HORA_FIN}:00 h)`, horas: horasDe(manana, 0, HORA_FIN) };
}
export function ventanaHoyDesdeAhora(ahoraMs = Date.now()) {
  const hoy = fechaSonora(ahoraMs), h = horaSonora(ahoraMs);
  return { titulo: `hoy (${fechaCorta(hoy)}) ${h > HORA_FIN ? `hasta las ${HORA_FIN}:00 h` : `de ${dosDigitos(h)}:00 a ${HORA_FIN}:00 h`}`, horas: horasDe(hoy, h, HORA_FIN) };
}

// ---------- evaluación ----------
const finito = v => v !== null && v !== undefined && Number.isFinite(v);

export function hayNeblina({ visibility, weather_code, relative_humidity_2m, dew_point_2m, temperature_2m, wind_speed_10m }) {
  if (weather_code === 45 || weather_code === 48) return true;
  if (finito(visibility) && visibility < 1000) return true;
  return finito(relative_humidity_2m) && finito(temperature_2m) && finito(dew_point_2m) && finito(wind_speed_10m) &&
    relative_humidity_2m >= 97 && Math.round((temperature_2m - dew_point_2m) * 10) / 10 <= 1 && wind_speed_10m < 8;
}

/** Agrupa las horas marcadas en tramos seguidos: "04:00–08:00 h" (o "04:00–05:00 y 07:00–08:00 h"). */
export function franjaTexto(horas) {
  const hs = [...horas].sort((a, b) => a - b);
  const tramos = [];
  for (const h of hs) {
    const t = tramos[tramos.length - 1];
    if (t && h === t[1] + 1) t[1] = h; else tramos.push([h, h]);
  }
  return tramos.map(([a, b]) => (a === b ? `${dosDigitos(a)}:00` : `${dosDigitos(a)}:00–${dosDigitos(b)}:00`)).join(' y ') + ' h';
}

/** list: respuesta de Open-Meteo (un elemento por municipio, en el orden de MUNICIPIOS). horas: ['AAAA-MM-DDTHH:00', …]. */
export function evaluarNeblina(list, horas) {
  const marcados = [], sinDato = [];
  MUNICIPIOS.forEach((m, i) => {
    const h = list[i]?.hourly || {};
    const idx = horas.map(t => (h.time || []).indexOf(t));
    // Una entrada por cada serie distinta: los modelos que dan exactamente los mismos datos se juntan.
    const series = new Map();
    for (const f of FUENTES) {
      const valores = HORARIAS_NEBLINA.map(v => idx.map(k => (k >= 0 ? (h[`${v}_${f.id}`] || [])[k] ?? null : null)));
      if (valores.every(a => a.every(x => x === null))) continue;
      const firma = JSON.stringify(valores);
      if (series.has(firma)) series.get(firma).nombres.push(f.nombre);
      else series.set(firma, { nombres: [f.nombre], valores });
    }
    if (!series.size || idx.every(k => k < 0)) { sinDato.push(m.municipio); return; }

    const horasMarcadas = new Set(), modelos = [];
    let visMin = null;
    for (const s of series.values()) {
      const propias = [];
      idx.forEach((k, j) => {
        if (k < 0) return;
        const dato = Object.fromEntries(HORARIAS_NEBLINA.map((v, n) => [v, s.valores[n][j]]));
        if (hayNeblina(dato)) propias.push({ hora: Number(horas[j].slice(11, 13)), vis: dato.visibility });
      });
      if (!propias.length) continue;
      modelos.push(s.nombres.length > 1 ? s.nombres.filter(n => n !== 'best match').join('/') : s.nombres[0]);
      propias.forEach(p => { horasMarcadas.add(p.hora); if (finito(p.vis)) visMin = visMin === null ? p.vis : Math.min(visMin, p.vis); });
    }
    if (!modelos.length) return;
    marcados.push({
      municipio: m.municipio, franja: franjaTexto(horasMarcadas), visMin, modelos,
      confianza: modelos.length >= 2 ? 'Alta' : 'Baja', carretera: carreteraDe(m.municipio)
    });
  });
  marcados.sort((a, b) => (a.confianza === 'Alta' ? 0 : 1) - (b.confianza === 'Alta' ? 0 : 1) || (a.visMin ?? Infinity) - (b.visMin ?? Infinity) || a.municipio.localeCompare(b.municipio, 'es'));
  return { marcados, sinDato };
}

// ---------- texto ----------
export const lineaMunicipio = x => `- ${NOMBRE_COMUN[x.municipio] || x.municipio}: ${x.franja} · visibilidad mínima ${x.visMin === null ? 'sin dato (ese modelo no la calcula)' : `${Math.round(x.visMin)} m`} · confianza ${x.confianza} (${x.modelos.join(', ')}) · ${x.carretera}`;

export function textoNeblina(carga, ventana) {
  if (!ventana.horas.length) return `La ventana de neblina de hoy (hasta las ${HORA_FIN}:00 h) ya pasó; no se evalúa.`;
  if (!carga || carga.error) return NO_DISPONIBLE;
  const { marcados, sinDato } = evaluarNeblina(carga.list, ventana.horas);
  if (sinDato.length === MUNICIPIOS.length) return NO_DISPONIBLE;
  const L = [];
  if (carga.desdeCache) L.push(`[Datos de Open-Meteo de las ${new Intl.DateTimeFormat('es-MX', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(carga.datosDe))} h (la consulta actual falló).]`);
  // Los municipios sin dato se nombran: no se puede decir que ahí no habrá neblina.
  const faltan = sinDato.length ? `${NO_DISPONIBLE} para: ${sinDato.join(', ')}.` : '';
  if (!marcados.length) { L.push(faltan ? `${SIN_NEBLINA.slice(0, -1)} en los demás municipios.\n${faltan}` : SIN_NEBLINA); return L.join('\n'); }
  L.push(...marcados.map(lineaMunicipio));
  if (faltan) L.push(faltan);
  L.push('', AVISO_NEBLINA);
  return L.join('\n');
}

/** Pide los datos con un plazo propio: nunca lanza error ni retrasa el resumen más de la cuenta. */
export async function cargarNeblina(plazoMs = 40000) {
  let t;
  try {
    return await Promise.race([
      loadOpenMeteoNeblina(),
      new Promise((_, rechazo) => { t = setTimeout(() => rechazo(new Error('tiempo de espera agotado')), plazoMs); })
    ]);
  } catch (error) { return { error }; } finally { clearTimeout(t); }
}

/** Sección lista para pegar: { titulo, texto }. Cualquier fallo interno se reporta como dato no disponible. */
export function seccionNeblina(carga, ventana) {
  let texto;
  try { texto = textoNeblina(carga, ventana); } catch (_) { texto = NO_DISPONIBLE; }
  return { titulo: `NEBLINA — ${ventana.titulo}`, texto };
}
