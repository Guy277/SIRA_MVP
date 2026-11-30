// Photos of a report (« Ajouter une image ou une photo »): taken or chosen on the phone, sent as JPEG
// once the report exists (POST /reports/:id/photos). The server erases their EXIF (GPS position) and
// keeps them only while the event runs.
import { File } from 'expo-file-system';
import { Platform } from 'react-native';
import * as ImagePicker from 'expo-image-picker';

export const MAX_REPORT_PHOTOS = 3;
// Wide enough to read a plate or a sign on a phone, small to send on a mobile network (~0.1–0.4 Mo).
const MAX_SIDE = 1280;

// preview: what the form shows; body: the JPEG sent (a Blob on the web, the file itself on a phone).
export type ReportPhoto = { preview: string; body: Blob | File };
export type PickPhotoResult = { photo: ReportPhoto } | 'cancelled' | 'refused' | 'failed';

// On the web the picture is redrawn smaller as a JPEG: lighter, and without the camera's EXIF.
async function shrinkForWeb(uri: string): Promise<ReportPhoto> {
  const image = new window.Image();
  image.src = uri;
  await image.decode();
  const scale = Math.min(1, MAX_SIDE / Math.max(image.width, image.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(image.width * scale);
  canvas.height = Math.round(image.height * scale);
  canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.7));
  if (!blob) throw new Error('JPEG impossible');
  return { preview: URL.createObjectURL(blob), body: blob };
}

// onPreparing: the photo is chosen and being made smaller (a second or two for a big one on the web).
export async function pickReportPhoto(source: 'camera' | 'gallery', onPreparing?: () => void): Promise<PickPhotoResult> {
  try {
    if (Platform.OS !== 'web') {
      const permission = source === 'camera'
        ? await ImagePicker.requestCameraPermissionsAsync()
        : await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted) return 'refused';
    }
    const options: ImagePicker.ImagePickerOptions = {
      mediaTypes: ['images'],
      quality: 0.5,
      // iPhone: a JPEG rather than a HEIC photo (the server takes JPEG only).
      preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
    };
    const result = source === 'camera' ? await ImagePicker.launchCameraAsync(options) : await ImagePicker.launchImageLibraryAsync(options);
    const asset = result.canceled ? null : result.assets?.[0];
    if (!asset) return 'cancelled';
    onPreparing?.();
    if (Platform.OS === 'web') return { photo: await shrinkForWeb(asset.uri) };
    return { photo: { preview: asset.uri, body: new File(asset.uri) } };
  } catch {
    return 'failed';
  }
}

// A photo the form no longer shows: its preview is released on the web.
export function releasePhoto(photo: ReportPhoto) {
  if (Platform.OS === 'web' && photo.preview.startsWith('blob:')) URL.revokeObjectURL(photo.preview);
}
