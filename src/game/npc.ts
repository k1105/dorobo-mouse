import { CONFIG } from '../config';
import { mulberry32 } from './rng';
import type { NavGrid, NavNode } from './nav';

interface Segment {
  t0: number;
  t1: number;
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  /** 終点のフロア。スロープ上では位置から高さを補間するのでフロア番号は目安 */
  layer: number;
}

/**
 * NPCネズミの決定論的シミュレーション。
 * 同じseedなら全クライアントで posAt(t) が同じ値を返すため、位置の通信同期が不要。
 * 移動は歩行グリッド（NavGrid）上のBFS経路に沿うため、棚を貫通しない。
 * 複数フロアのステージではスロープを通って上下階を行き来する。
 */
export class NpcSim {
  private rng: () => number;
  private nav: NavGrid;
  private speed: number;
  /** 立ち止まり時間の個体差（小さいほどせかせか動く） */
  private pauseScale: number;
  /** 小走りで移動する確率（個体差） */
  private scurryChance: number;
  private segs: Segment[] = [];
  private genUntil = 0;
  private searchIdx = 0;
  private seed: number;

  constructor(seed: number, nav: NavGrid) {
    this.seed = seed;
    this.rng = mulberry32(seed);
    this.nav = nav;
    this.speed =
      CONFIG.npcSpeedMin + this.rng() * (CONFIG.npcSpeedMax - CONFIG.npcSpeedMin);
    this.pauseScale = 0.5 + this.rng() * 1.2;
    this.scurryChance = 0.05 + this.rng() * 0.25;
    // 初期位置に少し立ち止まってから動き出す
    const start = this.nav.randomNode(this.rng);
    this.segs.push({
      t0: 0,
      t1: 0.5 + this.rng() * 2,
      x0: start.x,
      z0: start.z,
      x1: start.x,
      z1: start.z,
      layer: start.layer,
    });
    this.genUntil = this.segs[0].t1;
  }

  private lastPos(): NavNode {
    const s = this.segs[this.segs.length - 1];
    return { x: s.x1, z: s.z1, layer: s.layer };
  }

  private walkTo(x: number, z: number, layer: number, speedMult = 1): void {
    const from = this.lastPos();
    const dist = Math.hypot(x - from.x, z - from.z);
    if (dist < 0.01) return;
    const dur = dist / (this.speed * speedMult);
    this.segs.push({
      t0: this.genUntil,
      t1: this.genUntil + dur,
      x0: from.x,
      z0: from.z,
      x1: x,
      z1: z,
      layer,
    });
    this.genUntil += dur;
  }

  private pause(sec: number): void {
    const p = this.lastPos();
    this.segs.push({
      t0: this.genUntil,
      t1: this.genUntil + sec,
      x0: p.x,
      z0: p.z,
      x1: p.x,
      z1: p.z,
      layer: p.layer,
    });
    this.genUntil += sec;
  }

  /** 目的地まで経路に沿って歩く。中継点に少しゆらぎを入れてロボットっぽさを消す */
  private walkPath(dest: NavNode, speedMult: number): void {
    const pts = this.nav.path(this.lastPos(), dest);
    for (const p of pts) {
      const jx = (this.rng() - 0.5) * 0.3;
      const jz = (this.rng() - 0.5) * 0.3;
      this.walkTo(p.x + jx, p.z + jz, p.layer, speedMult);
    }
  }

  /** 次の行動を1つ生成。行動パターンを確率で選ぶ */
  private genNextTrip(): void {
    const r = this.rng();
    if (r < 0.3) {
      this.genBrowse();
    } else if (r < 0.3 + this.scurryChance) {
      this.genTrip(CONFIG.npcScurryMult); // 小走りで別の棚へ
    } else {
      this.genTrip(0.85 + this.rng() * 0.3); // 歩幅にも毎回ゆらぎを入れる
    }
  }

  /** 近くの棚をゆっくり眺めて回る */
  private genBrowse(): void {
    const steps = 1 + Math.floor(this.rng() * 2);
    for (let i = 0; i < steps; i++) {
      const dest = this.nav.randomNodeNear(this.lastPos(), 6, this.rng);
      this.walkPath(dest, 0.6 + this.rng() * 0.25);
      this.pause((0.5 + this.rng() * 2) * this.pauseScale);
    }
  }

  /** 別の売り場を見に行く */
  private genTrip(speedMult: number): void {
    const dest = this.nav.randomNode(this.rng);
    this.walkPath(dest, speedMult);
    this.pause((1 + this.rng() * 4) * this.pauseScale); // 棚の前で品定め
  }

