// Where the derived variants of an upload live in the bucket, next to the
// original at uploads/<file>. One place, because two code paths write them:
// the upload route (right after an upload) and the /media proxy (on the first
// request that misses, routes/mediaRoutes.js).
//
// A prefix names a VERSION of a variant, not just "the thumbnail". Variants
// are served with an immutable cache and never regenerated once stored, so a
// change to how generateThumbnail cuts would change nothing for an image whose
// thumb already exists. A new cut therefore gets a new prefix: every thumb is
// generated once more from its original, on its first request after the
// deploy. The browser side needs a new address for the same reason
// (frontend/src/utils/images.js thumbUrl, `&v=`).
//
//   uploads/thumbs/    sharp 'attention' crop, 2026-08-10 … 2026-12-01. Not
//                      read any more; left in the bucket (cleanup is a
//                      separate step for Tobi).
//   uploads/thumbs-c/  centre crop since 2026-12-01. Tina 30.11.: Linus' 9:16
//                      story screenshot showed an awning in every card, the
//                      'attention' strategy's pick, and him only in the
//                      full-size view.
export const THUMB_PREFIX = 'uploads/thumbs-c/';

// 900px longest edge, uncropped — see generateChatVariant.
export const CHAT_PREFIX = 'uploads/chat/';
