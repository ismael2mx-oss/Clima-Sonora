import { loadSonoraFrio } from './_frio-data.js';
import { cargarNeblina, seccionNeblina, ventanaMadrugadaDeManana } from './_neblina.js';
import { avisoDatos } from './_openmeteo.js';
import { contexto } from './_contexto.js';
import { loadFrenteEstado, localStringToMs } from './_frente-data.js';
import { loadAvisosAz, textoAvisosAz } from './_nws.js';

const TZ = 'America/Hermosillo';
const SITE = 'https://clima-sonora-6fne.vercel.app';
// Estos resúmenes nunca se guardan en caché (ni en Vercel ni en el cliente): cada llamada se genera al momento.
const NO_CACHE = 'no-store, max-age=0';
const segundosSonora = d => new Intl.DateTimeFormat('es-MX', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'America/Hermosillo' }).format(d) + ' h';
const DROP_UMBRAL = 8; // °C, caída día a día para considerarse descenso fuerte de temperatura
const GUST_TOLVANERA = 50; // km/h
const RAIN_PROB_TOLVANERA = 30; // %, debajo de esto con racha fuerte se considera tolvanera
const FRENTE_DIRS = new Set(['N', 'NNO', 'NO', 'NNE', 'ONO']); // direcciones típicas tras un frente frío

const DIR16 = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSO', 'SO', 'OSO', 'O', 'ONO', 'NO', 'NNO'];
const dir16 = deg => Number.isFinite(deg) ? DIR16[Math.round(((deg % 360) + 360) % 360 / 22.5) % 16] : 'n/d';

