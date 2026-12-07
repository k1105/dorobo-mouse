// docs/mouse_export.py が docs/mouse_variants.blend から生成するファイル。手で編集しない

/**
 * アバター（ネズミ）のカラーバリエーション。プレイヤーの変装はここからランダムに決まり、
 * NPC（一般客）も同じパレットからseedで配色するため、色ではプレイヤーとNPCを見分けられない。
 * hex は服の色で、バリエーションの識別子も兼ねる（PlayerInfo.color に入る値）。body は体（毛）の色
 */
export const AVATAR_PALETTE: readonly { name: string; hex: number; body: number }[] = [
  { name: 'オレンジ', hex: 0xff501a, body: 0x9a9a9e },
  { name: 'イエロー', hex: 0xfed001, body: 0x9a9a9e },
  { name: 'ブルー', hex: 0x037bfc, body: 0x9a9a9e },
  { name: 'ピンク', hex: 0xfa5aff, body: 0x9a9a9e },
  { name: 'ブラウン', hex: 0x661800, body: 0x9a9a9e },
  { name: 'ミント', hex: 0x2bcc9e, body: 0x9a9a9e },
] as const;
