// The « Installer SIRA » window, from the bottom: the browser's own install when it has one (Android,
// computer), else the steps for this phone (iPhone: Partager → Sur l'écran d'accueil → Ajouter).
// Mounted once in app/_layout.tsx; opened by lib/install-app.ts. White, black and orange only.
import { MaterialCommunityIcons, Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import React, { useState } from 'react';
import { Modal, Pressable, StyleSheet, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/sira-text';
import { closeInstallSheet, installPlatform, startInstall, useInstall } from '@/lib/install-app';

type Step = { key: string; content: React.ReactNode };

const ORANGE = '#F26522';
const Bold = ({ children }: { children: React.ReactNode }) => <Text style={styles.bold}>{children}</Text>;
const InlineIcon = ({ children }: { children: React.ReactNode }) => <Text style={styles.inlineIcon}>{children}</Text>;

const IOS_STEPS: Step[] = [
  { key: 'share', content: <>Touche <InlineIcon><Ionicons name="share-outline" size={16} color={ORANGE} /></InlineIcon> <Bold>Partager</Bold> dans la barre de Safari.</> },
  { key: 'home', content: <>Choisis <InlineIcon><MaterialCommunityIcons name="plus-box-outline" size={16} color={ORANGE} /></InlineIcon> <Bold>Sur l’écran d’accueil</Bold> (fais défiler la liste si besoin).</> },
  { key: 'add', content: <>Touche <Bold>Ajouter</Bold>, en haut à droite.</> },
];

const MENU_STEPS: Step[] = [
  { key: 'menu', content: <>Ouvre le menu <InlineIcon><MaterialCommunityIcons name="dots-vertical" size={16} color={ORANGE} /></InlineIcon> du navigateur.</> },
  { key: 'install', content: <>Touche <Bold>Installer l’application</Bold> ou <Bold>Ajouter à l’écran d’accueil</Bold>.</> },
  { key: 'ok', content: <>Confirme : SIRA arrive sur ton écran d’accueil.</> },
];

const DESKTOP_STEPS: Step[] = [
  { key: 'bar', content: <>Chrome ou Edge : touche l’icône <InlineIcon><MaterialCommunityIcons name="monitor-arrow-down" size={16} color={ORANGE} /></InlineIcon> au bout de la barre d’adresse, ou le menu <Bold>⋮</Bold> → <Bold>Installer SIRA</Bold>.</> },
  { key: 'mac', content: <>Safari sur Mac : menu <Bold>Fichier</Bold> → <Bold>Ajouter au Dock</Bold>.</> },
];

export function InstallSheet() {
  const insets = useSafeAreaInsets();
  const { available, canPrompt, sheetOpen } = useInstall();
  const [copied, setCopied] = useState(false);
  if (!available) return null;
  const platform = installPlatform();

  const copyLink = async () => {
    try {
      await window.navigator.clipboard.writeText(window.location.origin);
      setCopied(true);
    } catch { /* presse-papiers refusé : l’adresse reste visible dans la barre */ }
  };

  let intro: string;
  let steps: Step[] = [];
  if (canPrompt) intro = 'SIRA s’ouvrira en plein écran, avec son icône, comme une vraie appli.';
  else if (platform === 'ios-safari') { intro = 'En 3 gestes depuis Safari :'; steps = IOS_STEPS; }
  else if (platform === 'ios-other') { intro = 'Sur iPhone, l’installation se fait depuis Safari. Ouvre cette page dans Safari, puis :'; steps = IOS_STEPS; }
  else if (platform === 'desktop') { intro = 'Sur ordinateur :'; steps = DESKTOP_STEPS; }
  else { intro = 'En 3 gestes depuis ton navigateur :'; steps = MENU_STEPS; }

  return (
    <Modal visible={sheetOpen} transparent animationType="slide" onRequestClose={closeInstallSheet}>
      <Pressable style={styles.backdrop} onPress={closeInstallSheet} accessibilityLabel="Fermer">
        {/* Touches on the sheet stay on it (only the dark backdrop closes it). */}
        <Pressable style={[styles.sheet, { paddingBottom: insets.bottom + 20 }]} onPress={() => {}}>
          <View style={styles.handle} />
          <View style={styles.headerRow}>
      {/* SIRA's own icon, as it will look on the home screen (white logo on black). */}
      <View style={styles.appIcon}>
        <Image source={require('@/assets/images/sira-logo-white-designer.png')} style={styles.logo} contentFit="contain" />
      </View>
            <Text style={styles.title}>Mets SIRA sur ton écran d’accueil</Text>
            <TouchableOpacity onPress={closeInstallSheet} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }} accessibilityRole="button" accessibilityLabel="Fermer">
              <Ionicons name="close" size={22} color="#000000" />
            </TouchableOpacity>
          </View>
          <Text style={styles.intro}>{intro}</Text>

          {steps.map((step, index) => (
            <View key={step.key} style={styles.stepRow}>
              <View style={styles.stepNumber}><Text style={styles.stepNumberText}>{index + 1}</Text></View>
              <Text style={styles.stepText}>{step.content}</Text>
            </View>
          ))}

          {platform === 'ios-other' && !canPrompt && (
            <TouchableOpacity style={styles.secondaryButton} onPress={copyLink} activeOpacity={0.85} accessibilityRole="button">
              <Ionicons name={copied ? 'checkmark' : 'copy-outline'} size={18} color="#000000" />
              <Text style={styles.secondaryText}>{copied ? 'Lien copié : colle-le dans Safari' : 'Copier le lien pour Safari'}</Text>
            </TouchableOpacity>
          )}

          {canPrompt ? (
            <View style={styles.actions}>
              <TouchableOpacity style={styles.laterButton} onPress={closeInstallSheet} activeOpacity={0.85} accessibilityRole="button">
                <Text style={styles.laterText}>Plus tard</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.installButton} onPress={() => void startInstall()} activeOpacity={0.85} accessibilityRole="button">
                <Ionicons name="download-outline" size={18} color="#FFFFFF" />
                <Text style={styles.installText}>Installer</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <TouchableOpacity style={styles.doneButton} onPress={closeInstallSheet} activeOpacity={0.85} accessibilityRole="button">
              <Text style={styles.installText}>Compris</Text>
            </TouchableOpacity>
          )}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0, 0, 0, 0.55)', justifyContent: 'flex-end', alignItems: 'center' },
  // A phone-wide sheet, also on a computer screen.
  sheet: { width: '100%', maxWidth: 480, backgroundColor: '#FFFFFF', borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 22, paddingTop: 10 },
  handle: { alignSelf: 'center', width: 40, height: 5, borderRadius: 3, backgroundColor: '#E5E5E5', marginBottom: 14 },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  appIcon: { width: 44, height: 44, borderRadius: 12, backgroundColor: '#000000', alignItems: 'center', justifyContent: 'center' },
  logo: { width: 30, height: 30 },
  title: { flex: 1, fontSize: 18, fontWeight: '800', color: '#000000' },
  intro: { fontSize: 14, color: '#333333', lineHeight: 20, marginTop: 14, marginBottom: 6 },
  stepRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, marginTop: 12 },
  stepNumber: { width: 26, height: 26, borderRadius: 13, backgroundColor: ORANGE, alignItems: 'center', justifyContent: 'center', marginTop: 1 },
  stepNumberText: { color: '#FFFFFF', fontSize: 13, fontWeight: '800' },
  stepText: { flex: 1, fontSize: 15, color: '#000000', lineHeight: 24 },
  bold: { fontWeight: '800', color: '#000000' },
  inlineIcon: { color: ORANGE },
  secondaryButton: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, marginTop: 18, borderWidth: 1.5, borderColor: '#000000', borderRadius: 26, paddingVertical: 11 },
  secondaryText: { fontSize: 14, fontWeight: '700', color: '#000000' },
  actions: { flexDirection: 'row', gap: 10, marginTop: 22 },
  laterButton: { flex: 1, alignItems: 'center', justifyContent: 'center', borderRadius: 26, borderWidth: 1.5, borderColor: '#000000', paddingVertical: 13 },
  laterText: { fontSize: 15, fontWeight: '700', color: '#000000' },
  installButton: { flex: 1.4, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, borderRadius: 26, backgroundColor: ORANGE, paddingVertical: 13 },
  installText: { fontSize: 15, fontWeight: '800', color: '#FFFFFF' },
  doneButton: { alignItems: 'center', justifyContent: 'center', borderRadius: 26, backgroundColor: '#000000', paddingVertical: 13, marginTop: 22 },
});