const dateTimeFmt = new Intl.DateTimeFormat('es-MX', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TZ });
const shortFmt = new Intl.DateTimeFormat('es-MX', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TZ });
const dayFmt = new Intl.DateTimeFormat('es-MX', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
export const fmtFull = d => dateTimeFmt.format(d) + ' h';
const fmtShort = d => shortFmt.format(d) + ' h';
export const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const round1 = v => Number.isFinite(v) ? Math.round(v * 10) / 10 : null;
const t = v => Number.isFinite(v) ? `${round1(v)} °C` : 'sin dato';

function dayLabel(dias, k) {
  const label = cap(dayFmt.format(new Date(dias[k] + 'T12:00:00Z')));
  const tag = k === 0 ? ' (HOY)' : k === 1 ? ' (MAÑANA)' : '';
  return `${label}${tag}`;
}

function resumenPorDiaSection(frio) {
  const out = [];
  frio.dias.forEach((_, k) => {
    const idx = k + 1; // índice real en los arreglos (0 = ayer)
    const rows = frio.municipios
      .map(m => ({ name: m.municipio, tmin: m.tmin[idx] }))
      .filter(r => Number.isFinite(r.tmin));
    if (!rows.length) {
      out.push(`--- ${dayLabel(frio.dias, k)} ---`);
      out.push('Sin datos disponibles para este día.');
      out.push('');
      return;
    }
    rows.sort((a, b) => a.tmin - b.tmin);
    const avg = rows.reduce((s, r) => s + r.tmin, 0) / rows.length;
    const coldest = rows[0];
    const heladas = rows.filter(r => r.tmin < 0).length;
    const bajo5 = rows.filter(r => r.tmin < 5).length;

    out.push(`--- ${dayLabel(frio.dias, k)} ---`);
    out.push(`Promedio estatal de la mínima: ${t(avg)}`);
    out.push(`Municipio más frío: ${coldest.name} (${t(coldest.tmin)})`);
    out.push(`Municipios bajo 0 °C (helada): ${heladas} de ${rows.length}`);
    out.push(`Municipios bajo 5 °C: ${bajo5} de ${rows.length}`);
    out.push('');
  });
  return out.join('\n').trimEnd();
}

function minimasPorDiaSection(frio) {
  const out = [];
  frio.dias.forEach((_, k) => {
    const idx = k + 1;
    const rows = frio.municipios.map(m => ({
      name: m.municipio, tmin: m.tmin[idx], tmax: m.tmax[idx], feels: m.feels[idx]
    }));
    rows.sort((a, b) => (Number.isFinite(a.tmin) ? a.tmin : 999) - (Number.isFinite(b.tmin) ? b.tmin : 999));

    out.push(`--- ${dayLabel(frio.dias, k)} ---`);
    out.push('Municipios del más frío al menos frío (mínima; máxima; sensación térmica mínima):');
    rows.forEach((r, i) => {
      out.push(`${String(i + 1).padStart(3, ' ')}. ${r.name}: mín. ${t(r.tmin)}; máx. ${t(r.tmax)}; sensación mín. ${t(r.feels)}`);
    });
    out.push('');
  });
  return out.join('\n').trimEnd();
}

function frentesSection(frio) {
  // Con la fuente de respaldo (MET Norway) solo hay temperaturas de 2 o 3 días: decir "sin caídas" sería afirmar algo que no se pudo revisar.
  if (frio.origen === 'met') return '[Sin dato suficiente: la fuente de respaldo (MET Norway) solo trae temperaturas de hoy, mañana y a veces pasado mañana; no alcanza para evaluar descensos fuertes en 5 días.]';
  const out = [];
  let alguno = false;
  frio.dias.forEach((_, k) => {
    const idx = k + 1;
    const hits = [];
    frio.municipios.forEach(m => {
      const tmaxPrev = m.tmax[idx - 1], tmaxNow = m.tmax[idx];
      const tminPrev = m.tmin[idx - 1], tminNow = m.tmin[idx];
      const dMax = Number.isFinite(tmaxPrev) && Number.isFinite(tmaxNow) ? tmaxPrev - tmaxNow : null;
      const dMin = Number.isFinite(tminPrev) && Number.isFinite(tminNow) ? tminPrev - tminNow : null;
      const flagMax = dMax !== null && dMax >= DROP_UMBRAL;
      const flagMin = dMin !== null && dMin >= DROP_UMBRAL;
      if (!flagMax && !flagMin) return;
      const bits = [];
      if (flagMax) bits.push(`máxima ${t(tmaxPrev)} → ${t(tmaxNow)} (-${round1(dMax)} °C)`);
      if (flagMin) bits.push(`mínima ${t(tminPrev)} → ${t(tminNow)} (-${round1(dMin)} °C)`);
      const esFrente = FRENTE_DIRS.has(dir16(m.windDir[idx]));
      hits.push(`${m.municipio}: ${bits.join('; ')}${esFrente ? ' — posible frente frío' : ''}`);
    });
    if (hits.length) {
      alguno = true;
      out.push(`--- ${dayLabel(frio.dias, k)} ---`);
      out.push(...hits);
      out.push('');
    }
  });
  if (!alguno) return `Sin caídas de ${DROP_UMBRAL} °C o más de un día a otro en los próximos 5 días (según el pronóstico actual).`;
  return out.join('\n').trimEnd();
}

function vientoTag(gust, rainProb) {
  if (!Number.isFinite(gust) || gust < GUST_TOLVANERA) return '';
  if (Number.isFinite(rainProb) && rainProb >= RAIN_PROB_TOLVANERA) return 'viento fuerte';
  return 'posible tolvanera';
}

function vientoSection(frio) {
  const out = [];
  frio.dias.forEach((_, k) => {
    const idx = k + 1;
    const rows = frio.municipios
      .map(m => ({ name: m.municipio, gust: m.gust[idx], dir: m.windDir[idx], rainProb: m.rainProb[idx] }))
      .filter(r => Number.isFinite(r.gust))
      .sort((a, b) => b.gust - a.gust);

    out.push(`--- ${dayLabel(frio.dias, k)} ---`);
    if (!rows.length) {
      out.push('Sin datos de viento disponibles para este día.');
    } else {
      const tagged = rows.map(r => ({ ...r, tag: vientoTag(r.gust, r.rainProb) }));
      const tolvaneras = tagged.filter(r => r.tag === 'posible tolvanera').length;
      const fuertes = tagged.filter(r => r.tag === 'viento fuerte').length;
      out.push(`Municipios con racha de ${GUST_TOLVANERA} km/h o más: ${tolvaneras + fuertes} de ${rows.length} (posible tolvanera: ${tolvaneras} · viento fuerte con lluvia probable: ${fuertes})`);
      out.push(`"Posible tolvanera" = racha de ${GUST_TOLVANERA} km/h o más con menos de ${RAIN_PROB_TOLVANERA}% de probabilidad de lluvia. "Viento fuerte" = misma racha pero con ${RAIN_PROB_TOLVANERA}% o más de probabilidad de lluvia.`);
      out.push('Municipios de mayor a menor racha (racha máxima; dirección dominante):');
      tagged.forEach((r, i) => {
        out.push(`${String(i + 1).padStart(3, ' ')}. ${r.name}: ${round1(r.gust)} km/h, ${dir16(r.dir)}${r.tag ? ' — ' + r.tag : ''}`);
      });
    }
    out.push('');
  });
  return out.join('\n').trimEnd();
}

function nieveSection(frio) {
  // Si ninguna consulta trae nieve (por ejemplo, con la fuente de respaldo), no se puede decir que no habrá.
  if (!frio.municipios.some(m => m.snow.slice(1).some(Number.isFinite))) return '[Sin dato de nieve en esta consulta (la fuente usada no la incluye).]';
  const out = [];
  let alguna = false;
  frio.dias.forEach((_, k) => {
    const idx = k + 1;
    const rows = frio.municipios
      .map(m => ({ name: m.municipio, cm: m.snow[idx] }))
      .filter(r => Number.isFinite(r.cm) && r.cm > 0)
      .sort((a, b) => b.cm - a.cm);
    if (rows.length) {
      alguna = true;
      out.push(`--- ${dayLabel(frio.dias, k)} ---`);
      rows.forEach(r => out.push(`${r.name}: ${round1(r.cm)} cm`));
      out.push('');
    }
  });
  if (!alguna) return 'Sin nieve pronosticada en los próximos 5 días en ningún municipio (según Open-Meteo).';
  return out.join('\n').trimEnd();
}

// Avisos del NWS para los condados de Arizona que colindan con Sonora (y Maricopa): todos los tipos, no solo frío y viento.
// El cálculo vive en _nws.js y lo comparte /api/resumen-pronostico.
export async function loadAzAlerts() {
  return loadAvisosAz();
}

export function alertasSection(r) {
  return textoAvisosAz(r);
}

export const failure = (what, err) => `[No disponible: no se pudo consultar ${what}. Motivo: ${err && err.message ? err.message : 'error desconocido'}]`;

const fmtLat = v => Math.abs(v).toFixed(1) + '°' + (v >= 0 ? 'N' : 'S');
const fmtLon = v => Math.abs(v).toFixed(1) + '°' + (v >= 0 ? 'E' : 'O');
const fmtLocal = s => fmtShort(new Date(localStringToMs(s)));
export const horaSonora = iso => new Intl.DateTimeFormat('es-MX', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TZ }).format(new Date(iso));

