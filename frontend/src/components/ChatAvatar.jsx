import { memo, useState } from 'react';
import { thumbUrl, coverCardUrl } from '../utils/images';
import { avatarKind, avatarStage, usablePicture, fitsWhole } from '../utils/groupAvatar';
import '../styles/group-avatar.css';

/**
 * The picture of a group, event or club wherever one is shown — chat list,
 * chat header, the Anfragen cards, the Friends cards, the profile favourites,
 * the community and club cards (UI-Paket 30.11.2026, Tobi: „Überall, wo heute
 * ein Buchstabe steht“). The same group looks the same everywhere; the letter
 * of its name (or of its category, in the favourites) is gone.
 *
 * The order — own picture → its club's (events) → members' faces → symbol —
 * lives in utils/groupAvatar.js. Every picture falls back to the next step
 * when it does not load: a dead link never leaves the browser's broken-image
 * glyph. The faces come from utils/groupPreviews.js, never from the row.
 */

const NONE = new Set();

// Line symbols, one per type — the stroke family of the app's other glyphs
// (CommunityNudgeCard's people). Decorative: the avatar carries the name.
const GLYPH_PROPS = {
  viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2,
  strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false',
};

function Glyph({ kind }) {
  if (kind === 'event') {
    // A calendar sheet with a star: a date that is an occasion.
    return (
      <svg className="ga-glyph" data-glyph="event" {...GLYPH_PROPS}>
        <rect x="3.5" y="5" width="17" height="15.5" rx="3" />
        <path d="M3.5 9.5h17M8 3v3.5M16 3v3.5" />
        <path d="M12 11.85l.85 2.23 2.38.12-1.85 1.5.62 2.3L12 16.7 10 18l.62-2.3-1.85-1.5 2.38-.12z"
          fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (kind === 'club') {
    // A pennant: the club's own colours.
    return (
      <svg className="ga-glyph" data-glyph="club" {...GLYPH_PROPS}>
        <path d="M6.5 21V3.5" />
        <path d="M6.5 4.5h11.2l-2.4 4.25 2.4 4.25H6.5" />
      </svg>
    );
  }
  // Two people: a meetup.
  return (
    <svg className="ga-glyph" data-glyph="group" {...GLYPH_PROPS}>
      <circle cx="9" cy="8" r="3.2" />
      <path d="M2.8 19c.7-3 3.2-4.6 6.2-4.6s5.5 1.6 6.2 4.6" />
      <circle cx="17" cy="9" r="2.4" />
      <path d="M15.4 14.6c2.6.1 4.8 1.5 5.6 4.1" />
    </svg>
  );
}

// A picture whose shape is far from its frame's — a square logo in a 2:1
// card, a wide banner in a square — is fitted whole instead of cropped,
// over a blurred copy of itself (utils/groupAvatar.js fitsWhole).
const cssUrl = (u) => `url("${String(u).replace(/["\\\n]/g, encodeURIComponent)}")`;

// Until the picture has arrived it shimmers (test video 30.11.2026: covers
// and avatars came a moment late, an empty frame in their place): an
// unfaded picture as its own background (.img-shimmer, global.css), a faded
// one — transparent until loaded — through its frame (.ga, group-avatar.css).
function Picture({ src, alt, fade, priority, fit, onError }) {
  const [loaded, setLoaded] = useState(false);
  const [whole, setWhole] = useState(false);
  const onLoad = (e) => {
    const img = e.currentTarget;
    const frame = img.parentElement;
    if (fit && frame && fitsWhole(img.naturalWidth, img.naturalHeight, frame.clientWidth, frame.clientHeight)) {
      setWhole(true);
    }
    setLoaded(true);
  };
  const classes = [
    fade ? `card-img-fade${loaded ? ' loaded' : ''}` : 'img-shimmer',
    whole && 'ga-whole',
  ].filter(Boolean).join(' ');
  return (
    <>
      {whole && <span className="ga-backdrop" style={{ backgroundImage: cssUrl(src) }} aria-hidden="true" />}
      <img
        src={src}
        alt={alt}
        loading={priority ? 'eager' : 'lazy'}
        decoding="async"
        fetchPriority={priority ? 'high' : undefined}
        draggable={false}
        className={classes}
        data-loaded={loaded ? '1' : undefined}
        onLoad={onLoad}
        onError={onError}
      />
    </>
  );
}

const FILE_OF = { thumb: thumbUrl, cover: coverCardUrl, original: (u) => u };

/**
 * GroupAvatar — the building block.
 *   name, type, image, clubImage, members — the group (members: the faces
 *            from utils/groupPreviews.js, creator first)
 *   size     a number = that many px square; 'fill' = the whole parent (which
 *            clips and gives the corners); left out = the className sizes it
 *   shape    'circle' (default unless filling) or 'inherit' (the parent's corners)
 *   variant  which file of a picture: 'thumb' (320 px, lists and avatars),
 *            'cover' (the uncropped 900 px of the wide cards), 'original'
 *   fade     fade the picture in once loaded (the cards' card-img-fade)
 *   label    the accessible name, default `name`; '' = decorative
 *   priority load at once, high priority (the chat header)
 */
export const GroupAvatar = memo(function GroupAvatar({
  name = '',
  type,
  image,
  clubImage,
  members,
  size,
  shape,
  variant = 'thumb',
  fade = false,
  label,
  priority = false,
  className = '',
  onClick,
}) {
  // Keyed by URL: a picture that failed stays skipped, a NEW url (the group
  // got a new picture) is tried again.
  const [broken, setBroken] = useState(NONE);
  const markBroken = (url) => setBroken((prev) => {
    if (prev.has(url)) return prev;
    const next = new Set(prev);
    next.add(url);
    return next;
  });

  const kind = avatarKind(type);
  const shown = avatarStage({ type, image, clubImage, members }, broken);
  const fill = size === 'fill';
  const form = shape || (fill ? 'inherit' : 'circle');
  const accessibleName = label ?? name;
  const decorative = !accessibleName;
  const isPicture = shown.stage === 'image' || shown.stage === 'club';
  const file = FILE_OF[variant] || thumbUrl;

  const classes = [
    'ga', `ga--${form}`, fill && 'ga--fill', `ga--${shown.stage}`,
    shown.stage === 'symbol' && `ga--${kind}`, onClick && 'ga--button', className,
  ].filter(Boolean).join(' ');
  const style = typeof size === 'number' ? { width: size, height: size } : undefined;
  const a11y = decorative
    ? { 'aria-hidden': 'true' }
    : isPicture ? {} : { role: 'img', 'aria-label': accessibleName };

  return (
    <div className={classes} style={style} onClick={onClick} data-stage={shown.stage} {...a11y}>
      {isPicture && (
        <Picture
          key={shown.url}
          src={file(shown.url)}
          alt={decorative ? '' : accessibleName}
          fade={fade}
          priority={priority}
          // Only a frame that is not a circle and not a square-cropped thumb
          // can be badly shaped for its picture: cards and covers.
          fit={fill && variant !== 'thumb'}
          onError={() => markBroken(shown.url)}
        />
      )}
      {shown.stage === 'mosaic' && (
        <span className={`ga-mosaic ga-mosaic--${shown.faces.length}`} aria-hidden="true">
          {shown.faces.map((url) => (
            <img
              key={url}
              src={thumbUrl(url)}
              alt=""
              loading="lazy"
              decoding="async"
              draggable={false}
              onError={() => markBroken(url)}
            />
          ))}
        </span>
      )}
      {shown.stage === 'symbol' && <Glyph kind={kind} />}
    </div>
  );
});

// A direct chat keeps the person's initial (Tobi 30.11.2026) — the coral
// placeholder of every person — and falls back to it when the photo fails.
function PersonAvatar({ name, image, className }) {
  const [brokenUrl, setBrokenUrl] = useState(null);
  const url = usablePicture(image);
  if (url && url !== brokenUrl) {
    return (
      <img
        src={thumbUrl(url)}
        alt={name}
        className={className}
        loading="lazy"
        onError={() => setBrokenUrl(url)}
      />
    );
  }
  return <div className="chat-avatar-placeholder">{(name || '?')[0].toUpperCase()}</div>;
}

/**
 * ChatAvatar — a row of the chat list (also its hidden and Verwalten rows)
 * or the chat header. A group chat is a GroupAvatar; `ring` adds the type
 * ring of the chat list (coral = meetup or event, purple = club — Tobi
 * 05.08.2026, chat.css). A direct chat (isDM) is the person's photo or
 * initial, without a ring.
 */
export function ChatAvatar({
  name, type, image, clubImage, members, isDM = false, ring = false,
  className = 'chat-avatar', priority = false, onClick,
}) {
  if (isDM) return <PersonAvatar name={name} image={image} className={className} />;
  const ringClass = ring ? (type === 'club' ? 'chat-avatar--ring-club' : 'chat-avatar--ring-group') : '';
  return (
    <GroupAvatar
      name={name}
      type={type}
      image={image}
      clubImage={clubImage}
      members={members}
      shape="circle"
      priority={priority}
      onClick={onClick}
      className={[className, ringClass].filter(Boolean).join(' ')}
    />
  );
}

export default ChatAvatar;
