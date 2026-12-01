import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';

export const PREVIEW_FORMATS = ['glb', 'gltf', 'vrm', 'obj', 'stl', 'ply', 'fbx'];

const defaultMaterial = () => new THREE.MeshStandardMaterial({ color: 0xb8c0cc, roughness: 0.6, metalness: 0.05 });

function parseGltf(buffer) {
  return new Promise((resolve, reject) => {
    new GLTFLoader().parse(buffer, '', (gltf) => resolve(gltf.scene), reject);
  });
}

/** 形式に応じてファイル内容を three.js のオブジェクトに変換する。 */
async function parseModel(buffer, format) {
  switch (format) {
    case 'glb':
    case 'gltf':
    case 'vrm':
      return parseGltf(buffer);
    case 'obj':
      return new OBJLoader().parse(new TextDecoder().decode(buffer));
    case 'stl': {
      const geometry = new STLLoader().parse(buffer);
      geometry.computeVertexNormals();
      return new THREE.Mesh(geometry, defaultMaterial());
    }
    case 'ply': {
      const geometry = new PLYLoader().parse(buffer);
      const hasColor = Boolean(geometry.getAttribute('color'));
      if (!geometry.index && geometry.getAttribute('position').count % 3 !== 0) {
        return new THREE.Points(geometry, new THREE.PointsMaterial({ size: 0.01, vertexColors: hasColor, sizeAttenuation: true }));
      }
      geometry.computeVertexNormals();
      const material = defaultMaterial();
      if (hasColor) {
        material.vertexColors = true;
        material.color.set(0xffffff);
      }
      return new THREE.Mesh(geometry, material);
    }
    case 'fbx':
      return new FBXLoader().parse(buffer, '');
    default:
      throw new Error('unsupported');
  }
}

/** URL からファイルを取得する。進捗をコールバックで通知する。 */
export async function fetchWithProgress(url, onProgress) {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body || !total) return res.arrayBuffer();
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress?.(loaded / total);
  }
  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out.buffer;
}

/**
 * container 内に 3D ビューアーを作る。
 * 戻り値の load(buffer, format) でモデルを表示し、capture() で PNG の Blob を得る。
 */
export function createViewer(container) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true, alpha: false });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.domElement.className = 'viewer-canvas';
  container.prepend(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xeef1f5);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 0.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.2);
  sun.position.set(3, 5, 4);
  scene.add(sun);

  const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
  camera.position.set(2, 1.5, 3);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;

  let grid = null;
  let current = null;

  const resize = () => {
    const w = container.clientWidth || 1;
    const h = container.clientHeight || 1;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(container);
  resize();

  let running = true;
  renderer.setAnimationLoop(() => {
    if (!running) return;
    controls.update();
    renderer.render(scene, camera);
  });

  function frame(object) {
    const box = new THREE.Box3().setFromObject(object);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(size.x, size.y, size.z) / 2 || 1;
    // 原点付近に、底面を床に合わせて置く
    object.position.sub(new THREE.Vector3(center.x, box.min.y, center.z));
    const dist = radius / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2)) * 1.1;
    camera.near = dist / 100;
    camera.far = dist * 100;
    camera.position.set(dist * 0.6, size.y * 0.5 + dist * 0.35, dist * 0.8);
    controls.target.set(0, size.y / 2, 0);
    camera.updateProjectionMatrix();
    controls.update();
    if (grid) scene.remove(grid);
    grid = new THREE.GridHelper(radius * 4, 20, 0x9aa4b2, 0xd0d6de);
    scene.add(grid);
  }

  function disposeObject(object) {
    object.traverse((o) => {
      o.geometry?.dispose();
      const mats = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
      for (const m of mats) {
        for (const v of Object.values(m)) if (v && v.isTexture) v.dispose();
        m.dispose();
      }
    });
  }

  return {
    async load(buffer, format) {
      const object = await parseModel(buffer, format);
      if (current) {
        scene.remove(current);
        disposeObject(current);
      }
      current = object;
      scene.add(object);
      frame(object);
    },
    capture(width = 800, height = 600) {
      return new Promise((resolve) => {
        const prevGrid = grid?.visible;
        if (grid) grid.visible = false;
        const size = renderer.getSize(new THREE.Vector2());
        renderer.setSize(width, height, false);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        renderer.render(scene, camera);
        renderer.domElement.toBlob((blob) => {
          if (grid) grid.visible = prevGrid;
          renderer.setSize(size.x, size.y, false);
          camera.aspect = size.x / size.y;
          camera.updateProjectionMatrix();
          resolve(blob);
        }, 'image/png');
      });
    },
    dispose() {
      running = false;
      ro.disconnect();
      if (current) disposeObject(current);
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}

export function webglAvailable() {
  try {
    const canvas = document.createElement('canvas');
    return Boolean(window.WebGLRenderingContext && (canvas.getContext('webgl2') || canvas.getContext('webgl')));
  } catch {
    return false;
  }
}