export function avanceTexto(a) {
  const hacia = `hacia el ${a.rumboTxt} (rumbo ${a.rumbo}°)`;
  if (a.base !== 'comparacion') return `${hacia}; dirección inferida de la forma del frente (no hay análisis anterior del WPC disponible para medir la rapidez)`;
  const ref = `comparado con el análisis de las ${horaSonora(a.previoValido)} h de Sonora, ${a.previoHoras} h antes`;
  if (a.estado === 'casi_estacionario') return `casi estacionario (menos de 5 km/h; ${a.desplazKm} km en ${a.previoHoras} h), ${ref}`;
  if (a.estado === 'retrocede') return `retrocede (${hacia}) a ${a.velKmh} km/h, ${ref}`;
  return `${hacia} a ${a.velKmh} km/h (${a.desplazKm} km en ${a.previoHoras} h), ${ref}`;
}

// Aviso al inicio del texto cuando se usan datos guardados de Open-Meteo porque la consulta actual falló.
function avisoDatosGuardados(estado, frio) {
  const fuente = [estado?.senales, frio].find(x => x && x.desdeCache);
  if (!fuente) return null;
  const aviso = avisoDatos(fuente);
  return fuente.origen === 'met' ? `${aviso}. ${fuente.motivo}. Solo trae temperatura, humedad, viento y presión: rachas, nieve y probabilidad de lluvia aparecen como "sin dato" y los días 3 a 5 casi no tienen temperaturas.` : aviso;
}

