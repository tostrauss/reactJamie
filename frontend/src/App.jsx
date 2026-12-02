import { useContext, useState, useEffect, useRef, Suspense } from 'react';
import { lazyWithReload } from './utils/lazyRetry';
import { loadOnboardingClubs } from './utils/onboardingClubsChunk';
import { GoogleOAuthProvider } from '@react-oauth/google';
import { useRegisterSW } from 'virtual:pwa-register/react';
import { BrowserRouter, Routes, Route, Navigate, Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { safeStorage } from './utils/safeStorage';
import { AuthContext, AuthProvider } from './context/AuthContext';
import { SocketProvider } from './context/SocketContext';
import { ToastProvider } from './context/ToastContext';
import { NetworkProvider } from './context/NetworkContext';
import ErrorBoundary from './components/ErrorBoundary';
import { isNative, isNativeIOS, proUpsellAllowed } from './utils/platform';
import { usePaymentsConfig } from './utils/paymentsConfig';
import { loadPaymentsConfig, identifyIapUser } from './utils/iap';
import { REGION_BOUNDS } from './utils/regions';
import { AppIntro, shouldShowIntro } from './pages/AppIntro';
const ProModal = lazyWithReload(() => import('./components/ProModal').then(m => ({ default: m.ProModal })));
import { useAnalytics } from './hooks/useAnalytics';
import PostEventPrompts from './components/PostEventPrompts';
import { FeedbackModal } from './components/FeedbackModal';
import { NotificationPrompt } from './components/NotificationPrompt';
import { NativePushDeniedBanner, WebPushDeniedBanner } from './components/NativePushDeniedBanner';
import PullToRefresh from './components/PullToRefresh';
import Navigation from './components/Navigation';
import AvatarGateModal from './components/AvatarGateModal';
import FriendsRedirect from './components/FriendsRedirect';
import { InstallBanner } from './components/InstallBanner';
import { postAuthPath, savePendingTarget, peekPendingTarget, clearPendingTarget } from './utils/authRedirect';
import { shouldNudge, AVATAR_NUDGE_KEY, AVATAR_NUDGE_SNOOZE_MS } from './utils/avatarNudge';

// Auth Pages (eagerly loaded - needed at startup)
import { Login } from './pages/Login';
import { Register } from './pages/Register';

// Lazy-loaded pages (code-split per route)
const Onboarding = lazyWithReload(() => import('./pages/Onboarding'));
// Shared loader: the wizard's photo step warms this chunk (utils/onboardingClubsChunk.js).
const OnboardingClubs = lazyWithReload(loadOnboardingClubs);
const Home = lazyWithReload(() => import('./pages/Home'));
const Explore = lazyWithReload(() => import('./pages/Explore'));
const ShareMoments = lazyWithReload(() => import('./pages/ShareMoments'));
const Profile = lazyWithReload(() => import('./pages/Profile'));
const ProfileEdit = lazyWithReload(() => import('./pages/ProfileEdit'));
const SettingsPage = lazyWithReload(() => import('./pages/SettingsPage'));
const ChatList = lazyWithReload(() => import('./pages/ChatList'));
const ChatPage = lazyWithReload(() => import('./pages/ChatPage'));
const DirectMessagePage = lazyWithReload(() => import('./pages/DirectMessagePage'));

// One instance per conversation. Tapping a push for another chat while one is
// open navigates in-app and React reused the page: the „nur der Gründer
// schreibt“ lock, the typed draft and — in DMs — the partner's read mark
// (false blue ticks) carried over into the new chat (audit 02.12.2026).
const KeyedChatPage = () => { const { groupId } = useParams(); return <ChatPage key={groupId} />; };
const KeyedDirectMessagePage = () => { const { userId } = useParams(); return <DirectMessagePage key={userId} />; };
const GroupDetail = lazyWithReload(() => import('./pages/GroupDetail'));
const ClubDetail = lazyWithReload(() => import('./pages/ClubDetail'));
const PublicPreview = lazyWithReload(() => import('./pages/PublicPreview'));
const Events = lazyWithReload(() => import('./pages/Events'));
const ClubMembers = lazyWithReload(() => import('./pages/ClubMembers'));
const CreateGroup = lazyWithReload(() => import('./pages/CreateGroup'));
const CreateClub = lazyWithReload(() => import('./pages/CreateClub'));
const GroupRequests = lazyWithReload(() => import('./pages/GroupRequests'));
const UserProfile = lazyWithReload(() => import('./pages/UserProfile'));
const GroupEdit = lazyWithReload(() => import('./pages/GroupEdit'));
const Notifications = lazyWithReload(() => import('./pages/Notifications'));
const ForgotPassword = lazyWithReload(() => import('./pages/ForgotPassword'));
const ResetPassword = lazyWithReload(() => import('./pages/ResetPassword'));
const VerifyEmail = lazyWithReload(() => import('./pages/VerifyEmail'));
const SpotifyCallback = lazyWithReload(() => import('./pages/SpotifyCallback'));
const PrivacyPolicy = lazyWithReload(() => import('./pages/PrivacyPolicy'));
const TermsOfService = lazyWithReload(() => import('./pages/TermsOfService'));
const Impressum = lazyWithReload(() => import('./pages/Impressum'));
const Widerruf = lazyWithReload(() => import('./pages/Widerruf'));
const CommunityGuidelines = lazyWithReload(() => import('./pages/CommunityGuidelines'));
const ChildSafety = lazyWithReload(() => import('./pages/ChildSafety'));
const AdminDashboard = lazyWithReload(() => import('./pages/AdminDashboard'));
const OutOfRegion    = lazyWithReload(() => import('./pages/OutOfRegion'));
const GoogleCallback = lazyWithReload(() => import('./pages/GoogleCallback'));
const DealDetail     = lazyWithReload(() => import('./pages/DealDetail'));
const DealRedeem     = lazyWithReload(() => import('./pages/DealRedeem'));
const Help           = lazyWithReload(() => import('./pages/Help'));
const ReferralLanding = lazyWithReload(() => import('./pages/ReferralLanding'));
const BlockedUsers   = lazyWithReload(() => import('./pages/BlockedUsers'));

// Styles
import './styles/global.css';
import './styles/home.css';
import './styles/auth.css';
import './styles/chat.css';
import './styles/profile.css';

// Loading fallback
const PageLoader = () => (
  <div style={{
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: '100vh',
    background: 'var(--bg-primary, #1a1a2e)'
  }}>
    <div className="loading-spinner" />
  </div>
);

// ==========================================
// SW UPDATE BANNER
// ==========================================
const UpdateBanner = () => {
  const { needRefresh: [needRefresh], updateServiceWorker } = useRegisterSW();
  const { t } = useTranslation();

  if (!needRefresh) return null;

  return (
    <div className="update-banner">
      <span>{t('app.updateAvailable')}</span>
      <button onClick={() => updateServiceWorker(true)}>{t('app.updateBtn')}</button>
    </div>
  );
};

// Protected Route
const ProtectedRoute = ({ children }) => {
  const { user, loading } = useContext(AuthContext);
  const location = useLocation();
  const target = location.pathname + location.search;
  // Tobi 09.12.2026 (B04): Ziel eines geteilten Links merken, damit Login/
  // Registrierung dorthin zurückführen. Eingeloggt am Ziel angekommen → löschen.
  useEffect(() => {
    if (loading) return;
    if (user && peekPendingTarget() === target) clearPendingTarget();
  }, [loading, user, target]);
  if (loading) return <PageLoader />;
  if (user) return children;
  savePendingTarget(target);
  return <Navigate to="/login" replace state={{ from: target }} />;
};

// Tobi 09.12.2026 (B07): Nicht-Nutzer sehen unter /group/:id und /club/:id eine
// schlanke Vorschau mit „Mitmachen“ statt sofort das Login; eingeloggte Nutzer
// bekommen wie bisher die volle Seite.
const PublicOrProtected = ({ kind, children }) => {
  const { user, loading } = useContext(AuthContext);
  if (loading) return <PageLoader />;
  if (user) return <ProtectedRoute>{children}</ProtectedRoute>;
  return <Suspense fallback={<PageLoader />}><PublicPreview kind={kind} /></Suspense>;
};

const AuthRoute = ({ children, newUserAware = false }) => {
  const { user } = useContext(AuthContext);
  // No PageLoader swap here: the global `loading` flips during login/register
  // attempts, and unmounting the form resets its state — a wrong password
  // threw users back to the first login screen with the error wiped. The
  // submit buttons render their own busy state; on success `user` is set and
  // the redirect below kicks in.
  // newUserAware (/register, /auth/google/callback): an account that hasn't
  // finished onboarding goes to /onboarding — the SAME target the page itself
  // navigates to. This redirect renders first (setUser beats the router's
  // transition), so a hard-coded /home here sent new accounts past the
  // wizard (utils/authRedirect.js).
  return user ? <Navigate to={postAuthPath(user, { newUserAware })} replace /> : children;
};

// ==========================================
// GEOFENCING — block web users outside the launch markets (AT/DE/CH/IT).
// Bounding boxes live in utils/regions.js (shared with the create-location
// country restriction).
// ==========================================
// Bump when the launch-market set changes: forces a ONE-TIME re-check of any
// stale 'outside' decision cached under the old (smaller) market set. See the
// self-heal in useGeoFence.
const GEOFENCE_VERSION = '2';

function isInRegion(lat, lng) {
  return REGION_BOUNDS.some(r =>
    lat >= r.latMin && lat <= r.latMax && lng >= r.lngMin && lng <= r.lngMax
  );
}

// Legal pages are public everywhere: the App Store listing and the in-app Pro
// sheet link to /terms and /privacy, and Apple's reviewers open them in Safari
// from outside the launch markets — a waitlist there reads as "EULA link not
// functional" (3.1.2). They are neither gated nor do they trigger the
// location prompt.
const LEGAL_PATHS = ['/terms', '/privacy', '/impressum', '/widerruf', '/guidelines', '/child-safety'];

// Returns 'allowed' | 'outside' | 'unknown'
function useGeoFence(skipPrompt = false) {
  const [region, setRegion] = useState(() => {
    // The native app NEVER geo-blocks: anyone who installed it from the App
    // Store / Play Store is a target user, and Apple/Google reviewers sit
    // outside Austria — a hard OutOfRegion gate on launch reads as "the app is
    // broken" (App Review 2.1(a) rejection 2026-07-02). Returning 'allowed'
    // here also skips the launch-time geolocation prompt below. The Austria-only
    // rule still applies to group/club CREATION (enforced in Create* + server).
    // The web PWA keeps its waitlist gate for non-AT visitors.
    if (isNative()) return 'allowed';
    // Persist the check in localStorage (NOT sessionStorage) so the location
    // prompt fires at most ONCE per install. sessionStorage resets on every
    // relaunch of a standalone/installed PWA, so the old code re-asked for the
    // location on every login — the exact "mach das einmalig" complaint.
    let cached = null;
    try { cached = safeStorage.getItem('jamie_region'); } catch { /* private mode */ }
    // Migrate old 'austria' value to 'allowed'
    if (cached === 'austria') return 'allowed';
    // One-time self-heal after a launch-market expansion (AT → AT/DE/CH/IT/FR/
    // ES): the gate caches the DECISION, not the coordinates, so a pre-expansion
    // 'outside' would stick forever even though the visitor's country is now
    // live — permanently waitlisting real users (Tina reports, Samsung A56,
    // 2026-08-05). On a version bump, drop a stale 'outside' ONCE so it re-checks;
    // a genuinely out-of-region user just gets re-gated + re-cached (no reprompt
    // loop, since the version is then marked seen).
    if (cached === 'outside' && safeStorage.getItem('jamie_geofence_v') !== GEOFENCE_VERSION) {
      safeStorage.removeItem('jamie_region');
      cached = null;
    }
    safeStorage.setItem('jamie_geofence_v', GEOFENCE_VERSION);
    return cached || 'unknown';
  });

  useEffect(() => {
    if (isNative()) return;            // native never geo-blocks (see above)
    if (skipPrompt) return;            // a legal page: no prompt, no gate
    if (region !== 'unknown') return; // already checked
    if (!navigator.geolocation) { setRegion('unknown'); return; }

    const persist = (r) => { try { safeStorage.setItem('jamie_region', r); } catch { /* private mode */ } };

    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        const r = isInRegion(coords.latitude, coords.longitude) ? 'allowed' : 'outside';
        persist(r);
        setRegion(r);
      },
      () => {
        // Permission denied / error — fail open AND remember we asked, so we
        // never re-prompt on the next launch. 'allowed' is non-blocking (only
        // 'outside' gates access), matching the previous "don't block" behaviour.
        persist('allowed');
        setRegion('allowed');
      },
      { timeout: 6000, maximumAge: 60000 }
    );
  }, [region, skipPrompt]);

  // "App öffnen" escape hatch (OutOfRegion footer): the visitor asserts they
  // ARE in a launch market. Force 'allowed' in app state (lifts the gate with
  // NO reload — works even where storage is denied) and best-effort persist so
  // the next launch stays in. The old footer button was a dead end: it cleared
  // sessionStorage while the decision lives in localStorage, so the reload just
  // re-read 'outside' and showed the same gate (Tina-user, Samsung A56,
  // 2026-08-05).
  const allow = () => {
    safeStorage.setItem('jamie_region', 'allowed');
    setRegion('allowed');
  };

  return [region, allow];
}

