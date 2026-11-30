import { describe, it, expect } from 'vitest';
import { firstPlacePart, timeOfDay, timeAndPlace } from '../utils/place';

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

  it('timeAndPlace: „18:00 · Café Kriemhild“, either part alone, or nothing', () => {
    expect(timeAndPlace('2026-12-03T18:00:00.000Z', 'Café Kriemhild, Wien', 'de-DE')).toBe('18:00 · Café Kriemhild');
    expect(timeAndPlace('2026-12-03T00:00:00.000Z', 'Café Kriemhild, Wien', 'de-DE')).toBe('Café Kriemhild');
    expect(timeAndPlace('2026-12-03T18:00:00.000Z', '', 'de-DE')).toBe('18:00');
    expect(timeAndPlace(null, null, 'de-DE')).toBe('');
  });
});