const diaCorto = d => cap(dayFmt.format(new Date(d + 'T12:00:00Z')));
const listaNombres = arr => (arr.length ? `${arr.length} — ${arr.join(', ')}` : '0 — ninguno');

function frenteSection(e) {
  const L = [];
  if (e.simulacion) L.push('[SIMULACIÓN: la posición del frente es un ejemplo ficticio para probar el sistema; no es real.]');

  if (!e.smn.ok) {
    L.push(`- Oficial SMN: no disponible (${e.smn.error})`);
  } else {
    if (!e.smn.frentes.length) {
      L.push('- Oficial SMN: Sin frente frío anunciado por el SMN');
    } else {
      e.smn.frentes.forEach((f, i) => {
        const cuando = f.emitido ? `${fmtFull(new Date(f.emitido))} hora de Sonora` : 'fecha no disponible';
        L.push(`${i === 0 ? '- Oficial SMN: ' : '  '}Frente frío núm. ${f.numero} (aviso${f.noAviso ? ' No. ' + f.noAviso : ''} del ${cuando}; ${f.fuente})`);
        L.push(`    "${f.frase}"`);
      });
    }
    const caidas = e.smn.paginas.filter(p => !p.ok);
    if (caidas.length) L.push(`  (No se pudo leer ${caidas.map(p => `"${p.nombre}": ${p.error}`).join('; ')}; se usaron solo las páginas disponibles.)`);
  }

  if (!e.wpc.ok) {
    L.push(`- Posición WPC: no disponible (${e.wpc.error})`);
  } else {
    const w = e.wpc;
    const analisis = w.valido ? `análisis válido ${fmtFull(new Date(w.valido))}` : 'hora del análisis no disponible';
    const horas = w.valido ? Math.round((Date.now() - Date.parse(w.valido)) / 3600000) : null;
    const viejo = horas !== null && horas > 9 ? `, con ${horas} h de antigüedad` : '';
    L.push(`- Posición WPC (${analisis}${viejo}; ${w.fuente === 'simulación' ? 'SIMULACIÓN' : 'boletín codificado de frentes de superficie, WPC/NOAA'}):`);
    if (w.previo) L.push(`    (Análisis anterior usado para medir el avance: válido ${fmtFull(new Date(w.previo.valido))}, ${w.previo.horas} h antes; archivo de IEM/Iowa State.)`);
    if (w.elementos.length) {
      L.push(`    Frentes y vaguadas a 600 km o menos de Sonora: ${w.elementos.length} (de ${w.totalElementos} en el boletín de Norteamérica)`);
      w.elementos.forEach((x, i) => {
        L.push(`    ${i + 1}. ${cap(x.tipoEs)}: ${x.distCajaKm === 0 ? 'cruza Sonora' : `a ${x.distCajaKm} km de Sonora`}`);
        L.push(`       Puntos (${x.puntos.length}, en el orden del boletín): ${x.puntos.map(p => `${fmtLat(p[0])} ${fmtLon(p[1])}`).join(' → ')}`);
        if (x.avance) L.push(`       Avance: ${avanceTexto(x.avance)}`);
      });
    } else if (w.masCercano) {
      L.push(`    Sin frentes ni vaguadas a 600 km o menos de Sonora; el más cercano es ${w.masCercano.tipoEs} a ${w.masCercano.distKm} km (cerca de ${fmtLat(w.masCercano.lat)} ${fmtLon(w.masCercano.lon)}), entre ${w.totalElementos} elementos del boletín.`);
    } else {
      L.push('    El boletín no trae frentes ni vaguadas.');
    }
    L.push('    (La clasificación de municipios usa solo los frentes fríos a 300 km o menos de Sonora. Si la cabecera municipal queda más allá del primer o del último punto del frente, no se clasifica como "ya pasó" ni por el lado de la línea: se usa la distancia al extremo más cercano; a más de 300 km es "Sin influencia cercana" y a 300 km o menos es "Se acerca" solo si el frente avanza hacia el municipio.)');
  }
  (e.notas || []).forEach(n => L.push(`- Nota: ${n}`));

  const g = e.grupos;
  const total = e.municipios.length;
  const suma = g.encima.length + g.seAcerca.length + g.yaPaso.length + g.paso.length + g.aire.length + g.sinSenal.length + g.sinDatos.length;
  L.push(`- Municipios afectados (clasificación de los ${total}, cada uno en una sola categoría):`);
  // La distancia al frente frío más cercano se mide desde las coordenadas de la cabecera municipal.
  const conKm = cat => e.municipios.filter(m => m.categoria === cat).sort((a, b) => a.wpc.distKm - b.wpc.distKm).map(m => `${m.municipio} (${m.wpc.distKm} km)`);
  L.push(`    Frente encima (WPC, a menos de 50 km de la cabecera municipal): ${listaNombres(conKm('encima'))}`);
  L.push(`    Se acerca (WPC, a 50-300 km de la cabecera municipal, sin pasar): ${listaNombres(conKm('se_acerca'))}`);
  L.push(`    Ya pasó (WPC): ${listaNombres(g.yaPaso)}`);

  if (!e.senales.ok) {
    L.push(`    Paso de frente probable y aire más seco/fresco: no disponible (${e.senales.error})`);
  } else {
    if (e.senales.desdeCache) L.push(`    (Señales calculadas con: ${avisoDatos(e.senales)}.)`);
    L.push(`    Paso de frente probable (subida de presión obligatoria y 3 de 4 señales; próximas 72 h, hora de Sonora): ${g.paso.length} municipio(s) en ${e.eventos.length} evento(s)`);
    if (!e.eventos.length) L.push('      Ningún municipio cumple los criterios.');
    e.eventos.forEach(ev => {
      L.push(`      Evento ${ev.numero} (${fmtLocal(ev.desde)} a ${fmtLocal(ev.hasta)}): ${ev.municipios.length} municipio(s)${ev.etiqueta ? ` — ${ev.etiqueta}` : ''}${ev.nota ? ` — Nota: ${ev.nota}` : ''}`);
      ev.municipios.forEach(m => L.push(`        ${m.municipio}: ${fmtLocal(m.estimado)} — ${m.nSenales} de 4 señales: ${m.senales.map(s => s.texto).join('; ')}`));
    });

    const aire = e.municipios.filter(m => m.categoria === 'aire').sort((a, b) => a.aire.estimado.localeCompare(b.aire.estimado));
    L.push(`    Aire más seco/fresco (2 señales, o 3 sin subida de presión; no es paso de frente): ${aire.length ? aire.length : '0 — ninguno'}`);
    const porDia = new Map();
    aire.forEach(m => { const d = m.aire.estimado.slice(0, 10); porDia.set(d, [...(porDia.get(d) || []), `${m.municipio} (${m.aire.estimado.slice(11, 16)} h)`]); });
    porDia.forEach((items, d) => L.push(`      ${diaCorto(d)}: ${items.join(', ')}`));
  }
  L.push(`    Sin influencia cercana (ningún frente a 300 km o menos avanza hacia el municipio y no hay señales de Open-Meteo): ${listaNombres(g.sinSenal)}`);
  const faltan = [!e.senales.ok ? 'Open-Meteo' : null, !e.wpc.ok ? 'WPC' : null].filter(Boolean).join(' y ');
  L.push(`    Sin datos${g.sinDatos.length ? ` (no se pudieron clasificar por falta de ${faltan})` : ''}: ${listaNombres(g.sinDatos)}`);
  L.push(`    Suma de categorías: ${suma} de ${total}${suma === total ? '' : ' (REVISAR: no coincide)'}`);

  if (e.senales.ok) {
    L.push('  Criterios: señales = viento del N/NO/NE sostenido 3 h, subida de presión de más de 3 hPa en 12 h (obligatoria para paso de frente), baja del punto de rocío de más de 5 °C en 12 h y baja de temperatura de 5 °C o más; cada una se confirma contra la misma hora del día anterior para descartar el ciclo día-noche. Eventos: se ordenan los pasos estimados de todos los municipios por hora y se abre un evento nuevo cuando hay más de 18 h entre un paso y el siguiente; un evento con menos de 5 municipios es "señal aislada (baja confianza)". "Orden inconsistente": la mediana de los municipios del sur (lat. 28° o menos) llega más de 12 h antes que la de los del norte (lat. 30° o más).');
  }
  return L.join('\n');
}

