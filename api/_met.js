import { MUNICIPIOS } from './_municipios.js';

// Fuente de respaldo: MET Norway (api.met.no, locationforecast/2.0/compact). Solo se usa cuando Open-Meteo falla y no hay
// caché guardado de menos de 18 horas. Entrega temperatura, humedad, nubes, viento (m/s), dirección, presión y lluvia por hora;
// NO trae rachas, probabilidad de lluvia, código de tiempo ni visibilidad: eso queda "sin dato" (null), nunca en cero.
// Sus datos se convierten a la misma forma que las respuestas de Open-Meteo para que los resúmenes los lean igual.
// Es un solo modelo, por eso se indica "sin comparación de modelos".

const URL_MET = 'https://api.met.no/weatherapi/locationforecast/2.0/compact';
// MET Norway pide un User-Agent que identifique la aplicación (con una dirección web de contacto).
const USER_AGENT = 'clima-sonora/1.0 (+https://clima-sonora-6fne.vercel.app)';
export const NOMBRE_MET = 'MET Norway';
export const AVISO_MET = 'Fuente de respaldo: MET Norway (sin comparación de modelos)';

const HORA = 3600000, DESFASE = 7 * HORA; // Sonora = UTC-7 todo el año
const finito = v => v !== null && v !== undefined && Number.isFinite(v);
const num = v => (finito(v) ? v : null);

