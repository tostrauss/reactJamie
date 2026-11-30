// Short forms of a place and a time for the narrow spots of cards and lists
// (test video 30.11.2026).
//
// A location is free text or a Google address: „Obere Augartenstraße 46,
// 1020 Wien, Österreich“, „Café Kriemhild, Mariahilfer Straße 21, 1060
// Wien“, „Wien, Österreich“, „Wien“. Its first part is the most specific
// one — the venue, the street or the city — and the one that tells two
// places apart.

/** „Café Kriemhild“ of „Café Kriemhild, Mariahilfer Straße 21, 1060 Wien“; „Wien“ of „Wien, Österreich“. */
export const firstPlacePart = (location) => String(location || '').split(',')[0].trim();

/**
 * „18:00“ — when the date carries a time. `date` is the stored Vienna wall
 * clock tagged UTC (the contract in utils/recurrence.js); a meetup without a
 * time is stored at midnight („Uhrzeit im Chat“) and gets none.
 */
export const timeOfDay = (date, locale) => {
  if (!date) return '';
  const d = date instanceof Date ? date : new Date(date);
  if (isNaN(d.getTime())) return '';
  if (d.getUTCHours() === 0 && d.getUTCMinutes() === 0) return '';
  return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
};

/**
 * The line under a card's member count: „18:00 · Café Kriemhild“, or the
 * place alone. Two cards of the same name on the same day — two
 * „Weihnachtsfeier“ on 3 Dec in the video — differ here.
 */
export const timeAndPlace = (date, location, locale) =>
  [timeOfDay(date, locale), firstPlacePart(location)].filter(Boolean).join(' · ');