export async function buildResumenFrio({ simular = false } = {}) {
  const [estadoR, frioR, azR, neblinaR] = await Promise.allSettled([loadFrenteEstado({ simular }), loadSonoraFrio(), loadAzAlerts(), cargarNeblina()]);

  const parts = [];
  const now = new Date();
  const aviso = avisoDatosGuardados(estadoR.status === 'fulfilled' ? estadoR.value : null, frioR.status === 'fulfilled' ? frioR.value : null);
  if (aviso) parts.push(aviso, '');
  parts.push('RESUMEN DE FRENTES FRÍOS, HELADAS Y VIENTO EN SONORA');
  parts.push(`Generado: ${fmtFull(now)} (hora de Sonora, UTC-7), a las ${segundosSonora(now)}`);
  parts.push('Fuentes: Servicio Meteorológico Nacional (texto oficial), WPC/NOAA (posición de frentes), Open-Meteo (temperatura, viento, presión, nieve; 72 municipios) y National Weather Service (avisos de Arizona). Datos consultados al momento de generar este resumen (sin caché).');
  parts.push(`Versión visual: ${SITE}/frio.html`);
  parts.push('');

  const sep = '==================================================';

  parts.push(sep, 'ESTADO DEL FRENTE FRÍO', sep);
  parts.push(estadoR.status === 'rejected' ? failure('el estado del frente frío', estadoR.reason) : frenteSection(estadoR.value));
  parts.push('');

  if (frioR.status === 'rejected') {
    parts.push(sep, 'RESUMEN POR DÍA', sep, failure('los datos de Open-Meteo', frioR.reason), '');
    parts.push(sep, 'TEMPERATURAS MÍNIMAS POR DÍA (72 MUNICIPIOS)', sep, failure('los datos de Open-Meteo', frioR.reason), '');
    parts.push(sep, 'DESCENSO FUERTE DE TEMPERATURA', sep, failure('los datos de Open-Meteo', frioR.reason), '');
    parts.push(sep, 'VIENTO', sep, failure('los datos de Open-Meteo', frioR.reason), '');
    parts.push(sep, 'NIEVE EN LA SIERRA', sep, failure('los datos de Open-Meteo', frioR.reason), '');
  } else {
    const frio = frioR.value;
    parts.push(sep, 'RESUMEN POR DÍA', sep, resumenPorDiaSection(frio), '');
    parts.push(sep, 'TEMPERATURAS MÍNIMAS POR DÍA (72 MUNICIPIOS)', sep, minimasPorDiaSection(frio), '');
    parts.push(sep, `DESCENSO FUERTE DE TEMPERATURA (caída de ${DROP_UMBRAL} °C o más de un día a otro)`, sep, frentesSection(frio), '');
    parts.push(sep, 'VIENTO', sep, vientoSection(frio), '');
    parts.push(sep, 'NIEVE EN LA SIERRA', sep, nieveSection(frio), '');
  }

  const neblina = seccionNeblina(neblinaR.value, ventanaMadrugadaDeManana(now.getTime()));
  parts.push(sep, neblina.titulo, sep, neblina.texto, '');

  parts.push(sep, 'AVISOS DE ARIZONA (NATIONAL WEATHER SERVICE)', sep);
  parts.push(azR.status === 'rejected' ? failure('los avisos activos del NWS para Arizona', azR.reason) : alertasSection(azR.value));
  parts.push('');

  const text = parts.join('\n');
  // Nada que traiga "No disponible", un error o datos guardados se deja en caché.
  const ok = estadoR.status === 'fulfilled' && !estadoR.value.hayError && frioR.status === 'fulfilled' && !frioR.value.desdeCache && azR.status === 'fulfilled' && !/no disponible/i.test(text);
  return { text, ok };
}