// ==========================================
// HIDE iOS KEYBOARD ACCESSORY BAR
// ==========================================
// iOS WKWebView shows a Done/Previous/Next toolbar above the keyboard for
// every form input. Users read the ✓ as a "submit" button and tap it on the
// search field expecting it to do something — it just dismisses the keyboard,
// which is confusing. Hide it on native iOS; web/Android don't render it.
function useHideKeyboardAccessoryBar() {
  useEffect(() => {
    if (!isNativeIOS()) return;
    import('@capacitor/keyboard').then(({ Keyboard }) => {
      Keyboard.setAccessoryBarVisible({ isVisible: false }).catch(() => {});
    }).catch(() => {});
  }, []);
}

// ==========================================
// iOS VIEWPORT RESTORE AFTER KEYBOARD
// ==========================================
// On iOS (native WKWebView and standalone PWA alike) the visual viewport can
// stay shifted upward after the keyboard closes: every position:fixed element
// (bottom nav, modal backdrops) then floats ~50pt above the screen bottom with
// a dead background band below. That stale state is the window being scrolled
// BEYOND the document's valid range — clamping it back into range re-anchors
// the viewport. Clamp, never scrollTo(0, 0): pages like ClubDetail/GroupDetail
// scroll the window, and zeroing threw users to the top of the page after
// every keyboard close (tester-reported 2026-06-11).
function useViewportRestore() {
  useEffect(() => {
    const snap = () => {
      const el = document.activeElement;
      // An input still has focus → keyboard is open (or moving to the next
      // field); don't fight it.
      if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
      const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      const y = Math.min(window.scrollY, maxScroll);
      if (y === window.scrollY) return; // position is valid — leave it alone
      // Cover every scroll root WebKit might have offset.
      window.scrollTo(0, y);
      document.documentElement.scrollTop = y;
      document.body.scrollTop = y;
    };
    const deferredSnap = () => setTimeout(snap, 60); // let dismiss animations finish
    const onVisible = () => { if (!document.hidden) deferredSnap(); };

    // Keyboard close (web + PWA): viewport resizes back / input blurs.
    window.visualViewport?.addEventListener('resize', snap);
    // Stale state shows up as a stuck visualViewport offset — catch it directly.
    window.visualViewport?.addEventListener('scroll', snap);
    document.addEventListener('focusout', deferredSnap);
    // iOS can RESTORE the PWA already-shifted (relaunch from saved state,
    // app-switcher return) without firing any resize — snap on those too.
    window.addEventListener('pageshow', deferredSnap);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('orientationchange', deferredSnap);
    deferredSnap(); // and once on mount, in case we loaded into a stale state

    // Native shell: Capacitor fires a dedicated event when the keyboard hides.
    let kbListener = null;
    if (isNative()) {
      import('@capacitor/keyboard')
        .then(({ Keyboard }) => Keyboard.addListener('keyboardDidHide', snap))
        .then(l => { kbListener = l; })
        .catch(() => {});
    }

    return () => {
      window.visualViewport?.removeEventListener('resize', snap);
      window.visualViewport?.removeEventListener('scroll', snap);
      document.removeEventListener('focusout', deferredSnap);
      window.removeEventListener('pageshow', deferredSnap);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('orientationchange', deferredSnap);
      kbListener?.remove();
    };
  }, []);
}

