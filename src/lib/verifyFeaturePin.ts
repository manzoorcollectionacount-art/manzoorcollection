import { EmailAuthProvider, reauthenticateWithCredential } from 'firebase/auth';
import { auth } from './firebase';
import { apiFetch } from './apiUrl';

export async function verifyFeaturePin(
  feature: 'profit_loss' | 'settings_override',
  password: string
): Promise<{ verified: boolean; error?: string }> {
  if (!password) {
    return { verified: false, error: 'Password is required.' };
  }

  try {
    await apiFetch(
      '/api/auth/verify-feature-pin',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ feature, password }),
      },
      0
    );
    return { verified: true };
  } catch (err: any) {
    const firstMsg = String(err?.message || 'Incorrect password. Please try again.')
      .replace(/^Request failed with status \d+:\s*/, '');

    // If user is signed in online with Firebase Auth and offlinePasswordHash isn't stored yet,
    // verify the typed password genuinely via Firebase re-authentication before sending fresh ID token.
    const fbUser = auth.currentUser;
    if (fbUser && fbUser.email && firstMsg.includes('Offline password') === false) {
      try {
        const cred = EmailAuthProvider.credential(fbUser.email, password);
        await reauthenticateWithCredential(fbUser, cred);
        const firebaseIdToken = await fbUser.getIdToken(true);
        await apiFetch(
          '/api/auth/verify-feature-pin',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ feature, password, firebaseIdToken }),
          },
          0
        );
        return { verified: true };
      } catch {
        // Re-auth failed or server env PIN mismatch
      }
    }

    return {
      verified: false,
      error: firstMsg || 'Incorrect password. Please try again.',
    };
  }
}