// El plan Hobby de Vercel permite 12 funciones: /api/resumen-pronostico (y /api/resumen-pronostico/<lo-que-sea>) llega
// aquí mediante una reescritura de vercel.json (?tipo=pronostico) en vez de tener su propia función.
async function respondResumenPronostico(req, res) {
  try {
    const { buildResumenPronostico } = await import('./_resumen-pronostico.js');
    const { text, ok } = await buildResumenPronostico();
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    // Con una fuente caída o datos guardados la respuesta no se guarda en caché.
    res.setHeader('Cache-Control', NO_CACHE);
    res.status(200).send(text);
  } catch (err) {
    res.setHeader('Cache-Control', NO_CACHE);
    // Nunca se responde con un error de servidor vacío: se devuelve texto que explica qué falló (y no se guarda en caché).
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.status(200).send(`RESUMEN DE DATOS PARA EL PRONÓSTICO GENERAL DE LA MAÑANA — SONORA\n\n[ERROR INTERNO: no se pudo armar el resumen. Motivo: ${err && err.message ? err.message : 'error desconocido'}.]\nVuelve a intentar con otro segmento final en la URL; si persiste, revisa los registros (logs) de Vercel.`);
  }
}

// Verificación de pronósticos (texto) y tareas automáticas. También entran por esta función por el límite de 12 de Vercel Hobby:
// /api/verificacion y /api/cron/<tarea> son reescrituras de vercel.json (?tipo=verificacion, ?tipo=cron-pronostico, etc.).
async function respondVerificacion(req, res) {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', NO_CACHE);
  try {
    const { textoVerificacion } = await import('./_verif-calc.js');
    res.status(200).send(await textoVerificacion({ muestra: String(req.query?.muestra || '') === '1' }));
  } catch (err) {
    res.status(200).send(`VERIFICACIÓN DE PRONÓSTICOS — SONORA\n\n[No disponible: error al armar el reporte: ${err && err.message ? err.message : 'error desconocido'}]`);
  }
}

