import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';

// „Betrieb“ card on /admin (B03, Tobi 09.12.2026): yes/no per row, warning
// sentences from the server's check codes, hides itself on an older backend.

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key, opts) => (opts ? `${key}(${Object.entries(opts).filter(([k]) => k !== 'defaultValue').map(([k, v]) => `${k}=${v}`).join(',')})` : key),
    i18n: { language: 'de', resolvedLanguage: 'de' },
  }),
}));
vi.mock('../utils/api', () => ({ admin: { getOpsStatus: vi.fn() } }));

const { admin } = await import('../utils/api');
const { AdminOpsSection } = await import('../components/AdminOpsSection');

const STATUS = {
  redis: { configured: false, connected: false, required: false },
  pool: { max: 50, total: 7, idle: 5, waiting: 0, dbMaxConnections: 100 },
  push: { apnsReady: true, vapid: false },
  moderation: { image: true, text: true }, sentry: true,
  email: { resendKey: true, frontendUrl: true }, backup: { configured: true },
  payments: { master: false },
  checks: ['REDIS_MISSING', 'VAPID_OFF'], ok: false,
};

beforeEach(() => { admin.getOpsStatus.mockReset(); });

describe('AdminOpsSection', () => {
  it('shows rows with yes/no and the warning sentences', async () => {
    admin.getOpsStatus.mockResolvedValue({ data: STATUS });
    const { container, findByText } = render(<AdminOpsSection />);
    await findByText('admin.ops.warnFmt(count=2)');
    expect(container.querySelector('li[data-ops="redis"]').dataset.good).toBe('false');
    expect(container.querySelector('li[data-ops="apns"]').dataset.good).toBe('true');
    expect(container.querySelector('li[data-ops="vapid"]').dataset.good).toBe('false');
    expect(container.textContent).toContain('admin.ops.checks.REDIS_MISSING');
    expect(container.textContent).toContain('admin.ops.checks.VAPID_OFF');
  });

  it('says all good without warnings', async () => {
    admin.getOpsStatus.mockResolvedValue({ data: { ...STATUS, checks: [], ok: true } });
    const { findByText, container } = render(<AdminOpsSection />);
    await findByText('admin.ops.allGood');
    expect(container.querySelector('[data-ops-checks]')).toBeNull();
  });

  it('hides itself on an older backend (404)', async () => {
    admin.getOpsStatus.mockImplementation(() => Promise.reject(Object.assign(new Error('nf'), { response: { status: 404 } })));
    const { container } = render(<AdminOpsSection />);
    await waitFor(() => expect(container.firstChild).toBeNull());
  });

  it('says so on other errors', async () => {
    admin.getOpsStatus.mockImplementation(() => Promise.reject(Object.assign(new Error('boom'), { response: { status: 500 } })));
    const { findByText } = render(<AdminOpsSection />);
    await findByText('admin.ops.loadError');
  });
});
