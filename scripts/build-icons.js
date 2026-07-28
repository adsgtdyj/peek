// Build icons: SVG -> PNG (multi-size) -> ICO
const sharp = require('sharp');
const pngToIco = require('png-to-ico').default;
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'assets', 'icon-drafts', '01-eye-capsule.svg');
const OUT_DIR = path.join(__dirname, '..', 'assets');
const svgBuf = fs.readFileSync(SRC);

const sizes = [16, 24, 32, 48, 64, 128, 256, 512];

(async () => {
  const pngPaths = {};
  for (const s of sizes) {
    const out = path.join(OUT_DIR, `icon-${s}.png`);
    await sharp(svgBuf, { density: 384 })
      .resize(s, s, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toFile(out);
    pngPaths[s] = out;
    console.log('wrote', out);
  }

  // Tray icon (32x32 covers HiDPI reasonably)
  const trayOut = path.join(OUT_DIR, 'tray.png');
  await sharp(svgBuf, { density: 384 })
    .resize(32, 32)
    .png()
    .toFile(trayOut);
  console.log('wrote', trayOut);

  // 512 as primary icon.png (electron-builder can use this too)
  fs.copyFileSync(pngPaths[512], path.join(OUT_DIR, 'icon.png'));
  console.log('wrote icon.png (512x512)');

  // ICO: bundle 16/24/32/48/64/128/256
  const icoSizes = [16, 24, 32, 48, 64, 128, 256];
  const buffers = icoSizes.map(s => fs.readFileSync(pngPaths[s]));
  const ico = await pngToIco(buffers);
  const icoOut = path.join(OUT_DIR, 'icon.ico');
  fs.writeFileSync(icoOut, ico);
  console.log('wrote', icoOut, 'size:', ico.length);
})();
