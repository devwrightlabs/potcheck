import { useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from './components/AppShell';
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
import { loadEntitlementTokens, loadPiUser, loadShelf, saveEntitlementTokens, savePiUser, saveShelf } from './utils/shelfStore';
import type { PiUser } from './utils/piSdk';

export function App() {
  const [ready, setReady] = useState(false);
  const [user, setUser] = useState<PiUser | null>(null);
  const [shelf, setShelf] = useState<ShelfState>(emptyShelf());
  const [unlocked, setUnlocked] = useState<PegPaySku[]>([]);
  const [checkoutSku, setCheckoutSku] = useState<PegPaySku | null>(null);

  useEffect(() => {
    setUser(loadPiUser());
    setShelf(loadShelf());
    const tokens = loadEntitlementTokens();
    void checkEntitlementTokens(tokens).then((skus) => {
      setUnlocked(skus);
      setReady(true);
    });
  }, []);

  function updateShelf(next: ShelfState) {
    setShelf(next);
    saveShelf(next);
  }

  function handleSignedIn(next: PiUser) {
    setUser(next);
    savePiUser(next);
  }

  async function handleVerified(result: { sku: PegPaySku; token: string }) {
    const tokens = [...loadEntitlementTokens(), result.token];
    saveEntitlementTokens(tokens);
    const skus = await checkEntitlementTokens(tokens);
    setUnlocked(skus);
    setCheckoutSku(null);
  }

  return (
    <BrowserRouter>
      <AppShell user={user}>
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
            <Route path="/passes" element={<PassesPage unlocked={unlocked} onCheckout={setCheckoutSku} />} />
            <Route path="/support" element={<SupportPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        )}
      </AppShell>
      <PegPayCheckoutModal sku={checkoutSku} onClose={() => setCheckoutSku(null)} onVerified={handleVerified} />
    </BrowserRouter>
  );
}