// ==========================================
// NATIVE IOS PUSH REGISTRATION + TAP ROUTING
// ==========================================
function useNativePush(user) {
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const userId = user?.id;
  // iOS notification permission as the plugin reports it:
  // 'unknown' | 'prompt' | 'granted' | 'denied'. Drives NativePushDeniedBanner.
  const [permission, setPermission] = useState('unknown');

  // Keyed on user id, NOT the user object: profile refreshes replace the
  // object every time, and the old cleanup was returned from inside .then()
  // where React never sees it — so each refresh ADDED a listener set and
  // removed none. addListener returns a Promise<handle> in Capacitor 5+, so
  // handles are collected async and removed by the real effect cleanup.
  useEffect(() => {
    if (!userId || !isNativeIOS()) return;

    let cancelled = false;
    const handles = [];
    const listen = (plugin, eventName, cb) => {
      plugin.addListener(eventName, cb)
        .then((h) => { if (cancelled) h.remove(); else handles.push(h); })
        .catch(() => {});
    };

    // Every outcome is reported to the server ([APNs-diag] in Railway logs).
    // Until 2026-09-04 a denied permission, a plugin missing from the binary,
    // a registrationError and a failed token POST were ALL invisible from the
    // backend — "no push" could only be debugged with a Mac and a cable.
    // Deduped per app start so a flapping state can't spam the endpoint.
    const reported = new Set();
    let appVersion = null;
    const versionReady = import('@capacitor/app')
      .then(({ App }) => App.getInfo())
      .then((info) => { appVersion = `${info?.version || '?'} (${info?.build || '?'})`; })
      .catch(() => {});
    const report = (event, extra = {}) => {
      const key = `${event}:${extra.permission || ''}:${extra.detail || ''}`;
      if (reported.has(key)) return;
      reported.add(key);
      versionReady
        .then(() => import('./utils/api.js'))
        .then(({ push }) => push.reportDiagnostics({ platform: 'ios', app_version: appVersion, event, ...extra }))
        .catch(() => {});
    };
    const errText = (e) => String(e?.error || e?.message || e || 'unknown').slice(0, 160);

    let PN = null;
    let registerCalled = false;
    const register = () => {
      if (registerCalled || cancelled || !PN) return;
      registerCalled = true;
      PN.register().catch((e) => { registerCalled = false; report('registration_error', { detail: errText(e) }); });
    };

    // checkPermissions first, requestPermissions only while still
    // undetermined: iOS shows its dialog exactly once per install, so for a
    // previously-denied user the old unconditional requestPermissions() came
    // back 'denied' with no dialog and the hook returned in silence. Now the
    // state is surfaced (banner) and reported.
    const evaluate = () => {
      if (!PN || cancelled) return;
      PN.checkPermissions().then(({ receive }) => {
        if (cancelled) return;
        if (receive === 'granted') { setPermission('granted'); report('permission', { permission: 'granted' }); register(); return; }
        if (receive === 'denied')  { setPermission('denied');  report('permission', { permission: 'denied' });  return; }
        setPermission('prompt');
        return PN.requestPermissions().then(({ receive: r }) => {
          if (cancelled) return;
          if (r !== 'granted') {
            // Fresh in-session "Nicht erlauben": don't nag 3 s later with the
            // Settings banner (the web NotificationPrompt snoozes 14 d on a
            // denial too). Writing the banner's snooze key is the only thing
            // that works here — the system dialog bounces the app through
            // appStateChange, whose re-evaluate lands in the sticky 'denied'
            // branch above within a second. App Reviewers deny first prompts.
            safeStorage.setItem('jamie_native_push_denied_dismissed', String(Date.now()));
          }
          setPermission(r === 'granted' ? 'granted' : 'denied');
          report('permission', { permission: r });
          if (r === 'granted') register();
        });
      }).catch((e) => {
        // Capacitor's proxy throws code 'UNIMPLEMENTED' ("PushNotifications
        // plugin is not implemented on ios") when the package is missing from
        // the binary. Anything else landing here is a real permission error
        // (iOS can reject requestAuthorization) — label it as such, or the
        // log line sends us hunting for a missing pod that is there.
        const unimplemented = e?.code === 'UNIMPLEMENTED' || /not implemented/i.test(String(e?.message || ''));
        report(unimplemented ? 'plugin_unavailable' : 'permission_error', { detail: errText(e) });
      });
    };

    // Dynamic import — only available inside Capacitor native shell
    import('@capacitor/push-notifications').then(({ PushNotifications }) => {
      if (cancelled) return;
      PN = PushNotifications;

      listen(PN, 'registration', ({ value: token }) => {
        import('./utils/api.js').then(({ push }) => {
          push.saveApnsToken(token)
            .then(() => report('registered', { detail: `len ${String(token).length}` }))
            .catch((e) => {
              // Was `.catch(() => {})` — a 401/500 here looked exactly like
              // "the phone never sent anything".
              console.error('[APNs] token save failed:', e?.response?.status, e?.message);
              report('token_save_failed', { detail: `${e?.response?.status || 'net'} ${errText(e?.response?.data?.error || e)}` });
              // Let the next foreground evaluate() re-register: iOS hands the
              // cached token straight back, so this is what turns "offline at
              // launch" into a retry instead of a token lost until cold start.
              registerCalled = false;
            });
        });
      });

      // Permission granted but register() produced NO token — typically the
      // aps-environment entitlement / provisioning profile is missing from
      // the build. Now reported, not just console'd.
      listen(PN, 'registrationError', (err) => {
        console.error('[APNs] registrationError:', err?.error || err);
        report('registration_error', { detail: errText(err) });
        // On iOS register() resolves immediately (the real outcome arrives via
        // this event), so the .catch in register() never fires — reset here or
        // the foreground re-check can never retry.
        registerCalled = false;
      });

      // Tapping a push must open its target. The backend puts the route into
      // the APNs payload ({ url }, pushController) and sw.js routes it for
      // web/TWA — native iOS had NO handler, so the app just foregrounded
      // wherever it last was and the DM/notification never opened.
      listen(PN, 'pushNotificationActionPerformed', (action) => {
        const url = action?.notification?.data?.url;
        navigateRef.current(typeof url === 'string' && url.startsWith('/') ? url : '/notifications');
      });

      evaluate();
    }).catch((e) => report('import_failed', { detail: errText(e) }));

    // Re-evaluate when the app returns to the foreground — i.e. when the user
    // comes back from iOS Settings after enabling notifications via the
    // banner. Registers right away; no force-quit needed (2026-09-04).
    let appStateHandle = null;
    import('@capacitor/app').then(({ App }) => {
      if (cancelled) return;
      App.addListener('appStateChange', ({ isActive }) => { if (isActive) evaluate(); })
        .then((h) => { if (cancelled) h.remove(); else appStateHandle = h; })
        .catch(() => {});
    }).catch(() => {});

    return () => {
      cancelled = true;
      handles.forEach((h) => { try { h.remove(); } catch { /* already gone */ } });
      try { appStateHandle?.remove(); } catch { /* already gone */ }
    };
  }, [userId]);

  return { permission };
}

