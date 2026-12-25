import { MAX_DATA_URL_LENGTH } from './types';

export async function compressPhotoToDataUrl(file: File, maxLen = MAX_DATA_URL_LENGTH): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');

  const dimensions = [220, 180, 140, 110];
  const qualities = [0.78, 0.65, 0.52, 0.4];

  for (const maxDim of dimensions) {
    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

    for (const mime of ['image/webp', 'image/jpeg'] as const) {
      for (const q of qualities) {
        const url = canvas.toDataURL(mime, q);
        if (url.length <= maxLen && url.startsWith(`data:${mime}`)) {
          bitmap.close();
          return url;
        }
      }
    }
  }

  bitmap.close();
  throw new Error(`Could not compress image under ${maxLen.toLocaleString()} characters.`);
}
