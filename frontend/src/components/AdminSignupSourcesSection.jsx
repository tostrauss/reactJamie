import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { admin } from '../utils/api';
import { downloadCSV } from '../utils/csv';

// B08 (Tobi, 09.12.2026): „Woher kommen Nutzer“ — Registrierungen je Quelle /
// Kampagne für 7/30/90 Tage. Nur Zählungen; „unbekannt“ = Altkonto oder keine
// Analytics-Zustimmung. Aktivierungsquote je Quelle folgt mit B09.
const DAYS = [7, 30, 90];
const H2 = { color: '#fff', fontSize: 14, fontWeight: 600, marginBottom: 12, opacity: 0.6, textTransform: 'uppercase', letterSpacing: 1 };
const CARD = { background: 'var(--bg-card, #1e2235)', borderRadius: 16, padding: 20, marginBottom: 32 };
const btn = (on) => ({
  background: on ? '#FD7666' : 'rgba(255,255,255,0.08)', color: '#fff', border: 'none',
  borderRadius: 999, padding: '5px 12px', fontSize: 12, fontWeight: 700, cursor: 'pointer',
});

export function AdminSignupSourcesSection() {
  const { t } = useTranslation();
  const [days, setDays] = useState(30);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    // Promise.resolve().then: auch ein fehlender/werfender Aufruf landet im „Fehler“-Zustand.
    Promise.resolve().then(() => admin.getSignupSources(days))
      .then(({ data }) => { if (alive) { setRows(Array.isArray(data?.rows) ? data.rows : []); setFailed(false); } })
      .catch(() => { if (alive) { setRows([]); setFailed(true); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [days]);

  const total = rows.reduce((n, r) => n + (Number(r.signups) || 0), 0);

  return (
    <section data-testid="signup-sources">
      <h2 style={H2}>{t('admin.signupSources.title')}</h2>
      <div style={CARD}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12, alignItems: 'center' }}>
          {DAYS.map((d) => (
            <button key={d} style={btn(days === d)} onClick={() => setDays(d)}>
              {t('admin.signupSources.days', { count: d })}
            </button>
          ))}
          <button
            style={{ ...btn(false), marginLeft: 'auto', opacity: rows.length ? 1 : 0.5, cursor: rows.length ? 'pointer' : 'not-allowed' }}
            disabled={!rows.length}
            onClick={() => downloadCSV(rows, `jamie_signup_sources_${days}d_${new Date().toISOString().slice(0, 10)}.csv`)}
          >
            {t('admin.signupSources.export')}
          </button>
        </div>
        {loading ? (
          <div style={{ color: 'rgba(255,255,255,0.45)' }}>…</div>
        ) : failed ? (
          <div style={{ color: 'rgba(255,255,255,0.6)' }}>{t('admin.signupSources.error')}</div>
        ) : rows.length === 0 ? (
          <div style={{ color: 'rgba(255,255,255,0.6)' }}>{t('admin.signupSources.empty')}</div>
        ) : (
          <table style={{ width: '100%', color: '#fff', fontSize: 13, borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ textAlign: 'left', opacity: 0.6 }}>
                <th>{t('admin.signupSources.source')}</th>
                <th>{t('admin.signupSources.medium')}</th>
                <th>{t('admin.signupSources.campaign')}</th>
                <th style={{ textAlign: 'right' }}>{t('admin.signupSources.signups')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.source}|${r.medium}|${r.campaign}`}>
                  <td>{r.source}</td>
                  <td>{r.medium || '—'}</td>
                  <td>{r.campaign || '—'}</td>
                  <td style={{ textAlign: 'right', fontWeight: 700 }}>{r.signups}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr style={{ opacity: 0.7 }}>
                <td colSpan={3}>{t('admin.signupSources.total')}</td>
                <td style={{ textAlign: 'right' }}>{total}</td>
              </tr>
            </tfoot>
          </table>
        )}
      </div>
    </section>
  );
}
