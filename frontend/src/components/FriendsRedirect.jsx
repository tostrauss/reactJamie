import { Navigate, useSearchParams } from 'react-router-dom';

// /friends was a page of its own until the UI-Paket of 30.11.2026. Friends,
// requests and „Gesendet“ live in Explore → Friends now; the route stays for
// old links, bookmarks and anything that still points here:
//   /friends              → /explore?tab=friends
//   /friends?tab=pending  → the same page with „Anfragen“ in view
// (Older iPhone bundles carry their own copy of the old page and never get
// here.)
export function friendsRedirectTarget(search = '') {
  const tab = new URLSearchParams(search).get('tab');
  return tab === 'pending' ? '/explore?tab=friends&show=requests' : '/explore?tab=friends';
}

export const FriendsRedirect = () => {
  const [searchParams] = useSearchParams();
  return <Navigate to={friendsRedirectTarget(searchParams.toString())} replace />;
};

export default FriendsRedirect;
