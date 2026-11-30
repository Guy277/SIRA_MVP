import React, { useEffect, useState, useMemo } from 'react';
import {
  StyleSheet,
  View,
  TouchableOpacity,
  Modal,
  Dimensions,
  Platform,
  ActivityIndicator,
} from 'react-native';
import { Text, TextInput, useFocusFrame } from '@/components/sira-text';
import { Image } from 'expo-image';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { CustomBottomTabBar, useTabBarSpace } from '@/components/custom-bottom-tab-bar';
import { OsmMapView } from '@/components/osm-map-view';
import { MapLayersSheet } from '@/components/map-layers-sheet';
import { setMapSettings, useMapSettings } from '@/lib/map-settings';
import { FollowZoneButton } from '@/components/follow-zone-button';
import { notify } from '@/lib/notify';
import { showSuccess } from '@/components/success-card';
import { confirmationsLabel, OPINION_LABEL, opinionFor, rememberReportOpinion, useReportOpinions } from '@/lib/report-opinions';
import { reportPhotoUrl, voteReport, type TrafficReport } from '@/lib/sira-api';
import { REPORT_STATUS_LABEL, REPORT_STYLE, timeAgo, upsertReport, useLiveReports, alertBadge, useAlertCount } from '@/lib/reports';
import { formatClock, formatDistance } from '@/lib/journey-format';
import { goBack } from '@/lib/navigation';
import { ensureCurrentPlace, isApproximate, useCurrentPlace } from '@/lib/places';

const { width, height } = Dimensions.get('window');

// Bottom panel categories filter the live map (maquette id -> API types).
const PANEL_TYPES: Record<string, string[]> = {
  accident: ['accident'],
  embouteillage: ['traffic'],
  route_bloquee: ['blocked', 'works'],
  inondation: ['flood'],
  autre: ['road_damage', 'breakdown', 'transport', 'other'],
};
const PANEL_LABELS: Record<string, string> = {
  accident: 'Accidents', embouteillage: 'Bouchons', route_bloquee: 'Routes bloquées', inondation: 'Inondations', autre: 'Autres incidents',
};