// ==========================================
// UNIVERSAL LINKS → SPA ROUTES (native iOS)
// ==========================================
// The AASA file routes /reset-password and /verify-email (+ /club, /group,
// /user once the 0cb4a57 file is deployed) into the installed app. Capacitor
// fires appUrlOpen for those — without a global listener the path was simply
// DROPPED: iOS opened the app on its last screen and e.g. a password-reset
// link dead-ended for exactly the user who can't log in. Custom-scheme URLs
// (jamie://spotify-callback) are ignored here — their scoped listener in
// spotifyAuth.js owns them.
function useAppUrlOpen() {
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  useEffect(() => {
    if (!isNativeIOS()) return;
    let cancelled = false;
    let handle = null;

    import('@capacitor/app').then(({ App: CapApp }) =>
      CapApp.addListener('appUrlOpen', ({ url }) => {
        let parsed;
        try { parsed = new URL(url); } catch { return; }
        if (parsed.protocol !== 'https:') return;
        if (parsed.hostname !== 'app.jamie-app.com') return;
        navigateRef.current(parsed.pathname + parsed.search + parsed.hash);
      }).then((h) => { if (cancelled) h.remove(); else handle = h; })
    ).catch(() => {});

    return () => {
      cancelled = true;
      try { handle?.remove(); } catch { /* already gone */ }
    };
  }, []);
}

