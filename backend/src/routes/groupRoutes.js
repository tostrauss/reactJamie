import express from 'express';
import {
  createGroup,
  getGroups,
  getGroupById,
  joinGroup,
  leaveGroup,
  toggleFavorite,
  getUserFavorites,
  toggleLike,
  getMyLikes,
  getGroupMembers,
  getUserGroups,
  getJoinRequests,
  getAllJoinRequests,
  handleJoinRequest,
  bulkAcceptJoinRequests,
  updateGroup,
  deleteGroup,
  getCategories,
  kickMember,
  cancelGroup,
  joinWaitlist,
  leaveWaitlist,
  getWaitlist,
  getUserWaitlistStatus,
  getGroupMemberAvatars,
  inviteMember,
  setGroupChatArchived,
  setGroupNotifications,
  getHallOfFame,
  getMyUpcomingEvents,
  getJoinedGroupPreviews,
} from '../controllers/groupController.js';
import {
  getEventPhotos,
  addEventPhoto,
  deleteEventPhoto,
  getMemoryPrompts,
  getHallOfFameFriends,
} from '../controllers/hallOfFameController.js';
import { authenticate, optionalAuth, requireCompleteProfile } from '../middleware/auth.js';
import { generalLimiter } from '../middleware/rateLimiter.js';

const router = express.Router();

// ==========================================
// PUBLIC ROUTES (with optional auth for personalization)
// ==========================================
router.get('/', optionalAuth, getGroups);
router.get('/categories', generalLimiter, getCategories);
// Explore's Hall of Fame. Must sit ABOVE any '/:id' route or Express would
// match "hall-of-fame" as an id. optionalAuth so a guest sees the wall, and so
// an owner's own photoless past events can be surfaced to them for upload.
router.get('/hall-of-fame', optionalAuth, getHallOfFame);
// Memories (Tina, 22.10.2026): the caller's events still waiting for their
// photo („Warst du dabei..“) and the friends feed. Personal, so authenticate;
// also above every '/:id' route.
router.get('/hall-of-fame/prompts', authenticate, getMemoryPrompts);
router.get('/hall-of-fame/friends', authenticate, getHallOfFameFriends);

// ==========================================
// USER-SPECIFIC ROUTES (require auth)
// ==========================================
router.get('/user/favorites', authenticate, getUserFavorites);
router.get('/likes/mine', authenticate, getMyLikes);
router.get('/user/joined', authenticate, getUserGroups);
// Members' faces for the chats without a picture (UI-Paket 30.11.2026) —
// asked by the chat list after the list itself, never on the badge path.
router.get('/user/joined/previews', authenticate, getJoinedGroupPreviews);
// All pending join requests across the caller's owned/managed groups+clubs —
// feeds the chat page's aggregated "Anfragen" swipe deck. Must stay above the
// parameterised /:id routes so "user" is never parsed as a group id.
router.get('/user/requests', authenticate, getAllJoinRequests);
// „Demnächst dabei“ in the own profile (16.11.2026): the caller's coming
// meetups and club events. Same rule: above every '/:id' route.
router.get('/user/upcoming', authenticate, getMyUpcomingEvents);
// Hide/unhide a group-or-club chat from the chat list (per-user)
router.put('/:id/archive', authenticate, setGroupChatArchived);
// Mute/unmute push notifications for this group (per-user) — chat-header bell
router.put('/:id/notifications', authenticate, setGroupNotifications);

// ==========================================
// GROUP CRUD ROUTES
// ==========================================
router.post('/', authenticate, requireCompleteProfile, createGroup);
router.get('/:id', optionalAuth, getGroupById);
router.put('/:id', authenticate, updateGroup);
router.delete('/:id', authenticate, deleteGroup);

// ==========================================
// GROUP MEMBERSHIP ROUTES
// ==========================================
router.get('/:id/members', authenticate, getGroupMembers);
router.post('/:id/join', authenticate, requireCompleteProfile, joinGroup);
router.post('/:id/leave', authenticate, leaveGroup);
router.post('/:id/favorite', authenticate, toggleFavorite);
router.post('/:id/like', authenticate, toggleLike);

// Participant photos on a Hall-of-Fame card (Lea, 18.10.2026). Reading is
// public like the wall itself; adding needs participation (checked inside).
router.get('/:id/photos', optionalAuth, getEventPhotos);
router.post('/:id/photos', authenticate, addEventPhoto);
router.delete('/:id/photos/:photoId', authenticate, deleteEventPhoto);

// ==========================================
// JOIN REQUEST ROUTES (for private groups)
// ==========================================
router.get('/:id/requests', authenticate, getJoinRequests);
// Bulk "Alle annehmen" (Pro) — MUST precede the parameterised :requestId route
// so "accept-all" is never parsed as a request id.
router.post('/:id/requests/accept-all', authenticate, bulkAcceptJoinRequests);
router.post('/:id/requests/:requestId', authenticate, handleJoinRequest);

// ==========================================
// WAITLIST ROUTES (for full groups)
// ==========================================
router.post('/:id/waitlist/join', authenticate, requireCompleteProfile, joinWaitlist);
router.post('/:id/waitlist/leave', authenticate, leaveWaitlist);
router.get('/:id/waitlist', authenticate, getWaitlist);
router.get('/:id/waitlist/status', authenticate, getUserWaitlistStatus);

// ==========================================
// MEMBER AVATARS (for card display)
// ==========================================
router.get('/:id/members/avatars', optionalAuth, getGroupMemberAvatars);

// ==========================================
// ADMIN ACTIONS (owner only)
// ==========================================
router.delete('/:id/members/:userId', authenticate, kickMember);
router.post('/:id/invite/:friendId', authenticate, inviteMember);
router.post('/:id/cancel', authenticate, cancelGroup);

export default router;