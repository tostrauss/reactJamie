import { describe, it, expect } from 'vitest';
import { firstPlacePart, placeArea, timeOfDay, timeAndPlace } from '../utils/place';

// Short place and time for narrow spots (test video 30.11.2026).
describe('utils/place', () => {
  it('firstPlacePart: the most specific part — venue, street or city', () => {
    expect(firstPlacePart('Obere Augartenstraße 46, 1020 Wien, Österreich')).toBe('Obere Augartenstraße 46');
    expect(firstPlacePart('Café Kriemhild, Mariahilfer Straße 21, 1060 Wien')).toBe('Café Kriemhild');
    expect(firstPlacePart('Wien, Österreich')).toBe('Wien');
    expect(firstPlacePart('  Wien ')).toBe('Wien');
    expect(firstPlacePart(null)).toBe('');
    expect(firstPlacePart(undefined)).toBe('');
  });

  it('timeOfDay: the wall clock tagged UTC; midnight means „no time“', () => {
    expect(timeOfDay('2026-12-03T18:00:00.000Z', 'de-DE')).toBe('18:00');
    expect(timeOfDay('2026-12-03T00:00:00.000Z', 'de-DE')).toBe('');
    expect(timeOfDay('2026-12-03', 'de-DE')).toBe('');
    expect(timeOfDay('kein Datum', 'de-DE')).toBe('');
    expect(timeOfDay(null, 'de-DE')).toBe('');
  });

  // Tina 02.12.2026: with the address on the cards everyone outside the
  // group knew where it meets.
  it('placeArea: the district in Vienna, else the city — never street or venue', () => {
    expect(placeArea('Stephansplatz 3, 1010 Wien, Österreich')).toBe('Wien, 1. Bezirk');
    expect(placeArea('Café Kriemhild, Mariahilfer Straße 21, 1060 Wien')).toBe('Wien, 6. Bezirk');
    expect(placeArea('Breitenfurter Straße 1, 1230 Vienna, Austria')).toBe('Wien, 23. Bezirk');
    expect(placeArea('Flughafen, 1300 Wien')).toBe('Wien');
    expect(placeArea('Herrengasse 1, 8010 Graz, Österreich')).toBe('Graz');
    expect(placeArea('Marienplatz 1, 80331 München, Deutschland')).toBe('München');
    expect(placeArea('Via Museo 1, 39100 Bolzano BZ, Italien')).toBe('Bolzano');
    expect(placeArea('Hauptplatz 5, 2700 Wiener Neustadt')).toBe('Wiener Neustadt');
    expect(placeArea('Café Kriemhild, Wien')).toBe('Wien');
    expect(placeArea('Wien, Österreich')).toBe('Wien');
    expect(placeArea('  Wien ')).toBe('Wien');
  });

  it('placeArea: nothing when the text could be the meeting point itself', () => {
    expect(placeArea('Café Kriemhild')).toBe('');
    expect(placeArea('Stephansplatz 3')).toBe('');
    expect(placeArea('Café Kriemhild, Mariahilfer Straße 21')).toBe('');
    expect(placeArea('Österreich')).toBe('');
    expect(placeArea(null)).toBe('');
    expect(placeArea(undefined)).toBe('');
  });

  it('timeAndPlace: „18:00 · Wien“, either part alone, or nothing', () => {
    expect(timeAndPlace('2026-12-03T18:00:00.000Z', 'Café Kriemhild, Wien', 'de-DE')).toBe('18:00 · Wien');
    expect(timeAndPlace('2026-12-03T00:00:00.000Z', 'Café Kriemhild, Mariahilfer Straße 21, 1060 Wien', 'de-DE')).toBe('Wien, 6. Bezirk');
    expect(timeAndPlace('2026-12-03T18:00:00.000Z', '', 'de-DE')).toBe('18:00');
    expect(timeAndPlace(null, null, 'de-DE')).toBe('');
  });
});
