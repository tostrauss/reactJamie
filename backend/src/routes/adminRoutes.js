import express from 'express';
import rateLimit from 'express-rate-limit';
import {
  getStats,
  getRecentUsers,
  getScreenTime,
  exportUsers,
  exportScreens,
  exportSuggestions,
  getPendingClubs,
  approveClub,
  rejectClub,
  classifyClub,
  getClubsForAdmin,
  deleteUser,
  updateUserRole,
  getTopClubs,
  getOnlineUsers,
  getGrowth,
  getSignupSources,
  getActivation,
  getUserOrigins,
  getUserDetail,
  getIpDiagnostics,
  getBackupStatus,
  setUserActive,
  sendUserTestPush,
  removeUserAvatar,
} from '../controllers/adminController.js';
import { getFeedbackAdmin } from '../controllers/feedbackController.js';
import { getFeaturedClubsAdmin, setFeaturedClubs } from '../controllers/featuredClubController.js';
import { getNewsAudience, listNews, sendNews } from '../controllers/newsController.js';
import { getPartnerLeadsAdmin } from '../controllers/partnerController.js';
import { getTodo } from '../controllers/adminTodoController.js';
import { getOpsStatus } from '../controllers/adminOpsController.js';
import { asyncHandler } from '../middleware/errors.js';
import { authenticate, requireAdmin } from '../middleware/auth.js';

const router = express.Router();

// Rate limit on admin routes: 200 req/15min per IP. Admins are already gated
// by JWT + is_admin column, so this is just a brute-force/runaway-loop safety
// net. The previous limit of 30 locked a real admin out after a few minutes
// of normal dashboard navigation + CSV exports.
const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Zu viele Admin-Anfragen. Bitte warte 15 Minuten.' },
});

// All admin routes: must be authenticated + is_admin = true
router.use(adminLimiter, authenticate, requireAdmin);

router.get('/stats',       getStats);
router.get('/users',       getRecentUsers);
router.get('/users/:id/detail', getUserDetail);
router.patch('/users/:id/role', updateUserRole);
// Reversible freeze — the sanction that lets an admin act on a report without
// reaching for the irreversible hard delete (audit 2026-09-15, finding 11).
router.patch('/users/:id/active', setUserActive);
// Milder sanction: drop a picture that shows no real person (Tina 12.10.2026).
router.post('/users/:id/remove-avatar', removeUserAvatar);
router.post('/users/:id/push-test', sendUserTestPush);
router.delete('/users/:id', deleteUser);
router.get('/screen-time', getScreenTime);
router.get('/top-clubs',   getTopClubs);
router.get('/online-users', getOnlineUsers);
router.get('/growth',      getGrowth);
router.get('/signup-sources', getSignupSources);
router.get('/activation', getActivation);
router.get('/user-origins', getUserOrigins);
router.get('/ip-diagnostics', getIpDiagnostics);
// Insurance audit trail: is there a recent, successful backup? (backup_runs)
router.get('/backup-status', getBackupStatus);
// Open points of offen.md for the „To-do bis 10.000“ card (Tobi 09.12.2026).
router.get('/todo', asyncHandler(getTodo));
// „Betrieb" card: Redis/Pool/Push/Moderation yes-no, never secret values (B03, Tobi 09.12.2026).
router.get('/ops-status', asyncHandler(getOpsStatus));
router.get('/feedback',    getFeedbackAdmin);
router.get('/export/users',       exportUsers);
router.get('/export/screens',     exportScreens);
router.get('/export/suggestions', exportSuggestions);

// Club approval queue
router.get('/clubs/pending',         getPendingClubs);
router.post('/clubs/:id/approve',    approveClub);
router.post('/clubs/:id/reject',     rejectClub);

// Community <-> Club reclassifying + the free-text category line (Tina
// 22.10.2026). '/clubs/featured' below and '/clubs/pending' above are literal
// paths, so the ':id' route cannot swallow them -- but it must stay BELOW them.
router.get('/clubs',                 getClubsForAdmin);
router.post('/clubs/:id/classify',   classifyClub);

// Clubs new users see right after onboarding, in this order (2026-10).
router.get('/clubs/featured',        getFeaturedClubsAdmin);
router.put('/clubs/featured',        setFeaturedClubs);

// "News an alle" — JAMIE's channel into the bell on Home (Lea, 18.10.2026).
// Audience first, so the dashboard can say how many people a send reaches.
router.get('/news/audience',         getNewsAudience);
router.get('/news',                  listNews);
router.post('/news',                 sendNews);

// „Partner-Anfragen“ — what clubs sent from the partner message via „Ja,
// meldet euch!“ (Tina 17.11.2026). Read-only list, newest first.
router.get('/partner-leads',         getPartnerLeadsAdmin);

export default router;
