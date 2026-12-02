import { createRequire } from "module";
import path from "path";
import { fileURLToPath } from "url";
import jpeg from "jpeg-js";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MODELS_DIR = path.resolve(__dirname, "..", "public", "models");

let faceapi = null;
let readyPromise = null;

async function ensureModels() {
  if (readyPromise) return readyPromise;
  readyPromise = (async () => {
    faceapi = require("@vladmandic/face-api/dist/face-api.node-wasm.js");
    const tf = faceapi.tf;
    try {
      await tf.setBackend("cpu");
      await tf.ready();
    } catch {}
    await faceapi.nets.tinyFaceDetector.loadFromDisk(MODELS_DIR);
    await faceapi.nets.faceLandmark68TinyNet.loadFromDisk(MODELS_DIR);
    await faceapi.nets.faceRecognitionNet.loadFromDisk(MODELS_DIR);
    return true;
  })();
  return readyPromise;
}

function euclideanDistance(a, b) {
  if (!a || !b || a.length !== b.length) return 999;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

export async function matchFaceFromDataUrl(photoDataUrl, registeredFaces = [], threshold = 0.54) {
  if (!photoDataUrl || typeof photoDataUrl !== "string") return null;
  const m = photoDataUrl.match(/^data:image\/[^;]+;base64,(.+)$/);
  if (!m) return null;

  await ensureModels();
  const raw = jpeg.decode(Buffer.from(m[1], "base64"), { useTArray: true });
  const { width, height, data } = raw;

  const rgb = new Int32Array(width * height * 3);
  for (let i = 0, j = 0; i < data.length; i += 4, j += 3) {
    rgb[j] = data[i];
    rgb[j + 1] = data[i + 1];
    rgb[j + 2] = data[i + 2];
  }

  const tensor = faceapi.tf.tensor3d(rgb, [height, width, 3], "int32");
  try {
    const opts = new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.35 });
    const det = await faceapi
      .detectSingleFace(tensor, opts)
      .withFaceLandmarks(true)
      .withFaceDescriptor();

    if (!det) return { faceFound: false };

    const desc = Array.from(det.descriptor);
    let bestName = null;
    let bestDist = 999;
    for (const person of registeredFaces) {
      for (const stored of person.descriptors || []) {
        const dist = euclideanDistance(desc, stored);
        if (dist < bestDist) {
          bestDist = dist;
          bestName = person.name;
        }
      }
    }

    const isFamiliar = bestName !== null && bestDist <= threshold;
    const confidence = Math.max(0, Math.min(100, Math.round((1 - bestDist) * 100)));
    return {
      faceFound: true,
      isFamiliar,
      matchedName: isFamiliar ? bestName : null,
      confidence,
      distance: Number(bestDist.toFixed(3)),
      descriptor: desc,
    };
  } finally {
    tensor.dispose();
  }
}
