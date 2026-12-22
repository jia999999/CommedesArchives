// Boîte autour du vêtement (pixels assez opaques) avec une petite marge, en fractions de l'image.
// Même calcul que dans le formulaire (admin.html, fonction garmentBox).
import sharp from 'sharp';

export const ALPHA_MIN = 24;   // en dessous : considéré comme fond
export const MARGIN = 0.03;    // marge autour du vêtement (3 % du plus grand côté)

export async function garmentBox(buf) {
  const { data, info } = await sharp(buf).ensureAlpha().extractChannel(3).raw().toBuffer({ resolveWithObject: true });
  const { width: W, height: H } = info;
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      if (data[row + x] >= ALPHA_MIN) {
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null; // rien de détouré
  const m = MARGIN * Math.max(W, H);
  return {
    x0: Math.max(0, (x0 - m) / W), y0: Math.max(0, (y0 - m) / H),
    x1: Math.min(1, (x1 + 1 + m) / W), y1: Math.min(1, (y1 + 1 + m) / H),
  };
}
