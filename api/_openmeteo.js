import { MUNICIPIOS } from './_municipios.js';
import { ctx } from './_contexto.js';
import { guardarCache, leerCache, ultimoGuardado, CACHE_MAX_HORAS } from './_cache-om.js';
import { hayBaseDeDatos } from './_db.js';
import { cargarMetNorway, metAFormatoPrincipal, metAFormatoPronostico, NOMBRE_MET } from './_met.js';

// Consultas a Open-Meteo para los 72 municipios, cada una en una sola llamada con varias coordenadas:
//  - loadOpenMeteo: datos diarios (frío, viento, nieve, lluvia) y horarios (señales del frente frío). Es la fuente
//    única de lluvia diaria (día completo, 00-24 h hora de Sonora) de todos los endpoints y páginas.
//  - loadOpenMeteoPronostico: horarios de ayer, hoy y mañana para el resumen del pronóstico.
//  - loadOpenMeteoModelos: máximos diarios de ICON, GFS y ECMWF para comparar modelos.
// Todas comparten la misma política cuando Open-Meteo falla:
//   1. En vivo: hasta 4 intentos (el primero y 3 reintentos tras 2, 4 y 8 s), cada uno con límite de 25 s y todos dentro de un
//      plazo total de 42 s (la función de Vercel dura 60 s).
//   2. Caché: la respuesta más reciente de menos de 18 horas (memoria o Neon, guardada por el cron de las 04:30 y 20:00 h).
//   3. MET Norway (solo en los resúmenes de texto y solo para temperatura, viento, humedad y nubes), sin comparación de modelos.
//   4. Si nada responde, error: la sección dice "No disponible". Nunca se rellena con ceros.

const TZ = 'America/Hermosillo';
const BASE = 'https://api.open-meteo.com/v1/forecast';

const VIGENCIA_MS = 60 * 1000;               // un resultado bueno se reutiliza 1 minuto (lo justo para compartirlo dentro de una misma llamada)
const CACHE_MAX_MS = CACHE_MAX_HORAS * 3600 * 1000; // el caché (memoria o Neon) sirve de respaldo hasta 18 h
const ESPERAS_MS = [2000, 4000, 8000];       // 3 reintentos con espera creciente: 2, 4 y 8 s
const TIMEOUT_INTENTO_MS = 25000;            // límite de cada intento
export const PLAZO_OPEN_METEO_MS = 42000;    // tope de todos los intentos en vivo
const PLAZO_MET_MS = 8000;                   // tope de MET Norway
export const PLAZO_CARGA_MS = 56000;         // tope de todo (en vivo + caché + MET): por debajo de los 60 s de la función
const ENFRIAMIENTO_MS = 60000;               // tras agotar los reintentos, 60 s sin volver a insistir si hay respaldo
const GUARDAR_CADA_MS = 3 * 3600 * 1000;     // una consulta en vivo exitosa guarda el caché si el último guardado tiene más de 3 h

const esperar = ms => new Promise(r => setTimeout(r, ms));
const coords = () => `latitude=${MUNICIPIOS.map(m => m.lat).join(',')}&longitude=${MUNICIPIOS.map(m => m.lon).join(',')}`;
const motivoDe = err => (err && err.simulada ? 'por una falla simulada (simular_falla)' : err && err.status === 429 ? 'por límite de peticiones' : `por un error de Open-Meteo (${err && err.message ? err.message : 'error desconocido'})`);
const errorSimulado = () => Object.assign(new Error('falla simulada (simular_falla)'), { simulada: true });

const HORARIAS = ['temperature_2m', 'dew_point_2m', 'pressure_msl', 'wind_direction_10m'];
const DIARIAS = [
  'temperature_2m_max', 'temperature_2m_min', 'apparent_temperature_min',
  'wind_gusts_10m_max', 'wind_direction_10m_dominant', 'snowfall_sum',
  'precipitation_probability_max', 'precipitation_sum'
];
const HORARIAS_PRONOSTICO = [
  'temperature_2m', 'relative_humidity_2m', 'cloud_cover', 'precipitation', 'precipitation_probability',
  'weather_code', 'wind_speed_10m', 'wind_gusts_10m', 'wind_direction_10m'
];
export const MODELOS = [
  { id: 'icon_seamless', nombre: 'ICON', meta: 'dwd_icon' },
  { id: 'gfs_seamless', nombre: 'GFS', meta: 'ncep_gfs025' },
  { id: 'ecmwf_ifs025', nombre: 'ECMWF', meta: 'ecmwf_ifs025' }
];
const DIARIAS_MODELOS = ['temperature_2m_max', 'wind_gusts_10m_max', 'precipitation_sum', 'precipitation_probability_max'];
// Por hora y por modelo: lluvia, código de tiempo (95-99 = tormenta eléctrica) y CAPE (energía para tormentas, J/kg).
const HORARIAS_MODELOS = ['precipitation', 'weather_code', 'cape'];

