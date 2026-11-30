import { describe, it, expect } from 'vitest';
import { isEmojiOnly } from '../utils/emoji';

// „Über Dich!“ showed a bio of emoji only as a row of small symbols without
// any explanation (test video 30.11.2026): such a bio is drawn large, and the
// own profile's card carries a pencil into the editor (Profile.jsx).
describe('isEmojiOnly', () => {
  it('emoji, with skin tones, joiners, flags, keycaps and spaces', () => {
    expect(isEmojiOnly('🎾🏀⚽🛹')).toBe(true);
    expect(isEmojiOnly(' 🎾 🏀 ')).toBe(true);
    expect(isEmojiOnly('👋🏽')).toBe(true);
    expect(isEmojiOnly('👩‍💻')).toBe(true);
    expect(isEmojiOnly('🇦🇹')).toBe(true);
    expect(isEmojiOnly('❤️')).toBe(true);
  });

  it('any letter or digit makes it text', () => {
    expect(isEmojiOnly('Tennis 🎾')).toBe(false);
    expect(isEmojiOnly('123')).toBe(false);
    expect(isEmojiOnly('🎾 2x')).toBe(false);
    expect(isEmojiOnly('')).toBe(false);
    expect(isEmojiOnly('   ')).toBe(false);
    expect(isEmojiOnly(null)).toBe(false);
  });
});
