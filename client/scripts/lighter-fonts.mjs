// The fonts of the join page, small enough for a weak mobile connection. As built
// they are 5.7 MB before the page can be read: the icon font has over 4000 icons,
// each in every weight, and the text fonts are uncompressed.
//
// Icons are ligatures: the text "play_arrow" becomes one picture. Kept are the
// icons whose name is anywhere in the page's code as a string of its own. That
// catches a few words that aren't meant as icons, and no icon is missed.
import fs from 'node:fs';
import path from 'node:path';
import fontverter from 'fontverter';
import * as hb from 'harfbuzzjs';
import subsetFont from 'subset-font';

function open(sfnt) {
  const font = new hb.Font(new hb.Face(new hb.Blob(new Uint8Array(sfnt)), 0));
  // The one glyph a text turns into, or null.
  const glyph = (text) => {
    const b = new hb.Buffer();
    b.addText(text);
    b.guessSegmentProperties();
    hb.shape(font, b);
    const got = b.getGlyphInfos();
    return got.length === 1 && got[0].codepoint ? got[0].codepoint : null;
  };
  return { font, glyph };
}

export function iconNames(code) {
  return new Set([...code.matchAll(/(?<=["'`>]\s*)[a-z0-9_]{2,}(?=\s*["'`<])/g)].map(m => m[0]));
}

export async function subsetIcons(woff2, words) {
  const sfnt = await fontverter.convert(woff2, 'sfnt');
  const { font, glyph } = open(sfnt);
  // Every icon also has a code point, and a subset is asked for by those.
  const codePoints = new Map();
  for (const u of font.face.collectUnicodes()) codePoints.set(font.nominalGlyph(u), u);
  const icons = [...words].filter(w => codePoints.has(glyph(w)));
  const letters = [...new Set(icons.join(''))].join('');
  const small = await subsetFont(sfnt,
    letters + icons.map(i => String.fromCodePoint(codePoints.get(glyph(i)))).join(''),
    { targetFormat: 'woff2', noLayoutClosure: true, noHinting: true,
      variationAxes: { FILL: 0, GRAD: 0, opsz: 24, wght: 400 } });   // the only style in use
  const check = open(await fontverter.convert(small, 'sfnt'));
  const lost = icons.filter(i => !check.glyph(i));
  if (!icons.length || lost.length) throw new Error(`icons lost: ${lost.join(' ') || 'all'}`);
  return { font: small, icons };
}

export async function lightenFonts(out) {
  const nuxt = path.join(out, '_nuxt');
  const files = fs.readdirSync(nuxt);
  const words = iconNames(files.filter(f => f.endsWith('.js'))
    .map(f => fs.readFileSync(path.join(nuxt, f), 'utf8')).join('\n'));
  for (const name of files.filter(f => /^material-symbols-.*\.woff2$/.test(f))) {
    const { font, icons } = await subsetIcons(fs.readFileSync(path.join(nuxt, name)), words);
    fs.writeFileSync(path.join(nuxt, name), font);
    console.log(`${name}: ${icons.length} icons, ${Math.round(font.length / 1024)} KB`);
  }

  const used = new Set();
  for (const name of files.filter(f => f.endsWith('.css'))) {
    const css = fs.readFileSync(path.join(nuxt, name), 'utf8');
    fs.writeFileSync(path.join(nuxt, name), css.replace(
      /url\((\.\.\/fonts\/[^)]+)\.ttf\)\s*format\("truetype"\)/g, (_, font) => {
        used.add(path.join(nuxt, font));
        return `url(${font}.woff2) format("woff2")`;
      }));
  }
  if (!used.size) throw new Error('the styles name no text fonts: has their address changed?');
  for (const font of used)
    fs.writeFileSync(`${font}.woff2`, await fontverter.convert(fs.readFileSync(`${font}.ttf`), 'woff2'));
  // The other styles nobody asks for. The licences stay.
  for (const f of fs.readdirSync(path.join(out, 'fonts'), { recursive: true }))
    if (f.endsWith('.ttf')) fs.rmSync(path.join(out, 'fonts', f));
}