// ---------- descarga: un pedido por municipio, varios a la vez ----------
async function pedirMunicipio(m, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${URL_MET}?lat=${m.lat.toFixed(4)}&lon=${m.lon.toFixed(4)}`, { signal: ctrl.signal, headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(t); }
}

export function parsearMet(json) {
  const ts = json?.properties?.timeseries;
  if (!Array.isArray(ts) || !ts.length) throw new Error('respuesta incompleta de MET Norway');
  const pasos = ts.map(x => {
    const d = x.data?.instant?.details || {};
    return { t: Date.parse(x.time), temp: num(d.air_temperature), rh: num(d.relative_humidity), nubes: num(d.cloud_area_fraction), viento: num(d.wind_speed), dir: num(d.wind_from_direction), pres: num(d.air_pressure_at_sea_level), lluvia1h: num(x.data?.next_1_hours?.details?.precipitation_amount) };
  }).filter(p => Number.isFinite(p.t));
  return { pasos, elevacion: num(json?.geometry?.coordinates?.[2]) };
}

/** Pide los 72 municipios con un plazo total. Los que no respondan quedan en null (sin dato). Lanza error solo si no llega ninguno. */
export async function cargarMetNorway({ plazoMs = 8000, concurrencia = 10 } = {}) {
  const inicio = Date.now();
  const datos = new Array(MUNICIPIOS.length).fill(null);
  let siguiente = 0, ultimoError = null;
  const trabajar = async () => {
    while (siguiente < MUNICIPIOS.length) {
      const i = siguiente++;
      for (let intento = 0; intento < 2; intento++) {
        const restante = plazoMs - (Date.now() - inicio);
        if (restante < 800) return;
        try { datos[i] = parsearMet(await pedirMunicipio(MUNICIPIOS[i], Math.min(5000, restante))); break; }
        catch (err) { ultimoError = err.name === 'AbortError' ? new Error('tiempo de espera agotado') : err; if (intento === 0) await new Promise(r => setTimeout(r, 400)); }
      }
    }
  };
  await Promise.all(Array.from({ length: concurrencia }, trabajar));
  const llegaron = datos.filter(Boolean).length;
  if (!llegaron) throw new Error(`MET Norway no respondió${ultimoError ? ` (${ultimoError.message})` : ''}`);
  return { datos, fallan: MUNICIPIOS.length - llegaron, at: Date.now() };
}

// ---------- conversión a la forma de Open-Meteo (hora de Sonora) ----------
const localISO = ms => new Date(ms - DESFASE).toISOString().slice(0, 16);
const medianocheLocal = ms => { const d = new Date(ms - DESFASE); d.setUTCHours(0, 0, 0, 0); return d.getTime() + DESFASE; };
const nulos = n => new Array(n).fill(null);
const redondea = (v, d = 1) => (finito(v) ? Math.round(v * 10 ** d) / 10 ** d : null);

export function puntoDeRocio(T, RH) {
  if (!finito(T) || !finito(RH) || RH <= 0) return null;
  const g = Math.log(RH / 100) + (17.62 * T) / (243.12 + T);
  return 243.12 * g / (17.62 - g);
}

/** Serie por hora: solo hay valor en las horas que MET Norway da (cada hora al inicio; luego cada 6 h); el resto queda null. */
function serieHoraria(pasos, inicioMs, n, f) {
  const porHora = new Map(pasos.map(p => [p.t, p]));
  return Array.from({ length: n }, (_, i) => { const p = porHora.get(inicioMs + i * HORA); return p ? redondea(f(p)) : null; });
}
const horasLocales = (inicioMs, n) => Array.from({ length: n }, (_, i) => localISO(inicioMs + i * HORA).slice(0, 13) + ':00');

/** Mismo formato que loadOpenMeteoPronostico: ayer, hoy y mañana por hora (72 h). */
export function metAFormatoPronostico(met, ahoraMs = Date.now()) {
  const inicio = medianocheLocal(ahoraMs) - 24 * HORA, n = 72;
  const time = horasLocales(inicio, n);
  return met.datos.map(d => {
    const p = d ? d.pasos : [];
    return {
      elevation: d ? d.elevacion : null,
      hourly: {
        time,
        temperature_2m: serieHoraria(p, inicio, n, x => x.temp),
        relative_humidity_2m: serieHoraria(p, inicio, n, x => x.rh),
        cloud_cover: serieHoraria(p, inicio, n, x => x.nubes),
        precipitation: serieHoraria(p, inicio, n, x => x.lluvia1h),
        precipitation_probability: nulos(n),   // MET Norway no la da
        weather_code: nulos(n),                 // tampoco
        wind_speed_10m: serieHoraria(p, inicio, n, x => (finito(x.viento) ? x.viento * 3.6 : null)), // m/s -> km/h
        wind_gusts_10m: nulos(n),               // MET Norway (compact) no trae rachas
        wind_direction_10m: serieHoraria(p, inicio, n, x => x.dir)
      }
    };
  });
}

/** Mismo formato que loadOpenMeteo: ayer y 5 días. Solo lleva lo que MET Norway sí da; máxima y mínima diarias solo cuando hay horas suficientes. */
export function metAFormatoPrincipal(met, ahoraMs = Date.now()) {
  const inicio = medianocheLocal(ahoraMs) - 24 * HORA, dias = 6, n = dias * 24;
  const time = horasLocales(inicio, n);
  const fechas = Array.from({ length: dias }, (_, k) => localISO(inicio + k * 24 * HORA).slice(0, 10));
  return met.datos.map(d => {
    const p = d ? d.pasos : [];
    const porHora = new Map(p.map(x => [x.t, x.temp]));
    const tmax = nulos(dias), tmin = nulos(dias);
    for (let k = 0; k < dias; k++) {
      const base = inicio + k * 24 * HORA;
      const del = h0 => Array.from({ length: 8 }, (_, j) => porHora.get(base + (h0 + j) * HORA)).filter(finito);
      const todas = Array.from({ length: 24 }, (_, h) => porHora.get(base + h * HORA)).filter(finito);
      // La máxima exige al menos 6 de las 8 horas de 11:00 a 18:00; la mínima, 6 de las 8 de 02:00 a 09:00 (después de eso, el día es de 6 en 6 horas y no alcanza).
      if (del(11).length >= 6) tmax[k] = redondea(Math.max(...todas));
      if (del(2).length >= 6) tmin[k] = redondea(Math.min(...todas));
    }
    return {
      elevation: d ? d.elevacion : null,
      hourly: {
        time,
        temperature_2m: serieHoraria(p, inicio, n, x => x.temp),
        dew_point_2m: serieHoraria(p, inicio, n, x => puntoDeRocio(x.temp, x.rh)),
        pressure_msl: serieHoraria(p, inicio, n, x => x.pres),
        wind_direction_10m: serieHoraria(p, inicio, n, x => x.dir)
      },
      daily: {
        time: fechas,
        temperature_2m_max: tmax, temperature_2m_min: tmin,
        apparent_temperature_min: nulos(dias), wind_gusts_10m_max: nulos(dias), wind_direction_10m_dominant: nulos(dias),
        snowfall_sum: nulos(dias), precipitation_probability_max: nulos(dias), precipitation_sum: nulos(dias)
      }
    };
  });
}