// Main App Routes
function AppRoutes() {
  const { user } = useContext(AuthContext);
  const { pathname } = useLocation();
  const onLegalPage = LEGAL_PATHS.includes(pathname);
  const { t } = useTranslation();
  const nativePush = useNativePush(user);
  useAppUrlOpen();
  useHideKeyboardAccessoryBar();
  useViewportRestore();
  useAnalytics();
  const [showIntro, setShowIntro] = useState(() => !!user && !user?.isGuest && user?.onboarding_completed !== true && shouldShowIntro());
  const [showProModal, setShowProModal] = useState(false);
  // Which feature the user bumped into, from the open event's detail — the
  // modal prepends a matching bubble so the first thing they read is the
  // reason they were sent here. null = the generic Pro pitch.
  const [proModalFeature, setProModalFeature] = useState(null);
  // A dialog after an event is up („Wer war dabei?“, the friends list, „Wie
  // war’s bei X?“, the community card) — PostEventPrompts owns the queue and
  // reports here, so the banners below yield to it (Tina 17.11.2026).
  const [postEventOpen, setPostEventOpen] = useState(false);
  const [showFeedback, setShowFeedback] = useState(false);
  const [showAvatarNudge, setShowAvatarNudge] = useState(false);

  // Periodic feedback prompt: first one ~2 weeks in, then every ~3 months.
  // Stores the next-due timestamp in localStorage so it survives reloads and
  // never nags more than once per interval.
  useEffect(() => {
    if (!user || user.isGuest) return;
    const KEY = 'jamie_feedback_next';
    const DAY = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const next = parseInt(safeStorage.getItem(KEY) || '0', 10);
    if (!next) { safeStorage.setItem(KEY, String(now + 14 * DAY)); return; }
    if (now >= next) {
      // Delay so it doesn't stack on top of the intro / review modals.
      const tid = setTimeout(() => setShowFeedback(true), 1500);
      return () => clearTimeout(tid);
    }
  }, [user?.id]);

  const dismissFeedback = () => {
    safeStorage.setItem('jamie_feedback_next', String(Date.now() + 90 * 24 * 60 * 60 * 1000));
    setShowFeedback(false);
  };

  // Soft nudge for members who are still avatar-less — mostly users
  // grandfathered in before the join-time avatar gate (2026-08-04), which no
  // join/create/invite path re-checks retroactively (Tina 2026-08-27). Never a
  // hard block for existing users; dismissible and re-shown after ~7 days until
  // they add a photo. Only for FINISHED profiles, never on the auth/onboarding
  // routes (the photo step lives there) and never while another modal is up.
  // Clears itself the moment avatar_url is set.
  // The rule (utils/avatarNudge.js) is asked here to arm the timer AND again
  // at render time below: this check alone let the sheet open over onboarding
  // step 1 — it armed while a new account sat on /home for a moment, and no
  // route change cancels the timer (10.10.2026). onboarding_completed is a
  // dep so a profile finished in-session (e.g. via Profil bearbeiten) is
  // re-evaluated without waiting for the next app start.
  useEffect(() => {
    if (!shouldNudge({
      user,
      pathname: window.location.pathname,
      now: Date.now(),
      snoozeUntil: safeStorage.getItem(AVATAR_NUDGE_KEY),
    })) return;
    const tid = setTimeout(() => setShowAvatarNudge(true), 1800);
    return () => clearTimeout(tid);
  }, [user?.id, user?.avatar_url, user?.onboarding_completed]); // eslint-disable-line react-hooks/exhaustive-deps

  const dismissAvatarNudge = () => {
    // Re-nudge in ~7 days if they still have no photo.
    safeStorage.setItem(AVATAR_NUDGE_KEY, String(Date.now() + AVATAR_NUDGE_SNOOZE_MS));
    setShowAvatarNudge(false);
  };

  // Intro right after sign-up: Register raises jamie_new_registration BEFORE
  // register(), so this fires on the very render that stores the new account
  // — before onboarding step 1 (AuthRoute has already sent the URL to
  // /onboarding; the wizard clears the flag on mount). Only while the profile
  // is unfinished: since the flag now goes up before the request, an app
  // killed mid-request can leave it behind, and it must not replay the intro
  // when a finished account signs in later — such a leftover is dropped.
  useEffect(() => {
    if (!user || user.isGuest || !shouldShowIntro()) return;
    if (user.onboarding_completed !== true) setShowIntro(true);
    else safeStorage.removeItem('jamie_new_registration');
  }, [user]);

  // (The post-event questions are loaded by PostEventPrompts, rendered below —
  // at login, on every return to the foreground and on a push link, not just
  // once after login as this file used to do.)

  // Global Pro-modal trigger — fired by GroupCard's Pro lock and any other
  // component that needs to surface the upgrade sheet from deep in the tree.
  // Plain window event keeps the contract loose; no provider/context plumbing.
  // NATIVE iOS: opens only while the server has iOS sales on
  // (proUpsellAllowed). Apple 3.1.1: the app must not advertise a purchase it
  // can't fulfil in-app. Checked at EVENT time, not at mount, because the
  // runtime payments config can arrive after this effect ran. This is the
  // hard guarantee for every present and future trigger.
  useEffect(() => {
    // CustomEvent detail is optional — a plain Event (every existing caller)
    // just yields the generic pitch.
    const open = (e) => {
      if (!proUpsellAllowed()) return;
      setProModalFeature(e?.detail?.feature ?? null);
      setShowProModal(true);
    };
    window.addEventListener('jamie:open-pro-modal', open);
    return () => window.removeEventListener('jamie:open-pro-modal', open);
  }, []);

  // Runtime payments config (utils/paymentsConfig.js): fetched at start and
  // again whenever the app returns to the foreground, so a Railway switch
  // reaches running apps without a restart.
  const paymentsCfg = usePaymentsConfig();
  useEffect(() => {
    loadPaymentsConfig();
    const onVisible = () => { if (document.visibilityState === 'visible') loadPaymentsConfig(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);
  // iOS: bind RevenueCat to the logged-in JAMIE user (App User ID = user id),
  // so purchases and webhooks name our user. Re-runs once the config says
  // iOS sales are on.
  useEffect(() => {
    if (user?.id && !user.isGuest) identifyIapUser(user.id);
  }, [user?.id, user?.isGuest, paymentsCfg.ios_iap_enabled]);

  const [region, allowRegion] = useGeoFence(onLegalPage);

  // Render-time gates, against the router's CURRENT pathname (see the nudge
  // effect above for why arm-time checks are not enough).
  // Sign-up flow = Register, the onboarding wizard and its clubs page. No
  // permission or install banners on top of it: the web push prompt's 3 s
  // timer used to land on onboarding step 1 right after sign-up, and in iOS
  // Safari the „JAMIE installieren" banner covered the last „Was trifft zu?"
  // option just above Weiter (integration screenshots 11.10.2026). Leaving the
  // flow lets them through again, so they still come — on Home, once the
  // profile is done. The install banner only hides here, and Chrome's one
  // install event is held by utils/installPrompt.js, not by the banner: the
  // AppIntro return below unmounts the banner right after sign-up. Native iOS
  // permission timing (useNativePush) is deliberately unchanged.
  const inSignupFlow = /^\/(register|onboarding)(\/|$)/.test(pathname);
  const avatarNudgeVisible = showAvatarNudge && !showFeedback && !postEventOpen && !showIntro
    && shouldNudge({ user, pathname, now: Date.now(), snoozeUntil: safeStorage.getItem(AVATAR_NUDGE_KEY) });

  if (showIntro) return <AppIntro onDone={() => setShowIntro(false)} />;

  // Block users outside DACH (only when we have a confirmed location)
  if (region === 'outside' && !onLegalPage) {
    return (
      <Suspense fallback={<PageLoader />}>
        <OutOfRegion onEnter={allowRegion} />
      </Suspense>
    );
  }

  return (
    <>
      {!isNative() && <UpdateBanner />}
      {!isNative() && <InstallBanner suppressed={inSignupFlow} />}
      <div className="app-viewport">
      <ErrorBoundary>
      <Suspense fallback={<PageLoader />}>
        <Routes>
          {/* Auth */}
          <Route path="/login" element={<AuthRoute><Login /></AuthRoute>} />
          <Route path="/r/:code" element={<ReferralLanding />} />
          <Route path="/register" element={<AuthRoute newUserAware><Register /></AuthRoute>} />
          {/* /welcome removed — AppIntro after login covers the same flow.
              Redirect kept so any cached link / external reference still works. */}
          <Route path="/welcome" element={<Navigate to="/onboarding" replace />} />
          <Route path="/onboarding" element={<ProtectedRoute><Onboarding /></ProtectedRoute>} />
          {/* Unnumbered page after the onboarding save: the admin-curated
              clubs (Admin-Dashboard order). Skips itself to /home when the
              list is empty or the server is older. */}
          <Route path="/onboarding/clubs" element={<ProtectedRoute><OnboardingClubs /></ProtectedRoute>} />
          <Route path="/forgot-password" element={<ForgotPassword />} />
          <Route path="/reset-password" element={<ResetPassword />} />
          <Route path="/verify-email" element={<VerifyEmail />} />

          {/* Main */}
          <Route path="/home" element={<ProtectedRoute><Home /></ProtectedRoute>} />
          <Route path="/explore" element={<ProtectedRoute><Explore /></ProtectedRoute>} />
          {/* „Warst du dabei..“ — own past meetups waiting for a photo (Tina, 22.10.2026) */}
          <Route path="/explore/share" element={<ProtectedRoute><ShareMoments /></ProtectedRoute>} />
          <Route path="/favorites" element={<Navigate to="/explore" replace />} />
          <Route path="/profile" element={<ProtectedRoute><Profile /></ProtectedRoute>} />
          <Route path="/profile/edit" element={<ProtectedRoute><ProfileEdit /></ProtectedRoute>} />
          <Route path="/settings" element={<ProtectedRoute><SettingsPage /></ProtectedRoute>} />

          {/* Chats */}
          <Route path="/chats" element={<ProtectedRoute><ChatList /></ProtectedRoute>} />
          <Route path="/chat/:groupId" element={<ProtectedRoute><KeyedChatPage /></ProtectedRoute>} />
          <Route path="/dm/:userId" element={<ProtectedRoute><KeyedDirectMessagePage /></ProtectedRoute>} />

          {/* Groups */}
          <Route path="/group/:id" element={<PublicOrProtected kind="group"><GroupDetail /></PublicOrProtected>} />
          {/* Groups reuse the ClubMembers page (identical roster UI); it
              detects the /group/ prefix and uses the groups API + Pro gate. */}
          <Route path="/group/:id/members" element={<ProtectedRoute><ClubMembers /></ProtectedRoute>} />
          <Route path="/group/:id/requests" element={<ProtectedRoute><GroupRequests /></ProtectedRoute>} />
          <Route path="/group/:id/edit" element={<ProtectedRoute><GroupEdit /></ProtectedRoute>} />
          <Route path="/create-group" element={<ProtectedRoute><CreateGroup /></ProtectedRoute>} />
          <Route path="/create-club" element={<ProtectedRoute><CreateClub /></ProtectedRoute>} />
          <Route path="/club/:id" element={<PublicOrProtected kind="club"><ClubDetail /></PublicOrProtected>} />
          <Route path="/club/:id/members" element={<ProtectedRoute><ClubMembers /></ProtectedRoute>} />
          {/* Clubs reuse the GroupEdit component (identical layout); it
              renders club-only fields based on type. URL stays /club/:id/edit. */}
          <Route path="/club/:id/edit" element={<ProtectedRoute><GroupEdit /></ProtectedRoute>} />

          {/* Club events discovery */}
          <Route path="/events" element={<ProtectedRoute><Events /></ProtectedRoute>} />

          {/* Friends */}
          <Route path="/friends" element={<ProtectedRoute><FriendsRedirect /></ProtectedRoute>} />

          {/* Für Dich Deals */}
          <Route path="/deal/:id" element={<ProtectedRoute><DealDetail /></ProtectedRoute>} />
          <Route path="/deal/:id/redeem" element={<ProtectedRoute><DealRedeem /></ProtectedRoute>} />

          {/* User */}
          <Route path="/user/:id" element={<ProtectedRoute><UserProfile /></ProtectedRoute>} />

          {/* Notifications */}
          <Route path="/notifications" element={<ProtectedRoute><Notifications /></ProtectedRoute>} />

          {/* Spotify */}
          {/* PUBLIC on purpose: in the iOS home-screen PWA, Spotify's redirect
              lands in an isolated in-app browser with no auth cookie. Wrapping
              this in ProtectedRoute bounced it to /login. The page completes
              the OAuth exchange via the state nonce (no session needed). */}
          <Route path="/spotify/callback" element={<SpotifyCallback />} />

          {/* Google Sign-In — auth-code redirect landing page (see
              utils/googleAuth.js). AuthRoute: an already-logged-in visitor
              (e.g. hitting Back after a completed login) bounces away instead
              of re-running a single-use, now-consumed code — to /onboarding
              while the account's profile is unfinished, else /home. */}
          <Route path="/auth/google/callback" element={<AuthRoute newUserAware><GoogleCallback /></AuthRoute>} />

          {/* Admin — requires login + is_admin flag in DB */}
          <Route path="/admin" element={<ProtectedRoute><AdminDashboard /></ProtectedRoute>} />

          {/* Help — requires login */}
          <Route path="/help" element={<ProtectedRoute><Help /></ProtectedRoute>} />
          <Route path="/blocked" element={<ProtectedRoute><BlockedUsers /></ProtectedRoute>} />

          {/* Legal — public, no auth required */}
          <Route path="/privacy" element={<PrivacyPolicy />} />
          <Route path="/terms" element={<TermsOfService />} />
          <Route path="/guidelines" element={<CommunityGuidelines />} />
          <Route path="/child-safety" element={<ChildSafety />} />
          <Route path="/impressum" element={<Impressum />} />
          <Route path="/widerruf" element={<Widerruf />} />

          {/* Redirects */}
          <Route path="/" element={<Navigate to={user ? "/home" : "/login"} replace />} />

          {/* 404 */}
          <Route path="*" element={
            <div className="page not-found-page">
              <div className="not-found-icon">🤔</div>
              <h1>{t('app.notFound.title')}</h1>
              <p>{t('app.notFound.text')}</p>
              <Link to="/" className="btn btn-primary">{t('app.notFound.btn')}</Link>
            </div>
          } />
        </Routes>
      </Suspense>
      </ErrorBoundary>
      </div>
      <PullToRefresh />
      <Navigation />
      {/* After an event, one dialog at a time: „Wer war dabei?“ (creator),
          the friends list (everybody else), „Wie war’s bei X?“, the community
          card. Nothing on the sign-up / onboarding routes; the queue waits. */}
      <PostEventPrompts user={user} suppressed={inSignupFlow} onActiveChange={setPostEventOpen} />
      {showProModal && (
        <Suspense fallback={null}>
          <ProModal
            feature={proModalFeature}
            onClose={() => setShowProModal(false)}
            onSuccess={() => setShowProModal(false)}
          />
        </Suspense>
      )}
      {/* Feedback prompt — suppressed while the intro / post-event dialogs are up. */}
      {showFeedback && !postEventOpen && !showIntro && (
        <FeedbackModal onClose={dismissFeedback} />
      )}
      {/* Proactive web-push enable nudge — hidden on native iOS, during the
          sign-up flow and when a modal is up. Self-gates on support /
          permission / prior dismissal. */}
      {user && !user.isGuest && !inSignupFlow && !showFeedback && !postEventOpen && !showIntro && !avatarNudgeVisible && (
        <NotificationPrompt />
      )}
      {/* Native-iOS counterpart: the OS permission is DENIED (sticky — iOS
          never re-prompts), so the only way back is Settings. useNativePush
          owns the state and re-checks on return; this is display + snooze.
          Both prompts also yield to the soft avatar-nudge sheet — it's a
          bottom sheet at z 2000, the banners float at 9000 and would sit on
          top of its CTA. */}
      {user && !user.isGuest && !inSignupFlow && !showFeedback && !postEventOpen && !showIntro && !avatarNudgeVisible && (
        <NativePushDeniedBanner permission={nativePush.permission} />
      )}
      {/* Android counterpart (Play app + browser): the WEB permission is
          denied, and NotificationPrompt only ever asks while it is 'default'.
          Same suppression rules as the two above; the component reads the
          permission itself and stays silent outside Android (Lea, 18.10.2026). */}
      {!isNative() && user && !user.isGuest && !inSignupFlow && !showFeedback && !postEventOpen && !showIntro && !avatarNudgeVisible && (
        <WebPushDeniedBanner />
      )}
      {/* Avatar nudge for avatar-less members with a finished profile — soft,
          dismissible, suppressed while other modals are up and on the sign-up
          / onboarding routes (render-time, see above). */}
      {avatarNudgeVisible && (
        <AvatarGateModal isOpen soft onClose={dismissAvatarNudge} />
      )}
    </>
  );
}

const GOOGLE_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID;

function App() {
  const inner = (
    <ErrorBoundary>
      <BrowserRouter>
        <NetworkProvider>
          <ToastProvider>
            <AuthProvider>
              <SocketProvider>
                <AppRoutes />
              </SocketProvider>
            </AuthProvider>
          </ToastProvider>
        </NetworkProvider>
      </BrowserRouter>
    </ErrorBoundary>
  );

  return GOOGLE_CLIENT_ID
    ? <GoogleOAuthProvider clientId={GOOGLE_CLIENT_ID}>{inner}</GoogleOAuthProvider>
    : inner;
}

export default App;
