// ゲームバランス調整用の定数。数値を変えて調整する。
export const CONFIG = {
  /** 盗みに必要な滞在時間（秒） */
  stealTimeSec: 5,
  /** 盗みスポットの判定半径 */
  stealRadius: 2.0,
  /** ネズミの移動速度 */
  mouseSpeed: 3.2,
  /** NPCの歩行速度の範囲（個体差） */
  npcSpeedMin: 1.6,
  npcSpeedMax: 3.0,
  /** NPCが小走りするときの速度倍率 */
  npcScurryMult: 1.6,
  /** 1ターンの制限時間（秒）。時間切れで攻守交代（1ラウンド = 第1ターン＋第2ターン） */
  roundTimeSec: 60,
  /** 監視サイドのプレイヤー1人が同時に接続（表示）できるカメラ台数（CCTV画面のモニタ数） */
  maxViewCams: 3,
  /** 1ターンあたりのダウト回数（監視サイドのプレイヤーごと） */
  doubtsPerRound: 3,
  /** 盗み中に体の前で動かす手（球体）の振幅 */
  rummageAmp: 0.15,
  /** 盗み中の手の動きの周波数（Hz。左右の手が交互に動く） */
  rummageHz: 2.4,
  /** 位置情報の送信頻度（Hz） */
  posSendHz: 10,
  /** ターン開始前カウントダウン（秒）。攻守それぞれのスタート画面で 3→2→1 */
  countdownSec: 3,
  /** 各ターン開始前のフィールドインサート（店内をなめるカメラ映像）の長さ（秒） */
  introSec: 3,
  /** 各ターン前の作戦会議タイムの長さ（秒） */
  planningSec: 30,
  /** 作戦会議タイムの前に出す操作説明（サイド別の静止画1枚）の長さ（秒）。0 なら出さない */
  howtoSec: 8,
  /** セット終了のリザルト表示から次のセットの準備に移るまでの時間（秒） */
  setEndSec: 12,
  /** ルーム作成時に選べるセット数の選択肢 */
  setOptions: [1, 2, 3, 5] as readonly number[],
  /** ダウト成功演出の表示時間（秒）。この時間が経ってから攻守交代する */
  doubtEffectSec: 2.5,
  /** 時間切れのときに「タイムアップ！」を表示する時間（秒）。この時間が経ってからターンを終える */
  timeUpSec: 2.5,
  /** ダウト・マークの当たり判定: ネズミの体を囲む縦のカプセルの半径と高さ（ネズミの身長は 1.4） */
  doubtHitRadius: 0.45,
  doubtHitHeight: 1.4,
  /** 当たり判定の画面上の最小半径（CSSピクセル）。遠くに小さく映っている相手でもこの大きさまでは当たる */
  doubtHitMinPx: 14,
  /** マーク機能が ON のとき、同じ相手へのクリックがこの間隔（ミリ秒）以内に続いたらダブルクリック（ダウト）とみなす */
  doubleClickMs: 350,
  /** マークが自動で外れるまでの時間: 既定値と上限（秒。ホストが「くわしい設定」で 0〜上限の間で変える。0 なら時間では外れない） */
  markSec: 10,
  markSecMax: 60,
  /** 監視サイド1人が同時にマークできる人数: 既定値と上限（ホストが「くわしい設定」で 1〜上限の間で変える） */
  markMax: 1,
  markMaxLimit: 5,
  /** 万引きの通達: 遅れの既定値と上限（秒。ホストが「くわしい設定」で 0〜上限の間で変える）、マップに出しておく時間（秒） */
  stealAlertDelaySec: 5,
  stealAlertDelayMaxSec: 20,
  stealAlertShowSec: 6,
  /** 追従カメラの視野角（度） */
  followFov: 60,
  /** 一人称（まんびき目線）カメラの視野角（度） */
  fpsFov: 75,
  /** 一人称カメラの目の高さ（カプセルの頭頂が1.4） */
  fpsEyeHeight: 1.2,
  /** 一人称でA/D・左右キーを押したときの旋回速度（rad/s） */
  fpsTurnSpeed: 2.5,
  // --- ネズミの表示用モーション（world.ts の animateCapsule / npc.ts の npcLookYaw） ---
  /** 向きが変わったときに頭・体が新しい向きへ寄る速さ（1/秒。大きいほどキビキビ、頭 > 体にすると頭が先に向く） */
  motionHeadTurn: 12,
  motionBodyTurn: 6,
  /** 呼吸の速さ（Hz）と、頭のうなずき（rad）・上下（距離） */
  motionBreathHz: 0.45,
  motionBreathNod: 0.06,
  motionBreathLift: 0.012,
  /** 歩行の弾み: 高さ、1 歩く距離あたりの位相（rad。π で 1 回弾む）、弾みが最大になる速さ、頭の揺れ（rad） */
  motionHop: 0.07,
  motionStepRate: 4.5,
  motionWalkSpeed: 1.2,
  motionWalkNod: 0.05,
  /** NPC のキョロキョロ: 判定の間隔（秒）、その間隔ごとに始める確率、1 回の長さ（秒）、首を振る角度の範囲（rad） */
  npcLookSlotSec: 4,
  npcLookChance: 0.35,
  npcLookSec: 2.4,
  npcLookYawMin: 0.6,
  npcLookYawMax: 1.0,
  /**
   * NPC が商品を手に取るしぐさ（片手が棚へ伸びて戻る。「くわしい設定」で ON のときだけ）:
   * 棚の前で立ち止まったときにやる確率、1 回の長さ（秒）、手が届く棚までの距離の上限、手を伸ばす長さの上限
   */
  npcReachChance: 0.6,
  npcReachSec: 1.4,
  npcReachRange: 2.0,
  npcReachLength: 0.85,
  /** 監視サイドのゲームパッド照準カーソルの最高速度（スティックを倒しきったときに1秒で進む距離。画面の高さ=1） */
  padAimSpeed: 0.9,
} as const;