async function respondCron(req, res, tarea) {
  res.setHeader('Cache-Control', NO_CACHE);
  try {
    const cron = await import('./_verif-cron.js');
    const aut = cron.autorizacion(req);
    if (!aut.ok) { res.status(aut.codigo).json({ estado: 'rechazado', mensaje: aut.mensaje }); return; }
    const q = req.query || {};
    const ua = String((req.headers && req.headers['user-agent']) || '');
    const disparo = /vercel-cron/i.test(ua) ? 'Vercel Cron' : /^curl/i.test(ua) ? 'GitHub Actions' : 'manual';
    let r;
    if (tarea === 'pronostico') r = await cron.tareaPronostico({ forzar: String(q.forzar || '') === '1', disparo });
    else if (tarea === 'observaciones') r = await cron.tareaObservaciones({ fecha: q.fecha ? String(q.fecha) : undefined, disparo });
    else if (tarea === 'cache-openmeteo') r = await cron.tareaCacheOpenMeteo({ disparo });
    else if (tarea === 'horas-frio') r = await (await import('./_horas-frio.js')).tareaHorasFrio({ disparo });
    else if (tarea === 'historico') r = await cron.tareaHistorico({ dias: q.dias ? Number(q.dias) : undefined });
    else { res.status(404).json({ estado: 'desconocida', mensaje: `Tarea desconocida: ${tarea}` }); return; }
    // Un error total devuelve 500 para que GitHub Actions marque la ejecución como fallida y avise por correo.
    res.status(r.estado === 'error' ? 500 : 200).json(r);
  } catch (err) {
    res.status(500).json({ estado: 'error', mensaje: err && err.message ? err.message : 'error desconocido' });
  }
}

