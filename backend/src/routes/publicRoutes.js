import express from 'express';
import { getPublicPreview } from '../controllers/publicPreviewController.js';
import { publicPreviewLimiter } from '../middleware/rateLimiter.js';

const router = express.Router();

// B07 (Tobi 09.12.2026): Vorschau ohne Login. Kein optionalAuth — die Antwort
// ist für alle gleich (eingeloggte Nutzer sehen im Frontend die volle Seite).
router.get('/groups/:id', publicPreviewLimiter, getPublicPreview('group'));
router.get('/clubs/:id', publicPreviewLimiter, getPublicPreview('club'));

export default router;
