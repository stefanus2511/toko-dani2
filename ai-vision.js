/**
 * ai-vision.js - Modul AI Vision Terpadu Toko Dani
 * Menggabungkan:
 * 1. YOLO11n Object Detection (deteksi objek & bounding box di kamera)
 * 2. Custom Product Vision (TensorFlow.js MobileNet + Cosine/KNN Embedding)
 *    yang dilatih langsung dari foto produk di IndexedDB
 * 3. Audio Beep Feedback (Web Audio API, tanpa file eksternal)
 */

export const AI_DATASET_DB = "toko-dani-ai-dataset";
export const AI_DATASET_STORE = "photos";
export const PRODUCTS_CACHE_DB = "TokoDaniOfflineDB";

const TFJS_URL = "https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.22.0/dist/tf.min.js";
const MOBILENET_URL = "https://cdn.jsdelivr.net/npm/@tensorflow-models/mobilenet@2.1.1/dist/mobilenet.min.js";
const YOLO_MODULE_URL = "https://esm.sh/@ultralytics/yolo@0.0.48";
const YOLO_REMOTE_MODEL = "https://huggingface.co/unileon-robotics/YOLO11-ONNX/resolve/main/yolo11n.onnx";
const YOLO_LOCAL_MODEL = "./models/yolo11n.onnx";
const MODEL_CACHE = "toko-dani-ai-models-v1";
const MAX_DATA_URL_LENGTH = 1_500_000;

let mobilenetPromise = null;
let loadedMobilenet = null;
let yoloPromise = null;
let loadedYolo = null;
let audioCtx = null;

// ========================================================
// 1. AUDIO FEEDBACK (WEB AUDIO API)
// ========================================================
export function playScanBeep(type = "barcode") {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }

    const now = audioCtx.currentTime;
    if (type === "ai") {
      // Nada ganda lembut untuk deteksi AI
      [880, 1174.66].forEach((freq, idx) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, now + idx * 0.08);
        gain.gain.setValueAtTime(0.08, now + idx * 0.08);
        gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.08 + 0.1);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(now + idx * 0.08);
        osc.stop(now + idx * 0.08 + 0.1);
      });
    } else {
      // Nada tunggal cepat khas kasir barcode
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "square";
      osc.frequency.setValueAtTime(1320, now);
      gain.gain.setValueAtTime(0.05, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.09);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.09);
    }
  } catch (_) {
    // Abaikan jika browser memblokir audio
  }
}