const tieneArreglos = (l, campo) => Array.isArray(l?.[campo]?.time);

async function pedirUnaVez(url, timeoutMs, validar) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) {
      const err = new Error(res.status === 429 ? 'HTTP 429 (límite de peticiones)' : `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    const list = Array.isArray(data) ? data : [data];
    if (data && data.error) throw new Error(data.reason || 'Open-Meteo devolvió un error');
    if (list.length !== MUNICIPIOS.length || !list.every(validar)) throw new Error('respuesta incompleta de Open-Meteo');
    return list;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('tiempo de espera agotado');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Hasta 4 intentos (el primero y 3 reintentos tras 2, 4 y 8 s), sin pasar del plazo total. Un error 400 no se reintenta.
async function consultar(url, validar, plazoMs = PLAZO_OPEN_METEO_MS) {
  const inicio = Date.now();
  let ultimo;
  for (let i = 0; i <= ESPERAS_MS.length; i++) {
    const restante = plazoMs - (Date.now() - inicio);
    if (restante < 1500) break;
    try {
      return await pedirUnaVez(url, Math.min(TIMEOUT_INTENTO_MS, restante), validar);
    } catch (err) {
      ultimo = err;
      if (err.status === 400 || i === ESPERAS_MS.length) break;
      const espera = Math.min(ESPERAS_MS[i], plazoMs - (Date.now() - inicio) - 1500);
      if (espera <= 0) break;
      await esperar(espera);
    }
  }
  throw ultimo || new Error('tiempo de espera agotado');
}

const cargadores = [];
const masReciente = (a, b) => (a && b ? (a.at >= b.at ? a : b) : a || b || null);

/**
 * Crea un cargador con su propia caché. Devuelve { list, datosDe, desdeCache, origen, motivo, respaldo }:
 *   origen 'vivo' (Open-Meteo ahora), 'cache' (guardado de menos de 18 h; desdeCache = true) o 'met' (MET Norway; desdeCache = true).
 * Si nada responde, lanza el error. `convertirMet` (opcional) pasa los datos de MET Norway a la forma de esta consulta.
 */
function crearCargador(clave, construirUrl, validar, convertirMet = null) {
  const estado = { clave, ultimoBueno: null, ultimoFallo: 0, ultimoMotivo: null, enCurso: null, respaldoDb: null, ultimoGuardadoMs: undefined };
  cargadores.push(estado);
  const resultado = (b, origen, motivo, extra = {}) => ({ list: b.list, datosDe: new Date(b.at).toISOString(), desdeCache: origen !== 'vivo', origen, motivo, respaldo: origen === 'met' ? NOMBRE_MET : null, ...extra });

  // Una consulta en vivo que sale bien también deja el caché al día (cada 3 h como máximo).
  async function persistir() {
    if (!hayBaseDeDatos()) return;
    try {
      const ahora = Date.now();
      if (estado.ultimoGuardadoMs === undefined) estado.ultimoGuardadoMs = await ultimoGuardado(clave);
      if (estado.ultimoGuardadoMs && ahora - estado.ultimoGuardadoMs < GUARDAR_CADA_MS) return;
      await guardarCache(clave, estado.ultimoBueno.list, 'consulta', ahora);
      estado.ultimoGuardadoMs = ahora;
    } catch (_) { /* si no se puede guardar, la respuesta no se ve afectada */ }
  }

  function enVivo() {
    if (!estado.enCurso) {
      estado.enCurso = consultar(construirUrl(), validar)
        .then(list => { estado.ultimoBueno = { at: Date.now(), list }; return estado.ultimoBueno; })
        .finally(() => { estado.enCurso = null; });
    }
    return estado.enCurso;
  }

  async function cargar() {
    const c = ctx(), sim = c.simularFalla || 0, ahora = Date.now();
    const bueno = estado.ultimoBueno;
    if (!sim && bueno && ahora - bueno.at < VIGENCIA_MS) return resultado(bueno, 'vivo', null);
    const enMemoria = !sim && bueno && ahora - bueno.at < CACHE_MAX_MS ? bueno : null;
    const previo = masReciente(enMemoria, !sim ? estado.respaldoDb : null);
    if (previo && ahora - estado.ultimoFallo < ENFRIAMIENTO_MS) return resultado(previo, 'cache', estado.ultimoMotivo);

    let error;
    try {
      if (sim) throw errorSimulado();
      const b = await enVivo();
      await Promise.race([persistir(), esperar(4000)]);
      return resultado(b, 'vivo', null);
    } catch (err) {
      error = err;
      if (!sim) { estado.ultimoFallo = Date.now(); estado.ultimoMotivo = motivoDe(err); }
    }
    const motivo = motivoDe(error);

    // 2) caché guardado de menos de 18 h: el más reciente entre la memoria y Neon
    let db = null;
    if (sim < 2) {
      try { const r = await leerCache(clave); if (r) { db = { at: r.guardadoEn, list: r.list }; if (!sim) estado.respaldoDb = db; } } catch (_) { /* sin base de datos: se sigue */ }
    }
    const guardado = masReciente(enMemoria, db);
    if (guardado) return resultado(guardado, 'cache', motivo);

    // 3) MET Norway (solo en los resúmenes de texto)
    if (convertirMet && c.met) {
      if (sim >= 3) throw new Error('Open-Meteo, el caché guardado y MET Norway no están disponibles (falla simulada)');
      try {
        const met = await cargarMetNorway({ plazoMs: PLAZO_MET_MS });
        const detalle = `Open-Meteo no respondió (${error.message}) y no hay datos guardados de menos de ${CACHE_MAX_HORAS} h${met.fallan ? `; MET Norway no respondió para ${met.fallan} municipio(s)` : ''}`;
        return resultado({ at: met.at, list: convertirMet(met) }, 'met', detalle, { fallanMet: met.fallan });
      } catch (errMet) { throw Object.assign(new Error(`${error.message}; sin datos guardados de menos de ${CACHE_MAX_HORAS} h; ${errMet.message}`), { status: error.status }); }
    }
    throw error;
  }

  /** Para el cron: consulta en vivo (con reintentos) y guarda en Neon; si algo falla, lanza el error (no usa caché). */
  cargar.refrescar = async (plazoMs = PLAZO_OPEN_METEO_MS) => {
    const inicio = Date.now();
    const list = await consultar(construirUrl(), validar, Math.min(plazoMs, PLAZO_OPEN_METEO_MS));
    estado.ultimoBueno = { at: Date.now(), list };
    const g = await guardarCache(clave, list, 'cron');
    if (!g) throw new Error('no hay base de datos configurada (falta DATABASE_URL)');
    estado.ultimoGuardadoMs = Date.now();
    return { clave, ms: Date.now() - inicio, ...g };
  };
  cargar.clave = clave;
  return cargar;
}

export const loadOpenMeteo = crearCargador('principal',
  () => `${BASE}?${coords()}&hourly=${HORARIAS.join(',')}&daily=${DIARIAS.join(',')}&timezone=${TZ}&past_days=1&forecast_days=5`,
  l => tieneArreglos(l, 'hourly') && tieneArreglos(l, 'daily'),
  metAFormatoPrincipal
);

// Ayer, hoy y mañana (72 h, hora de Sonora): de aquí salen temperaturas, lluvia horaria, viento, humedad y nubes.
export const loadOpenMeteoPronostico = crearCargador('pronostico',
  () => `${BASE}?${coords()}&hourly=${HORARIAS_PRONOSTICO.join(',')}&timezone=${TZ}&past_days=1&forecast_days=2`,
  l => tieneArreglos(l, 'hourly'),
  metAFormatoPronostico
);

// Un solo pedido con los tres modelos: cada variable llega con el sufijo del modelo (temperature_2m_max_icon_seamless).
// Hoy es el índice 0 de lo diario y las horas 0-23 de lo horario (día completo, hora de Sonora).
export const loadOpenMeteoModelos = crearCargador('modelos',
  () => `${BASE}?${coords()}&models=${MODELOS.map(m => m.id).join(',')}&daily=${DIARIAS_MODELOS.join(',')}&hourly=${HORARIAS_MODELOS.join(',')}&timezone=${TZ}&forecast_days=2`,
  l => tieneArreglos(l, 'daily') && tieneArreglos(l, 'hourly')
);

// Para la verificación: lo que pronostican hoy y mañana ICON, GFS, ECMWF y el best match en los 72 municipios.
export const loadOpenMeteoVerificacion = crearCargador('verificacion',
  () => `${BASE}?${coords()}&models=${[...MODELOS.map(m => m.id), 'best_match'].join(',')}&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_gusts_10m_max&timezone=${TZ}&forecast_days=2`,
  l => tieneArreglos(l, 'daily')
);

// Evapotranspiración de referencia (ET0 FAO-56, mm/día) de hoy y los 4 días siguientes, para el riego.
export const loadOpenMeteoRiego = crearCargador('riego',
  () => `${BASE}?${coords()}&daily=et0_fao_evapotranspiration&timezone=${TZ}&forecast_days=5`,
  l => tieneArreglos(l, 'daily') && Array.isArray(l.daily.et0_fao_evapotranspiration)
);

// Máximas de ICON, GFS y ECMWF (ayer y 5 días): solo se piden cuando best match no trae la máxima de algún municipio.
export const loadOpenMeteoRespaldoMax = crearCargador('respaldo_max',
  () => `${BASE}?${coords()}&models=${MODELOS.map(m => m.id).join(',')}&daily=temperature_2m_max&timezone=${TZ}&past_days=1&forecast_days=5`,
  l => tieneArreglos(l, 'daily')
);

// Neblina: horarios de hoy y mañana con best match, ICON, GFS y ECMWF (ICON y ECMWF no dan visibilidad).
export const HORARIAS_NEBLINA = ['visibility', 'weather_code', 'relative_humidity_2m', 'dew_point_2m', 'temperature_2m', 'wind_speed_10m'];
export const loadOpenMeteoNeblina = crearCargador('neblina',
  () => `${BASE}?${coords()}&hourly=${HORARIAS_NEBLINA.join(',')}&models=best_match,${MODELOS.map(m => m.id).join(',')}&timezone=${TZ}&forecast_days=2`,
  l => tieneArreglos(l, 'hourly')
);

// Corrida más reciente de cada modelo (hora de inicialización, UTC). Si no se puede leer, devuelve null para ese modelo.
export async function loadCorridasModelos() {
  return Promise.all(MODELOS.map(async m => {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 6000);
      const res = await fetch(`https://api.open-meteo.com/data/${m.meta}/static/meta.json`, { signal: ctrl.signal }).finally(() => clearTimeout(timer));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      if (!Number.isFinite(j.last_run_initialisation_time)) throw new Error('sin hora de corrida');
      return { ...m, corrida: new Date(j.last_run_initialisation_time * 1000).toISOString(), disponible: Number.isFinite(j.last_run_availability_time) ? new Date(j.last_run_availability_time * 1000).toISOString() : null, error: null };
    } catch (err) {
      return { ...m, corrida: null, disponible: null, error: err.name === 'AbortError' ? 'tiempo de espera agotado' : err.message };
    }
  }));
}

