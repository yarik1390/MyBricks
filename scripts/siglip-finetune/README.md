# SigLIP fine-tune (Google Colab)

Open in Colab: https://colab.research.google.com/github/yarik1390/MyBricks/blob/main/scripts/siglip-finetune/siglip_finetune.ipynb

Fine-tunes the SigLIP image model behind the photo scanner's second opinion
(`siglip/`, `worker/src/lib/siglip.ts`) on the real set photos the app has
collected (`GET /api/training/photos`: Openverse Creative Commons photos,
LEGO.com gallery and Brickset extra photos; never users' scan photos) plus
catalog set images made to look like real photos (random backgrounds, angles,
crops, lighting, shadows, occlusion, JPEG compression), with training batches
full of look-alike sets. Official views are also added to the search gallery,
best view per set, as the app does since PR #231. It measures the current model and the
fine-tuned one on the 78 real test photos (`scripts/scan-eval/test-photos.json`,
never trained on), using Brickognize's saved answers for those photos
(`scripts/scan-eval/brickognize-top5.json`) and the app's exact decision rule
(Brickognize gate 0.60/0.10, fused accept margin 0.20).

Run: Runtime → Change runtime type → A100 GPU, then Runtime → Run all (about
1 to 1.5 h). Results and the exported model go to `MyDrive/bricksvault-siglip/output/`:
`results.md`, `results.json`, `siglip-bricksvault.zip` (transformers.js layout:
`config.json`, `preprocessor_config.json`, `onnx/vision_model.onnx`, checked
against PyTorch and against transformers.js 3.7.5).

The model is only switched into the scanner service if it gives more right
answers with no extra wrong ones. Switching also means re-embedding the
catalog (`siglip_embeddings` reset) because old and new vectors don't mix.
The weights are trained on catalog images: keep them private.

Catalog images come from Brickset's CDN, never Rebrickable: Rebrickable's
Terms (5.4) and AI Policy forbid training or fine-tuning any AI model on its
content. Runs before 2027-01-01 used Rebrickable images; delete their
`catalog-images.tar` and `output/` from `MyDrive/bricksvault-siglip/`.

Smoke test without a GPU: `SIGLIP_QUICK=1 SIGLIP_RAW=$PWD/scripts/scan-eval`
(optionally `SIGLIP_REAL_JSON=<file>` with a page of `/api/training/photos`)
plus the code cells run as a script (300 sets, 12 photos, 1 epoch).
