import { describe, it, expect } from 'vitest';
import de from '../i18n/locales/de.json';
import en from '../i18n/locales/en.json';
import itLocale from '../i18n/locales/it.json';
import fr from '../i18n/locales/fr.json';
import es from '../i18n/locales/es.json';

// Test video 30.11.2026: the plus sheet said „Treffen erstellen“, the form it
// opened „Gruppe erstellen“, the tab „Gruppen“. Tobi: a „Treffen“ is the one
// meetup, the tab stays „Gruppen“ — only the form's heading follows the plus
// sheet, in every language.
describe('the create form says what the plus sheet said', () => {
  it.each([['de', de], ['en', en], ['it', itLocale], ['fr', fr], ['es', es]])('%s', (_lang, loc) => {
    expect(loc.createGroup.title).toBe(loc.app.createModal.groupTitle);
  });

  it('German: „Treffen erstellen“, the tab keeps „Gruppen“', () => {
    expect(de.createGroup.title).toBe('Treffen erstellen');
    expect(de.home.tabs.groups).toBe('Gruppen');
  });
});
