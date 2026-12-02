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

const COUNTRY = /^(österreich|austria|deutschland|germany|schweiz|suisse|svizzera|switzerland|italien|italia|italy|frankreich|france|spanien|españa|spain)$/i;

/**
 * The AREA of a place, for everybody who is not in the group yet: „Wien,
 * 1. Bezirk“ of „Stephansplatz 3, 1010 Wien, Österreich“, „Graz“ of
 * „Herrengasse 1, 8010 Graz“, „Wien“ of „Café Kriemhild, Wien“. Never the
 * street or the venue — cards are read by people outside the group, and
 * with the address on them everyone knew where a group meets (Tina
 * 02.12.2026). The full address stays on the group's own page.
 *
 * When in doubt it returns '': a single free-text part is only shown when
 * it is one word without a digit („Wien“, „Graz“) — „Café Kriemhild“ or
 * „Stephansplatz 3“ alone could be the meeting point itself.
 */
export const placeArea = (location) => {
  const parts = String(location || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return '';
  for (const p of parts) {
    // Vienna: postal code 1XX0, XX = the district (1010 → 1, 1230 → 23).
    const vienna = p.match(/\b1(\d{2})0\s+(?:Wien|Vienna|Vienne|Viena)\b/i);
    if (vienna) {
      const district = Number(vienna[1]);
      if (district >= 1 && district <= 23) return `Wien, ${district}. Bezirk`;
      return 'Wien';
    }
  }
  for (const p of parts) {
    // „8010 Graz“, „80331 München“, „39100 Bolzano BZ“ → the city.
    const city = p.match(/^\d{4,5}\s+(\D+?)(?:\s+[A-Z]{2})?$/);
    if (city) return city[1].trim();
  }
  const named = parts.filter((p) => !COUNTRY.test(p));
  if (!named.length) return '';
  const last = named[named.length - 1];
  if (/\d/.test(last)) return '';
  if (named.length === 1 && /\s/.test(last)) return '';
  return last;
};

/**
 * The line under a card's member count: „18:00 · Wien, 6. Bezirk“, or
 * either part alone. Two cards of the same name on the same day — two
 * „Weihnachtsfeier“ on 3 Dec in the video — differ by time and area.
 */
export const timeAndPlace = (date, location, locale) =>
  [timeOfDay(date, locale), placeArea(location)].filter(Boolean).join(' · ');
