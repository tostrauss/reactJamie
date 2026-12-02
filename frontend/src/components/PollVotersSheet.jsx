import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { messages } from '../utils/api';
import { thumbUrl } from '../utils/images';
import { formatPollOption, isRenderablePoll } from '../utils/polls';
import { UserName } from './UserName';
import '../styles/poll-voters.css';

// A voter's picture; without one, or when it fails to load, the coral
// initial every person has in the chat.
function VoterPicture({ name, url }) {
  const [brokenUrl, setBrokenUrl] = useState(null);
  if (url && url !== brokenUrl) {
    return (
      <img
        className="pv-person-av"
        src={thumbUrl(url)}
        alt=""
        loading="lazy"
        decoding="async"
        onError={() => setBrokenUrl(url)}
      />
    );
  }
  return (
    <span className="pv-person-av pv-person-av--initial" aria-hidden="true">
      {(name || '?').trim().charAt(0).toUpperCase() || '?'}
    </span>
  );
}

const isVotersPayload = (d) => !!d && typeof d === 'object' && Array.isArray(d.options);

/**
 * „Stimmen ansehen“ (Tobi 30.11.2026): who voted how, for the CREATOR of a
 * poll made with POLL_VOTERS_VISIBLE on. The server decides who may ask (403
 * for everybody else) and whom it names — current members only, never
 * somebody in a block with the creator, never a frozen account. Every other
 * ballot arrives as ONE number for the whole poll (`others`), never per
 * option, and each heading counts only the names below it: next to an
 * option, the rest would show how somebody who just left had voted.
 *
 * Always fresh: loads when opened, and again whenever the poll's `version`
 * moves while it is open — a poll_update or a catch-up merged into the chat.
 * One request at a time; whatever changes meanwhile costs exactly one more.
 *
 * Rendered by ChatPage as a direct child of .chat-page, like PollComposerSheet
 * (position:absolute → useChatViewport keeps it above the iOS keyboard).
 */
export function PollVotersSheet({ groupId, messageId, poll, locale = 'de-DE', onClose }) {
  const { t } = useTranslation();
  const titleId = useId();
  const sheetRef = useRef(null);
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const flight = useRef({ busy: false, again: false });
  const mounted = useRef(false);
  const version = Number(poll?.version) || 0;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const load = useCallback(async () => {
    const f = flight.current;
    if (f.busy) { f.again = true; return; }
    f.busy = true;
    setFailed(false);
    do {
      f.again = false;
      try {
        const res = await messages.pollVoters(groupId, messageId);
        if (!mounted.current) break;
        if (!isVotersPayload(res?.data)) throw new Error('unexpected voters payload');
        setData(res.data);
        setFailed(false);
      } catch {
        if (!mounted.current) break;
        setFailed(true);
      }
    } while (f.again);
    f.busy = false;
  }, [groupId, messageId]);

  // On open, and on every new version of this poll while open.
  useEffect(() => { load(); }, [load, version]);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Keyboard and screen readers start inside the dialog — and a focused
  // composer lets go, so the iOS keyboard closes instead of covering the list.
  useEffect(() => { sheetRef.current?.focus(); }, []);

  if (!isRenderablePoll(poll)) return null;

  const byPos = new Map((data?.options || []).map((o) => [Number(o.pos), Array.isArray(o.voters) ? o.voters : []]));
  const others = Number(data?.others) || 0;

  let body;
  if (data) {
    body = (
      <>
        {poll.options.map((o) => {
          const label = formatPollOption(o, poll.kind, locale);
          const people = byPos.get(Number(o.pos)) || [];
          return (
            <section key={o.pos} className="pv-option">
              <h3 className="pv-option-head" aria-label={t('chat.poll.optionAria', { label, count: people.length })}>
                <span className="pv-option-label">{label}</span>
                <span className="pv-option-count" aria-hidden="true">{people.length}</span>
              </h3>
              {people.length > 0 ? (
                <ul className="pv-people">
                  {people.map((p) => (
                    <li key={p.id} className="pv-person">
                      <VoterPicture name={p.name} url={p.avatar_url} />
                      <UserName className="pv-person-name" name={p.name} age={p.age} />
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="pv-none">{t('chat.poll.votersNone')}</p>
              )}
            </section>
          );
        })}
        {others > 0 && <p className="pv-others">{t('chat.poll.votersOthers', { count: others })}</p>}
      </>
    );
  } else if (failed) {
    body = (
      <div className="pv-error" role="alert">
        <p>{t('chat.poll.votersError')}</p>
        <button type="button" className="pv-retry" onClick={load}>{t('chat.poll.votersRetry')}</button>
      </div>
    );
  } else {
    body = (
      <>
        <p className="sr-only" role="status">{t('common.loading')}</p>
        <div className="pv-skeleton" aria-hidden="true" data-testid="poll-voters-skeleton">
          <span className="pv-skel-head" />
          {[0, 1, 2].map((i) => (
            <div key={i} className="pv-skel-row"><span className="pv-skel-av" /><span className="pv-skel-line" /></div>
          ))}
        </div>
      </>
    );
  }

  return (
    <div className="pv-backdrop no-swipe-back" role="presentation" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div
        ref={sheetRef}
        className="pv-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="pv-head">
          <div className="pv-head-text">
            <h2 id={titleId} className="pv-title">{t('chat.poll.votersTitle')}</h2>
            <p className="pv-question">{poll.question}</p>
          </div>
          <button type="button" className="pv-close" onClick={onClose} aria-label={t('chat.poll.votersClose')}>✕</button>
        </div>
        <div className="pv-body" aria-busy={!data && !failed ? 'true' : undefined}>
          {body}
        </div>
      </div>
    </div>
  );
}

export default PollVotersSheet;
