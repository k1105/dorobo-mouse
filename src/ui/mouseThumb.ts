import * as THREE from 'three';
import { makeCapsule } from '../game/world';

/** サムネイルの縦横比（幅 / 高さ）。style.css の .cap と揃える */
const ASPECT = 120 / 168;
const HEIGHT_PX = 336;

const cache = new Map<number, string>();

/**
 * ネズミの静止画（透過PNGの data URL）。color はパレットの服の色。
 * ロビーのチーム枠など、HTML を作り直す場所にネズミの見た目を出すためのもの。
 * 色ごとに一度だけ描画して使い回す（描画用の WebGL コンテキストはその場で破棄する）
 */
export function mouseThumb(color: number): string {
  const hit = cache.get(color);
  if (hit) return hit;

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setSize(Math.round(HEIGHT_PX * ASPECT), HEIGHT_PX, false);
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x666666, 1.5));
  const dir = new THREE.DirectionalLight(0xffffff, 1.1);
  dir.position.set(3, 6, 4);
  scene.add(dir);
  const mouse = makeCapsule(color);
  mouse.rotation.y = 0.5; // 少し斜めを向かせて鼻先の長さが分かるようにする
  scene.add(mouse);
  const camera = new THREE.PerspectiveCamera(28, ASPECT, 0.1, 20);
  camera.position.set(0, 1.2, 3.05);
  camera.lookAt(0.06, 0.7, 0);
  renderer.render(scene, camera);
  const url = renderer.domElement.toDataURL('image/png');

  scene.traverse((o) => {
    if (o instanceof THREE.Mesh) {
      o.geometry.dispose();
      (o.material as THREE.Material).dispose();
    }
  });
  renderer.dispose();
  renderer.forceContextLoss();

  cache.set(color, url);
  return url;
}
