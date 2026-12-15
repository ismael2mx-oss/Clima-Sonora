import { gzipSync, gunzipSync } from 'node:zlib';
import { consultar, asegurarEsquema, insertarFilas, hayBaseDeDatos } from './_db.js';

// Caché de las respuestas de Open-Meteo en Neon: una fila por consulta (clave) y momento de guardado.
// Las guarda el cron de las 04:30 y 20:00 h (hora de Sonora) y, de paso, cualquier consulta en vivo que salga bien
// si el último guardado tiene más de 3 horas. Si Open-Meteo falla, los resúmenes leen la más reciente de menos de 18 horas.
export const CACHE_MAX_HORAS = 18;
const CONSERVAR_HORAS = 48;

const COLUMNAS = ['clave', 'guardado_en', 'origen', 'bytes', 'datos'];

export async function guardarCache(clave, list, origen = 'consulta', ahoraMs = Date.now()) {
  if (!hayBaseDeDatos()) return null;
  await asegurarEsquema();
  const texto = JSON.stringify(list);
  const datos = gzipSync(Buffer.from(texto)).toString('base64'); // JSON de 72 municipios: ~0.5 MB; comprimido pesa ~6 veces menos
  const guardado = new Date(ahoraMs).toISOString();
  await insertarFilas('cache_openmeteo', COLUMNAS, [[clave, guardado, origen, texto.length, datos]], ['clave', 'guardado_en'], 'ignorar');
  // Se conservan solo las últimas 48 horas de cada consulta.
  await consultar('DELETE FROM cache_openmeteo WHERE clave = $1 AND guardado_en < $2', [clave, new Date(ahoraMs - CONSERVAR_HORAS * 3600000).toISOString()]);
  return { guardado, bytes: texto.length, comprimido: datos.length };
}

/** El guardado más reciente de la consulta, si tiene menos de `maxHoras` horas: { list, guardadoEn (ms) }. */
export async function leerCache(clave, maxHoras = CACHE_MAX_HORAS, ahoraMs = Date.now()) {
  if (!hayBaseDeDatos()) return null;
  await asegurarEsquema();
  const desde = new Date(ahoraMs - maxHoras * 3600000).toISOString();
  const f = await consultar('SELECT guardado_en, datos FROM cache_openmeteo WHERE clave = $1 AND guardado_en >= $2 ORDER BY guardado_en DESC LIMIT 1', [clave, desde]);
  if (!f[0]) return null;
  const list = JSON.parse(gunzipSync(Buffer.from(f[0].datos, 'base64')).toString('utf8'));
  return { list, guardadoEn: Date.parse(f[0].guardado_en) };
}

export async function ultimoGuardado(clave) {
  if (!hayBaseDeDatos()) return null;
  await asegurarEsquema();
  const f = await consultar('SELECT MAX(guardado_en) AS m FROM cache_openmeteo WHERE clave = $1', [clave]);
  return f[0] && f[0].m ? Date.parse(f[0].m) : null;
}

/** Resumen de lo que hay guardado (para /api/verificacion y las pruebas). */
export async function resumenCache() {
  if (!hayBaseDeDatos()) return [];
  await asegurarEsquema();
  return consultar('SELECT clave, COUNT(*) AS n, MAX(guardado_en) AS ultimo, MAX(bytes) AS bytes FROM cache_openmeteo GROUP BY clave ORDER BY clave');
}
