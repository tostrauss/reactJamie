import { Navigate, useParams } from 'react-router-dom';
import { storeReferral } from '../utils/referral';

// B06 (Tobi, 09.12.2026): /r/<code> merkt sich den Code und führt zur
// Registrierung. Ein ungültiger Code bricht nichts: es geht trotzdem weiter.
export default function ReferralLanding() {
  const { code } = useParams();
  storeReferral(code);
  return <Navigate to="/register" replace />;
}
