// Picking an image for a project's icon on the phone, and the checks it must
// pass before it is uploaded: a raster type under the cap (the web's SVG
// conversion has no counterpart here; the phone's picker is raster-only). The
// picker is lazy-loaded, never imported statically (optionalNative), so a
// binary built without it simply offers no upload.
import { PROJECT_ICON_MAX_BYTES, projectIconImageProblem } from '@codecast/shared/contracts/projectIcon';
import { optionalNative } from '@/lib/optionalNative';

const ImagePicker: typeof import('expo-image-picker') | null = optionalNative(
  'ExponentImagePicker',
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  () => require('expo-image-picker'),
);

export type PickedIcon = { uri: string; mime: string; size: number };

/** Why a picked file cannot be an icon, or null. The same rule the server judges the stored file by.
 *  The phone cannot shrink a photo before upload (no image resize module ships in the
 *  installed binary, and a new native package needs a new build), so a file over the cap
 *  is turned back with what to do, not the server's bare limit. */
export function pickedIconProblem(file: { size: number; mime: string }): string | null {
  const problem = projectIconImageProblem({ size: file.size, contentType: file.mime });
  if (problem && file.size > PROJECT_ICON_MAX_BYTES) {
    return `That image is ${Math.ceil(file.size / 1024)} KB and an icon can be at most ${PROJECT_ICON_MAX_BYTES / 1024} KB. Pick a smaller image, such as a small logo or a screenshot.`;
  }
  return problem;
}

/** A square crop from the photo library, compressed hard (an icon is small).
 *  Null when cancelled or when the installed app has no picker; the second
 *  value says why a null is not a cancel. */
export async function pickIconImage(): Promise<{ picked: PickedIcon | null; unavailable?: boolean }> {
  if (!ImagePicker) return { picked: null, unavailable: true };
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    allowsEditing: true,
    aspect: [1, 1],
    quality: 0.3,
    preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
  });
  if (result.canceled || !result.assets[0]) return { picked: null };
  const asset = result.assets[0];
  const size = asset.fileSize ?? (await (await fetch(asset.uri)).blob()).size;
  return { picked: { uri: asset.uri, mime: asset.mimeType ?? 'image/jpeg', size } };
}