export default function TrafficScreen() {
  const router = useRouter();
  // The search bar's frame turns orange while one types in it.
  const searchFocus = useFocusFrame();
  // The filters float just above the bottom bar and its raised circle.
  const tabBarSpace = useTabBarSpace();
  const alertCount = useAlertCount();
  const [isSearching, setIsSearching] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  // A notification opens its incident directly (Notifications → « incident »).
  const { incident } = useLocalSearchParams<{ incident?: string }>();
  const [selectedId, setSelectedId] = useState<string | null>(incident ?? null);
  useEffect(() => { if (incident) setSelectedId(incident); }, [incident]);
  // Boutons + / − : chaque toucher envoie une demande de zoom à la carte (nouvelle key).
  const [zoomRequest, setZoomRequest] = useState<{ delta: number; key: number } | null>(null);
  const zoom = (delta: number) => setZoomRequest((previous) => ({ delta, key: (previous?.key ?? 0) + 1 }));
  // Calques, 2D / 3D et boussole : sur la carte web (MapLibre) seulement, tant que le téléphone garde sa carte native.
  const mapButtons = Platform.OS === 'web';
  const mapSettings = useMapSettings();
  const [layersOpen, setLayersOpen] = useState(false);
  const [bearing, setBearing] = useState(0);
  const [northRequest, setNorthRequest] = useState<{ key: number } | null>(null);
  // Le voyageur sur la carte (point bleu), et la carte centrée sur lui.
  const here = useCurrentPlace();
  useEffect(() => { void ensureCurrentPlace(); }, []);
  const userPosition = here.status === 'ready' && !here.outside ? here.coordinates : null;
  // A position the device says may be far off gets its margin drawn around the blue dot.
  const userAccuracyM = userPosition && isApproximate(here) && here.status === 'ready' ? here.accuracyM : null;
  // « Ma position »: back on the traveller; without a position, it is asked for again.
  const [centerRequest, setCenterRequest] = useState<{ coordinates: { latitude: number; longitude: number }; key: number; wide?: boolean } | null>(null);
  const [locating, setLocating] = useState(false);
  const locateMe = async () => {
    if (locating) return;
    setLocating(true);
    try {
      const place = await ensureCurrentPlace();
      if (place.status === 'ready' && !place.outside) setCenterRequest({ coordinates: place.coordinates, key: Date.now(), wide: isApproximate(place) });
    } finally {
      setLocating(false);
    }
  };
  // Why the blue dot is missing (or may be off), instead of a map that says nothing.
  const positionNotice = here.status === 'unavailable'
    ? 'Position introuvable : autorise la localisation, puis touche le bouton de position.'
    : here.status === 'ready' && here.outside
      ? 'Tu es hors du Grand Abidjan : ta position n’apparaît pas sur la carte.'
      : here.status === 'ready' && isApproximate(here)
        ? `Ta position est approximative (à ${formatDistance((here.accuracyM ?? 0) / 1000)} près).`
        : null;
  const [panelFilter, setPanelFilter] = useState<string | null>(null);
  const [voting, setVoting] = useState(false);
  const { reports, updatedAt } = useLiveReports();
  // What this phone already said about each report: its window shows it instead of the vote buttons.
  const opinions = useReportOpinions();
  const selectedIncident = reports.find((report) => report.id === selectedId) ?? null;

  const filteredIncidents = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return reports.filter((item) =>
      (!panelFilter || PANEL_TYPES[panelFilter].includes(item.type))
      && (!query || item.location.toLowerCase().includes(query) || item.title.toLowerCase().includes(query)));
  }, [reports, searchQuery, panelFilter]);

  const handleCategoryPress = (categoryType: string) => {
    setPanelFilter((current) => current === categoryType ? null : categoryType);
  };

  const getMarkerColor = (type: string) => (REPORT_STYLE[type] ?? REPORT_STYLE.other).color;
  const getMarkerIcon = (type: string) => (REPORT_STYLE[type] ?? REPORT_STYLE.other).icon;

  // Waze-style confirmation by other users.
  const vote = async (report: TrafficReport, kind: 'confirm' | 'contest') => {
    setVoting(true);
    try {
      upsertReport(await voteReport(report.id, kind));
      rememberReportOpinion(report.id, kind);
      setSelectedId(null);
      showSuccess(kind === 'confirm' ? 'Merci, confirmation enregistrée' : 'Merci, ton avis est enregistré');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Réessaie dans un instant.';
      // One opinion per traveller (the author's report counts as one): no error then, the window
      // simply shows that the opinion is already recorded.
      if (/déjà donné/i.test(message)) rememberReportOpinion(report.id, 'known');
      else notify('Vote impossible', message);
    } finally {
      setVoting(false);
    }
  };

  return (
    <View style={styles.container}>
      <StatusBar style="dark" />

      {/* Full Map View */}
      <View style={styles.mapWrapper}>
        <OsmMapView
          style={styles.mapImage}
          reports={mapSettings.reports ? filteredIncidents : []}
          onReportPress={(report) => setSelectedId(report.id)}
          userPosition={userPosition}
          userAccuracyM={userAccuracyM}
          centerOnUser
          centerRequest={centerRequest}
          zoomRequest={zoomRequest}
          mapStyle={mapSettings.style}
          tilted={mapSettings.tilted}
          showTransitLines={mapSettings.transitLines}
          showBuildings={mapSettings.buildings}
          onBearingChange={setBearing}
          northRequest={northRequest}
        />

        {/* Legend: what the colours of the incidents mean, only when there are incidents to read. */}
        {filteredIncidents.length > 0 && (
        <View style={styles.legendCard}>
          <Text style={styles.legendTitle}>État des signalements</Text>
          <View style={styles.legendRow}>
            <View style={[styles.colorDot, { backgroundColor: '#F59E0B' }]} />
            <Text style={styles.legendText}>À confirmer</Text>
          </View>
          <View style={styles.legendRow}>
            <View style={[styles.colorDot, { backgroundColor: '#EF4444' }]} />
            <Text style={styles.legendText}>Confirmé</Text>
          </View>
          <View style={styles.legendRow}>
            <View style={[styles.colorDot, { backgroundColor: '#991B1B' }]} />
            <Text style={styles.legendText}>Fiable</Text>
          </View>
        </View>
        )}

        {/* Last Updated Badge (Top Right) */}
        <View style={styles.updatedBadge}>
          <View style={styles.greenPulseDot} />
          <Text style={styles.updatedText}>{updatedAt ? `${filteredIncidents.length} signalement${filteredIncidents.length > 1 ? 's' : ''} · ${formatClock(updatedAt)}` : 'Connexion…'}</Text>
        </View>

        {/* Nothing to show: say so, and how to report (instead of an empty map that looks broken). */}
        {updatedAt && filteredIncidents.length === 0 && (
          <View style={styles.emptyCard} accessibilityLiveRegion="polite">
            <Ionicons name="checkmark-circle" size={18} color="#16A34A" />
            <Text style={styles.emptyText}>
              {panelFilter
                ? `Aucun signalement de type « ${PANEL_LABELS[panelFilter]} » en ce moment.`
                : 'Aucun incident signalé pour le moment.'}
              {' '}Touche <Text style={styles.emptyStrong}>⚠</Text> en haut pour en signaler un.
            </Text>
          </View>
        )}

        {/* Boussole : seulement quand la carte est tournée ; la toucher remet le nord en haut. */}
        {mapButtons && Math.abs(bearing) > 1 && (
          <TouchableOpacity style={styles.compassButton} onPress={() => setNorthRequest((previous) => ({ key: (previous?.key ?? 0) + 1 }))}
            activeOpacity={0.8} accessibilityRole="button" accessibilityLabel="Remettre le nord en haut">
            <View style={{ transform: [{ rotate: `${-bearing}deg` }] }}>
              <Ionicons name="navigate" size={18} color="#EF4444" style={styles.compassNeedle} />
            </View>
          </TouchableOpacity>
        )}

        {/* Calques et 2D / 3D au-dessus de « Ma position », puis le zoom */}
        <View style={[styles.zoomControlBox, mapButtons && styles.zoomControlBoxTall]}>
          {mapButtons && (
            <>
              <TouchableOpacity style={[styles.zoomButton, styles.locateButton]} onPress={() => setLayersOpen(true)} activeOpacity={0.8}
                accessibilityRole="button" accessibilityLabel="Calques : type de carte et lignes">
                <Ionicons name="layers-outline" size={20} color="#F26522" />
              </TouchableOpacity>
              <View style={styles.zoomDivider} />
              <TouchableOpacity style={[styles.zoomButton, styles.locateButton]} onPress={() => setMapSettings({ tilted: !mapSettings.tilted })} activeOpacity={0.8}
                accessibilityRole="button" accessibilityLabel={mapSettings.tilted ? 'Repasser la carte en 2D' : 'Voir la carte en 3D'}>
                <Text style={styles.tiltText}>{mapSettings.tilted ? '2D' : '3D'}</Text>
              </TouchableOpacity>
              <View style={styles.zoomGroupGap} />
            </>
          )}
          <TouchableOpacity
            style={[styles.zoomButton, styles.locateButton]}
            onPress={() => { void locateMe(); }}
            activeOpacity={0.8}
            accessibilityRole="button"
            accessibilityLabel="Ma position"
          >
            {locating
              ? <ActivityIndicator size="small" color="#F26522" />
              : <Ionicons name={userPosition ? 'locate' : 'locate-outline'} size={20} color="#F26522" />}
          </TouchableOpacity>
          <View style={styles.zoomDivider} />
          <TouchableOpacity
            style={styles.zoomButton}
            onPress={() => zoom(1)}
            activeOpacity={0.8}
            accessibilityRole="button"
            accessibilityLabel="Zoomer"
          >
            <Ionicons name="add" size={20} color="#FFFFFF" />
          </TouchableOpacity>
          <View style={styles.zoomDivider} />
          <TouchableOpacity
            style={styles.zoomButton}
            onPress={() => zoom(-1)}
            activeOpacity={0.8}
            accessibilityRole="button"
            accessibilityLabel="Dézoomer"
          >
            <Ionicons name="remove" size={20} color="#FFFFFF" />
          </TouchableOpacity>
        </View>

      </View>

      {/* Header Overlay Bar */}
      <SafeAreaView style={styles.safeAreaHeader} edges={['top']}>
        <View style={styles.headerRow}>
          {/* Back Button */}
          <TouchableOpacity
            style={styles.headerIconCircle}
            onPress={() => goBack(router)}
            activeOpacity={0.7}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
          >
            <Ionicons name="arrow-back" size={24} color="#000000" />
          </TouchableOpacity>

          {/* Title */}
          <Text style={styles.headerTitle}>Trafic</Text>

          {/* Right Action Icons Row */}
          <View style={styles.headerRightActions}>
            {/* Notifications Bell */}
            <TouchableOpacity
              style={styles.headerIconCircle}
              onPress={() => router.push('/notifications')}
              activeOpacity={0.7}
            >
              <Ionicons name="notifications" size={22} color="#000000" />
              {alertCount > 0 && (
                <View style={styles.notificationBadge}>
                  <Text style={styles.notificationBadgeText}>{alertBadge(alertCount)}</Text>
                </View>
              )}
            </TouchableOpacity>

            {/* Warning Triangle Report Icon */}
            <TouchableOpacity
              style={styles.headerIconCircle}
              onPress={() => router.push('/report-event')}
              activeOpacity={0.7}
            >
              <Ionicons name="warning" size={24} color="#EF4444" />
            </TouchableOpacity>

            {/* Search Icon */}
            <TouchableOpacity
              style={styles.headerIconCircle}
              onPress={() => {
                setIsSearching((prev) => !prev);
                if (isSearching) setSearchQuery('');
              }}
              activeOpacity={0.7}
            >
              <Ionicons
                name={isSearching ? 'close' : 'search'}
                size={22}
                color="#000000"
              />
            </TouchableOpacity>
          </View>
        </View>

        {/* Expandable Search Input Bar */}
        {isSearching && (
          <View style={[styles.searchBarContainer, searchFocus.frameStyle]}>
            <Ionicons name="search" size={18} color="#64748B" style={{ marginRight: 8 }} />
            <TextInput
              {...searchFocus.inputProps}
              style={styles.searchInput}
              placeholder="Rechercher un axe, une commune (Abobo, Plateau…)"
              placeholderTextColor="#94A3B8"
              value={searchQuery}
              onChangeText={setSearchQuery}
              autoFocus
            />
            {searchQuery.length > 0 && (
              <TouchableOpacity onPress={() => setSearchQuery('')}>
                <Ionicons name="close-circle" size={18} color="#94A3B8" />
              </TouchableOpacity>
            )}
          </View>
        )}
      </SafeAreaView>

      {/* Floating Bottom Incident Category Panel (Floating above Bottom Navigation Bar) */}
      <View style={[styles.bottomFloatingPanelWrapper, { bottom: tabBarSpace - 2 }]}>
        {positionNotice && (
          <TouchableOpacity
            style={styles.positionNotice}
            onPress={() => { void locateMe(); }}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLiveRegion="polite"
          >
            <Ionicons name="locate-outline" size={16} color="#F26522" />
            <Text style={styles.positionNoticeText}>{positionNotice}</Text>
          </TouchableOpacity>
        )}
        {/* Filter in use: which incidents are shown, and how to see all of them again. */}
        {panelFilter && (
          <TouchableOpacity style={styles.filterChip} onPress={() => setPanelFilter(null)} activeOpacity={0.85} accessibilityRole="button"
            accessibilityLabel={`Filtre ${PANEL_LABELS[panelFilter]}. Toucher pour tout afficher.`}>
            <Text style={styles.filterChipText}>{PANEL_LABELS[panelFilter]} seulement · {filteredIncidents.length}</Text>
            <Ionicons name="close" size={14} color="#FFFFFF" />
          </TouchableOpacity>
        )}
        <View style={styles.categoryCardPanel}>
          <TouchableOpacity
            style={styles.categoryItem}
            onPress={() => handleCategoryPress('accident')}
            activeOpacity={0.75}
          >
            <View style={[styles.categoryIconCircle, panelFilter === 'accident' && styles.categoryIconCircleActive]}>
              <Ionicons name="car-sport" size={20} color="#FFFFFF" />
            </View>
            <Text style={styles.categoryLabel} numberOfLines={2}>
              Accident
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.categoryItem}
            onPress={() => handleCategoryPress('embouteillage')}
            activeOpacity={0.75}
          >
            <View style={[styles.categoryIconCircle, panelFilter === 'embouteillage' && styles.categoryIconCircleActive]}>
              <Ionicons name="car" size={20} color="#FFFFFF" />
            </View>
            <Text style={styles.categoryLabel} numberOfLines={2}>
              Bouchon
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.categoryItem}
            onPress={() => handleCategoryPress('route_bloquee')}
            activeOpacity={0.75}
          >
            <View style={[styles.categoryIconCircle, panelFilter === 'route_bloquee' && styles.categoryIconCircleActive]}>
              <Ionicons name="construct" size={18} color="#FFFFFF" />
            </View>
            <Text style={styles.categoryLabel} numberOfLines={2}>
              Route bloquée
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.categoryItem}
            onPress={() => handleCategoryPress('inondation')}
            activeOpacity={0.75}
          >
            <View style={[styles.categoryIconCircle, panelFilter === 'inondation' && styles.categoryIconCircleActive]}>
              <Ionicons name="water" size={20} color="#FFFFFF" />
            </View>
            <Text style={styles.categoryLabel} numberOfLines={2}>
              Inondation
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.categoryItem}
            onPress={() => handleCategoryPress('autre')}
            activeOpacity={0.75}
          >
            <View style={[styles.categoryIconCircle, panelFilter === 'autre' && styles.categoryIconCircleActive]}>
              <Ionicons name="ellipsis-horizontal" size={20} color="#FFFFFF" />
            </View>
            <Text style={styles.categoryLabel} numberOfLines={2}>
              Autre
            </Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Incident Detail Modal */}
      <Modal
        visible={!!selectedIncident}
        transparent
        animationType="slide"
        onRequestClose={() => setSelectedId(null)}
      >
        <TouchableOpacity
          style={styles.modalOverlay}
          activeOpacity={1}
          onPress={() => setSelectedId(null)}
        >
          <View style={styles.modalSheet}>
            <View style={styles.modalHandle} />

            {selectedIncident && (
              <>
                <View style={styles.modalHeaderRow}>
                  <View
                    style={[
                      styles.modalCategoryBadge,
                      { backgroundColor: getMarkerColor(selectedIncident.type) },
                    ]}
                  >
                    <Ionicons
                      name={getMarkerIcon(selectedIncident.type) as any}
                      size={18}
                      color="#FFFFFF"
                    />
                  </View>

                  <View style={{ flex: 1, marginLeft: 12 }}>
                    <Text style={styles.modalTitle}>{selectedIncident.title}</Text>
                    <Text style={styles.modalSubtext}>{selectedIncident.location}</Text>
                  </View>
                </View>

                <View style={styles.modalInfoBox}>
                  <View style={styles.modalInfoRow}>
                    <Text style={styles.modalInfoLabel}>Statut :</Text>
                    <Text
                      style={[
                        styles.modalInfoValue,
                        { color: getMarkerColor(selectedIncident.type) },
                      ]}
                    >
                      {REPORT_STATUS_LABEL[selectedIncident.status]} · {confirmationsLabel(selectedIncident.confirmations)}
                    </Text>
                  </View>

                  <View style={styles.modalInfoRow}>
                    <Text style={styles.modalInfoLabel}>Signalé :</Text>
                    <Text style={styles.modalInfoValue}>{timeAgo(selectedIncident.createdAt)}</Text>
                  </View>

                  {selectedIncident.description ? <Text style={styles.modalDescription}>{selectedIncident.description}</Text> : null}

                  {/* Photos sent by the author, side by side. */}
                  {selectedIncident.photos ? (
                    <View style={styles.modalPhotos}>
                      {Array.from({ length: selectedIncident.photos }, (_, index) => (
                        <Image
                          key={index}
                          source={{ uri: reportPhotoUrl(selectedIncident.id, index) }}
                          style={styles.modalPhoto}
                          contentFit="cover"
                          transition={150}
                          accessibilityLabel={`Photo ${index + 1} de l’événement`}
                        />
                      ))}
                    </View>
                  ) : null}
                </View>

                {opinionFor(opinions, selectedIncident.id) ? (
                  // Already said from this phone (or recorded by the server): no button it would refuse.
                  <View style={styles.opinionDone} accessibilityLiveRegion="polite">
                    <Ionicons name="checkmark-circle" size={20} color="#F26522" />
                    <Text style={styles.opinionDoneText}>{OPINION_LABEL[opinionFor(opinions, selectedIncident.id)!]}</Text>
                  </View>
                ) : (
                <View style={styles.modalActionsRow}>
                  <TouchableOpacity
                    style={styles.modalPrimaryButton}
                    onPress={() => vote(selectedIncident, 'confirm')}
                    disabled={voting}
                    activeOpacity={0.8}
                  >
                    <Ionicons name="thumbs-up" size={18} color="#FFFFFF" style={{ marginRight: 6 }} />
                    <Text style={styles.modalPrimaryButtonText}>Toujours là</Text>
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={styles.modalCloseButton}
                    onPress={() => vote(selectedIncident, 'contest')}
                    disabled={voting}
                    activeOpacity={0.8}
                  >
                    <Text style={styles.modalCloseButtonText}>Plus là</Text>
                  </TouchableOpacity>
                </View>
                )}

                {/* Follow the zone around this report: an alert for each new report there, while SIRA is open. */}
                <FollowZoneButton
                  place={{ label: selectedIncident.location || selectedIncident.title, latitude: selectedIncident.lat, longitude: selectedIncident.lon }}
                />
              </>
            )}
          </View>
        </TouchableOpacity>
      </Modal>

      {/* Bottom Navigation Bar */}
      {mapButtons && <MapLayersSheet visible={layersOpen} onClose={() => setLayersOpen(false)} />}
      <CustomBottomTabBar />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#E5E7EB',
  },
  mapWrapper: {
    ...StyleSheet.absoluteFill,
    justifyContent: 'center',
    alignItems: 'center',
  },
  mapImage: {
    width: '100%',
    height: '100%',
  },
  safeAreaHeader: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    backgroundColor: '#FFFFFF',
    zIndex: 20,
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  headerRow: {
    height: 54,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#FFFFFF',
  },
  headerIconCircle: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  headerTitle: {
    fontSize: 22,
    fontWeight: '800',
    color: '#000000',
    letterSpacing: -0.3,
  },
  headerRightActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  notificationBadge: {
    position: 'absolute',
    top: 4,
    right: 4,
    width: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: '#EF4444',
    justifyContent: 'center',
    alignItems: 'center',
  },
  notificationBadgeText: {
    fontSize: 10,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  searchBarContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    marginHorizontal: 16,
    marginBottom: 8,
    paddingHorizontal: 12,
    height: 44,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    elevation: 4,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    color: '#0F172A',
  },
  legendCard: {
    position: 'absolute',
    top: Platform.OS === 'ios' ? 104 : 94,
    left: 14,
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    padding: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    zIndex: 5,
  },
  legendTitle: {
    fontSize: 11,
    fontWeight: '700',
    color: '#64748B',
    marginBottom: 4,
  },
  emptyCard: {
    position: 'absolute',
    top: Platform.OS === 'ios' ? 146 : 136,
    left: 14,
    right: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    zIndex: 5,
  },
  emptyText: {
    flex: 1,
    fontSize: 13,
    color: '#334155',
  },
  emptyStrong: {
    color: '#EF4444',
    fontWeight: '800',
  },
  filterChip: {
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: '#1E1E1E',
    borderRadius: 16,
    paddingHorizontal: 12,
    paddingVertical: 6,
    marginBottom: 8,
  },
  filterChipText: {
    color: '#FFFFFF',
    fontSize: 12.5,
    fontWeight: '700',
  },
  legendRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginVertical: 2,
  },
  colorDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    marginRight: 8,
  },
  legendText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#1E293B',
  },
  updatedBadge: {
    position: 'absolute',
    top: Platform.OS === 'ios' ? 104 : 94,
    right: 14,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    zIndex: 5,
  },
  greenPulseDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#22C55E',
    marginRight: 6,
  },
  updatedText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#0F172A',
  },
  zoomControlBox: {
    position: 'absolute',
    top: height * 0.42,
    right: 16,
    backgroundColor: '#FFFFFF',
    borderRadius: 22,
    padding: 4,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    alignItems: 'center',
    zIndex: 5,
  },
  zoomButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#F26522',
    justifyContent: 'center',
    alignItems: 'center',
  },
  zoomDivider: {
    height: 6,
  },
  // Deux boutons de plus (Calques, 3D) : la colonne monte d'autant pour ne pas toucher le panneau du bas.
  zoomControlBoxTall: {
    top: height * 0.42 - 92,
  },
  zoomGroupGap: {
    height: 14,
  },
  tiltText: {
    fontSize: 13,
    fontWeight: '800',
    color: '#F26522',
  },
  compassButton: {
    position: 'absolute',
    top: height * 0.42 - 92 - 52,
    right: 20,
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    justifyContent: 'center',
    alignItems: 'center',
    zIndex: 5,
  },
  compassNeedle: {
    transform: [{ rotate: '-45deg' }],
  },
  // White with an orange target, apart from the orange + and −.
  locateButton: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1.5,
    borderColor: '#F26522',
  },
  positionNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    alignSelf: 'stretch',
    marginHorizontal: 4,
    marginBottom: 8,
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  positionNoticeText: {
    flex: 1,
    fontSize: 12.5,
    color: '#334155',
  },
  mapMarkerBadge: {
    position: 'absolute',
    width: 36,
    height: 36,
    borderRadius: 18,
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 2,
    borderColor: '#FFFFFF',
  },
  // Its bottom follows the bar (useTabBarSpace), set where it is drawn.
  bottomFloatingPanelWrapper: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    paddingHorizontal: 10,
    zIndex: 10,
  },
  categoryCardPanel: {
    width: '100%',
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    paddingVertical: 10,
    paddingHorizontal: 4,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    ...Platform.select({
      ios: {
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.15,
        shadowRadius: 10,
      },
      android: {
        elevation: 8,
      },
    }),
  },
  categoryItem: {
    alignItems: 'center',
    justifyContent: 'center',
    flex: 1,
    paddingHorizontal: 2,
  },
  // Filtre en cours : bouton foncé et cerclé, les autres restent orange.
  categoryIconCircleActive: {
    backgroundColor: '#1E1E1E',
    borderWidth: 2,
    borderColor: '#F26522',
  },
  categoryIconCircle: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: '#F26522',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 4,
    shadowColor: '#F26522',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.3,
    shadowRadius: 4,
    elevation: 3,
  },
  // Five labels share the width: slightly smaller on 320-px phones so no
  // word is cut in the middle.
  categoryLabel: {
    fontSize: width < 360 ? 10 : 11,
    lineHeight: width < 360 ? 12 : 13,
    fontWeight: '700',
    color: '#000000',
    textAlign: 'center',
    width: '100%',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.45)',
    justifyContent: 'flex-end',
  },
  modalSheet: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    padding: 20,
    paddingBottom: Platform.OS === 'ios' ? 36 : 24,
  },
  modalHandle: {
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#CBD5E1',
    alignSelf: 'center',
    marginBottom: 16,
  },
  modalHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 14,
  },
  modalCategoryBadge: {
    width: 44,
    height: 44,
    borderRadius: 22,
    justifyContent: 'center',
    alignItems: 'center',
  },
  modalTitle: {
    fontSize: 16,
    fontWeight: '800',
    color: '#0F172A',
  },
  modalSubtext: {
    fontSize: 13,
    color: '#64748B',
    marginTop: 2,
  },
  modalInfoBox: {
    backgroundColor: '#F8FAFC',
    borderRadius: 12,
    padding: 14,
    marginBottom: 16,
    borderWidth: 1,
    borderColor: '#F1F5F9',
  },
  modalInfoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  modalInfoLabel: {
    fontSize: 13,
    color: '#64748B',
  },
  modalInfoValue: {
    fontSize: 13,
    fontWeight: '700',
    color: '#0F172A',
  },
  modalDescription: {
    fontSize: 13,
    color: '#334155',
    marginTop: 6,
    lineHeight: 18,
  },
  modalPhotos: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 10,
  },
  modalPhoto: {
    flex: 1,
    maxWidth: 120,
    aspectRatio: 1,
    borderRadius: 10,
    backgroundColor: '#FFFFFF',
  },
  modalActionsRow: {
    flexDirection: 'row',
    gap: 10,
  },
  opinionDone: {
    height: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: '#FFF4EE',
    borderRadius: 12,
  },
  opinionDoneText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#111111',
  },
  modalPrimaryButton: {
    flex: 1,
    height: 44,
    backgroundColor: '#F26522',
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalPrimaryButtonText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#FFFFFF',
  },
  modalCloseButton: {
    height: 44,
    paddingHorizontal: 16,
    backgroundColor: '#F1F5F9',
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalCloseButtonText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#475569',
  },
});