  private ensure(t: number): void {
    while (this.genUntil < t + 5) this.genNextTrip();
  }

  /** 経過時間 t 秒に居る区間の番号 */
  private segIndexAt(t: number): number {
    this.ensure(t);
    // 前回のインデックスから前方に探す（tは単調増加なのでO(1)）
    if (this.searchIdx >= this.segs.length || this.segs[this.searchIdx].t0 > t) {
      this.searchIdx = 0;
    }
    while (
      this.searchIdx < this.segs.length - 1 &&
      this.segs[this.searchIdx].t1 < t
    ) {
      this.searchIdx++;
    }
    return this.searchIdx;
  }

  /**
   * 商品を手に取るしぐさの進み具合（0 = していない、1 = 手を伸ばしきった）。
   * 立ち止まっている区間のうち抽選に当たった区間で、立ち止まって少ししてから 1 回だけ手を伸ばして戻す。
   * 抽選は seed と区間の番号だけで決めて rng は使わない（しぐさの有無で移動の乱数列＝位置が変わらないように）
   */
  reachAt(t: number): number {
    const i = this.segIndexAt(t);
    const s = this.segs[i];
    if (i === 0 || s.x0 !== s.x1 || s.z0 !== s.z1) return 0; // 歩いている・開始直後の待機
    const sec = CONFIG.npcReachSec;
    const spare = s.t1 - s.t0 - sec;
    if (spare < 0.3 || hash01(this.seed, i, 0x5eac) >= CONFIG.npcReachChance) return 0;
    // 立ち止まってすぐ〜立ち去る直前のどこかで始める
    const start = s.t0 + 0.2 + hash01(this.seed, i, 0x7a11) * (spare - 0.3);
    const u = (t - start) / sec;
    if (u <= 0 || u >= 1) return 0;
    // 伸ばす → 少し止める → 戻す
    return Math.min(1, 1.6 * Math.sin(u * Math.PI));
  }

  /** 経過時間 t 秒での位置・向き・フロアを返す（高さは world.heightAt で求める） */
  posAt(t: number): { x: number; z: number; ry: number; layer: number } {
    const s = this.segs[this.segIndexAt(t)];
    const dur = s.t1 - s.t0;
    const k = dur <= 0 ? 1 : Math.min(1, Math.max(0, (t - s.t0) / dur));
    const x = s.x0 + (s.x1 - s.x0) * k;
    const z = s.z0 + (s.z1 - s.z0) * k;
    const dx = s.x1 - s.x0;
    const dz = s.z1 - s.z0;
    const ry = dx * dx + dz * dz > 0.0001 ? Math.atan2(dx, dz) : 0;
    return { x, z, ry, layer: s.layer };
  }
}

/** ゲームseedからNPC群を作る */
export function createNpcSims(seed: number, count: number, nav: NavGrid): NpcSim[] {
  const sims: NpcSim[] = [];
  for (let i = 0; i < count; i++) {
    sims.push(new NpcSim((seed ^ (i * 0x9e3779b9)) >>> 0, nav));
  }
  return sims;
}

/** 整数 3 つから 0〜1 の値を作る（キョロキョロの抽選用。全クライアントで同じ値になる） */
function hash01(a: number, b: number, c: number): number {
  let h = (a ^ Math.imul(b, 0x9e3779b1) ^ Math.imul(c, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * NPC のキョロキョロ（何かを探すように右を見て左を見る）の首の角度（rad）。0 なら正面。
 * seed・NPC番号・ゲーム時刻だけで決まるので、位置と同じく全クライアントで同じ動きになる。
 * 一定間隔（個体ごとに開始をずらす）で抽選し、当たった回だけ 片側 → 反対側 → 正面 と首を振る
 */
export function npcLookYaw(seed: number, idx: number, t: number): number {
  const slot = CONFIG.npcLookSlotSec;
  const tt = t + hash01(seed, idx, -1) * slot;
  const k = Math.floor(tt / slot);
  if (hash01(seed, idx, k) >= CONFIG.npcLookChance) return 0;
  const u = (tt - k * slot) / CONFIG.npcLookSec;
  if (u >= 1) return 0;
  const dir = hash01(seed, idx, k + 0x4000) < 0.5 ? -1 : 1;
  const amp =
    CONFIG.npcLookYawMin + hash01(seed, idx, k + 0x8000) * (CONFIG.npcLookYawMax - CONFIG.npcLookYawMin);
  // 左右それぞれで少し止まって見るように、正弦波の山をつぶす
  return dir * amp * Math.max(-1, Math.min(1, 1.5 * Math.sin(u * Math.PI * 2)));
}
