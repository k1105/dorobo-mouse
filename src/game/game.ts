import * as THREE from 'three';
import { AVATAR_PALETTE, CONFIG, COLORS } from '../config';
import type { NetAdapter } from '../net';
import type { DoubtRule, GameEvent, LogPlayer, MatchOptions, PhaseState, PlayerInfo, PosMsg, Role, Round, SetResult, Team } from '../types';
import { isMouseInRound, logTurnKey, miceTeamOf, planningUntil, setsWon, teamOf, TEAM_LABELS, toDoubtRule, toMatchOptions } from '../types';
import { TurnLogger } from './logger';
import { pt, roundLabel, sideLabel, SIDE_MICE, turnLabel } from '../ui/text';
import { mulberry32 } from './rng';
import { Controls } from './controls';
import { PAD } from './gamepad';
import { CctvView } from './cctv';
import { CamMapView, MiniMapView } from '../ui/map';
import { createNpcSims, npcLookYaw, NpcSim } from './npc';
import {
  buildWorld,
  CAPSULE_Y,
  LABEL_LAYER,
  makeCapsule,
  animateCapsule,
  animateStealHands,
  animateReachHand,
  setCapsuleBodyVisible,
  makeNameLabel,
  setCapsuleColor,
  setCapsuleHighlight,
  UPPER_LAYER,
  UPPER_LAYER_MIN_Y,
  type MoverPos,
  type Spot,
  type World,
} from './world';
import { getStage, type StageDef } from './stages';

import { Hud, type NextChoice } from '../ui/hud';

/** フィールドインサートのカメラカット（from→to へスイープしながら lookFrom→lookTo を注視する） */
interface IntroShot {
  from: THREE.Vector3;
  to: THREE.Vector3;
  lookFrom: THREE.Vector3;
  lookTo: THREE.Vector3;
}

interface RemoteAvatar {
  mesh: THREE.Group;
  target: PosMsg | null;
  /** 補間済みの実位置。mesh.position はこれを追う表示用 */
  sx: number;
  sz: number;
  /** 補間済みの高さ（スロープの昇り降りで段差に見えないように） */
  sy: number;
  /** ダウトされて姿を消す（退場する）までの時刻(performance.now)。この間は再ダウトの対象外 */
  caughtUntil: number;
  /** ダウトの空振り（ダウト条件 thief で盗んでいなかった）で赤く光らせる終了時刻(performance.now)。0なら光っていない */
  flashUntil: number;
}

/** 監視サイドがクリックで指せる相手（一般客 or まんびきサイドのプレイヤー）。key はマークの共有に使う名前 */
type DoubtTarget =
  | { kind: 'npc'; idx: number; key: string; mesh: THREE.Group }
  | { kind: 'player'; pid: string; key: string; mesh: THREE.Group };

/**
 * 1ターン分のゲーム本体。制限時間が経過するとターンが終わり、
 * 第1ターン(round=1)は firstMice のチームがまんびきサイド、第2ターン(round=2)は攻守交代する。main.tsがターンごとに作り直す。
 * ダウト成功ではターンは終わらず、見破られたプレイヤーは商品を失ってゲームから退場し、
 * 観戦者と同じ神様目線（店内全体の俯瞰）でターン終了まで見守る。
 */
export class Game {
  readonly round: Round;
  /** 現在のセット（1始まり）と総セット数。スコアは同じセットのイベントだけを集計する */
  readonly set: number;
  private sets: number;
  /** 第1ターンにまんびきサイドになるチーム */
  private firstMice: Team;
  /**
   * 試合終了後のネクスト選択画面で選んだときに呼ばれる（main.ts が画面遷移する）。
   * もう一度勝負する / 別のエリアで勝負する / ゲームを止める
   */
  onEndChoice: ((choice: NextChoice) => void) | null = null;
  private net: NetAdapter;
  private room: string;
  private myRole: Role;
  private myTeam: Team | null;
  private amMouse: boolean;
  private amCat: boolean;
  private startAt: number;
  private seed: number;
  private stage: StageDef;

  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private followCam = new THREE.PerspectiveCamera(CONFIG.followFov, 1, 0.1, 200);
  private world: World;
  private controls = new Controls();
  private hud: Hud;
  private cctv: CctvView | null = null;
  private camMap: CamMapView | null = null;
  /** まんびきサイド用の常時表示ミニマップ（左下）。監視サイドのカメラマップと同じ図に自分の位置を重ねる */
  private miniMap: MiniMapView | null = null;
  private raycaster = new THREE.Raycaster();

  private myMesh: THREE.Group | null = null;
  private selfRing: THREE.Mesh | null = null;
  /** 揺れモーション抜きの自分の実位置（移動・判定はこちらを使う）。floor はいるフロア（スロープ上は直前のフロア） */
  private base: MoverPos = { x: 0, z: 0, floor: 0 };
  /** 観戦（退場後・役割なし）の俯瞰で上階を表示するか。Fキーで切替 */
  private spectateUpper = false;
  private remotes = new Map<string, RemoteAvatar>();
  private npcSims: NpcSim[];
  private npcMeshes: THREE.Group[] = [];
  private npcFlashUntil: number[] = [];
  /** NPCごとの色（パレットからseedで配色。プレイヤーの着せ替えと同じパレットなので紛れられる） */
  private npcColors: number[] = [];
  /** 各ターン開始前のフィールドインサート（店内をなめる映像） */
  private introShots: IntroShot[] = [];
  private introCam = new THREE.PerspectiveCamera(60, 1, 0.1, 300);
  private introActive = false;
  /** リザルト表示中（操作UI・マップ・モニタ枠は隠したまま） */
  private showingResult = false;
  /** 最終結果 → セレモニー → ネクスト選択 を表示している間 true（main.ts はこの間 phase が lobby に戻ってもゲームを閉じない） */
  inEndSequence = false;

  private stealCount = 0;
  private myCarrying = 0;
  /** 所持中の商品の合計ポイント。出口を通るとこの値がスコアに加算される */
  private myCarryingValue = 0;
  private scoreA = 0;
  private scoreB = 0;
  private myDoubtsUsed = 0;
  /** ダウトの成立条件（phase から。thief なら盗み中 or 商品を持っているプレイヤーだけ成功） */
  private doubtRule: DoubtRule;
  /** 切り替えできる機能（phase から。マーク・万引きの通達） */
  private options: MatchOptions;
  /** 監視サイド: マウスカーソルの位置（ビューポート座標）。モニタの上に無ければ null */
  private pointer: { x: number; y: number } | null = null;
  /** 監視サイド: カーソル（照準）が当たっている相手のネズミ。光らせて、足元にリングを出す */
  private hoverMesh: THREE.Group | null = null;
  private hoverRing: THREE.Mesh | null = null;
  /** マーク: 自分が付けた相手（DoubtTarget.key → 自動で外れる時刻。performance.now() 基準、外れないなら Infinity。古い順） / 相方が付けた相手と、頭上に出す印 */
  private myMarks = new Map<string, number>();
  private otherMarks = new Set<string>();
  private markMeshes = new Map<string, THREE.Mesh>();
  private markGeo: THREE.BufferGeometry | null = null;
  private markMatMine: THREE.MeshBasicMaterial | null = null;
  private markMatOther: THREE.MeshBasicMaterial | null = null;
  /** マーク機能が ON のときの直前のクリック（同じ相手に続けてクリックしたらダウト） */
  private lastClick: { key: string; at: number } | null = null;
  /** 万引きの通達の予約（at = マップに出す時刻。Date.now() 基準） */
  private stealAlerts: { at: number; spotIdx: number }[] = [];
  /** 時間切れの「タイムアップ！」を出したか */
  private timeUpShown = false;
  /** このターンで商品を持っているまんびきサイドのプレイヤーのID（盗んだら入る。脱出・ダウトで退場するので外す必要はない） */
  private carryingMice = new Set<string>();
  /** 盗み中のスポットと開始時刻（ゲーム内時間）。nullなら盗んでいない */
  private stealSpot: Spot | null = null;
  private stealStart: number | null = null;
  /**
   * ダウトされたプレイヤーが退場する時刻（ゲーム内時間）。ダウトされた直後は演出のためこの時刻まで
   * その場に（緑色で）見えたまま固まり、その後退場する。nullなら通常状態
   */
  private eliminateAt: number | null = null;
  /** 退場済み（ダウトされた or 商品を持って店外へ脱出した）。自分のアバターは消え、俯瞰で観戦中 */
  private eliminated = false;
  /** 商品を持って店外へ脱出して退場した（eliminated の内訳。HUD表示用） */
  private escaped = false;
  /** このターンでダウトされた（退場した）まんびきサイドのプレイヤーのID */
  private caughtMice = new Set<string>();
  /** このターンで商品を持って店外へ脱出した（退場した）まんびきサイドのプレイヤーのID */
  private escapedMice = new Set<string>();
  /** まんびきサイド全員が退場（ダウト or 脱出）したときに、演出を見せてからターンを即終了する時刻（ゲーム内時間） */
  private allOutAt: number | null = null;
  /** 一人称（まんびき目線）カメラモード。まんびきサイドのデフォルトで、HUDのボタンで追従カメラとトグル */
  private fpsMode = true;
  private phase: PhaseState;
  private endSent = false;
  private seenEvents = new Set<string>();
  private eventsInitialized = false;

  /** 移動ログの書き込み（phase.logId があるときだけ。エディタのテストプレイでは無い） */
  private logger: TurnLogger | null = null;

