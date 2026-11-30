import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

// Test video 30.11.2026: „Ändern“ and „Entfernen“ at the favourite song stood
// on the profile for good. There they appear behind the song's pencil; the
// profile editor shows them at once, as before. Real German i18n.
vi.mock('../utils/api', () => ({ spotify: { search: vi.fn(async () => ({ data: [] })) } }));
const { default: SpotifySongPicker } = await import('../components/SpotifySongPicker');

const SONG = { title: 'Californication', artist: 'Red Hot Chili Peppers', cover: null };

describe('SpotifySongPicker — actions only in edit mode on the profile', () => {
  it('the profile: no buttons until the pencil; the pencil shows and hides them', () => {
    render(<SpotifySongPicker currentSong={SONG} onSelect={vi.fn()} onRemove={vi.fn()} actionsOnEdit />);
    expect(screen.queryByRole('button', { name: 'Ändern' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Entfernen' })).toBeNull();
    const pencil = screen.getByRole('button', { name: 'Lieblingssong bearbeiten' });
    expect(pencil).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(pencil);
    expect(pencil).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Ändern' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Entfernen' })).toBeTruthy();
    fireEvent.click(pencil);
    expect(screen.queryByRole('button', { name: 'Ändern' })).toBeNull();
  });

  it('the editor (default): both at once, no pencil', () => {
    render(<SpotifySongPicker currentSong={SONG} onSelect={vi.fn()} onRemove={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Ändern' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Entfernen' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Lieblingssong bearbeiten' })).toBeNull();
  });
});
