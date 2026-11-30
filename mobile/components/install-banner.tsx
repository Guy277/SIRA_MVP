// Home screen, above « On va où ? »: « Mets SIRA sur ton écran d'accueil », from the second visit,
// in the style of the « Retour vers … » chip. « × » hides it for 30 days (lib/install-app.ts).
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import React from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text } from '@/components/sira-text';
import { dismissInstallBanner, startInstall, useInstall } from '@/lib/install-app';

export function InstallBanner({ width }: { width: number }) {
  const { bannerVisible } = useInstall();
  if (!bannerVisible) return null;
  return (
    <View style={[styles.banner, { width }]}>
      {/* SIRA's own icon, as it will look on the home screen (white logo on black). */}
      <View style={styles.icon}>
        <Image source={require('@/assets/images/sira-logo-white-designer.png')} style={styles.logo} contentFit="contain" />
      </View>
      <Text style={styles.text} numberOfLines={2}>Mets SIRA sur ton écran d’accueil</Text>
      <TouchableOpacity style={styles.install} onPress={() => void startInstall()} activeOpacity={0.85} accessibilityRole="button">
        <Text style={styles.installText}>Installer</Text>
      </TouchableOpacity>
      <TouchableOpacity
        onPress={dismissInstallBanner}
        hitSlop={{ top: 12, bottom: 12, left: 8, right: 12 }}
        accessibilityRole="button"
        accessibilityLabel="Ne plus afficher pour l’instant"
      >
        <Ionicons name="close" size={18} color="#BBBBBB" />
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: '#1E1E1E',
    borderRadius: 18,
    paddingVertical: 9,
    paddingLeft: 9,
    paddingRight: 12,
    marginBottom: 10,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.2,
    shadowRadius: 6,
    elevation: 6,
  },
  icon: { width: 36, height: 36, borderRadius: 10, backgroundColor: '#000000', borderWidth: 1, borderColor: '#F26522', alignItems: 'center', justifyContent: 'center' },
  logo: { width: 24, height: 24 },
  text: { flex: 1, color: '#FFFFFF', fontSize: 13, fontWeight: '700', lineHeight: 17 },
  install: { backgroundColor: '#F26522', borderRadius: 16, paddingVertical: 7, paddingHorizontal: 12 },
  installText: { color: '#FFFFFF', fontSize: 13, fontWeight: '800' },
});