// アバター（ネズミ）のカラーバリエーション。Blender（docs/mouse_variants.blend）から生成する
export { AVATAR_PALETTE } from './avatarPalette';

export const COLORS = {
  /** 色未設定のプレイヤーのフォールバック色 */
  mouse: 0x037bfc,
  floor: 0xe8e6e2,
  shelf: 0x161616,
  wall: 0xc5c2bd,
  exit: 0x43a047,
  camera: 0xd32f2f,
  target: 0xffb300,
  /** ダウト成功時に見破られたプレイヤーが変わる色 */
  caught: 0x2ecc71,
} as const;

/** 盗む商品のリスト（price はポイント。持ち出しに成功するとその分がチームスコアに加算される） */
export interface Item {
  name: string;
  price: number;
}

/** ネズミたちの好物（ピーナッツ・チョコレート・チーズなど）。ポイントの幅は 120〜900 */
export const ITEMS: readonly Item[] = [
  { name: 'ピーナッツ', price: 150 },
  { name: 'チョコレート', price: 250 },
  { name: 'カマンベール', price: 400 },
  { name: 'クラッカー', price: 200 },
  { name: 'ドライフルーツ', price: 180 },
  { name: 'ひまわりの種', price: 150 },
  { name: 'キャラメル', price: 250 },
  { name: 'ポップコーン', price: 200 },
  { name: 'おせんべい', price: 150 },
  { name: 'マシュマロ', price: 160 },
  { name: 'アーモンド', price: 180 },
  { name: 'クッキー', price: 300 },
  { name: 'スモークチーズ', price: 350 },
  { name: 'ナッツミックス', price: 300 },
  { name: 'チーズケーキ', price: 280 },
  { name: '高級チーズ', price: 800 },
  { name: 'トリュフチーズ', price: 900 },
  { name: 'ブルーチーズ', price: 450 },
  { name: '熟成ゴーダ', price: 500 },
  { name: 'クルトン', price: 120 },
] as const;

/**
 * 料金帯ごとの棚の色。ポイントが min 以上なら上から順に最初に当てはまる帯になる。
 * 高い順に 金・銀・銅、安いものは水色。
 */
export const PRICE_TIERS: readonly { name: string; min: number; color: number }[] = [
  { name: '金', min: 500, color: 0xe6b422 },
  { name: '銀', min: 300, color: 0xbfc5cc },
  { name: '銅', min: 200, color: 0xcd7f32 },
  { name: '水色', min: 0, color: 0x7fd4ef },
] as const;

/** ポイントに対応する料金帯（PRICE_TIERS のインデックス）を返す */
export function priceTierIndex(price: number): number {
  const i = PRICE_TIERS.findIndex((t) => price >= t.min);
  return i >= 0 ? i : PRICE_TIERS.length - 1;
}

/** ポイントに対応する棚の色を返す */
export function priceTierColor(price: number): number {
  return (PRICE_TIERS.find((t) => price >= t.min) ?? PRICE_TIERS[PRICE_TIERS.length - 1]).color;
}
