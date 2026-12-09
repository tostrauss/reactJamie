import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import JamieWordmark from '../components/JamieWordmark';
import { publicPreview } from '../utils/api';
import { serverErrorMessage } from '../utils/apiError';
import { savePendingTarget } from '../utils/authRedirect';
import { formatEventDate, eventDateLocale } from '../utils/eventDate';
import '../styles/public-preview.css';

// Öffentliche Vorschau eines geteilten Treffens oder Clubs, ohne Login
// (B07, Tobi 09.12.2026). Zeigt nur, was GET /api/public/… liefert: nie eine
// Adresse, nie Teilnehmernamen. „Mitmachen“ merkt das Ziel (B04) und führt zur
// Registrierung; danach landet man wieder hier, diesmal mit der vollen Seite.

// Privat, abgesagt oder gelöscht soll nicht in Suchmaschinen landen.
function useRobots(noindex) {
  useEffect(() => {
    if (!noindex) return undefined;
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex';
    document.head.appendChild(meta);
    return () => meta.remove();
  }, [noindex]);
}

function Skeleton() {
  return (
    <div className="pp-card" aria-busy="true">
      <div className="skeleton pp-hero" />
      <div className="skeleton skeleton-line" style={{ width: '70%', height: 26, margin: '16px 0 10px' }} />
      <div className="skeleton skeleton-line" style={{ width: '45%', height: 16, margin: '0 0 8px' }} />
      <div className="skeleton skeleton-line" style={{ width: '60%', height: 16 }} />
    </div>
  );
}

export default function PublicPreview({ kind = 'group' }) {
  const { id } = useParams();
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [failure, setFailure] = useState(null);

  useEffect(() => {
    let alive = true;
    setData(null);
    setFailure(null);
    publicPreview[kind](id)
      .then((res) => { if (alive) setData(res.data); })
      .catch((err) => { if (alive) setFailure(err || {}); });
    return () => { alive = false; };
  }, [kind, id]);

  const error = failure ? serverErrorMessage(failure, t, 'publicPreview.gone') : '';

  const hidden = Boolean(error || data?.private || data?.cancelled);
  useRobots(hidden);

  const goJoin = () => {
    if (!data || hidden) navigate('/register');
    else {
      savePendingTarget(`/${kind}/${id}`);
      navigate('/register');
    }
  };

  let body;
  if (error) {
    body = <p className="pp-message">{error}</p>;
  } else if (!data) {
    body = <Skeleton />;
  } else if (data.private) {
    body = (
      <div className="pp-card">
        <h1 className="pp-title">{t(kind === 'club' ? 'publicPreview.privateClub' : 'publicPreview.privateGroup')}</h1>
        <p className="pp-message">{t('publicPreview.privateHint')}</p>
      </div>
    );
  } else if (data.cancelled) {
    body = (
      <div className="pp-card">
        <h1 className="pp-title">{data.title}</h1>
        <p className="pp-message">{t('publicPreview.cancelled')}</p>
      </div>
    );
  } else {
    const when = formatEventDate(data.date, eventDateLocale(i18n.language));
    const full = data.freeSpots === 0;
    const counter = kind === 'club'
      ? t('publicPreview.members', { count: data.memberCount })
      : t('publicPreview.going', { count: data.memberCount });
    body = (
      <div className="pp-card">
        {data.image
          ? <img className="pp-hero" src={data.image} alt="" decoding="async" />
          : <div className="pp-hero pp-hero--empty" aria-hidden="true" />}
        {data.category && <span className="pp-eyebrow">{data.category}</span>}
        <h1 className="pp-title">{data.title}</h1>
        {data.clubName && <p className="pp-sub">{t('publicPreview.byClub', { club: data.clubName })}</p>}
        <ul className="pp-facts">
          {when && <li>📅 {when.day}. {when.month}, {when.time}</li>}
          {data.area && <li>📍 {data.area}</li>}
          <li>👥 {counter}</li>
          {data.freeSpots !== null && (
            <li className={full ? 'pp-full' : ''}>
              {full ? t('publicPreview.full') : t('publicPreview.spotsLeft', { count: data.freeSpots })}
            </li>
          )}
        </ul>
        {data.description && <p className="pp-description">{data.description}</p>}
      </div>
    );
  }

  return (
    <main className="pp-screen">
      <header className="pp-top"><JamieWordmark size="header" /></header>
      {body}
      {(data || error) && (
        <div className="pp-actions">
          <button type="button" className="btn btn-primary pp-join" onClick={goJoin}>
            {hidden ? t('publicPreview.discover') : t('publicPreview.join')}
          </button>
          <Link to="/login" className="pp-login">{t('publicPreview.login')}</Link>
        </div>
      )}
      <footer className="pp-footer">
        <Link to="/privacy">{t('publicPreview.privacy')}</Link>
        <Link to="/impressum">{t('publicPreview.imprint')}</Link>
      </footer>
    </main>
  );
}
