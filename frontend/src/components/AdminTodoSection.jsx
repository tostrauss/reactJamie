import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { admin } from '../utils/api';
import { serverErrorMessage } from '../utils/apiError';

// „To-do bis 10.000“ — the first thing on /admin (Tobi 09.12.2026: „ich möchte
// auch ein Dashboard, wo ich sehen kann, wie alles läuft“ — „nur to-do“ —
// „mit Haken wenn erledigt, aber am neuen Tag nur noch offene To-dos“).
// The list is `.claude/gehirn/offen.md` on main, read by the server
// (GET /api/admin/todo). The server already drops points finished before
// today (Vienna); a point finished today comes back with done: true and is
// shown ticked and struck through.

const H2 = { color: '#fff', fontSize: 14, fontWeight: 600, marginBottom: 12, opacity: 0.6, textTransform: 'uppercase', letterSpacing: 1 };
const CARD = { background: 'var(--bg-card, #1e2235)', borderRadius: 16, padding: 20 };
const INK_MUTED = 'rgba(255,255,255,0.45)';
const ACCENT = '#FD7666';
const DONE = '#34D399';
// Herkunft (Tobi 09.12.2026: „zwei Research-Agenten“): who put the point on
// the list. Text label first, colour only repeats it.
const SOURCE_COLOR = { 'research-wachstum': '#3B82F6', 'research-technik': '#A78BFA' };
// Priority carried by the text label (P0/P1/P2), the colour only repeats it.
const PRIO_COLOR = { P0: '#F87171', P1: '#FBBF24', P2: 'rgba(255,255,255,0.35)' };

export const AdminTodoSection = () => {
  const { t, i18n } = useTranslation();
  const [data, setData] = useState(null);
  // The axios error itself; turned into a sentence at render time, so a
  // language switch re-words it without loading again.
  const [error, setError] = useState(null);
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // typeof check: an older api module (or a test's partial mock) without
    // getTodo simply hides the card.
    if (typeof admin.getTodo !== 'function') { setHidden(true); return undefined; }
    admin.getTodo()
      .then((res) => { if (!cancelled) setData(res.data); })
      .catch((err) => {
        if (cancelled) return;
        // 503 TODO_UNAVAILABLE = GitHub unreachable: say so. Anything else
        // (older backend without the route): leave the dashboard as it was.
        if (err?.response?.status === 503) setError(err);
        else setHidden(true);
      });
    return () => { cancelled = true; };
  }, []);

  if (hidden) return null;

  const items = data?.items || [];
  const time = data?.fetchedAt
    ? new Date(data.fetchedAt).toLocaleTimeString(i18n.resolvedLanguage || i18n.language || 'de', { hour: '2-digit', minute: '2-digit' })
    : '';

  return (
    <div id="todo" style={{ marginBottom: 32, scrollMarginTop: 16 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, marginBottom: 12, flexWrap: 'wrap' }}>
        <h2 style={{ ...H2, marginBottom: 0, flex: 1 }}>{t('admin.sections.todo')}</h2>
        {data && (
          <span style={{ fontSize: 12, color: INK_MUTED }}>
            {t('admin.todo.openFmt', { open: data.open ?? 0 })}
            {data.doneToday > 0 && <> · <span style={{ color: DONE }}>{t('admin.todo.doneTodayFmt', { done: data.doneToday })}</span></>}
          </span>
        )}
      </div>

      <div style={CARD}>
        {error ? (
          <div style={{ fontSize: 13, color: INK_MUTED }}>{serverErrorMessage(error, t)}</div>
        ) : !data ? (
          // Skeleton in the shape of the list.
          <div aria-busy="true">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} style={{ height: 14, borderRadius: 7, background: 'rgba(255,255,255,0.06)', marginBottom: 12, width: `${80 - i * 12}%` }} />
            ))}
          </div>
        ) : items.length === 0 ? (
          <div style={{ fontSize: 13, color: '#fff' }}>{t('admin.todo.allDone')}</div>
        ) : (
          <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {items.map((item) => (
              <li
                key={item.id}
                data-todo={item.id}
                data-done={item.done ? 'true' : 'false'}
                style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderBottom: '1px solid rgba(255,255,255,0.06)' }}
              >
                <span
                  role="img"
                  aria-label={item.done ? t('admin.todo.done') : undefined}
                  aria-hidden={item.done ? undefined : 'true'}
                  style={{
                    width: 18, height: 18, borderRadius: 5, flexShrink: 0,
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                    border: item.done ? 'none' : '1.5px solid rgba(255,255,255,0.3)',
                    background: item.done ? DONE : 'transparent', color: '#1a1a2e', fontSize: 12, fontWeight: 800,
                  }}
                >
                  {item.done ? '✓' : ''}
                </span>
                <span style={{ fontSize: 11, fontWeight: 700, color: PRIO_COLOR[item.prio] || INK_MUTED, width: 22, flexShrink: 0 }}>{item.prio}</span>
                <span style={{ fontSize: 12, fontWeight: 700, color: ACCENT, width: 32, flexShrink: 0 }}>{item.id}</span>
                <span style={{
                  flex: 1, fontSize: 13, color: item.done ? INK_MUTED : '#fff',
                  textDecoration: item.done ? 'line-through' : 'none',
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }} title={item.section ? `${item.section} · ${item.title}` : item.title}>
                  {item.title}
                </span>
                {item.source && (
                  <span
                    data-source={item.source}
                    style={{
                      fontSize: 10, fontWeight: 700, flexShrink: 0, padding: '2px 6px', borderRadius: 999,
                      color: SOURCE_COLOR[item.source] || INK_MUTED,
                      border: `1px solid ${SOURCE_COLOR[item.source] || 'rgba(255,255,255,0.2)'}`,
                    }}
                  >
                    {t(`admin.todo.sources.${item.source}`, { defaultValue: item.source })}
                  </span>
                )}
                {item.done && item.pr && (
                  <span style={{ fontSize: 11, color: DONE, flexShrink: 0 }}>{t('admin.todo.prFmt', { pr: item.pr })}</span>
                )}
              </li>
            ))}
          </ul>
        )}

        {data && (
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, marginTop: 12, fontSize: 11, color: INK_MUTED, flexWrap: 'wrap' }}>
            <span>{t('admin.todo.sourceFmt', { time })}</span>
            {data.url && (
              <a href={data.url} target="_blank" rel="noopener noreferrer" style={{ color: ACCENT, textDecoration: 'none' }}>
                {t('admin.todo.openSource')}
              </a>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
