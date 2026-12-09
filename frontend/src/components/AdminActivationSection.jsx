import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { admin } from '../utils/api';

// B09 (Tobi, 09.12.2026): Aktivierungs-Trichter — je Registrierungswoche der
// Anteil Neuer, der jeden Schritt schafft. Zahlen kommen aus dem Nacht-Rollup
// (activation_cohorts), nicht live. Der größte Absprung (stärkster Rückgang
// der Quote zum vorigen Schritt, summiert über die gezeigten Wochen) ist markiert.
const H2 = { color: '#fff', fontSize: 14, fontWeight: 600, marginBottom: 12, opacity: 0.6, textTransform: 'uppercase', letterSpacing: 1 };
const CARD = { background: 'var(--bg-card, #1e2235)', borderRadius: 16, padding: 20, marginBottom: 32 };
const STEPS = ['onboarded', 'photo', 'joined', 'messaged', 'attended', 'd7'];

const pct = (n, d) => (d > 0 ? Math.round((n / d) * 100) : null);
const hours = (h) => (h == null ? '—' : `${Number(h)} h`);

/** Reine Funktion (getestet): Summen je Schritt + Index des größten Absprungs. */
export function summarize(cohorts) {
  const sum = (k) => cohorts.reduce((n, c) => n + (Number(c[k]) || 0), 0);
  const signups = sum('signups');
  const rates = STEPS.map((k) => (k === 'd7' ? pct(sum('d7'), sum('d7_eligible')) : pct(sum(k), signups)));
  let worst = -1, drop = 0, prev = 100;
  rates.forEach((r, i) => {
    if (r == null) return;
    if (prev - r > drop) { drop = prev - r; worst = i; }
    prev = r;
  });
  return { signups, rates, worst };
}

export function AdminActivationSection() {
  const { t } = useTranslation();
  const [source, setSource] = useState('*');
  const [data, setData] = useState({ cohorts: [], sources: [] });
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.resolve().then(() => admin.getActivation(source))
      .then(({ data: d }) => {
        if (!alive) return;
        setData({ cohorts: Array.isArray(d?.cohorts) ? d.cohorts : [], sources: Array.isArray(d?.sources) ? d.sources : [] });
        setFailed(false);
      })
      .catch(() => { if (alive) { setData({ cohorts: [], sources: [] }); setFailed(true); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [source]);

  const { cohorts, sources } = data;
  const total = summarize(cohorts);
  const last = cohorts[cohorts.length - 1];
  const sel = { background: 'rgba(255,255,255,0.08)', color: '#fff', border: 'none', borderRadius: 8, padding: '6px 10px', fontSize: 12 };

  return (
    <section data-testid="activation">
      <h2 style={H2}>{t('admin.activation.title')}</h2>
      <div style={CARD}>
        <div style={{ marginBottom: 12 }}>
          <select aria-label={t('admin.activation.source')} style={sel} value={source} onChange={(e) => setSource(e.target.value)}>
            <option value="*">{t('admin.activation.allSources')}</option>
            {sources.map((s) => <option key={s.source} value={s.source}>{s.source} ({s.signups})</option>)}
          </select>
        </div>
        {loading ? (
          <div style={{ color: 'rgba(255,255,255,0.45)' }}>…</div>
        ) : failed ? (
          <div style={{ color: 'rgba(255,255,255,0.6)' }}>{t('admin.activation.error')}</div>
        ) : cohorts.length === 0 ? (
          <div style={{ color: 'rgba(255,255,255,0.6)' }}>{t('admin.activation.empty')}</div>
        ) : (
          <>
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', color: '#fff', fontSize: 13, borderCollapse: 'collapse' }}>
                <thead>
                  <tr style={{ textAlign: 'left', opacity: 0.6 }}>
                    <th>{t('admin.activation.week')}</th>
                    <th style={{ textAlign: 'right' }}>{t('admin.activation.signups')}</th>
                    {STEPS.map((k, i) => (
                      <th key={k} style={{ textAlign: 'right', color: i === total.worst ? '#FD7666' : undefined }}>
                        {t(`admin.activation.step.${k}`)}{i === total.worst ? ' ▼' : ''}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {[...cohorts].reverse().map((c) => (
                    <tr key={String(c.cohort_week)}>
                      <td>{String(c.cohort_week).slice(0, 10)}</td>
                      <td style={{ textAlign: 'right', fontWeight: 700 }}>{c.signups}</td>
                      {STEPS.map((k) => {
                        const r = k === 'd7' ? pct(c.d7, c.d7_eligible) : pct(c[k], c.signups);
                        return <td key={k} style={{ textAlign: 'right' }}>{r == null ? '—' : `${r} %`}</td>;
                      })}
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr style={{ opacity: 0.8, borderTop: '1px solid rgba(255,255,255,0.15)' }}>
                    <td>{t('admin.activation.total')}</td>
                    <td style={{ textAlign: 'right' }}>{total.signups}</td>
                    {total.rates.map((r, i) => <td key={STEPS[i]} style={{ textAlign: 'right' }}>{r == null ? '—' : `${r} %`}</td>)}
                  </tr>
                </tfoot>
              </table>
            </div>
            {last && (
              <div style={{ color: 'rgba(255,255,255,0.6)', fontSize: 12, marginTop: 12 }}>
                {t('admin.activation.median', {
                  joined: hours(last.median_h_joined), messaged: hours(last.median_h_messaged), attended: hours(last.median_h_attended),
                })}
              </div>
            )}
            <div style={{ color: 'rgba(255,255,255,0.45)', fontSize: 12, marginTop: 8 }}>{t('admin.activation.note')}</div>
          </>
        )}
      </div>
    </section>
  );
}