// ========================================================
// 2. INDEXEDDB DATASET PRODUK AI
// ========================================================
export function openAiDatasetDb() {
  return new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) {
      reject(new Error("IndexedDB tidak didukung browser ini."));
      return;
    }
    const request = indexedDB.open(AI_DATASET_DB, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(AI_DATASET_STORE)) {
        request.result.createObjectStore(AI_DATASET_STORE, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function loadAiDataset() {
  try {
    const db = await openAiDatasetDb();
    const list = await new Promise((resolve, reject) => {
      const request = db
        .transaction(AI_DATASET_STORE, "readonly")
        .objectStore(AI_DATASET_STORE)
        .getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return list;
  } catch (error) {
    console.warn("[AI] Dataset AI belum dapat dimuat:", error);
    return [];
  }
}

export async function saveAiPhoto(photo) {
  const db = await openAiDatasetDb();
  await new Promise((resolve, reject) => {
    const request = db
      .transaction(AI_DATASET_STORE, "readwrite")
      .objectStore(AI_DATASET_STORE)
      .put(photo);
    request.onsuccess = () => resolve(true);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return photo;
}

export async function deleteAiPhoto(id) {
  const db = await openAiDatasetDb();
  await new Promise((resolve, reject) => {
    const request = db
      .transaction(AI_DATASET_STORE, "readwrite")
      .objectStore(AI_DATASET_STORE)
      .delete(id);
    request.onsuccess = () => resolve(true);
    request.onerror = () => reject(request.error);
  });
  db.close();
}

export async function deleteAiPhotosForProduct(productId) {
  const db = await openAiDatasetDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(AI_DATASET_STORE, "readwrite");
    const store = tx.objectStore(AI_DATASET_STORE);
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (cursor.value?.productId === productId) cursor.delete();
      cursor.continue();
    };
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function cachedFetch(url, options = {}) {
  if (!("caches" in window)) return fetch(url, options);
  const cache = await caches.open(MODEL_CACHE);
  const cached = await cache.match(url);
  if (cached) return cached;
  const response = await fetch(url, options);
  if (response.ok && (!options.method || options.method === "GET")) {
    await cache.put(url, response.clone());
  }
  return response;
}

// ========================================================
// 3. LAZY SCRIPT & ENGINE LOADERS (OFFLINE-SAFE)
// ========================================================
function loadScriptOnce(url) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${url}"]`);
    if (existing) {
      if (existing.dataset.loaded === "true") {
        resolve();
        return;
      }
      existing.addEventListener("load", () => resolve(), { once: true });
      existing.addEventListener("error", () => reject(new Error(`Gagal memuat ${url}`)), { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = url;
    script.async = true;
    script.crossOrigin = "anonymous";
    script.onload = () => {
      script.dataset.loaded = "true";
      resolve();
    };
    script.onerror = () => reject(new Error(`Gagal memuat skrip ${url}`));
    document.head.appendChild(script);
  });
}

export async function ensureMobileNetLoaded() {
  if (loadedMobilenet) return loadedMobilenet;
  if (mobilenetPromise) return mobilenetPromise;

  mobilenetPromise = (async () => {
    if (!window.tf) {
      await loadScriptOnce(TFJS_URL);
    }
    if (!window.mobilenet) {
      await loadScriptOnce(MOBILENET_URL);
    }
    if (!window.mobilenet) {
      throw new Error("Library MobileNet belum tersedia.");
    }
    loadedMobilenet = await window.mobilenet.load({ version: 2, alpha: 1.0 });
    return loadedMobilenet;
  })().catch((err) => {
    mobilenetPromise = null;
    throw err;
  });

  return mobilenetPromise;
}

export async function ensureYoloLoaded() {
  if (loadedYolo) return loadedYolo;
  if (yoloPromise) return yoloPromise;

  yoloPromise = (async () => {
    if (!navigator.onLine && !(await caches.match(YOLO_MODULE_URL))) {
      throw new Error("Model YOLO belum tersimpan. Hubungkan internet sekali untuk mengunduh model.");
    }
    const mod = await import(YOLO_MODULE_URL);
    const YOLO = mod?.YOLO || mod?.default;
    if (!YOLO) throw new Error("Modul YOLO tidak ditemukan.");

    // Cek terlebih dahulu apakah file model lokal ada & bukan HTML fallback
    let modelUrl = YOLO_REMOTE_MODEL;
    try {
      const head = await fetch(YOLO_LOCAL_MODEL, { method: "HEAD" });
      const contentType = head.headers.get("content-type") || "";
      if (head.ok && !contentType.includes("text/html")) {
        modelUrl = YOLO_LOCAL_MODEL;
      }
    } catch (_) {
      // Gunakan model remote jika cek lokal gagal
    }

    if (modelUrl === YOLO_REMOTE_MODEL && !navigator.onLine && !(await caches.match(modelUrl))) {
      throw new Error("Model YOLO lokal tidak ditemukan dan model remote belum tercache.");
    }
    if (modelUrl === YOLO_REMOTE_MODEL && "caches" in window) {
      const cache = await caches.open(MODEL_CACHE);
      if (!(await cache.match(modelUrl)) && navigator.onLine) {
        const response = await fetch(modelUrl);
        if (!response.ok) throw new Error("Model YOLO gagal diunduh.");
        await cache.put(modelUrl, response.clone());
      }
    }
    loadedYolo = await YOLO.load(modelUrl);
    return loadedYolo;
  })().catch((err) => {
    yoloPromise = null;
    throw err;
  });

  return yoloPromise;
}

// ========================================================
// 4. EKSTRAKSI FITUR GAMBAR & PELATIHAN / MATCHING PRODUK
// ========================================================
let workCanvas = null;

function getWorkCanvas(size = 224) {
  if (!workCanvas) {
    workCanvas = document.createElement("canvas");
  }
  workCanvas.width = size;
  workCanvas.height = size;
  return workCanvas;
}

/**
 * Resize gambar/video ke 224x224 (crop bounding box YOLO jika ada)
 */
function renderSourceToCanvas(source, bbox = null, size = 224) {
  const canvas = getWorkCanvas(size);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const srcW = source.videoWidth || source.naturalWidth || source.width || 0;
  const srcH = source.videoHeight || source.naturalHeight || source.height || 0;
  if (!srcW || !srcH) return null;

  ctx.clearRect(0, 0, size, size);

  if (bbox && bbox.x2 > bbox.x1 && bbox.y2 > bbox.y1) {
    const padX = (bbox.x2 - bbox.x1) * 0.08;
    const padY = (bbox.y2 - bbox.y1) * 0.08;
    const sx = Math.max(0, bbox.x1 - padX);
    const sy = Math.max(0, bbox.y1 - padY);
    const ex = Math.min(srcW, bbox.x2 + padX);
    const ey = Math.min(srcH, bbox.y2 + padY);
    ctx.drawImage(source, sx, sy, ex - sx, ey - sy, 0, 0, size, size);
  } else {
    // Center crop persegi 85% agar latar tepi tidak mengganggu
    const side = Math.min(srcW, srcH) * 0.85;
    const sx = (srcW - side) / 2;
    const sy = (srcH - side) / 2;
    ctx.drawImage(source, sx, sy, side, side, 0, 0, size, size);
  }
  return canvas;
}

/**
 * Ekstrak vektor fitur ternormalisasi L2 dari elemen gambar/video
 */
export async function extractEmbedding(source, bbox = null) {
  const model = await ensureMobileNetLoaded();
  const canvas = renderSourceToCanvas(source, bbox, 224);
  if (!canvas) return null;

  const vector = window.tf.tidy(() => {
    const activation = model.infer(canvas, true);
    const squeezed = activation.squeeze();
    const norm = window.tf.norm(squeezed);
    const normalized = squeezed.div(norm.add(1e-8));
    return Array.from(normalized.dataSync());
  });

  return vector;
}

/**
 * Konversi dataUrl menjadi embedding vektor fitur AI
 */
export function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Gagal membaca gambar dataset."));
    img.src = src;
  });
}

/**
 * Latih / hitung embedding untuk semua foto dataset yang belum terlatih
 */
export async function trainDatasetEmbeddings(dataset, onProgress = null) {
  await ensureMobileNetLoaded();
  const updated = [];
  const needTraining = dataset.filter((p) => !Array.isArray(p.embedding) || !p.embedding.length);
  let done = 0;

  for (const photo of dataset) {
    if (Array.isArray(photo.embedding) && photo.embedding.length) {
      updated.push(photo);
      continue;
    }
    try {
      const img = await loadImageElement(photo.dataUrl);
      const embedding = await extractEmbedding(img, null);
      const enriched = { ...photo, embedding, trainedAt: Date.now() };
      await saveAiPhoto(enriched);
      updated.push(enriched);
    } catch (err) {
      console.warn("[AI] Gagal melatih foto:", photo.id, err);
      updated.push(photo);
    }
    done++;
    if (typeof onProgress === "function") {
      onProgress(done, needTraining.length);
    }
  }
  return updated;
}

/**
 * Hitung Cosine Similarity antara 2 vektor yang sudah ternormalisasi L2
 */
export function cosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB || vecA.length !== vecB.length) return 0;
  let dot = 0;
  for (let i = 0; i < vecA.length; i++) {
    dot += vecA[i] * vecB[i];
  }
  return dot;
}

/**
 * Bangun prototipe per produk dari seluruh foto yang sudah memiliki embedding
 */
export function buildProductPrototypes(dataset) {
  const byProduct = new Map();
  for (const item of dataset || []) {
    if (!Array.isArray(item.embedding) || !item.embedding.length) continue;
    if (!byProduct.has(item.productId)) {
      byProduct.set(item.productId, {
        productId: item.productId,
        productName: item.productName,
        samples: [],
      });
    }
    byProduct.get(item.productId).samples.push(item.embedding);
  }

  const prototypes = [];
  for (const group of byProduct.values()) {
    const dim = group.samples[0].length;
    const mean = new Array(dim).fill(0);
    for (const vec of group.samples) {
      for (let i = 0; i < dim; i++) mean[i] += vec[i];
    }
    let normSq = 0;
    for (let i = 0; i < dim; i++) {
      mean[i] /= group.samples.length;
      normSq += mean[i] * mean[i];
    }
    const norm = Math.sqrt(normSq) || 1;
    for (let i = 0; i < dim; i++) mean[i] /= norm;

    prototypes.push({
      productId: group.productId,
      productName: group.productName,
      sampleCount: group.samples.length,
      centroid: mean,
      samples: group.samples,
    });
  }
  return prototypes;
}

/**
 * Cocokkan frame kamera dengan daftar prototipe produk terlatih
 */
export function matchEmbeddingToPrototypes(queryVec, prototypes, threshold = 0.76) {
  if (!queryVec || !prototypes?.length) {
    return { matched: false, best: null, candidates: [] };
  }

  const scored = prototypes.map((proto) => {
    const centroidSim = cosineSimilarity(queryVec, proto.centroid);
    let maxSampleSim = 0;
    for (const sample of proto.samples) {
      const s = cosineSimilarity(queryVec, sample);
      if (s > maxSampleSim) maxSampleSim = s;
    }
    // Kombinasi centroid (stabilitas) + kemiripan sudut foto terdekat
    const score = centroidSim * 0.4 + maxSampleSim * 0.6;
    return {
      productId: proto.productId,
      productName: proto.productName,
      sampleCount: proto.sampleCount,
      score,
      confidencePct: Math.min(99, Math.max(0, Math.round(score * 100))),
    };
  });

  scored.sort((a, b) => b.score - a.score);
  const best = scored[0];
  const second = scored[1];
  const margin = second ? best.score - second.score : 1;

  // Cocok jika melewati ambang batas akurasi & cukup unggul dibanding produk lain
  const matched = Boolean(
    best &&
      best.score >= threshold &&
      (prototypes.length === 1 || margin >= 0.045 || best.score >= 0.86)
  );

  return {
    matched,
    best,
    margin,
    candidates: scored.slice(0, 3),
  };
}

// ========================================================
// 5. UTILITAS KOMPRESI FOTO & OVERLAY KAMERA
// ========================================================
export function captureCompressedPhotoFromVideo(video, maxDim = 480) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;

  const scale = Math.min(1, maxDim / Math.max(vw, vh));
  const w = Math.round(vw * scale);
  const h = Math.round(vh * scale);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(video, 0, 0, w, h);
  return canvas.toDataURL("image/jpeg", 0.85);
}