// /api/resumen-lluvia: lista fija del día, próximas horas y 5 días por municipio (texto plano), también por reescritura.
async function respondResumenLluvia(req, res) {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', NO_CACHE);
  try {
    const { buildResumenLluvia } = await import('./_resumen-lluvia.js');
    const { text } = await buildResumenLluvia();
    res.status(200).send(text);
  } catch (err) {
    res.status(200).send(`LLUVIA POR MUNICIPIO — SONORA\n\n[ERROR INTERNO: no se pudo armar el resumen. Motivo: ${err && err.message ? err.message : 'error desconocido'}.]`);
  }
}

// /api/resumen-campo: horas frío, heladas y riego (texto plano), también por reescritura.
async function respondResumenCampo(req, res) {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', NO_CACHE);
  try {
    const { buildResumenCampo } = await import('./_resumen-campo.js');
    const { text } = await buildResumenCampo();
    res.status(200).send(text);
  } catch (err) {
    res.status(200).send(`PRONÓSTICO PARA EL CAMPO — SONORA

[ERROR INTERNO: no se pudo armar el resumen. Motivo: ${err && err.message ? err.message : 'error desconocido'}.]`);
  }
}

const DESCRIPCION_FALLA = {
  1: 'Open-Meteo en vivo "falla": se usa el caché guardado en Neon (si hay uno de menos de 18 horas)',
  2: 'Open-Meteo en vivo y el caché "fallan": se usa MET Norway',
  3: 'Open-Meteo, el caché y MET Norway "fallan": las secciones dicen "No disponible"'
};

// Punto de entrada de los resúmenes de texto. ?simular_falla=1|2|3 prueba el modo de falla (ver DESCRIPCION_FALLA) sin esperar a que Open-Meteo falle de verdad.
export async function respondResumenFrio(req, res) {
  const tipo = String(req.query?.tipo || '');
  const esResumen = !(tipo === 'verificacion' || tipo.startsWith('cron-'));
  const pedido = req.query && req.query.simular_falla;
  const nivel = esResumen && pedido !== undefined ? Math.min(3, Math.max(0, Number.isNaN(parseInt(pedido, 10)) ? 1 : parseInt(pedido, 10))) : 0;
  if (nivel) {
    const enviar = res.send.bind(res);
    res.send = t => enviar(`[MODO DE PRUEBA: simular_falla=${nivel}. ${DESCRIPCION_FALLA[nivel]}. Estos datos NO son del funcionamiento normal.]\n\n${t}`);
  }
  // En los resúmenes se permite MET Norway como último respaldo; en la verificación y los cron no.
  return contexto.run({ simularFalla: nivel, met: esResumen }, () => responderTipo(req, res, tipo));
}

async function responderTipo(req, res, tipo) {
  if (tipo === 'campo') return respondResumenCampo(req, res);
  if (tipo === 'pronostico') return respondResumenPronostico(req, res);
  if (tipo === 'lluvia') return respondResumenLluvia(req, res);
  if (tipo === 'verificacion') return respondVerificacion(req, res);
  if (tipo.startsWith('cron-')) return respondCron(req, res, tipo.slice(5));
  try {
    const simular = String(req.query?.simular || '') === '1';
    const { text, ok } = await buildResumenFrio({ simular });
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    // Si alguna fuente falló (o es una simulación), la respuesta no se guarda en caché.
    res.setHeader('Cache-Control', NO_CACHE);
    res.status(200).send(text);
  } catch (err) {
    res.setHeader('Cache-Control', NO_CACHE);
    res.status(502).send(`No se pudo generar el resumen de frío. Motivo: ${err.message || 'error desconocido'}`);
  }
}

export default respondResumenFrio;
