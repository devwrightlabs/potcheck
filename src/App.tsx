import { useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from './components/AppShell';
import { ErrorBoundary } from './components/ErrorBoundary';
import { PegPayCheckoutModal } from './components/PegPayCheckoutModal';
import { LoadingState } from './components/StateViews';
import { HomePage } from './pages/HomePage';
import { PassesPage } from './pages/PassesPage';
import { ShelfPage } from './pages/ShelfPage';
import { SitterPage } from './pages/SitterPage';
import { SupportPage } from './pages/SupportPage';
import { TodayPage } from './pages/TodayPage';
import { TripPage } from './pages/TripPage';
import { emptyShelf, type ShelfState } from './utils/care';
import {
  checkEntitlementTokens,
  hasHomeShelf,
  hasSitterSeason,
  type PegPaySku,
} from './utils/pegpay';
import {
  loadEntitlementTokens,
  loadPiUser,
  loadSessionToken,
  loadShelf,
  saveEntitlementTokens,
  savePiUser,
  saveSessionToken,
  saveShelf,
} from './utils/shelfStore';
import { setActivePaymentUser, type PiUser } from './utils/piSdk';

export function App() {
  const [ready, setReady] = useState(false);
  const [user, setUser] = useState<PiUser | null>(null);
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [shelf, setShelf] = useState<ShelfState>(emptyShelf());
  const [unlocked, setUnlocked] = useState<PegPaySku[]>([]);
  const [checkoutSku, setCheckoutSku] = useState<PegPaySku | null>(null);

  useEffect(() => {
    const storedUser = loadPiUser();
    const storedSession = loadSessionToken();
    setUser(storedUser);
    setActivePaymentUser(storedUser?.uid ?? null);
    setSessionToken(storedSession);
    setShelf(loadShelf());
    const tokens = loadEntitlementTokens();
    void checkEntitlementTokens(tokens, storedSession).then((skus) => {
      setUnlocked(skus);
      setReady(true);
    });
  }, []);

  function updateShelf(next: ShelfState) {
    setShelf(next);
    saveShelf(next);
  }

  function handleSignedIn(next: PiUser, nextSessionToken: string | null) {
    setUser(next);
    setActivePaymentUser(next.uid);
    setSessionToken(nextSessionToken);
    savePiUser(next);
    saveSessionToken(nextSessionToken);
    const tokens = loadEntitlementTokens();
    void checkEntitlementTokens(tokens, nextSessionToken).then(setUnlocked);
  }

  async function handleVerified(result: { sku: PegPaySku; token: string }) {
    const tokens = [...loadEntitlementTokens(), result.token];
    saveEntitlementTokens(tokens);
    const skus = await checkEntitlementTokens(tokens, sessionToken);
    setUnlocked(skus);
    setCheckoutSku(null);
  }

  return (
    <BrowserRouter>
      <AppShell user={user}>
        <ErrorBoundary onResetShelf={() => setShelf(emptyShelf())}>
          {!ready ? (
            <LoadingState />
          ) : (
            <Routes>
              <Route path="/" element={<HomePage user={user} onSignedIn={handleSignedIn} />} />
              <Route
                path="/shelf"
                element={<ShelfPage user={user} shelf={shelf} unlimitedPlants={hasHomeShelf(unlocked)} onChange={updateShelf} />}
              />
              <Route path="/today" element={<TodayPage user={user} shelf={shelf} onChange={updateShelf} />} />
              <Route path="/trip" element={<TripPage user={user} shelf={shelf} sitterSeason={hasSitterSeason(unlocked)} />} />
              <Route
                path="/sitter"
                element={
                  <SitterPage
                    user={user}
                    shelf={shelf}
                    unlimitedLinks={hasSitterSeason(unlocked)}
                    booklet={hasSitterSeason(unlocked)}
                    onChange={updateShelf}
                  />
                }
              />
              <Route
                path="/passes"
                element={
                  <PassesPage
                    unlocked={unlocked}
                    onCheckout={setCheckoutSku}
                    sessionToken={sessionToken}
                    signedIn={Boolean(user && sessionToken)}
                    userId={user?.uid ?? null}
                    onRestored={() => {
                      void checkEntitlementTokens(loadEntitlementTokens(), sessionToken).then(setUnlocked);
                    }}
                  />
                }
              />
              <Route path="/support" element={<SupportPage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          )}
        </ErrorBoundary>
      </AppShell>
      <PegPayCheckoutModal
        sku={checkoutSku}
        user={user}
        sessionToken={sessionToken}
        onClose={() => setCheckoutSku(null)}
        onVerified={handleVerified}
      />
    </BrowserRouter>
  );
}
