import { AsyncLocalStorage } from 'node:async_hooks';

// Contexto de la petición en curso (sin pasar parámetros por todas las funciones):
//   simularFalla: 0 = normal; 1 = Open-Meteo en vivo "falla" (se usa el caché de Neon); 2 = además no hay caché (se usa MET Norway);
//                 3 = además MET Norway "falla" (la sección dice "No disponible"). Solo para probar el modo de falla.
//   met: true = en esta petición se puede usar MET Norway como último respaldo (solo los resúmenes de texto).
export const contexto = new AsyncLocalStorage();
export const ctx = () => contexto.getStore() || {};

/** Ejecuta `fn` sin permitir MET Norway (lo que necesita series largas y pasadas, como las señales del frente, no sirve con ese respaldo). */
export const sinMet = fn => contexto.run({ ...ctx(), met: false }, fn);
