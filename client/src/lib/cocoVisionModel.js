import * as tf from '@tensorflow/tfjs';
import * as cocoSsd from '@tensorflow-models/coco-ssd';

let cachedModelPromise = null;
let cachedModel = null;

export function getLoadedCocoModel() {
  return cachedModel;
}

export async function loadCocoModelSingleton(onProgress) {
  if (cachedModel) return cachedModel;
  if (!cachedModelPromise) {
    cachedModelPromise = (async () => {
      onProgress?.('Initializing TensorFlow runtime...');
      await tf.ready();
      try {
        await tf.setBackend('webgl');
      } catch (err) {
        console.warn('WebGL backend unavailable, falling back to CPU:', err);
        await tf.setBackend('cpu');
      }
      onProgress?.('Loading COCO-SSD MobileNetV2...');
      const model = await cocoSsd.load({ base: 'lite_mobilenet_v2' });
      cachedModel = model;
      return model;
    })();
  }
  return cachedModelPromise;
}

export function getActiveTfBackend() {
  try {
    return tf.getBackend() || 'webgl';
  } catch {
    return 'webgl';
  }
}