  private raf = 0;
  private lastFrame = performance.now();
  private lastPosSend = 0;
  private unsubs: (() => void)[] = [];
  private disposed = false;

  constructor(
    private container: HTMLElement,
    net: NetAdapter,
    room: string,
    private players: Record<string, PlayerInfo>,
    phase: PhaseState,
  ) {
    this.net = net;
    this.room = room;
    this.phase = phase;
    this.round = phase.round ?? 1;
    this.set = phase.set ?? 1;
    this.sets = phase.sets ?? 1;
    this.firstMice = phase.firstMice ?? 'A';
    this.doubtRule = toDoubtRule(phase.doubtRule);
    this.options = toMatchOptions(phase.options);
    this.myRole = players[net.clientId]?.role ?? 'none';
    this.myTeam = teamOf(this.myRole);
    this.amMouse = this.myRole !== 'none' && isMouseInRound(this.myRole, this.round, this.firstMice);
    this.amCat = this.myTeam !== null && !this.amMouse;
    this.startAt = phase.startAt ?? Date.now();
    this.seed = phase.seed ?? 1;
    this.stage = getStage(phase.stage);
    // 移動ログ。ターンの情報（ステージ・seed・開始時刻・参加者の変装）はホストが書く
    if (phase.logId) {
      this.logger = new TurnLogger(net, phase.logId, logTurnKey(this.set, this.round), net.clientId);
      if (this.isHost()) {
        const logPlayers: Record<string, LogPlayer> = {};
        for (const [pid, p] of Object.entries(players)) {
          // Firebase は undefined を含む値を拒否するので color は有るときだけ入れる
          logPlayers[pid] =
            p.color === undefined ? { name: p.name, role: p.role } : { name: p.name, role: p.role, color: p.color };
        }
        this.logger.writeInfo({
          set: this.set,
          round: this.round,
          stage: this.stage.id,
          seed: this.seed,
          startAt: this.startAt,
          firstMice: this.firstMice,
          players: logPlayers,
        });
      }
    }
    // ダウトのレイキャストと追従カメラは上階のレイヤも対象にする（追従カメラは状況に応じて外す）。
    // 名前ラベルはまんびきサイドのクライアントだけが見える（監視サイド・観戦には映さない）
    this.raycaster.layers.enableAll();
    this.followCam.layers.enableAll();
    if (this.myTeam !== miceTeamOf(this.round, this.firstMice)) this.followCam.layers.disable(LABEL_LAYER);
    this.introCam.layers.enable(UPPER_LAYER);
    // 毎ターン、カウントダウンの前にフィールドインサートを入れる（startAt までの猶予が短ければ最初のフレームで終わる）
    this.introShots = this.buildIntroShots();
    this.introActive = true;

    // レンダラ
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.domElement.className = 'game-canvas';
    container.appendChild(this.renderer.domElement);
    window.addEventListener('resize', this.onResize);
    this.onResize();

    // ワールドとNPC（一般客）
    this.world = buildWorld(this.scene, this.seed, this.stage);
    const npcCount = this.stage.npcCount;
    this.npcSims = createNpcSims(this.seed, npcCount, this.world.nav);
    const colorRng = mulberry32(this.seed ^ 0xc01035);
    for (let i = 0; i < npcCount; i++) {
      const color = AVATAR_PALETTE[Math.floor(colorRng() * AVATAR_PALETTE.length)].hex;
      const mesh = makeCapsule(color);
      this.scene.add(mesh);
      this.npcMeshes.push(mesh);
      this.npcColors.push(color);
      this.npcFlashUntil.push(0);
    }

    // 自分のアバター（このターンでまんびきサイドの場合のみ。監視サイドはカメラ越しに見るだけで店内にいない）
    if (this.amMouse) {
      this.myMesh = makeCapsule(this.colorOf(net.clientId));
      this.myMesh.add(makeNameLabel(players[net.clientId]?.name ?? ''));
      const spawn = this.spawnPos();
      this.base = { x: spawn.x, z: spawn.z, floor: spawn.floor };
      this.myMesh.position.x = spawn.x;
      this.myMesh.position.z = spawn.z;
      // 初期の向きは、立ち止まっている一般客と同じ（npc.ts の posAt は静止中 ry=0）。向きでも見分けられないようにする
      this.myMesh.rotation.y = 0;
      this.scene.add(this.myMesh);
      // デフォルトは一人称（まんびき目線）なので画角も一人称用にしておく
      this.followCam.fov = this.fpsMode ? CONFIG.fpsFov : CONFIG.followFov;
      this.followCam.updateProjectionMatrix();
      // 自分がどのカプセルか分かるように、自分にだけ見えるリングを足元に表示
      this.selfRing = new THREE.Mesh(
        new THREE.RingGeometry(0.5, 0.65, 32),
        new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide }),
      );
      this.selfRing.rotation.x = -Math.PI / 2;
      this.selfRing.position.y = 0.05;
      this.scene.add(this.selfRing);
    }

    // 他プレイヤーのアバター（このターンでまんびきサイドのプレイヤーのみ店内に存在する）
    for (const [pid, info] of Object.entries(players)) {
      if (pid === net.clientId) continue;
      if (info.role === 'none' || !isMouseInRound(info.role, this.round, this.firstMice)) continue;
      const mesh = makeCapsule(this.colorOf(pid));
      mesh.add(makeNameLabel(info.name));
      mesh.visible = false; // 最初の位置情報が来るまで隠す
      this.scene.add(mesh);
      this.remotes.set(pid, { mesh, target: null, sx: 0, sz: 0, sy: 0, caughtUntil: 0, flashUntil: 0 });
    }

    // HUD
    this.hud = new Hud(container, this.roleLabel());
    if (this.amMouse) {
      // 盗みはボタンを押している間だけ進み、離すと中断する
      this.hud.showStealButton(
        () => this.tryStartSteal(),
        () => this.cancelSteal(),
      );
      this.hud.showCamToggle(() => this.toggleFpsMode(), this.fpsMode);
      // 自分の位置が分かるように、監視サイドと同じマップを左下に常時表示する
      this.miniMap = new MiniMapView(container, this.world.mapData);
    }
    if (phase.note) this.hud.banner(phase.note, 'info');
    if (this.round === 1) this.hud.banner(`ステージ: ${this.stage.name}`, 'info');
    if (this.myTeam) {
      this.hud.banner(`${this.progressLabel()}：あなたは ${sideLabel(this.amMouse)}です`, 'info');
    }

    // 監視サイドは画面を4分割し、左上にカメラをクリックでオン/オフする操作マップ（Mで表示切替）、残り3区画にCCTVビュー（同時オンライン3台まで）を並べる
    if (this.amCat) {
      const cctv = new CctvView(container, this.world.cctvCams.length);
      this.cctv = cctv;
      const camMap = new CamMapView(container, this.world.mapData, (id) => cctv.toggleCam(id));
      this.camMap = camMap;
      this.renderer.domElement.style.cursor = 'crosshair';
      this.renderer.domElement.addEventListener('click', this.onCanvasClick);
      this.renderer.domElement.addEventListener('mousemove', this.onCanvasMove);
      this.renderer.domElement.addEventListener('mouseleave', this.onCanvasLeave);
      // カーソルが当たっている相手の足元に出すリング（当たり判定とほぼ同じ大きさ）
      this.hoverRing = new THREE.Mesh(
        new THREE.RingGeometry(CONFIG.doubtHitRadius + 0.08, CONFIG.doubtHitRadius + 0.24, 32),
        new THREE.MeshBasicMaterial({ color: 0xffe14a, side: THREE.DoubleSide }),
      );
      this.hoverRing.rotation.x = -Math.PI / 2;
      this.hoverRing.visible = false;
      this.scene.add(this.hoverRing);
      // マークの印（頭上で回る逆さの四角錐）。自分のマークは黄色、相方のマークは青
      this.markGeo = new THREE.ConeGeometry(0.2, 0.42, 4).rotateX(Math.PI);
      this.markMatMine = new THREE.MeshBasicMaterial({ color: 0xffd21f });
      this.markMatOther = new THREE.MeshBasicMaterial({ color: 0x4fb3ff });
      // 前のターンの残りが無いように消してから始める
      this.net.remove(`rooms/${this.room}/marks/${this.net.clientId}`);
      this.net.onDisconnectRemove(`rooms/${this.room}/marks/${this.net.clientId}`);
      // どのカメラがオンラインかを全クライアントへ共有（球の発光・視野ハイライト用）し、マップにも反映
      const syncCams = () => {
        camMap.setOnline(cctv.onlineIds(), CONFIG.maxViewCams);
        this.publishCams();
      };
      cctv.onChange = syncCams;
      // 4分割は画面上端のHUDバーの下に置き、左上の区画にカメラマップを収める
      cctv.getTop = () => this.hud.topBarBottom();
      cctv.onLayout = (rect) => camMap.setBounds(rect);
      cctv.onDeny = () => {
        camMap.deny();
        this.hud.banner(
          `同時にONLINEにできるのは${CONFIG.maxViewCams}台まで。先にどれかをOFFにしてください`,
          'alert',
        );
      };
      syncCams();
      this.net.onDisconnectRemove(`rooms/${this.room}/cams/${this.net.clientId}`);
      // フィールドインサート中はモニタ・マップを隠して全画面の映像を見せる
      if (this.introActive) {
        cctv.setVisible(false);
        camMap.setVisible(false);
      }
    }
    if (this.introActive) {
      this.hud.setIntroMode(true);
      this.miniMap?.setVisible(false);
    }

    this.controls.onKey = (code) => this.onKey(code);
    this.controls.onPadButton = (button, down) => this.onPadButton(button, down);

    // ネットワーク購読
    this.unsubs.push(
      this.net.subscribe(`rooms/${room}/pos`, (val) => this.onPositions(val)),
      this.net.subscribe(`rooms/${room}/events`, (val) => this.onEvents(val)),
      this.net.subscribe(`rooms/${room}/phase`, (val) => this.onPhase(val)),
      this.net.subscribe(`rooms/${room}/cams`, (val) => this.onCams(val)),
    );
    if (this.amCat) {
      this.unsubs.push(this.net.subscribe(`rooms/${room}/marks`, (val) => this.onMarks(val)));
    }

    this.raf = requestAnimationFrame(this.loop);
  }

  // ---- 初期化ヘルパ ----

  /** プレイヤーのカプセル色（変装の色。未設定ならフォールバック） */
  private colorOf(pid: string): number {
    return this.players[pid]?.color ?? COLORS.mouse;
  }

  /**
   * フィールドインサートのカット。introSec が短いので、高い位置から店全体を横切る俯瞰の1カットだけにする。
   * （通路のドリー・スロープの見上げは introSec を伸ばしたときのために残してある）
   */
  private buildIntroShots(): IntroShot[] {
    return this.buildAllIntroShots().slice(0, 1);
  }

  private buildAllIntroShots(): IntroShot[] {
    const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
    const f0 = this.stage.floors[0];
    const r = f0.rect;
    const cx = (r.minX + r.maxX) / 2;
    const cz = (r.minZ + r.maxZ) / 2;
    const w = r.maxX - r.minX;
    const d = r.maxZ - r.minZ;
    const topY = this.stage.floors[this.stage.floors.length - 1].y;
    const exitX = f0.exit?.x ?? cx;
    const shots: IntroShot[] = [];
    const h1 = Math.max(w, d) * 0.55 + topY;
    shots.push({
      from: v(cx - w * 0.45, h1, cz + d * 0.95),
      to: v(cx + w * 0.45, h1, cz + d * 0.95),
      lookFrom: v(cx, 0, cz),
      lookTo: v(cx, 0, cz),
    });
    shots.push({
      from: v(cx, 2.2, cz + d * 0.42),
      to: v(exitX, 2.2, cz - d * 0.2),
      lookFrom: v(cx, 1.0, cz - d * 0.1),
      lookTo: v(exitX, 1.0, r.minZ),
    });
    const ramp = this.stage.ramps[0];
    if (ramp) {
      const rx = (ramp.rect.minX + ramp.rect.maxX) / 2;
      const rz = (ramp.rect.minZ + ramp.rect.maxZ) / 2;
      const y0 = this.stage.floors[ramp.from].y;
      const y1 = this.stage.floors[ramp.to].y;
      const dir = v(cx - rx, 0, cz - rz).normalize();
      shots.push({
        from: v(rx + dir.x * 11, y0 + 2.5, rz + dir.z * 11),
        to: v(rx + dir.x * 7, y1 + 5, rz + dir.z * 7),
        lookFrom: v(rx, y0 + 1, rz),
        lookTo: v(rx, y1 + 0.5, rz),
      });
    } else {
      shots.push({
        from: v(r.minX + w * 0.2, 5, r.minZ + d * 0.45),
        to: v(r.maxX - w * 0.2, 5, r.minZ + d * 0.45),
        lookFrom: v(exitX, 0.5, r.minZ),
        lookTo: v(exitX, 0.5, r.minZ),
      });
    }
    return shots;
  }

  /** フィールドインサートの進行度 u（0..1）に応じてカメラを動かす */
  private updateIntroCam(u: number): void {
    const n = this.introShots.length;
    const cut = Math.min(n - 1, Math.floor(u * n));
    const k = Math.min(1, Math.max(0, u * n - cut));
    const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2; // ease in-out
    const shot = this.introShots[cut];
    this.introCam.position.lerpVectors(shot.from, shot.to, e);
    const look = new THREE.Vector3().lerpVectors(shot.lookFrom, shot.lookTo, e);
    this.introCam.lookAt(look);
  }

  /** フィールドインサートが終わったら通常表示（監視サイドはモニタ・マップ）に戻す */
  private endIntro(): void {
    if (!this.introActive) return;
    this.introActive = false;
    if (this.showingResult) return; // リザルトが先に出ていたらUIは隠したまま
    this.hud.setIntroMode(false);
    this.miniMap?.setVisible(true);
    this.cctv?.setVisible(true);
    this.camMap?.setVisible(true);
    this.cctv?.relayout();
  }

  /** このターンで店内にいるまんびきサイドのプレイヤーの人数 */
  private miceCount(): number {
    return Object.values(this.players).filter(
      (p) => p.role !== 'none' && isMouseInRound(p.role, this.round, this.firstMice),
    ).length;
  }

  private roleLabel(): string {
    if (!this.myTeam) return '観戦';
    return `${TEAM_LABELS[this.myTeam]}・${sideLabel(this.amMouse)}`;
  }

  /** 「1st ROUND・第1ターン」のような進行の表示（1セットだけの試合ではターンのみ） */
  private progressLabel(): string {
    return this.sets > 1 ? `${roundLabel(this.set)}・${turnLabel(this.round)}` : turnLabel(this.round);
  }

  private spawnPos(): MoverPos {
    // まんびきサイドは店内のランダムな場所にスポーン（seed から決まる2地点。world.spawns 参照）
    const i = this.myRole === 'a1' || this.myRole === 'b1' ? 0 : 1;
    return this.world.spawns[i];
  }

  /** 複数フロアのステージか */
  private multiFloor(): boolean {
    return this.stage.floors.length > 1;
  }

  /** joinedAt最小のプレイヤーがホスト（時間切れのターン送りを担当） */
  private isHost(): boolean {
    let host: string | null = null;
    let min = Infinity;
    for (const [pid, p] of Object.entries(this.players)) {
      if (p.joinedAt < min) {
        min = p.joinedAt;
        host = pid;
      }
    }
    return host === this.net.clientId;
  }

  // ---- ネットワークイベント ----

  private onPositions(val: unknown): void {
    const all = (val ?? {}) as Record<string, PosMsg>;
    for (const [pid, pos] of Object.entries(all)) {
      if (pid === this.net.clientId) continue;
      const r = this.remotes.get(pid);
      if (r) {
        if (!r.target) {
          // 初回はワープして表示
          r.sx = pos.x;
          r.sz = pos.z;
          r.sy = this.world.heightAt(pos.x, pos.z, pos.f ?? 0);
          r.mesh.position.set(pos.x, CAPSULE_Y + r.sy, pos.z);
        }
        // 退場済み（ダウト・脱出）のプレイヤーは非表示（ダウトの対象にもならない）。
        // ダウトで緑色にした後、姿を消したタイミングで元の色に戻す
        r.mesh.visible = !pos.hidden;
        if (pos.hidden) setCapsuleColor(r.mesh, this.colorOf(pid));
        r.target = pos;
      }
    }
  }

  private onEvents(val: unknown): void {
    const all = (val ?? {}) as Record<string, GameEvent>;
    const keys = Object.keys(all).sort();
    const firstBatch = !this.eventsInitialized;
    for (const key of keys) {
      if (this.seenEvents.has(key)) continue;
      this.seenEvents.add(key);
      this.applyEvent(all[key], firstBatch);
    }
    this.eventsInitialized = true;
  }

  private applyEvent(ev: GameEvent, silent: boolean): void {
    // 別のセットのイベントは無視する（イベントは試合を通して残る）
    if ((ev.set ?? 1) !== this.set) return;
    switch (ev.type) {
      case 'steal': {
        if (ev.round !== this.round) break;
        this.stealCount++;
        this.carryingMice.add(ev.by);
        const item = this.world.spots[ev.spotIdx]?.item;
        // 万引きの通達: 盗まれた時刻から設定した秒数だけ遅らせて、監視サイドのカメラマップに場所を出す
        if (this.amCat && this.options.stealAlert) {
          this.stealAlerts.push({ at: ev.at + this.options.stealAlertDelaySec * 1000, spotIdx: ev.spotIdx });
        }
        if (ev.by === this.net.clientId) {
          this.myCarrying++;
          this.myCarryingValue += item?.price ?? 0;
        }
        if (!silent && this.amMouse) {
          this.hud.banner(
            ev.by === this.net.clientId
              ? `${item ? `「${item.name}」(${pt(item.price)})を` : ''}盗んだ！出口から持ち出そう！`
              : '仲間が盗みに成功！',
            'info',
          );
        }
        break;
      }
      case 'escape': {
        const team = teamOf(this.players[ev.by]?.role ?? 'none');
        if (team === 'A') this.scoreA += ev.value;
        else if (team === 'B') this.scoreB += ev.value;
        // チキンレース方式: 店外へ出たプレイヤーはそのターンには戻れない（退場して観戦）
        if (ev.round === this.round) {
          this.escapedMice.add(ev.by);
          this.checkAllOut(silent);
        }
        // リロード時のイベント再生でも所持数・所持ポイントが正しく復元されるようにする
        if (ev.by === this.net.clientId && ev.round === this.round) {
          this.myCarrying = 0;
          this.myCarryingValue = 0;
          // 通常は出口判定の時点で退場済み。リロード時のイベント再生では演出なしでここで退場する
          this.escaped = true;
          this.eliminate();
        }
        if (!silent && team) {
          this.hud.banner(
            ev.by === this.net.clientId
              ? `まんびき成功！+${pt(ev.value)}`
              : `${TEAM_LABELS[team]} が ${pt(ev.value)} を確定！`,
            'info',
          );
          // ダウト成功と同じ全画面演出でまんびき成功を大きく見せる
          this.hud.showBigText('まんびき成功！', CONFIG.doubtEffectSec * 1000);
        }
        break;
      }
      case 'miss':
        if (ev.round !== this.round) break;
        if (ev.by === this.net.clientId) this.myDoubtsUsed++;
        if (!silent) {
          // 空振りした相手を赤く光らせる。ダウト条件 thief では相手が一般客でも盗んでいないプレイヤーでも
          // 同じ見た目・同じ文言にして、正体が分からないようにする
          if (ev.mouseId) {
            const remote = this.remotes.get(ev.mouseId);
            if (remote) remote.flashUntil = performance.now() + 1000;
          } else if (ev.npcIdx >= 0) {
            this.npcFlashUntil[ev.npcIdx] = performance.now() + 1000;
          }
          const thiefRule = this.doubtRule === 'thief';
          if (ev.by === this.net.clientId) {
            this.hud.banner(
              thiefRule
                ? `ダウト失敗…盗んでいなかった（残り${this.doubtsLeft()}回）`
                : `ダウト失敗…一般客だった（残り${this.doubtsLeft()}回）`,
              'alert',
            );
          } else if (this.amCat) {
            this.hud.banner(thiefRule ? '相方のダウトは空振りだった…' : '相方のダウトは一般客だった…', 'info');
          } else if (ev.mouseId === this.net.clientId) {
            this.hud.banner('ダウトされた！でも何も盗んでいなかったのでセーフ', 'info');
          }
        }
        break;
      case 'caught': {
        if (ev.round !== this.round) break;
        // ダウトは成功しても回数を消費する
        if (ev.by === this.net.clientId) this.myDoubtsUsed++;
        this.caughtMice.add(ev.mouseId);
        this.setMark(`p${ev.mouseId}`, false);
        this.checkAllOut(silent);
        const isMe = ev.mouseId === this.net.clientId;
        // 見破られたプレイヤーは所持中の商品を失う（リロード時のイベント再生でも復元されるよう silent でも実行）
        if (isMe) {
          this.myCarrying = 0;
          this.myCarryingValue = 0;
        }
        if (silent) {
          // リロード時のイベント再生: 演出なしで即退場
          if (isMe) this.eliminate();
          break;
        }
        const name = this.players[ev.mouseId]?.name ?? SIDE_MICE;
        this.hud.banner(
          isMe
            ? `🚨 見破られた！ポイントを没収され、退場となります`
            : `🚨 ダウト成功！${name} が見破られて退場！`,
          'alert',
        );
        // 全画面演出＋見破られたプレイヤーを緑色にして誰が捕まったか見せる
        this.hud.showBigText('ダウト成功！', CONFIG.doubtEffectSec * 1000);
        const remote = this.remotes.get(ev.mouseId);
        const mesh = isMe ? this.myMesh : remote?.mesh;
        if (mesh) {
          setCapsuleColor(mesh, COLORS.caught);
        }
        if (remote) {
          remote.flashUntil = 0;
          // 当人が演出後に退場して hidden の位置情報を送ってくるまで、二重ダウトの対象から外す（余裕を持って+3秒）
          remote.caughtUntil = performance.now() + (CONFIG.doubtEffectSec + 3) * 1000;
        }
        if (isMe && this.myMesh) {
          // 演出の間はその場で固まって見えたまま → その後退場（俯瞰の観戦に切り替わる）
          const t = this.gameTime();
          this.eliminateAt = t + CONFIG.doubtEffectSec;
          this.cancelSteal();
        }
        break;
      }
    }
  }

  /**
   * まんびきサイド全員が退場（ダウト or 脱出）していたら、演出が終わった時点でターンを即終了する予約を入れる
   * （第2ターンならセット終了）
   */
  private checkAllOut(silent: boolean): void {
    if (this.allOutAt !== null || this.miceCount() <= 0) return;
    const out = new Set([...this.caughtMice, ...this.escapedMice]);
    if (out.size < this.miceCount()) return;
    this.allOutAt = silent ? this.gameTime() : this.gameTime() + CONFIG.doubtEffectSec;
  }

  /**
   * まんびきサイドの退場処理（ダウトされた／商品を持って店外へ脱出した）。
   * 自分のアバターを店内から消し（他クライアントには hidden を送る）、
   * まんびき用のUIを片付けて、ゲーム途中参加の観戦者と同じ神様目線（店内全体の俯瞰）に切り替える。
   */
  private eliminate(): void {
    if (!this.myMesh || this.eliminated) return;
    this.eliminated = true;
    this.eliminateAt = null;
    this.cancelSteal();
    // 最後の位置情報として hidden を送り、他クライアントから姿を消す（以降は送信しない）
    this.net.set(`rooms/${this.room}/pos/${this.net.clientId}`, {
      x: this.base.x,
      z: this.base.z,
      f: this.base.floor,
      ry: this.myMesh.rotation.y,
      t: Date.now(),
      hidden: true,
      sway: false,
    } satisfies PosMsg);
    this.logger?.sample(this.gameTime(), this.base.x, this.base.z, this.myMesh.rotation.y, this.base.floor, true, false);
    this.logger?.flush();
    for (const mesh of [this.myMesh, this.selfRing]) {
      if (!mesh) continue;
      this.scene.remove(mesh);
      mesh.traverse(disposeObject);
    }
    this.myMesh = null;
    this.selfRing = null;
    this.miniMap?.dispose();
    this.miniMap = null;
    // 一人称だった場合は俯瞰用の画角に戻す
    this.fpsMode = false;
    this.followCam.fov = CONFIG.followFov;
    this.followCam.updateProjectionMatrix();
    this.hud.hideMouseControls();
    this.hud.setRole(`${this.myTeam ? TEAM_LABELS[this.myTeam] : ''}・${this.escaped ? '🏃 脱出成功（観戦）' : '👻 退場（観戦）'}`);
  }

  /** 観戦（退場後・役割なし）の俯瞰で表示するフロアの説明 */
  private spectateInfo(): string {
    if (!this.multiFloor()) return '';
    return ` / 俯瞰: ${this.spectateUpper ? '2F' : '1F'}（Fキーで切替）`;
  }

  private publishCams(): void {
    const ids = this.cctv?.onlineIds() ?? [];
    this.net.set(`rooms/${this.room}/cams/${this.net.clientId}`, { ids });
    this.logger?.cams(this.gameTime(), ids);
  }

  /** イベントを部屋に送る（ロビーに戻ると消える）と同時に、移動ログにも残す */
  private emitEvent(ev: GameEvent): void {
    this.net.push(`rooms/${this.room}/events`, ev);
    this.logger?.event(ev);
  }

  /**
   * 監視サイドのオンラインカメラ状態の反映。オンラインのカメラは球体が発光し、
   * その視野内の床が明るくなる（まんびきサイドにも見える＝「みられている」場所の可視化）。
   */
  private onCams(val: unknown): void {
    const all = (val ?? {}) as Record<string, { ids?: number[] }>;
    const active = new Set<number>();
    // 自分以外の監視サイドがオンラインにしているカメラ（カメラマップに「相方が見ている場所」として表示）
    const others = new Set<number>();
    for (const [pid, v] of Object.entries(all)) {
      for (const id of Object.values(v?.ids ?? {})) {
        active.add(id as number);
        if (pid !== this.net.clientId) others.add(id as number);
      }
    }
    this.camMap?.setOthers(others);
    this.world.camBalls.forEach((ball, i) => {
      const on = active.has(i);
      const mat = ball.material as THREE.MeshStandardMaterial;
      mat.emissive.setHex(on ? 0xff2222 : 0x000000);
      mat.emissiveIntensity = on ? 1.6 : 0;
      ball.scale.setScalar(on ? 1.35 : 1);
      this.world.camFovMeshes[i].visible = on;
    });
  }

  private onPhase(val: unknown): void {
    const phase = val as PhaseState | null;
    if (!phase) return;
    this.phase = phase;
    if ((phase.phase === 'ended' || phase.phase === 'setEnd') && phase.winner) {
      // リザルト演出の邪魔になる操作UI・マップ・モニタ枠を隠す
      this.showingResult = true;
      this.hud.setIntroMode(true);
      this.miniMap?.setVisible(false);
      this.cctv?.setVisible(false);
      this.camMap?.setVisible(false);
      const results = phase.results ?? [];
      const tally = setsWon(results);
      const totalSets = phase.sets ?? 1;
      if (phase.phase === 'setEnd') {
        // ラウンド終了: ここまでの各ラウンドの得点表。勝敗は出さない。次のラウンドへは main.ts が until で進める
        const nextStage = getStage(phase.stages?.[(phase.set ?? 1)] ?? phase.stage);
        this.hud.showEnd({
          heading: `${roundLabel(phase.set ?? 1)} 終了`,
          results,
          totalSets,
          tally,
          final: false,
          reason: phase.reason ?? '',
          next: `次は ${roundLabel((phase.set ?? 1) + 1)}（ステージ: ${nextStage.name}）。まもなく作戦会議タイムに入ります`,
        });
      } else {
        // 試合終了: 最終結果の表 → セレモニー → ネクスト選択
        this.inEndSequence = true;
        const winner = phase.winner;
        const scoreA = phase.scoreA ?? this.scoreA;
        const scoreB = phase.scoreB ?? this.scoreB;
        this.hud.showEnd({
          heading: '最終結果',
          results,
          totalSets,
          tally,
          final: true,
          winner,
          reason: phase.reason ?? '',
          onNext: () => {
            this.hud.showCeremony({
              winner,
              scoreA,
              scoreB,
              onNext: () => this.hud.showNextChoice((choice) => this.onEndChoice?.(choice)),
            });
          },
        });
      }
    }
  }

  /**
   * ターンを終わらせる。第1ターンなら攻守交代して第2ターンへ、第2ターンならポイント集計でセットの勝敗確定。
   * 時間切れ、またはまんびきサイド全員退場で呼ばれ、通常はホストが書き込む（楽観的・プロトタイプ想定）。
   */
  private advanceRound(reasonText: string): void {
    if (this.endSent) return;
    if (this.phase.phase !== 'playing' || (this.phase.round ?? 1) !== this.round) return;
    this.endSent = true;
    this.logger?.writeEnd({ at: Date.now(), reason: reasonText, scoreA: this.scoreA, scoreB: this.scoreB });
    // セット構成は phase から持ち回る（Firebase は undefined を拒否するので未定義は入れない）
    const carry: PhaseState = {
      phase: 'playing',
      set: this.set,
      sets: this.sets,
      stage: this.stage.id,
      firstMice: this.firstMice,
    };
    if (this.phase.stages) carry.stages = this.phase.stages;
    if (this.phase.doubtRule) carry.doubtRule = this.phase.doubtRule;
    if (this.phase.options) carry.options = this.phase.options;
    if (this.phase.results) carry.results = this.phase.results;
    if (this.phase.logId) carry.logId = this.phase.logId;
    if (this.round === 1) {
      // 攻守交代: 第2ターンの前に作戦会議タイムを挟む（第2ターンの開始は main.ts が until で書く）。
      // 商品配置の seed はここで決めて、作戦会議のマップに値段を出せるようにする
      this.net.remove(`rooms/${this.room}/pos`);
      this.net.set(`rooms/${this.room}/phase`, {
        ...carry,
        phase: 'planning',
        round: 2,
        seed: Math.floor(Math.random() * 2 ** 31),
        until: planningUntil(),
        note: `${reasonText} — 攻守交代！`,
      } satisfies PhaseState);
      return;
    }
    // セット終了。結果を積み、最終セットなら試合終了（獲得セット数で勝敗。同数なら合計ポイント、それも同じなら引き分け）
    const result: SetResult = { scoreA: this.scoreA, scoreB: this.scoreB };
    const results = [...(this.phase.results ?? []), result];
    const setWinner = this.scoreA > this.scoreB ? 'A' : this.scoreB > this.scoreA ? 'B' : 'draw';
    if (this.set < this.sets) {
      this.net.set(`rooms/${this.room}/phase`, {
        ...carry,
        phase: 'setEnd',
        round: 2,
        results,
        until: Date.now() + CONFIG.setEndSec * 1000,
        winner: setWinner,
        reason: reasonText,
        scoreA: this.scoreA,
        scoreB: this.scoreB,
      } satisfies PhaseState);
      return;
    }
    const tally = setsWon(results);
    const totalA = results.reduce((n, r) => n + r.scoreA, 0);
    const totalB = results.reduce((n, r) => n + r.scoreB, 0);
    const winner =
      tally.a > tally.b ? 'A' : tally.b > tally.a ? 'B' : totalA > totalB ? 'A' : totalB > totalA ? 'B' : 'draw';
    this.net.set(`rooms/${this.room}/phase`, {
      ...carry,
      phase: 'ended',
      round: 2,
      results,
      winner,
      reason:
        this.sets > 1
          ? tally.a === tally.b
            ? `セット数 ${tally.a} - ${tally.b}。合計ポイントで決着`
            : `セット数 ${tally.a} - ${tally.b}`
          : reasonText,
      scoreA: totalA,
      scoreB: totalB,
    } satisfies PhaseState);
  }

  // ---- 盗み ----

  /** 盗むボタンを押した: 一番近い商品棚スポットが判定半径内にあれば盗みを開始する（離すと cancelSteal） */
  private tryStartSteal(): void {
    if (!this.amMouse || !this.myMesh || this.stealStart !== null) return;
    if (this.eliminateAt !== null) return;
    if (this.phase.phase !== 'playing' || (this.phase.round ?? 1) !== this.round) return;
    const t = this.gameTime();
    if (t < 0) return;
    let best: Spot | null = null;
    let bestD: number = CONFIG.stealRadius;
    for (const s of this.world.spots) {
      if (s.floor !== this.base.floor) continue; // 別のフロアの棚は盗めない
      const d = Math.hypot(this.base.x - s.x, this.base.z - s.z);
      if (d <= bestD) {
        bestD = d;
        best = s;
      }
    }
    if (!best) {
      this.hud.banner('商品棚の近くでないと盗めません', 'alert');
      return;
    }
    this.stealSpot = best;
    this.stealStart = t;
    this.hud.setStealActive(true);
  }

  /** 盗みの中断・完了処理（進捗バーとボタン状態を戻す） */
  /** 盗みの中断（ボタンを離した・棚から離れた・成立した・ダウトされた 等） */
  private cancelSteal(): void {
    this.stealSpot = null;
    this.stealStart = null;
    this.hud.setProgress(null);
    this.hud.setStealActive(false);
    this.hud.releaseStealButton();
  }

  // ---- 入力 ----

  private onKey(code: string): void {
    if (code === 'KeyM' && this.camMap) {
      this.camMap.toggle();
      return;
    }
    if (code === 'KeyF' && !this.myMesh && !this.amCat && this.multiFloor()) {
      // 観戦の俯瞰: 1F ⇔ 2F（上階の床板を表示するか）
      this.spectateUpper = !this.spectateUpper;
      return;
    }
    this.cctv?.handleKey(code);
  }

  /**
   * ゲームパッドのボタン。×: まんびきサイドは押している間だけ盗む（画面の「盗む」ボタンの長押しと同じ）、
   * 監視サイドは照準の位置をクリック。△: 視点切替（観戦中は俯瞰のフロア切替）。□: カメラマップの表示切替
   */
  private onPadButton(button: number, down: boolean): void {
    if (button === PAD.cross) {
      if (this.amMouse) {
        if (down) this.tryStartSteal();
        else this.cancelSteal();
      } else if (down) {
        this.padClick();
      }
      return;
    }
    if (!down) return;
    if (button === PAD.triangle) {
      if (this.myMesh) this.toggleFpsMode();
      else this.onKey('KeyF');
    } else if (button === PAD.square) {
      this.onKey('KeyM');
    }
  }

  /** 監視サイド: 照準カーソルの位置をマウスでクリックしたのと同じ扱いにする（カメラマップの番号ならオン/オフ、映像ならダウト） */
  private padClick(): void {
    if (!this.cctv) return;
    const p = this.cctv.aimPoint();
    if (!p) {
      // 照準が出ていない（マウスで操作していた）ときは、見えない位置を押さないよう表示だけする
      this.cctv.moveAim(0, 0);
      return;
    }
    const camId = this.camMap?.camAt(p.x, p.y) ?? null;
    if (camId !== null) this.cctv.toggleCam(camId);
    else this.clickAt(p.x, p.y);
  }

  private doubtsLeft(): number {
    return Math.max(0, CONFIG.doubtsPerRound - this.myDoubtsUsed);
  }

  private onCanvasClick = (e: MouseEvent): void => this.clickAt(e.clientX, e.clientY);

  private onCanvasMove = (e: MouseEvent): void => {
    this.pointer = { x: e.clientX, y: e.clientY };
  };

  private onCanvasLeave = (): void => {
    this.pointer = null;
  };

  /**
   * 監視サイド: ビューポート座標の位置にいる相手（一般客 or プレイヤー）を返す。ダウト・マーク・ホバーのハイライトで共通に使う。
   * ネズミのメッシュそのものではなく、体を囲む縦のカプセル（半径 doubtHitRadius）との距離で判定する。
   * メッシュだと耳の間や首まわりの隙間・輪郭のきわで外れてしまい、遠くのカメラでは数ピクセルの的になるため。
   * 遠くに小さく映っている相手は、画面上で doubtHitMinPx ピクセルまで半径を広げる。
   * 体に直接当たっている相手が複数いればカメラに近い方、いなければ中心がカーソルに一番近い相手を選ぶ
   */
  private pickTarget(clientX: number, clientY: number): DoubtTarget | null {
    if (!this.cctv) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const pick = this.cctv.pick(
      clientX - rect.left,
      clientY - rect.top,
      rect.width,
      rect.height,
      this.world.cctvCams,
    );
    if (!pick) return null;
    this.raycaster.setFromCamera(pick.ndc, pick.cam);
    const ray = this.raycaster.ray;
    const R = CONFIG.doubtHitRadius;
    // カメラからの距離1あたり、モニタの1ピクセルが占める長さ
    const pxWorld = (2 * Math.tan(THREE.MathUtils.degToRad(pick.cam.fov) / 2)) / pick.height;
    let best: DoubtTarget | null = null;
    let bestDirect = false;
    let bestScore = Infinity;
    const test = (target: DoubtTarget): void => {
      const p = target.mesh.position;
      const foot = p.y - CAPSULE_Y;
      this.hitA.set(p.x, foot + R, p.z);
      this.hitB.set(p.x, foot + CONFIG.doubtHitHeight - R, p.z);
      const d = Math.sqrt(ray.distanceSqToSegment(this.hitA, this.hitB, this.hitOnRay));
      const depth = this.hitOnRay.distanceTo(ray.origin);
      const reach = Math.max(R, CONFIG.doubtHitMinPx * pxWorld * depth);
      if (d > reach) return;
      const direct = d <= R;
      const score = direct ? depth : d / reach;
      if (best && (bestDirect && !direct)) return;
      if (best && direct === bestDirect && score >= bestScore) return;
      best = target;
      bestDirect = direct;
      bestScore = score;
    };
    this.npcMeshes.forEach((mesh, idx) => test({ kind: 'npc', idx, key: `n${idx}`, mesh }));
    // すでに見破られて消えるのを待っているプレイヤーは対象外（二重ダウト防止）
    const now = performance.now();
    for (const [pid, r] of this.remotes) {
      if (r.mesh.visible && now >= r.caughtUntil) test({ kind: 'player', pid, key: `p${pid}`, mesh: r.mesh });
    }
    return best;
  }
  private hitA = new THREE.Vector3();
  private hitB = new THREE.Vector3();
  private hitOnRay = new THREE.Vector3();

  /** いまダウト・マークができる時間帯か（ターン進行中で、時間切れ前） */
  private canAct(): boolean {
    if (!this.cctv || this.phase.phase !== 'playing') return false;
    if ((this.phase.round ?? 1) !== this.round) return false;
    const t = this.gameTime();
    return t >= 0 && t < CONFIG.roundTimeSec;
  }

  /**
   * 監視サイドのクリック（マウス or ゲームパッドの照準。位置はビューポート座標）。
   * マーク機能が OFF ならクリックでダウト。ON ならクリックでマークの付け外し、同じ相手に続けてクリック（ダブルクリック）でダウト
   */
  private clickAt(clientX: number, clientY: number): void {
    if (!this.canAct()) return;
    const target = this.pickTarget(clientX, clientY);
    if (!target) return;
    if (!this.options.mark) {
      this.doubt(target);
      return;
    }
    const now = performance.now();
    const last = this.lastClick;
    if (last && last.key === target.key && now - last.at <= CONFIG.doubleClickMs) {
      this.lastClick = null;
      // ダウトした相手のマークは外す（1回目のクリックで付いた分も含めて）
      if (this.doubt(target)) this.setMark(target.key, false);
      return;
    }
    this.lastClick = { key: target.key, at: now };
    this.setMark(target.key, !this.myMarks.has(target.key));
  }

  /** 監視サイドのダウト。イベントを送ったら true（残り回数が無ければ false） */
  private doubt(target: DoubtTarget): boolean {
    if (this.doubtsLeft() <= 0) {
      this.hud.banner('ダウトの残り回数がありません', 'alert');
      return false;
    }
    if (target.kind === 'npc') {
      this.emitEvent({
        type: 'miss',
        by: this.net.clientId,
        npcIdx: target.idx,
        round: this.round,
        set: this.set,
        at: Date.now(),
      } satisfies GameEvent);
      return true;
    }
    const pid = target.pid;
    // ダウト条件 thief: 盗みの最中でも商品を持ってもいないプレイヤーは空振り（回数は消費する）
    if (this.doubtRule === 'thief' && !this.remotes.get(pid)?.target?.sway && !this.carryingMice.has(pid)) {
      this.emitEvent({
        type: 'miss',
        by: this.net.clientId,
        npcIdx: -1,
        mouseId: pid,
        round: this.round,
        set: this.set,
        at: Date.now(),
      } satisfies GameEvent);
      return true;
    }
    // ターンは終わらない。見破られた側が caught イベントを受けて退場する
    this.emitEvent({
      type: 'caught',
      by: this.net.clientId,
      mouseId: pid,
      round: this.round,
      set: this.set,
      at: Date.now(),
    } satisfies GameEvent);
    return true;
  }

  // ---- マーク（監視サイド） ----

  /** 自分のマークを付ける／外す。相方にも見えるように部屋へ共有する。人数の上限を超える分は古いマークから外す */
  private setMark(key: string, on: boolean): void {
    if (!this.amCat || on === this.myMarks.has(key)) return;
    if (on) {
      while (this.myMarks.size >= this.options.markMax) {
        const oldest = this.myMarks.keys().next();
        if (oldest.done) break;
        this.myMarks.delete(oldest.value);
      }
      const sec = this.options.markSec;
      this.myMarks.set(key, sec > 0 ? performance.now() + sec * 1000 : Infinity);
    } else {
      this.myMarks.delete(key);
    }
    this.publishMarks();
  }

  /** 自分のマークの一覧を部屋へ書き、頭上の印を合わせる */
  private publishMarks(): void {
    this.net.set(`rooms/${this.room}/marks/${this.net.clientId}`, { keys: [...this.myMarks.keys()] });
    this.syncMarkMeshes();
  }

  /** 時間が経った自分のマークを外す（毎フレーム） */
  private expireMarks(): void {
    const now = performance.now();
    let changed = false;
    for (const [key, until] of this.myMarks) {
      if (now < until) continue;
      this.myMarks.delete(key);
      changed = true;
    }
    if (changed) this.publishMarks();
  }

  /** 相方（もう1人の監視サイド）が付けたマークの反映 */
  private onMarks(val: unknown): void {
    const all = (val ?? {}) as Record<string, { keys?: string[] }>;
    const others = new Set<string>();
    for (const [pid, v] of Object.entries(all)) {
      if (pid === this.net.clientId) continue;
      for (const key of Object.values(v?.keys ?? {})) others.add(String(key));
    }
    this.otherMarks = others;
    this.syncMarkMeshes();
  }

  /** マークの key が指すネズミ */
  private markTarget(key: string): THREE.Group | undefined {
    return key[0] === 'n' ? this.npcMeshes[Number(key.slice(1))] : this.remotes.get(key.slice(1))?.mesh;
  }

  /** マークの状態に合わせて頭上の印を作る／消す。自分が付けた相手は黄色、相方だけが付けた相手は青 */
  private syncMarkMeshes(): void {
    if (!this.markGeo || !this.markMatMine || !this.markMatOther) return;
    for (const [key, mesh] of this.markMeshes) {
      if (this.myMarks.has(key) || this.otherMarks.has(key)) continue;
      this.scene.remove(mesh); // 形状・マテリアルは共有なので dispose() でまとめて解放する
      this.markMeshes.delete(key);
    }
    for (const key of [...this.myMarks.keys(), ...this.otherMarks]) {
      let mesh = this.markMeshes.get(key);
      if (!mesh) {
        mesh = new THREE.Mesh(this.markGeo, this.markMatMine);
        mesh.visible = false;
        this.scene.add(mesh);
        this.markMeshes.set(key, mesh);
      }
      mesh.material = this.myMarks.has(key) ? this.markMatMine : this.markMatOther;
    }
  }

  /** 監視サイドの毎フレームの表示更新: カーソルが当たっている相手のハイライトと、マークの印の追従 */
  private updateWatchMarks(active: boolean, dt: number): void {
    if (!this.cctv || !this.hoverRing) return;
    this.expireMarks();
    const p = active ? (this.cctv.aimPoint() ?? this.pointer) : null;
    const mesh = (p ? this.pickTarget(p.x, p.y) : null)?.mesh ?? null;
    if (mesh !== this.hoverMesh) {
      if (this.hoverMesh) setCapsuleHighlight(this.hoverMesh, false);
      if (mesh) setCapsuleHighlight(mesh, true);
      this.hoverMesh = mesh;
    }
    this.hoverRing.visible = mesh !== null;
    if (mesh) this.hoverRing.position.set(mesh.position.x, mesh.position.y - CAPSULE_Y + 0.1, mesh.position.z);
    for (const [key, mark] of this.markMeshes) {
      const target = this.markTarget(key);
      mark.visible = !!target && target.visible;
      if (!target) continue;
      mark.position.set(
        target.position.x,
        target.position.y - CAPSULE_Y + CONFIG.doubtHitHeight + 0.45,
        target.position.z,
      );
      mark.rotation.y += dt * 3;
    }
  }

  // ---- メインループ ----

  private gameTime(): number {
    return (Date.now() - this.startAt) / 1000;
  }

  private loop = (): void => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.loop);
    const now = performance.now();
    const dt = Math.min(0.05, (now - this.lastFrame) / 1000);
    this.lastFrame = now;
    const t = this.gameTime();
    const inTurn = this.phase.phase === 'playing' && (this.phase.round ?? 1) === this.round && t >= 0;
    // 時間切れ: 「タイムアップ！」を出している間は操作を止め、表示が終わってからターンを送る
    const timeUp = inTurn && t >= CONFIG.roundTimeSec;
    const playing = inTurn && !timeUp;
    this.controls.pollPad();

    // ダウト演出中に見えたまま固まる時間。過ぎたら退場（アバターが消えて俯瞰の観戦に切り替わる）
    if (this.myMesh && this.eliminateAt !== null && t >= this.eliminateAt) {
      this.eliminate();
    }
    // 開始前: フィールドインサート → 攻守それぞれのスタート画面で 3/2/1 カウントダウン
    const inIntro = this.introActive && t < -CONFIG.countdownSec;
    if (this.introActive && !inIntro) this.endIntro();
    if (inIntro) {
      this.hud.setCenter('');
      this.hud.setStartCard(null);
    } else if (this.phase.phase === 'playing' && t < 0) {
      this.hud.setCenter(String(Math.ceil(-t)));
      this.hud.setStartCard(
        this.myTeam ? sideLabel(this.amMouse) : '観戦',
        `${this.progressLabel()} スタート`,
      );
    } else {
      this.hud.setCenter('');
      this.hud.setStartCard(null);
    }

    // 自分の移動（実位置=base。表示位置は揺れモーションを足す）。ダウト演出中は動けない
    if (this.myMesh && playing && this.eliminateAt === null) {
      if (this.fpsMode) {
        // 一人称: A/D・左右（右スティック）で向きを回し、W/S・上下（左スティック）で向いている方向へ前進/後退
        const inp = this.controls.fpsInput();
        // 前方ベクトルは(sin(ry), cos(ry))なので、ryを増やすと左旋回になる
        this.myMesh.rotation.y -= inp.turn * CONFIG.fpsTurnSpeed * dt;
        if (inp.forward !== 0) {
          const fx = Math.sin(this.myMesh.rotation.y);
          const fz = Math.cos(this.myMesh.rotation.y);
          const step = inp.forward * CONFIG.mouseSpeed * dt;
          this.moveWithCollision(fx * step, fz * step);
        }
      } else {
        const mv = this.controls.moveVec();
        if (mv.x !== 0 || mv.z !== 0) {
          this.moveWithCollision(mv.x * CONFIG.mouseSpeed * dt, mv.z * CONFIG.mouseSpeed * dt);
          this.myMesh.rotation.y = Math.atan2(mv.x, mv.z);
        }
      }
    }
    // 監視サイド: ゲームパッドの左スティックで照準カーソルを動かす（×でその位置をクリック）
    if (this.cctv) {
      const aim = this.controls.aimVec();
      if (aim.x !== 0 || aim.y !== 0) {
        const speed = this.container.clientHeight * CONFIG.padAimSpeed * dt;
        this.cctv.moveAim(aim.x * speed, aim.y * speed);
      }
    }
    if (this.myMesh) {
      // 盗み中は手の球体を体の前に出して棚をあさるモーションを再生する（体の位置は動かさない）
      const stealing = playing && this.stealStart !== null;
      animateStealHands(this.myMesh, stealing, t);
      this.myMesh.position.x = this.base.x;
      this.myMesh.position.z = this.base.z;
      this.myMesh.position.y = CAPSULE_Y + this.world.heightAt(this.base.x, this.base.z, this.base.floor);
      animateCapsule(this.myMesh, dt);
      // 位置送信（スロットリング）。盗みモーションは sway フラグを送って受信側にローカルで再生させる
      if (playing && now - this.lastPosSend > 1000 / CONFIG.posSendHz) {
        this.lastPosSend = now;
        this.net.set(`rooms/${this.room}/pos/${this.net.clientId}`, {
          x: this.base.x,
          z: this.base.z,
          f: this.base.floor,
          ry: this.myMesh.rotation.y,
          t: Date.now(),
          hidden: false,
          sway: stealing,
        } satisfies PosMsg);
        this.logger?.sample(t, this.base.x, this.base.z, this.myMesh.rotation.y, this.base.floor, false, stealing);
      }
    }
    if (this.myMesh) {
      // 一人称モード中は自分のカプセルが視界を塞ぐので体と顔を隠す（盗み中の手は一人称でも見える）
      const visible = !this.fpsMode;
      setCapsuleBodyVisible(this.myMesh, visible);
      if (this.selfRing) {
        this.selfRing.visible = visible;
        this.selfRing.position.x = this.myMesh.position.x;
        this.selfRing.position.z = this.myMesh.position.z;
        this.selfRing.position.y = this.myMesh.position.y - CAPSULE_Y + 0.05;
      }
      this.miniMap?.update(
        this.base.x,
        this.base.z,
        this.myMesh.rotation.y,
        false,
        this.base.floor,
      );
    }

    // NPC（一般客。カウントダウン中は開始時点の配置で立たせておく）
    {
      const nt = Math.max(0, t);
      for (let i = 0; i < this.npcSims.length; i++) {
        const p = this.npcSims[i].posAt(nt);
        const mesh = this.npcMeshes[i];
        const y = this.world.heightAt(p.x, p.z, p.layer);
        mesh.position.set(p.x, CAPSULE_Y + y, p.z);
        mesh.rotation.y = p.ry;
        this.assignLayer(mesh, y);
        const flashing = now < this.npcFlashUntil[i];
        setCapsuleColor(mesh, flashing ? 0xff3333 : this.npcColors[i]);
        animateCapsule(mesh, dt, npcLookYaw(this.seed, i, nt));
        if (this.options.npcReach) this.animateNpcReach(mesh, this.npcSims[i].reachAt(nt), p);
      }
    }

    // リモートプレイヤーの補間（出口脱出→再スポーンなどの大きな移動はワープ）
    for (const [pid, r] of this.remotes) {
      if (r.flashUntil) {
        // ダウトの空振りで赤く光らせ、終わったら変装の色に戻す
        const flashing = now < r.flashUntil;
        setCapsuleColor(r.mesh, flashing ? 0xff3333 : this.colorOf(pid));
        if (!flashing) r.flashUntil = 0;
      }
      if (!r.target) continue;
      const dist = Math.hypot(r.target.x - r.sx, r.target.z - r.sz);
      if (dist > 4) {
        r.sx = r.target.x;
        r.sz = r.target.z;
      } else {
        const k = Math.min(1, dt * 12);
        r.sx += (r.target.x - r.sx) * k;
        r.sz += (r.target.z - r.sz) * k;
      }
      // 盗みモーション（手の動き）は補間位置の上でローカルに再生する（自分の表示と同じ動き）
      animateStealHands(r.mesh, !!r.target.sway, t);
      const ty = this.world.heightAt(r.sx, r.sz, r.target.f ?? 0);
      r.sy = dist > 4 ? ty : r.sy + (ty - r.sy) * Math.min(1, dt * 12);
      r.mesh.position.set(r.sx, CAPSULE_Y + r.sy, r.sz);
      r.mesh.rotation.y = r.target.ry;
      this.assignLayer(r.mesh, r.sy);
      animateCapsule(r.mesh, dt);
    }

    // まんびきサイドの盗み判定（盗むボタンで開始し、スポットの判定半径内に居続けると成立）
    if (playing && this.amMouse && this.myMesh) {
      if (this.stealSpot && this.stealStart !== null) {
        const d = Math.hypot(this.base.x - this.stealSpot.x, this.base.z - this.stealSpot.z);
        if (d > CONFIG.stealRadius || this.stealSpot.floor !== this.base.floor) {
          // 棚から離れたら中断
          this.cancelSteal();
        } else {
          const p = (t - this.stealStart) / CONFIG.stealTimeSec;
          this.hud.setProgress(p);
          if (p >= 1) {
            const spotIdx = this.stealSpot.idx;
            this.cancelSteal();
            this.emitEvent({
              type: 'steal',
              by: this.net.clientId,
              spotIdx,
              round: this.round,
              set: this.set,
              at: Date.now(),
            } satisfies GameEvent);
          }
        }
      }
      // 出口判定: 商品を持って出口を通ると所持分のポイントが確定。
      // チキンレース方式: 店外へ出たらそのターンには戻れず、退場して観戦になる
      if (
        !this.eliminated &&
        this.myCarrying > 0 &&
        this.world.isInExitZone(this.base.x, this.base.z, this.base.floor)
      ) {
        const value = this.myCarryingValue;
        this.myCarrying = 0;
        this.myCarryingValue = 0;
        this.emitEvent({
          type: 'escape',
          by: this.net.clientId,
          value,
          round: this.round,
          set: this.set,
          at: Date.now(),
        } satisfies GameEvent);
        this.escaped = true;
        this.eliminate();
      }
    } else if (this.stealStart !== null) {
      // ターン終了・開始前カウントダウン中は盗みを中断する
      this.cancelSteal();
    }

    // タイマー・スコア・補助情報
    const remain = CONFIG.roundTimeSec - Math.max(0, t);
    this.hud.setTimer(remain);
    this.hud.setScore(this.progressLabel(), this.scoreA, this.scoreB);
    if (this.amMouse && this.eliminated) {
      this.hud.setInfo(`${this.escaped ? '脱出済み（観戦）' : '退場中（観戦）'} / チームの盗み: ${this.stealCount}${this.spectateInfo()}`);
    } else if (this.amMouse) {
      const floorLabel = this.multiFloor() ? `${this.stage.floors[this.base.floor].name} / ` : '';
      this.hud.setInfo(`${floorLabel}盗み: ${this.stealCount} / 所持: ${this.myCarrying}個 (${pt(this.myCarryingValue)})`);
    } else if (this.amCat) {
      this.hud.setInfo(
        `ダウト残り: ${this.doubtsLeft()}/${CONFIG.doubtsPerRound}${
          this.options.mark ? ' / クリック: マーク（黄=自分・青=相方）・ダブルクリック: ダウト' : ''
        }`,
      );
    } else {
      this.hud.setInfo(`観戦${this.spectateInfo()}`);
    }

    // 万引きの通達: 予約した時刻になったら、盗まれた棚の場所をカメラマップに出す
    if (this.stealAlerts.length > 0 && playing) {
      const nowMs = Date.now();
      const showMs = CONFIG.stealAlertShowSec * 1000;
      const due = this.stealAlerts.filter((a) => nowMs >= a.at);
      if (due.length > 0) {
        this.stealAlerts = this.stealAlerts.filter((a) => nowMs < a.at);
        for (const a of due) {
          const spot = this.world.spots[a.spotIdx];
          // 途中から入り直したときなど、表示時間を過ぎた分は出さない
          if (!spot || nowMs - a.at >= showMs) continue;
          this.camMap?.addAlert(spot.x, spot.z, spot.floor, showMs - (nowMs - a.at));
          this.hud.banner('🚨 まんびき発生！カメラマップに場所が出ています', 'alert');
        }
      }
    }

    // 時間切れ → 「タイムアップ！」を全員に表示し、表示が終わったらターン送り
    // （通常はホストが書く。ホスト不在に備えて2秒後は誰でも書く）
    if (timeUp) {
      // 全員退場の演出（ダウト成功・まんびき成功）と重なるときは出さない
      if (!this.timeUpShown && this.allOutAt === null) {
        this.hud.showBigText('タイムアップ！', CONFIG.timeUpSec * 1000);
      }
      this.timeUpShown = true;
      const over = -remain - CONFIG.timeUpSec;
      if (over >= 0 && (this.isHost() || over >= 2)) {
        this.advanceRound(`${turnLabel(this.round)}終了！`);
      }
    }
    // まんびきサイド全員が退場（ダウト or 脱出）→ 時間を待たずにターン即終了（第1ターンなら攻守交代、第2ターンならセット終了）
    if (
      playing &&
      this.allOutAt !== null &&
      t >= this.allOutAt &&
      (this.isHost() || t >= this.allOutAt + 2)
    ) {
      const why =
        this.escapedMice.size === 0
          ? `${SIDE_MICE}全員ダウト！`
          : this.caughtMice.size === 0
            ? `${SIDE_MICE}全員脱出！`
            : `${SIDE_MICE}全員退場！`;
      this.advanceRound(`${why}${turnLabel(this.round)}終了！`);
    }

    this.updateWatchMarks(playing, dt);

    // 描画
    if (inIntro) {
      const u = (t + CONFIG.countdownSec + CONFIG.introSec) / CONFIG.introSec;
      this.updateIntroCam(Math.min(1, Math.max(0, u)));
      this.renderer.render(this.scene, this.introCam);
    } else if (this.cctv) {
      this.cctv.render(this.renderer, this.scene, this.world.cctvCams);
    } else {
      this.updateFollowCam();
      this.renderer.render(this.scene, this.followCam);
    }
  };

  /**
   * NPC が商品を手に取るしぐさ。近くの棚（npcReachRange 以内）へ片手を伸ばして戻す。近くに棚が無ければ何もしない。
   * reach は進み具合（NpcSim.reachAt。seed から決まるので全クライアントで同じ動きになる）
   */
  private animateNpcReach(mesh: THREE.Group, reach: number, p: { x: number; z: number; ry: number; layer: number }): void {
    if (reach > 0) {
      // 一番近い棚の、一番近い点
      let best: number = CONFIG.npcReachRange;
      let bx = 0;
      let bz = 0;
      for (const s of this.world.mapData.floors[p.layer]?.shelves ?? []) {
        const dx = Math.max(s.rect.minX, Math.min(s.rect.maxX, p.x)) - p.x;
        const dz = Math.max(s.rect.minZ, Math.min(s.rect.maxZ, p.z)) - p.z;
        const d = Math.hypot(dx, dz);
        if (d > 0.01 && d < best) {
          best = d;
          bx = dx / d;
          bz = dz / d;
        }
      }
      if (best < CONFIG.npcReachRange) {
        // ワールドの向きをネズミのローカル座標（前方 +z、rotation.y = ry）に直す
        const cos = Math.cos(p.ry);
        const sin = Math.sin(p.ry);
        const length = Math.min(best + 0.15, CONFIG.npcReachLength);
        animateReachHand(mesh, reach, bx * cos - bz * sin, bx * sin + bz * cos, length);
        return;
      }
    }
    animateReachHand(mesh, 0, 0, 1, 0);
  }

  private moveWithCollision(dx: number, dz: number): void {
    // 棚・壁との衝突とスロープでのフロア移動はワールド側で処理する
    this.world.move(this.base, dx, dz);
  }

  /**
   * 動くもの（NPC・他プレイヤー）を高さに応じて上階レイヤに入れる。
   * 1Fにいるまんびきサイドの追従カメラでは上階レイヤを描かないので、2Fの相手は床板ごと隠れる
   */
  private assignLayer(mesh: THREE.Group, y: number): void {
    if (!this.multiFloor()) return;
    const layer = y >= UPPER_LAYER_MIN_Y ? UPPER_LAYER : 0;
    // 体のパーツを全部同じレイヤに入れる（名前ラベルは Sprite なので専用レイヤのまま）
    mesh.traverse((c) => {
      if (c instanceof THREE.Mesh) c.layers.set(layer);
    });
  }

  /** 視点切替ボタン: 追従カメラ ⇔ 一人称（まんびき目線） */
  private toggleFpsMode(): void {
    if (!this.myMesh) return;
    this.fpsMode = !this.fpsMode;
    this.followCam.fov = this.fpsMode ? CONFIG.fpsFov : CONFIG.followFov;
    this.followCam.updateProjectionMatrix();
    this.hud.setCamMode(this.fpsMode);
  }

  private updateFollowCam(): void {
    const { x, z, floor } = this.base;
    const groundY = this.world.heightAt(x, z, floor);
    if (this.myMesh && this.fpsMode) {
      // 一人称: 目の高さから自分の向き（A/Dで回す）を見る。上階の床板も見える
      this.followCam.layers.enable(UPPER_LAYER);
      const dx = Math.sin(this.myMesh.rotation.y);
      const dz = Math.cos(this.myMesh.rotation.y);
      const eye = groundY + CONFIG.fpsEyeHeight;
      this.followCam.position.set(x, eye, z);
      this.followCam.lookAt(x + dx, eye - 0.15, z + dz);
    } else if (this.myMesh) {
      // 1F（上階の床板の下）にいるときは上階レイヤを描かない
      const upper = groundY >= UPPER_LAYER_MIN_Y;
      if (upper) this.followCam.layers.enable(UPPER_LAYER);
      else this.followCam.layers.disable(UPPER_LAYER);
      this.followCam.position.set(x, groundY + CAPSULE_Y + 8, z + 7);
      this.followCam.lookAt(x, groundY + 0.5, z - 1);
    } else {
      // 観戦者・退場したプレイヤーは俯瞰（フロア全体が入る高さ）。複数フロアではFキーで表示フロアを切替
      if (this.spectateUpper) this.followCam.layers.enable(UPPER_LAYER);
      else this.followCam.layers.disable(UPPER_LAYER);
      const rect = this.stage.floors[0].rect;
      const cx = (rect.minX + rect.maxX) / 2;
      const cz = (rect.minZ + rect.maxZ) / 2;
      const k = Math.max((rect.maxX - rect.minX) / 42, (rect.maxZ - rect.minZ) / 28);
      this.followCam.position.set(cx, 36 * k, cz + 18 * k);
      this.followCam.lookAt(cx, 0, cz);
    }
  }

  private onResize = (): void => {
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.renderer.setSize(w, h);
    this.followCam.aspect = w / h;
    this.followCam.updateProjectionMatrix();
    this.introCam.aspect = w / h;
    this.introCam.updateProjectionMatrix();
    this.cctv?.relayout();
  };

  /** リソース解放（Three.js資源・購読・rAF・DOM） */
  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    for (const u of this.unsubs) u();
    this.logger?.dispose();
    this.logger = null;
    // 攻守交代・ロビー復帰時に自分のカメラ接続状態を消す（次のターンは新しい監視サイドが書く）
    if (this.amCat) {
      this.net.remove(`rooms/${this.room}/cams/${this.net.clientId}`);
      this.net.remove(`rooms/${this.room}/marks/${this.net.clientId}`);
    }
    this.controls.dispose();
    this.hud.dispose();
    this.cctv?.dispose();
    this.camMap?.dispose();
    this.miniMap?.dispose();
    this.renderer.domElement.removeEventListener('click', this.onCanvasClick);
    this.renderer.domElement.removeEventListener('mousemove', this.onCanvasMove);
    this.renderer.domElement.removeEventListener('mouseleave', this.onCanvasLeave);
    // マークの印は付け外しでシーンから出入りするので、共有の形状・マテリアルはここで解放する
    this.markGeo?.dispose();
    this.markMatMine?.dispose();
    this.markMatOther?.dispose();
    window.removeEventListener('resize', this.onResize);
    this.scene.traverse(disposeObject);
    this.scene.clear();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}

/** メッシュ・スプライトのGPU資源を解放する（scene.traverse / Object3D.traverse 用） */
export function disposeObject(obj: THREE.Object3D): void {
  if (obj instanceof THREE.Mesh) {
    // 売り場の棚・商品（InstancedMesh）は、インスタンスごとの行列・色のバッファも解放する
    if (obj instanceof THREE.InstancedMesh) obj.dispose();
    obj.geometry.dispose();
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      // 床の市松・看板の文字のテクスチャ（ワールドごとに作る）
      (m as THREE.MeshStandardMaterial).map?.dispose();
      m.dispose();
    }
  } else if (obj instanceof THREE.Sprite) {
    obj.material.map?.dispose();
    obj.material.dispose();
  }
}
