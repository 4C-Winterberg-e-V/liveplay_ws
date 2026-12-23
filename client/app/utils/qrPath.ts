import { encode } from 'uqr';

// A QR code as one SVG path: no innerHTML, and crisp at any size.
export function qrPath(text: string): { size: number; path: string } {
  const q = encode(text, { ecc: 'M', border: 2 });
  let path = '';
  q.data.forEach((row, y) => row.forEach((on, x) => { if (on) path += `M${x} ${y}h1v1h-1z`; }));
  return { size: q.size, path };
}
