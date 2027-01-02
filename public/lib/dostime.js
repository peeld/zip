// dostime.js: the dates old archive formats keep, as Dates. No DOM.

/** A DOS date and time, two 16-bit words, in ms. They say nothing of a time zone: they're read as local time. */
export function fromDos(date, time) {
  return new Date(
    1980 + (date >> 9), ((date >> 5) & 15) - 1, date & 31,
    time >> 11, (time >> 5) & 63, (time & 31) * 2
  ).getTime();
}

/** The same as a Date, or null if there's none (programs write 0, which has no month). */
export const dosDate = (date, time) => ((date >> 5) & 15 && date & 31 ? new Date(fromDos(date, time)) : null);

/** Seconds since 1970 as a Date, or null for 0. */
export const unixDate = (s) => (s ? new Date(s * 1000) : null);

/** A Windows FILETIME (two 32-bit halves: 100 ns ticks since 1601) as a Date, or null for 0. */
export const fileTime = (lo, hi) => (lo || hi ? new Date((hi * 2 ** 32 + lo) / 1e4 - 11644473600000) : null);
