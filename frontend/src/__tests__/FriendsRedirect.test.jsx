import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import fs from 'fs';
import path from 'path';
import { FriendsRedirect, friendsRedirectTarget } from '../components/FriendsRedirect';

// UI-Paket 30.11.2026: pages/Friends.jsx is gone — friends, requests and
// „Gesendet“ live in Explore → Friends. /friends stays as a redirect for old
// links; /friends?tab=pending brings „Anfragen“ into view.
const Where = () => {
  const loc = useLocation();
  return <output data-testid="where">{loc.pathname + loc.search}</output>;
};
const open = (url) => render(
  <MemoryRouter initialEntries={['/home', url]} initialIndex={1}>
    <Routes>
      <Route path="/friends" element={<FriendsRedirect />} />
      <Route path="/explore" element={<Where />} />
      <Route path="/home" element={<Where />} />
    </Routes>
  </MemoryRouter>,
);

describe('/friends — redirect to the Friends page', () => {
  it('/friends → /explore?tab=friends', () => {
    open('/friends');
    expect(screen.getByTestId('where').textContent).toBe('/explore?tab=friends');
  });

  it('/friends?tab=pending → the Friends page with „Anfragen“ in view', () => {
    open('/friends?tab=pending');
    expect(screen.getByTestId('where').textContent).toBe('/explore?tab=friends&show=requests');
  });

  it('any other tab of the old page is the plain Friends page', () => {
    expect(friendsRedirectTarget('tab=sent')).toBe('/explore?tab=friends');
    expect(friendsRedirectTarget('tab=friends')).toBe('/explore?tab=friends');
    expect(friendsRedirectTarget('')).toBe('/explore?tab=friends');
    expect(friendsRedirectTarget()).toBe('/explore?tab=friends');
  });

  // Read from disk: the route table is not rendered in a unit test.
  it('App.jsx still routes /friends — to the redirect, behind the login — and the old page is gone', () => {
    const src = (rel) => path.resolve(process.cwd(), 'src', rel);
    const app = fs.readFileSync(src('App.jsx'), 'utf8');
    expect(app).toContain('<Route path="/friends" element={<ProtectedRoute><FriendsRedirect /></ProtectedRoute>} />');
    expect(app).not.toContain("import('./pages/Friends')");
    expect(fs.existsSync(src('pages/Friends.jsx'))).toBe(false);
    expect(fs.existsSync(src('styles/friends.css'))).toBe(false);
  });
});
