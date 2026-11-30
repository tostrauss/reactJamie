import { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { spotify } from '../utils/api';
import '../styles/profile.css';

// `actionsOnEdit` (the profile page): „Ändern“ and „Entfernen“ stay hidden
// behind a pencil on the song until one wants to edit — on the profile they
// stood there for good (test video 30.11.2026). The profile editor shows them
// at once, as before.
const SpotifySongPicker = ({ currentSong, onSelect, onRemove, actionsOnEdit = false }) => {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const debounceRef = useRef(null);
  const abortRef = useRef(null);

  useEffect(() => {
    if (!query || query.length < 2) {
      setResults([]);
      return;
    }

    if (debounceRef.current) clearTimeout(debounceRef.current);

    debounceRef.current = setTimeout(async () => {
      if (abortRef.current) abortRef.current.abort();
      abortRef.current = new AbortController();
      const { signal } = abortRef.current;

      setLoading(true);
      try {
        const res = await spotify.search(query, { signal });
        if (!signal.aborted) setResults(res.data?.items || []);
      } catch (err) {
        if (err.name !== 'AbortError' && err.name !== 'CanceledError') {
          setResults([]);
        }
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }, 400);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      if (abortRef.current) abortRef.current.abort();
    };
  }, [query]);

  const handleSelect = (song) => {
    onSelect({
      title: song.title,
      artist: song.artist,
      album: song.album,
      cover: song.cover,
      preview_url: song.preview_url
    });
    setIsOpen(false);
    setEditing(false);
    setQuery('');
    setResults([]);
  };

  // Current song display
  if (!isOpen) {
    return (
      <div className="song-picker">
        {currentSong ? (
          <div className="song-picker-current">
            <div className="favorite-song">
              {currentSong.cover && (
                <img src={currentSong.cover} alt={currentSong.title} className="song-cover" loading="lazy" decoding="async" />
              )}
              <div className="song-info">
                <span className="song-title">{currentSong.title}</span>
                <span className="song-artist">{currentSong.artist}</span>
              </div>
              {actionsOnEdit && (
                <button
                  type="button"
                  className={`song-picker-edit${editing ? ' is-on' : ''}`}
                  onClick={() => setEditing((v) => !v)}
                  aria-expanded={editing}
                  aria-label={t('spotify.songPicker.editAria')}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 20h9" />
                    <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
                  </svg>
                </button>
              )}
            </div>
            {/* Without these the song was permanently locked once set — there
                was no control to reopen the search or clear it. */}
            {(!actionsOnEdit || editing) && (
            <div className="song-picker-actions">
              <button
                type="button"
                className="song-picker-btn change"
                onClick={() => setIsOpen(true)}
              >
                {t('spotify.songPicker.change')}
              </button>
              {onRemove && (
                <button
                  type="button"
                  className="song-picker-btn remove"
                  onClick={() => onRemove()}
                >
                  {t('spotify.songPicker.remove')}
                </button>
              )}
            </div>
            )}
          </div>
        ) : (
          <button
            type="button"
            className="song-picker-add"
            onClick={() => setIsOpen(true)}
          >
            <span className="song-picker-add-icon">🎵</span>
            <span>{t('spotify.songPicker.addBtn')}</span>
          </button>
        )}
      </div>
    );
  }

  // Search overlay
  return (
    <div className="song-picker-search">
      <div className="song-picker-search-header">
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('spotify.songPicker.searchPlaceholder')}
          className="song-picker-input"
          autoFocus
        />
        <button
          type="button"
          className="song-picker-close"
          onClick={() => {
            setIsOpen(false);
            setQuery('');
            setResults([]);
          }}
        >
          {t('spotify.songPicker.cancel')}
        </button>
      </div>

      <div className="song-picker-results">
        {loading && (
          <div className="song-picker-loading">{t('spotify.songPicker.searching')}</div>
        )}

        {!loading && query.length >= 2 && results.length === 0 && (
          <div className="song-picker-empty">{t('spotify.songPicker.empty')}</div>
        )}

        {results.map((song) => (
          <button
            key={song.id}
            type="button"
            className="song-picker-result"
            onClick={() => handleSelect(song)}
          >
            {song.cover ? (
              <img src={song.cover} alt={song.title} className="song-result-cover" loading="lazy" decoding="async" />
            ) : (
              <div className="song-result-cover placeholder">🎵</div>
            )}
            <div className="song-result-info">
              <span className="song-result-title">{song.title}</span>
              <span className="song-result-artist">{song.artist}</span>
            </div>
          </button>
        ))}
      </div>
    </div>
  );
};

export default SpotifySongPicker;
