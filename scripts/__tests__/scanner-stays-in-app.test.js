// After a barcode scan the in-app camera view (getUserMedia + ZXing) keeps
// running under the result sheet. Relaunching ML Kit's Activity there swapped
// the in-app scanner for Google's after every scan (owner device test,
// 2026-12-03). Only the Activity path may relaunch the Activity.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const scanner = readFileSync(new URL('../../public/js/components/scanner.js', import.meta.url), 'utf8');
const features = readFileSync(new URL('../../public/js/lib/scan-features.js', import.meta.url), 'utf8');

describe('barcode scanner stays in-app after a scan', () => {
  it('relaunches the ML Kit Activity only when no in-app camera is running', () => {
    const fn = scanner.slice(scanner.indexOf('function activityScanInUse()'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    assert.match(body, /_liveStop/);
    assert.match(body, /state\.camera\.stream && state\.camera\.detector/);
    const calls = scanner.match(/runNativeBarcodeScan\(\)/g) || [];
    assert.ok(calls.length >= 3);
    assert.doesNotMatch(scanner, /isNativeCapacitor\(\) && !_liveStop\) (setTimeout|runNativeBarcodeScan)/,
      'post-scan relaunch must go through activityScanInUse()');
  });

  it('retries the in-app camera on each new scanner session', () => {
    assert.match(scanner, /if \(fresh\) \{[^}]*_webLiveUnavailable = false;/);
  });

  it('Shelf Snap is behind a switch and the Shelf tab follows it', () => {
    assert.match(features, /export const SHELF_SCAN_ENABLED = (true|false);/);
    assert.match(scanner, /SHELF_SCAN_ENABLED \? \[\["shelf", "bvAdd\.modeShelf"\]\] : \[\]/);
    assert.match(scanner, /state\.camera\.shelf = mode === "image" && !!shelf && SHELF_SCAN_ENABLED;/);
  });
});
