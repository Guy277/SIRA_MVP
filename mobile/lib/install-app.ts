// « Installer SIRA » (Profil screen only): the web app on the home screen, like a real app (full screen, its own icon).
// public/manifest.json already makes it installable; this module says how on each phone:
// - Android / computer (Chrome, Edge, Samsung Internet): the browser's own install window, one touch
//   (the « beforeinstallprompt » event, kept here as soon as the app starts);
// - iPhone / iPad: Apple offers no install button to websites, so the steps are shown (Partager →
//   Sur l'écran d'accueil → Ajouter), in Safari or, failing that, after opening the page in Safari;
// - other browsers: where their menu has it.
// Nothing at all inside the installed app, nor in the app from the stores (Platform.OS !== 'web').
import { useSyncExternalStore } from 'react';
import { Platform } from 'react-native';

export type InstallPlatform = 'android' | 'ios-safari' | 'ios-other' | 'desktop' | 'other';
type InstallPrompt = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> };

const isWeb = Platform.OS === 'web' && typeof window !== 'undefined';

let deferred: InstallPrompt | null = null;
let installed = false;
let sheetOpen = false;
const listeners = new Set<() => void>();
let snapshot = { available: false, canPrompt: false, sheetOpen: false };

function publish() {
  snapshot = {
    available: isWeb && !installed,
    canPrompt: !!deferred,
    sheetOpen,
  };
  listeners.forEach((listener) => listener());
}

function runningInstalled() {
  // iPhone home-screen apps say so with navigator.standalone; the others with the display mode.
  return window.matchMedia?.('(display-mode: standalone)').matches || (window.navigator as { standalone?: boolean }).standalone === true;
}

if (isWeb) {
  installed = runningInstalled();
  window.addEventListener('beforeinstallprompt', (event) => {
    // Kept for the « Installer » button: the browser's own window opens only on a touch.
    event.preventDefault();
    deferred = event as InstallPrompt;
    publish();
  });
  window.addEventListener('appinstalled', () => {
    installed = true;
    deferred = null;
    sheetOpen = false;
    publish();
  });
  // QR code of the presentation (…/?installer=1): the install window opens at once.
  if (!installed && new URLSearchParams(window.location.search).get('installer') === '1') sheetOpen = true;
  publish();
}

export function installPlatform(): InstallPlatform {
  if (!isWeb) return 'other';
  const agent = window.navigator.userAgent;
  // iPadOS presents itself as a Mac, with a touch screen.
  const ios = /iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && window.navigator.maxTouchPoints > 1);
  if (ios) return /CriOS|FxiOS|EdgiOS|OPiOS|GSA|FBAN|FBAV|Instagram|WhatsApp/.test(agent) ? 'ios-other' : 'ios-safari';
  if (/Android/.test(agent)) return 'android';
  if (/Windows|Macintosh|Linux|CrOS/.test(agent)) return 'desktop';
  return 'other';
}

export function useInstall() {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    () => snapshot,
    () => snapshot,
  );
}

// « Installer SIRA » : the browser's install window when it offers one, else the steps.
export async function startInstall() {
  if (deferred) {
    const prompt = deferred;
    deferred = null; // the browser's window can be shown only once
    publish();
    try {
      await prompt.prompt();
      const { outcome } = await prompt.userChoice;
      if (outcome === 'accepted') { installed = true; sheetOpen = false; publish(); }
      return;
    } catch { /* fenêtre refusée par le navigateur : les étapes à la place */ }
  }
  sheetOpen = true;
  publish();
}

export function closeInstallSheet() {
  sheetOpen = false;
  publish();
}
