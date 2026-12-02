let modelsLoaded = false;
let loadingPromise = null;

export async function ensureFaceModels(onProgress) {
  if (modelsLoaded) return true;
  if (loadingPromise) return loadingPromise;

  loadingPromise = (async () => {
    const faceapi = window.faceapi;
    if (!faceapi) throw new Error("face-api.js non caricato");
    onProgress?.("Caricamento rilevatore volti...");
    await faceapi.nets.tinyFaceDetector.loadFromUri("/models");
    onProgress?.("Caricamento landmarks facciali...");
    await faceapi.nets.faceLandmark68TinyNet.loadFromUri("/models");
    onProgress?.("Caricamento rete riconoscimento 128D...");
    await faceapi.nets.faceRecognitionNet.loadFromUri("/models");
    modelsLoaded = true;
    onProgress?.("AI volti pronta");
    return true;
  })();

  return loadingPromise;
}

export function isModelsLoaded() {
  return modelsLoaded;
}

export function euclideanDistance(a, b) {
  if (!a || !b || a.length !== b.length) return 999;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

export function matchDescriptor(descriptor, registeredFaces = [], threshold = 0.54) {
  let bestName = null;
  let bestId = null;
  let bestDist = 999;

  for (const person of registeredFaces) {
    for (const stored of person.descriptors || []) {
      const dist = euclideanDistance(descriptor, stored);
      if (dist < bestDist) {
        bestDist = dist;
        bestName = person.name;
        bestId = person.id;
      }
    }
  }

  const isFamiliar = bestName !== null && bestDist <= threshold;
  const confidence = Math.max(0, Math.min(100, Math.round((1 - bestDist) * 100)));
  return {
    isFamiliar,
    matchedName: isFamiliar ? bestName : null,
    matchedId: isFamiliar ? bestId : null,
    distance: Number(bestDist.toFixed(3)),
    confidence,
  };
}

export async function detectAndMatchFaces(inputEl, registeredFaces = [], threshold = 0.54) {
  if (!modelsLoaded) return [];
  const faceapi = window.faceapi;
  const opts = new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.45 });
  const results = await faceapi
    .detectAllFaces(inputEl, opts)
    .withFaceLandmarks(true)
    .withFaceDescriptors();

  return results.map((r) => {
    const descArr = Array.from(r.descriptor);
    const match = matchDescriptor(descArr, registeredFaces, threshold);
    return {
      box: {
        x: r.detection.box.x,
        y: r.detection.box.y,
        width: r.detection.box.width,
        height: r.detection.box.height,
      },
      score: r.detection.score,
      descriptor: descArr,
      ...match,
    };
  });
}

export async function extractFaceFromImageElement(imgEl) {
  await ensureFaceModels();
  const faceapi = window.faceapi;
  const opts = new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.35 });
  const res = await faceapi
    .detectSingleFace(imgEl, opts)
    .withFaceLandmarks(true)
    .withFaceDescriptor();

  if (!res) {
    throw new Error("Nessun volto rilevato nella foto. Usa una foto frontale ben illuminata.");
  }

  // Crop avatar thumbnail around face
  const box = res.detection.box;
  const pad = Math.round(Math.max(box.width, box.height) * 0.3);
  const sx = Math.max(0, Math.round(box.x - pad));
  const sy = Math.max(0, Math.round(box.y - pad));
  const sw = Math.min((imgEl.naturalWidth || imgEl.videoWidth || imgEl.width) - sx, Math.round(box.width + pad * 2));
  const sh = Math.min((imgEl.naturalHeight || imgEl.videoHeight || imgEl.height) - sy, Math.round(box.height + pad * 2));

  const c = document.createElement("canvas");
  c.width = 160;
  c.height = 160;
  const ctx = c.getContext("2d");
  ctx.drawImage(imgEl, sx, sy, sw, sh, 0, 0, 160, 160);

  return {
    descriptor: Array.from(res.descriptor),
    avatarDataUrl: c.toDataURL("image/jpeg", 0.82),
  };
}
