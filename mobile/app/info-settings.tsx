import React from 'react';
import {
  StyleSheet,
  View,
  TouchableOpacity,
  ScrollView,
  Alert,
  Platform,
} from 'react-native';
import { Text } from '@/components/sira-text';
import { Image } from 'expo-image';
import { useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { goBack } from '@/lib/navigation';

interface InfoItem {
  id: string;
  title: string;
  subtitle: string;
  onPress: () => void;
}

export default function InfoSettingsScreen() {
  const router = useRouter();

  const infoList: InfoItem[] = [
    {
      id: 'about',
      title: 'À propos de SIRA',
      subtitle: 'Notre mission et notre vision',
      onPress: () =>
        Alert.alert(
          'À propos de SIRA',
          'SIRA est une plateforme de mobilité intelligente conçue pour optimiser tes déplacements urbains et interurbains à Abidjan.'
        ),
    },
    {
      id: 'terms',
      title: "Conditions d'utilisation",
      subtitle: "Règles d'utilisation de l'application",
      onPress: () =>
        Alert.alert(
          "Conditions d'utilisation",
          'SIRA est en phase de test : durées et prix sont des estimations, à vérifier sur place.\nTes signalements sont anonymes et visibles par tous les voyageurs : n’y écris ni nom ni numéro de téléphone.'
        ),
    },
    {
      id: 'privacy',
      title: 'Politique de confidentialité',
      subtitle: 'Comment nous protégeons tes données',
      onPress: () => router.push('/privacy'),
    },
    {
      // Pas d'adresse ni de numéro tant que l'équipe n'en a pas ouvert un : seulement ce qui marche dans l'appli.
      id: 'contact',
      title: 'Nous contacter',
      subtitle: "Besoin d'aide ou une question ?",
      onPress: () =>
        Alert.alert(
          'Nous contacter',
          'Pose ta question à SIRA dans « Discuter avec SIRA ». Un souci sur la route ? Signale-le : les autres voyageurs en profitent.'
        ),
    },
  ];

  return (
    <View style={styles.container}>
      <StatusBar style="light" />

      <SafeAreaView style={styles.safeArea} edges={['top', 'bottom']}>
        {/* Top Header Bar */}
        <View style={styles.headerBar}>
          <TouchableOpacity
            style={styles.darkBackBtn}
            onPress={() => goBack(router)}
            activeOpacity={0.8}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
          >
            <Ionicons name="arrow-back" size={20} color="#000000" />
          </TouchableOpacity>

          <Text style={styles.headerTitle}>Informations</Text>
          <View style={styles.headerRightSpacer} />
        </View>

        <ScrollView
          style={styles.scrollView}
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
        >
          {/* Top Logo & Hero Text */}
          <View style={styles.heroSection}>
            <Image
              source={require('@/assets/images/sira-logo-darkmode.png')}
              style={styles.siraLogoImage}
              contentFit="contain"
            />

            <Text style={styles.heroDesc}>
              <Text style={styles.boldText}>SIRA est une plateforme de mobilité intelligente</Text>{'\n'}
              pensée pour simplifier les déplacements à Abidjan.
            </Text>
          </View>

          {/* Info Cards List */}
          <View style={styles.cardsListContainer}>
            {infoList.map((item) => (
              <TouchableOpacity
                key={item.id}
                style={styles.settingCard}
                onPress={item.onPress}
                activeOpacity={0.8}
              >
                <View style={styles.cardTextCol}>
                  <Text style={styles.cardTitle}>{item.title}</Text>
                  <Text style={styles.cardSubtitle}>{item.subtitle}</Text>
                </View>

                <View style={styles.orangeChevronCircle}>
                  <Ionicons name="chevron-forward" size={14} color="#FFFFFF" />
                </View>
              </TouchableOpacity>
            ))}
          </View>

          {/* App Version Info Footer */}
          <View style={styles.versionContainer}>
            <Text style={styles.versionLabel}>Version de l’application</Text>
            <Text style={styles.versionNumber}>1.0.0</Text>
          </View>
        </ScrollView>
      </SafeAreaView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#000000',
  },
  safeArea: {
    flex: 1,
    backgroundColor: '#000000',
  },
  headerBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 14,
    backgroundColor: '#000000',
  },
  darkBackBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: '#F26522',
    justifyContent: 'center',
    alignItems: 'center',
  },
  headerTitle: {
    fontSize: 24,
    fontWeight: '900',
    color: '#FFFFFF',
    marginLeft: 14,
    letterSpacing: -0.2,
  },
  headerRightSpacer: {
    width: 38,
  },
  scrollView: {
    flex: 1,
    backgroundColor: '#000000',
  },
  scrollContent: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 32,
  },
  heroSection: {
    alignItems: 'center',
    marginBottom: 24,
    marginTop: 8,
  },
  siraLogoImage: {
    width: 170,
    height: 90,
    marginBottom: 16,
  },
  heroDesc: {
    fontSize: 14.5,
    color: '#BBBBBB',
    textAlign: 'center',
    lineHeight: 20,
    paddingHorizontal: 10,
  },
  boldText: {
    fontWeight: '900',
    color: '#FFFFFF',
  },
  cardsListContainer: {
    marginBottom: 16,
  },
  settingCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#1E1E1E',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.06)',
    paddingHorizontal: 16,
    paddingVertical: 14,
    marginBottom: 12,
    ...Platform.select({
      ios: {
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.03,
        shadowRadius: 4,
      },
      android: {
        elevation: 1,
      },
    }),
  },
  cardTextCol: {
    flex: 1,
    paddingRight: 12,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: '800',
    color: '#FFFFFF',
    marginBottom: 2,
    letterSpacing: -0.1,
  },
  cardSubtitle: {
    fontSize: 13,
    fontWeight: '400',
    color: '#BBBBBB',
    lineHeight: 17,
  },
  orangeChevronCircle: {
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: '#F26522',
    justifyContent: 'center',
    alignItems: 'center',
  },
  versionContainer: {
    marginTop: 4,
    paddingHorizontal: 4,
  },
  versionLabel: {
    fontSize: 12.5,
    color: '#9CA3AF',
    marginBottom: 2,
  },
  versionNumber: {
    fontSize: 16,
    fontWeight: '900',
    color: '#FFFFFF',
  },
});
