import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { admin } from '../utils/api';

// „Betrieb“ on /admin (B03, Tobi 09.12.2026): is production ready for 10.000
// users — answered without Railway access. The server (GET /api/admin/ops-status)
// sends only yes/no and numbers, never secret values; `checks` are warning
// codes translated here (admin.ops.checks.CODE). What each value should be and
// what happens when it is wrong: .claude/gehirn/betrieb.md.

const H2 = { color: '#fff', fontSize: 14, fontWeight: 600, marginBottom: 12, opacity: 0.6, textTransform: 'uppercase', letterSpacing: 1 };
const CARD = { background: 'var(--bg-card, #1e2235)', borderRadius: 16, padding: 20 };
const INK_MUTED = 'rgba(255,255,255,0.45)';
const GOOD = '#34D399';
const WARN = '#FBBF24';

export const AdminOpsSection = () => {
  const { t } = useTranslation();
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // typeof check: an older api module (or a test's partial mock) hides the card.
    if (typeof admin.getOpsStatus !== 'function') { setHidden(true); return undefined; }
    admin.getOpsStatus()
      .then((res) => { if (!cancelled) setData(res.data); })
      .catch((err) => {
        if (cancelled) return;
        // 404 = older backend without the route: leave the dashboard as it was.
        if (err?.response?.status === 404) setHidden(true);
        else setFailed(true);
      });
    return () => { cancelled = true; };
  }, []);

  if (hidden) return null;

  const yn = (v) => (v ? t('admin.ops.yes') : t('admin.ops.no'));
  const rows = data ? [
    ['redis', yn(data.redis?.connected), data.redis?.connected],
    ['pool', data.pool
      ? t('admin.ops.poolFmt', { total: data.pool.total, idle: data.pool.idle, waiting: data.pool.waiting, max: data.pool.max ?? '?', db: data.pool.dbMaxConnections ?? t('admin.ops.unknown') })
      : t('admin.ops.unknown'), data.pool && !data.checks?.includes('POOL_EXCEEDS_DB') && !data.checks?.includes('POOL_WAITING')],
    ['apns', yn(data.push?.apnsReady), data.push?.apnsReady],
    ['vapid', yn(data.push?.vapid), data.push?.vapid],
    ['imageMod', yn(data.moderation?.image), data.moderation?.image],
    ['textMod', yn(data.moderation?.text), data.moderation?.text],
    ['sentry', yn(data.sentry), data.sentry],
    ['resend', yn(data.email?.resendKey), data.email?.resendKey],
    ['backup', yn(data.backup?.configured), data.backup?.configured],
    // Payments are a deliberate switch (entscheidungen.md), not a defect: no warning colour.
    ['payments', data.payments?.master ? t('admin.ops.paymentsOn') : t('admin.ops.paymentsOff'), true],
  ] : [];
  const checks = data?.checks || [];

  return (
    <div id="ops" style={{ marginBottom: 32, scrollMarginTop: 16 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, marginBottom: 12 }}>
        <h2 style={{ ...H2, marginBottom: 0, flex: 1 }}>{t('admin.sections.ops')}</h2>
        {data && (
          <span style={{ fontSize: 12, color: checks.length ? WARN : GOOD }}>
            {checks.length ? t('admin.ops.warnFmt', { count: checks.length }) : t('admin.ops.allGood')}
          </span>
        )}
      </div>
      <div style={CARD}>
        {failed ? (
          <div style={{ fontSize: 13, color: INK_MUTED }}>{t('admin.ops.loadError')}</div>
        ) : !data ? (
          <div aria-busy="true">
            {[0, 1, 2].map((i) => (
              <div key={i} style={{ height: 14, borderRadius: 7, background: 'rgba(255,255,255,0.06)', marginBottom: 12, width: `${80 - i * 12}%` }} />
            ))}
          </div>
        ) : (
          <>
            <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {rows.map(([key, text, good]) => (
                <li
                  key={key}
                  data-ops={key}
                  data-good={good ? 'true' : 'false'}
                  style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderBottom: '1px solid rgba(255,255,255,0.06)', fontSize: 13 }}
                >
                  <span style={{ color: '#fff' }}>{t(`admin.ops.rows.${key}`)}</span>
                  {/* Text carries the meaning, colour only repeats it. */}
                  <span style={{ color: good ? GOOD : WARN, fontWeight: 600, textAlign: 'right' }}>{text}</span>
                </li>
              ))}
            </ul>
            {checks.length > 0 && (
              <ul data-ops-checks style={{ margin: '12px 0 0', paddingLeft: 18, fontSize: 12, color: WARN }}>
                {checks.map((c) => <li key={c}>{t(`admin.ops.checks.${c}`, { defaultValue: c })}</li>)}
              </ul>
            )}
          </>
        )}
      </div>
    </div>
  );
};
