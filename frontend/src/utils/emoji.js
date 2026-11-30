// Does a text consist of emoji only (and spaces)? „Über Dich!“ showed such a
// bio as a row of small symbols that read like decoration, not like the
// person's own words (test video 30.11.2026) — it is drawn large instead.
//
// Every character must be a pictograph or one of the pieces emoji are built
// from: skin tone, regional indicator (flags), variation selector, zero-width
// joiner, keycap, tag characters. Digits alone are no emoji here, although
// Unicode counts them as emoji components.
const PICTURE = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\s)$/u;
const GLUE = new Set(['‍', '️', '⃣']);
const isTag = (cp) => cp >= 0xE0020 && cp <= 0xE007F;
const HAS_PICTURE = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;

export const isEmojiOnly = (text) => {
  if (typeof text !== 'string') return false;
  const s = text.trim();
  if (!s || !HAS_PICTURE.test(s)) return false;
  for (const ch of s) {
    if (GLUE.has(ch) || isTag(ch.codePointAt(0)) || PICTURE.test(ch)) continue;
    return false;
  }
  return true;
};

/**
 * Keeps emoji at the end of a name on the line of the word before them:
 * „Girls Just Wanna Have Fun 🪩 🍸“ broke so that 🍸 stood alone in the
 * second line of the club page's title (test video 30.11.2026). The spaces
 * before the trailing emoji become non-breaking; nothing else changes.
 */
export const glueTrailingEmoji = (text) => {
  if (typeof text !== 'string') return text;
  const words = text.trim().split(/\s+/);
  let k = words.length;
  while (k > 1 && isEmojiOnly(words[k - 1])) k -= 1;
  if (k === words.length) return text;
  return [...words.slice(0, k - 1), words.slice(k - 1).join('\u00A0')].join(' ');
};