// Todas las consultas de Open-Meteo, por clave del caché: las refresca el cron de las 04:30 y 20:00 h.
export const CARGADORES = {
  principal: loadOpenMeteo, pronostico: loadOpenMeteoPronostico, modelos: loadOpenMeteoModelos, verificacion: loadOpenMeteoVerificacion,
  riego: loadOpenMeteoRiego, respaldo_max: loadOpenMeteoRespaldoMax, neblina: loadOpenMeteoNeblina
};

const horaTxt = ms => new Intl.DateTimeFormat('es-MX', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
const diaTxt = ms => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
/** Texto de aviso cuando los datos no son en vivo; null si lo son. Es el mismo en todos los resúmenes. */
export function avisoDatos(r, ahoraMs = Date.now()) {
  if (!r || !r.desdeCache) return null;
  if (r.origen === 'met') return 'Fuente de respaldo: MET Norway (sin comparación de modelos)';
  const t = Date.parse(r.datosDe);
  const dia = diaTxt(t) === diaTxt(ahoraMs) ? '' : ` del ${new Intl.DateTimeFormat('es-MX', { timeZone: TZ, day: 'numeric', month: 'short' }).format(new Date(t))}`;
  return `Datos guardados de las ${horaTxt(t)} h${dia}${r.motivo ? ` (la consulta en vivo a Open-Meteo falló ${r.motivo})` : ''}`;
}

// Para las pruebas locales.
export function _reiniciarOpenMeteo() { cargadores.forEach(e => { e.ultimoBueno = null; e.ultimoFallo = 0; e.ultimoMotivo = null; e.enCurso = null; e.respaldoDb = null; e.ultimoGuardadoMs = undefined; }); }