export async function compressImageDataUrl(dataUrl, maxDim = 480) {
  if (!String(dataUrl).startsWith("data:image/")) throw new Error("File bukan gambar yang valid.");
  const img = await loadImageElement(dataUrl);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  const scale = Math.min(1, maxDim / Math.max(w, h));
  const cw = Math.round(w * scale);
  const ch = Math.round(h * scale);
  const canvas = document.createElement("canvas");
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0, cw, ch);
  const result = canvas.toDataURL("image/jpeg", 0.78);
  if (result.length > MAX_DATA_URL_LENGTH) {
    throw new Error("Ukuran foto terlalu besar. Gunakan foto dengan resolusi lebih kecil.");
  }
  return result;
}

/**
 * Gambar bounding box YOLO & status overlay di atas <video>
 */
export function drawScannerHud(canvas, video, boxes = [], aiMatch = null) {
  if (!canvas || !video) return;
  const rect = video.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  if (canvas.width !== Math.round(rect.width) || canvas.height !== Math.round(rect.height)) {
    canvas.width = Math.round(rect.width);
    canvas.height = Math.round(rect.height);
  }

  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const vw = video.videoWidth || canvas.width;
  const vh = video.videoHeight || canvas.height;
  // Hitung rasio object-fit: cover
  const scale = Math.max(canvas.width / vw, canvas.height / vh);
  const offsetX = (canvas.width - vw * scale) / 2;
  const offsetY = (canvas.height - vh * scale) / 2;

  // 1. Gambar kotak deteksi YOLO jika ada
  for (const box of boxes || []) {
    const x = box.x1 * scale + offsetX;
    const y = box.y1 * scale + offsetY;
    const w = (box.x2 - box.x1) * scale;
    const h = (box.y2 - box.y1) * scale;

    ctx.strokeStyle = aiMatch?.matched ? "#16a34a" : "#38bdf8";
    ctx.lineWidth = 2.5;
    ctx.strokeRect(x, y, w, h);

    const label = aiMatch?.matched
      ? `${aiMatch.best.productName} (${aiMatch.best.confidencePct}%)`
      : `${box.name} (${Math.round(box.conf * 100)}%)`;

    ctx.font = "bold 12px Plus Jakarta Sans, sans-serif";
    const textW = ctx.measureText(label).width + 12;
    ctx.fillStyle = aiMatch?.matched ? "#16a34a" : "#0284c7";
    ctx.fillRect(x, Math.max(0, y - 22), textW, 20);
    ctx.fillStyle = "#ffffff";
    ctx.fillText(label, x + 6, Math.max(14, y - 7));
  }

  // 2. Jika tidak ada kotak YOLO tapi AI Custom cocok, tampilkan frame fokus hijau
  if ((!boxes || !boxes.length) && aiMatch?.matched) {
    const pad = 26;
    ctx.strokeStyle = "#16a34a";
    ctx.lineWidth = 3;
    ctx.strokeRect(pad, pad, canvas.width - pad * 2, canvas.height - pad * 2);

    const label = `✓ ${aiMatch.best.productName} (${aiMatch.best.confidencePct}%)`;
    ctx.font = "bold 12px Plus Jakarta Sans, sans-serif";
    const tw = ctx.measureText(label).width + 16;
    ctx.fillStyle = "#16a34a";
    ctx.fillRect(pad, pad, tw, 24);
    ctx.fillStyle = "#ffffff";
    ctx.fillText(label, pad + 8, pad + 16);
  }
}
