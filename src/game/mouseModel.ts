import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import mouseUrl from '../assets/mouse.glb?url';

/** ネズミのモデルの身長（足元から耳の先まで） */
const MOUSE_HEIGHT = 1.4;

/**
 * パーツの役割。Blender のマテリアル名の先頭（`_` より前）で決まる（docs/mouse_export.py 参照）。
 * Body=体 / Clothes=服 はアバターごとに色を付け、EyeWhite / Pupil / Nose は Blender で付けた色のまま使う
 */
export type MouseRole = 'Body' | 'Clothes' | 'EyeWhite' | 'Pupil' | 'Nose';
const ROLES: readonly MouseRole[] = ['Body', 'Clothes', 'EyeWhite', 'Pupil', 'Nose'];

export interface MousePart {
  geometry: THREE.BufferGeometry;
  /** GLB のマテリアル（色固定のパーツで共有して使う） */
  material: THREE.Material;
}

export type MouseParts = Partial<Record<MouseRole, MousePart>>;

export interface MouseModel {
  /** 胴（首から下）のパーツ */
  torso: MouseParts;
  /** 頭のパーツ（Blender で `Neck` エンプティの子にしたもの）。ジオメトリの原点は首の軸 */
  head: MouseParts;
  /** 首の軸の位置（ネズミの原点から見た位置） */
  neck: THREE.Vector3;
}

let model: MouseModel | null = null;

/**
 * ネズミのモデル（src/assets/mouse.glb）を読み込む。起動時に一度だけ呼ぶ。
 * パーツを頭・胴それぞれ役割ごとに 1 つのジオメトリへまとめ、ゲームの座標系（前方 +z、原点から足元まで footY）に揃える
 */
export async function loadMouseModel(footY: number): Promise<void> {
  const gltf = await new GLTFLoader().loadAsync(mouseUrl);
  gltf.scene.updateMatrixWorld(true);
  const neckNode = gltf.scene.getObjectByName('Neck');
  const groups = new Map<string, { head: boolean; role: MouseRole; geos: THREE.BufferGeometry[]; material: THREE.Material }>();
  gltf.scene.traverse((o) => {
    if (!(o instanceof THREE.Mesh)) return;
    const material = (Array.isArray(o.material) ? o.material[0] : o.material) as THREE.Material;
    const role = material.name.split('_')[0] as MouseRole;
    if (!ROLES.includes(role)) return;
    let head = false;
    for (let p = o.parent; p; p = p.parent) if (p === neckNode) head = true;
    const src = o.geometry as THREE.BufferGeometry;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', src.getAttribute('position').clone());
    geo.setAttribute('normal', src.getAttribute('normal').clone());
    const index = src.getIndex();
    if (index) geo.setIndex(index.clone());
    geo.applyMatrix4(o.matrixWorld);
    // Blender 側で反転スケール（ミラー）しているパーツは、行列を焼き込むと面が裏返るので巻き順を戻す
    if (o.matrixWorld.determinant() < 0) {
      const idx = geo.getIndex();
      if (idx) {
        for (let i = 0; i < idx.count; i += 3) {
          const a = idx.getX(i);
          idx.setX(i, idx.getX(i + 2));
          idx.setX(i + 2, a);
        }
      }
    }
    const key = `${head ? 'head' : 'torso'}:${role}`;
    const entry = groups.get(key) ?? { head, role, geos: [], material };
    entry.geos.push(geo);
    groups.set(key, entry);
  });

  const box = new THREE.Box3();
  const merged: { head: boolean; role: MouseRole; part: MousePart }[] = [];
  for (const { head, role, geos, material } of groups.values()) {
    const geometry = mergeGeometries(geos);
    for (const g of geos) g.dispose();
    if (!geometry) throw new Error(`mouse.glb: ${role} のパーツをまとめられません`);
    geometry.computeBoundingBox();
    box.union(geometry.boundingBox!);
    merged.push({ head, role, part: { geometry, material } });
  }
  if (!merged.some((e) => e.role === 'Body') || !merged.some((e) => e.role === 'Clothes')) {
    throw new Error('mouse.glb: Body_* / Clothes_* マテリアルのパーツが必要です');
  }
  // Blender では +X 向き（glTF でも +X）に作ってあるので +z 向きに回し、身長と足元の高さを揃える
  const s = MOUSE_HEIGHT / (box.max.y - box.min.y);
  const m = new THREE.Matrix4()
    .makeTranslation(0, -footY, 0)
    .multiply(new THREE.Matrix4().makeScale(s, s, s))
    .multiply(new THREE.Matrix4().makeRotationY(-Math.PI / 2))
    .multiply(new THREE.Matrix4().makeTranslation(0, -box.min.y, 0));
  const neck = neckNode ? neckNode.getWorldPosition(new THREE.Vector3()).applyMatrix4(m) : new THREE.Vector3();
  const result: MouseModel = { torso: {}, head: {}, neck };
  for (const { head, role, part } of merged) {
    part.geometry.applyMatrix4(m);
    // 頭は首の軸まわりに回すので、軸が原点に来るようにずらしておく
    if (head) part.geometry.translate(-neck.x, -neck.y, -neck.z);
    (head ? result.head : result.torso)[role] = part;
  }
  model = result;
}

/** 読み込み済みのモデル。loadMouseModel の完了前に呼ぶとエラー */
export function mouseModel(): MouseModel {
  if (!model) throw new Error('ネズミのモデルが未読み込みです（loadMouseModel を先に呼ぶ）');
  return model;
}
