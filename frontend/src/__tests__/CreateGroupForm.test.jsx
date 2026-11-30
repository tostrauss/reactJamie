import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

// „Treffen erstellen“ (test video 30.11.2026): the heading says what the plus
// sheet said (Befund 12), the step row is the shared one (23), and „Weiter“
// on an incomplete step marks what is missing (24). Real German i18n.
vi.mock('../context/ToastContext', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }) }));
vi.mock('../utils/api', () => ({
  groups: { create: vi.fn() },
  map: { geocode: vi.fn() },
  api: { post: vi.fn() },
}));
vi.mock('../utils/googleMaps', () => ({
  loadGoogleMaps: vi.fn(() => Promise.resolve()), onGoogleMapsReady: vi.fn(), createPlacesAutocomplete: vi.fn(),
}));
vi.mock('../components/ImageCropModal', () => ({ ImageCropModal: () => null }));

const { CreateGroup } = await import('../pages/CreateGroup');

const renderForm = () => render(<MemoryRouter initialEntries={['/create-group']}><CreateGroup /></MemoryRouter>);

describe('CreateGroup — head and missing fields', () => {
  it('„Treffen erstellen“ with the named steps of the shared head', () => {
    const { container } = renderForm();
    expect(screen.getByRole('heading', { name: 'Treffen erstellen' })).toBeTruthy();
    expect([...container.querySelectorAll('.create-step-label')].map((n) => n.textContent))
      .toEqual(['Details', 'Wann & Wo', 'Vorschau']);
    expect(screen.getByRole('button', { name: 'Zurück' })).toHaveClass('create-back-btn');
  });

  it('„Weiter“ on the empty first step marks title and category, and stays', () => {
    const { container } = renderForm();
    const next = screen.getByRole('button', { name: /Weiter/ });
    expect(next).not.toBeDisabled();
    expect(next).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(next);
    expect(container.querySelector('input[name="name"]')).toHaveClass('is-missing');
    expect(container.querySelector('input[name="name"]')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText('Bitte ausfüllen')).toBeTruthy();
    expect(screen.getByText('Bitte auswählen')).toBeTruthy();
    expect(container.querySelector('.create-step.active .create-step-dot').textContent).toBe('1');
    fireEvent.change(container.querySelector('input[name="name"]'), { target: { value: 'Sunset Yoga' } });
    expect(screen.queryByText('Bitte ausfüllen')).toBeNull();
    // The category is still missing.
    expect(screen.getByText('Bitte auswählen')).toBeTruthy();
  });
});

// Test video 30.11.2026: section emoji (🏷️ 📝 📸 📅 📍 …) only in
// „Treffen erstellen“, never in „Community/Club gründen“ — now none anywhere.
describe('CreateGroup — labels without section emoji', () => {
  it('no emoji slot in front of any label, the preview title without 👀', () => {
    const { container } = renderForm();
    expect(container.querySelector('.form-label-icon')).toBeNull();
    for (const label of container.querySelectorAll('.form-label')) {
      expect(label.textContent.trim()).toMatch(/^[\p{L}]/u);
    }
  });
});
