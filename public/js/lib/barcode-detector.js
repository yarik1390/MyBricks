// A barcode detector for the in-page camera (getUserMedia <video>).
//
// The browser's own BarcodeDetector when it reads retail codes; otherwise the
// self-hosted ZXing WebAssembly ponyfill (barcode-detector 3.2.5 + zxing-wasm
// 3.1.8, ~1 MB, fetched only when needed). The ponyfill lets the installed
// Android app scan barcodes inside our own camera view (Barcode · Photo ·
// Shelf tabs and Type number stay on screen) on phones where the embedded
// ML Kit camera doesn't start, and gives iOS / Firefox a live barcode scanner.

// No Code 39: LEGO boxes never use it, and it misreads box-edge stripes.
export const BARCODE_FORMATS = ["ean_13", "ean_8", "upc_a", "upc_e", "code_128"];

const PONYFILL_SRC = "/js/vendor/barcode-detector-3.2.5.js";
const WASM_SRC = "/vendor/zxing/zxing_reader-3.1.8.wasm";

let _zxing = null;

function loadScript(doc, src) {
  return new Promise((resolve, reject) => {
    const s = doc.createElement("script");
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`load failed: ${src}`));
    doc.head.appendChild(s);
  });
}

// Loads the ponyfill once and instantiates its WebAssembly module, so a
// missing or blocked .wasm fails here (caller falls back) instead of on the
// first frame.
export function loadZxingDetector(win = globalThis) {
  if (!_zxing) {
    _zxing = (async () => {
      if (!win.BarcodeDetectionAPI?.BarcodeDetector) await loadScript(win.document, PONYFILL_SRC);
      const api = win.BarcodeDetectionAPI;
      if (!api?.BarcodeDetector || !api.prepareZXingModule) throw new Error("ponyfill missing");
      await api.prepareZXingModule({
        overrides: { locateFile: (path, prefix) => (path.endsWith(".wasm") ? WASM_SRC : prefix + path) },
        fireImmediately: true,
      });
      return api.BarcodeDetector;
    })();
    _zxing.catch(() => { _zxing = null; }); // let a later open retry
  }
  return _zxing;
}

async function nativeDetector(win) {
  const BD = win.BarcodeDetector;
  if (typeof BD !== "function") return null;
  try {
    const supported = await BD.getSupportedFormats();
    const formats = BARCODE_FORMATS.filter((f) => supported.includes(f));
    if (!formats.includes("ean_13")) return null;
    return new BD({ formats });
  } catch {
    return null;
  }
}

/**
 * Resolves to { detector, engine: "native" | "zxing" }, or null when neither
 * can run (the caller offers another way in).
 */
export async function createBarcodeDetector(win = globalThis, { allowNative = true } = {}) {
  const native = allowNative ? await nativeDetector(win) : null;
  if (native) return { detector: native, engine: "native" };
  try {
    const BD = await loadZxingDetector(win);
    return { detector: new BD({ formats: BARCODE_FORMATS }), engine: "zxing" };
  } catch {
    return null;
  }
}
