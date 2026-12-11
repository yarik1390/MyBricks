# Scan recognition test, 2026-11-12

78 real-world photos of 40 sets (`test-photos.json`: 56 built models, 15 boxes,
7 partial views).

## Image index (catalog image embeddings, nearest neighbour)

`@cf/qwen/qwen3-vl-embedding-2b` cannot be called from a Worker (error 5018,
"account is not allowed": the model is reserved for AI Search), so open image
models were run locally with onnxruntime against 2,934 catalog images (a tenth
of the real catalog, so real numbers would be lower).

| Model | Right set first | In top 5 |
| --- | --- | --- |
| SigLIP base patch16-224 (372 MB) | 73% | 99% |
| DINOv2 small (88 MB, 24 MB quantized) | 55% | 73-77% |
| CLIP ViT-B/32 (352 MB) | 47% | 67% |

## Brickognize (today's first photo step, its full catalog)

Right set first in 70 of 78 (90%), in top 5 for 75 of 78 (96%). Boxes 15/15,
built 51/56, partial 4/7. Median answer time about 0.8 s.

| Min score (margin 0.10) | Accepted | Right |
| --- | --- | --- |
| 0.75 (old rule) | 28 | 28 |
| 0.70 | 37 | 37 |
| 0.65 | 51 | 51 |
| 0.60 (new rule) | 55 | 55 |
| 0.55 | 60 | 59 |

Conclusion: an image index does not beat Brickognize, so it is not built. The
old acceptance rule threw away half of Brickognize's correct answers; the
score gate moved from 0.75 to 0.60.

Note: Brickognize rate-limits bursts (HTTP 429 after about 60 requests at 2
per second); space test requests a few seconds apart.

## 2026-11-27: fine-tuned SigLIP (Colab notebook, scripts/siglip-finetune)

L4 GPU, 18,516 catalog sets, 8 epochs, batch 128, catalog images with fake-photo
augmentation and look-alike batches. Same 78 photos, full catalog as gallery.

| Model | SigLIP top-1 | top-5 | Combined first answer | App right / wrong / to AI (margin 0.20) |
|---|---|---|---|---|
| Current (base) | 50/78 | 67/78 | 73/78 | 60 / 0 / 18 |
| Fine-tuned | 43/78 | 55/78 | 67/78 | 63 / 0 / 15 |

Not adopted: +3 app answers is within noise while the model's own ranking got
clearly worse and looser margins made more wrong guesses (0.05: 4 -> 6). Training
on dressed-up catalog images overfits the catalog style; a real gain needs real
photos to train on. The notebook verdict now reports such runs as MIXED.

## 2026-12-03: live check on production (SigLIP check workflow)

Same 78 photos through POST /api/scan/siglip-check (full catalog, live
Brickognize, live Vectorize index with 1,831 extra official views).

- Brickognize confident on 59, all right. Unsure on 19 (right set in its top 5 for 17).
- SigLIP fusion at margin 0.20 answered 3 of the 19: 2 right (42143, 60316),
  1 wrong (10316 Rivendell -> 41075, margin 0.209; Brickognize's own top was
  also 41075). The other 16 go to the AI steps.
- App overall: 61 right, 1 wrong, 16 to AI. Extra views changed nothing here
  (same answers with SIGLIP_VIEWS=0).
- Embedding a photo on a warm container: 0.6-1.4 s. Cold container: the scan's
  3 s budget runs out and SigLIP is skipped (fixed by POST /api/scan/warm, #249).

## Independent photo evaluation

Keep the original 78 photos for development. Use a separate JSON array with
at least 500 independently labeled photos that were never used to tune the
scanner. Each record needs `set`, `kind` (built, box or partial), a public
HTTPS `url` approved for sharing, and `sha256` of the original download.
Keep a record of sources and permission. The live runner sends photos to
recognition services and writes URLs to its output.

Run `node scripts/scan-eval/holdout.mjs path/to/photos.json` offline first.
It checks labels, count, duplicate hashes and URLs, including alternative
Flickr sizes of baseline photos. Review crops, reuploads, rights and training
overlap separately. For a live check, set `HOLDOUT_FILE` to that path in the
existing SigLIP runner environment and leave `LIMIT` unset. Use a session
long enough for the full run. At the default pacing, delays alone take
25 minutes for 500 photos. An incomplete run with fewer than 500 checked
photos fails. The report separates wrong answers and referrals to AI by view.
