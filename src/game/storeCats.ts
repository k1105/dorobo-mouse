/**
 * 売り場（棚に並ぶ商品と看板の見た目の分類）。見た目だけの設定で、盗める商品・ポイント（config.ITEMS）とは関係しない。
 * id は商品モジュールの名前 `prod_<id>_<名前>`（docs/store_modules.blend）と対応する。
 */
export interface StoreCat {
  id: string;
  /** 看板の日本語名 */
  name: string;
  /** 看板の英語名（日本語名の下に小さく出す） */
  en: string;
  /** 棚のラベルにこの文字が含まれていたら、この売り場とみなす */
  match: readonly string[];
}

export const STORE_CATS: readonly StoreCat[] = [
  { id: 'snack', name: '菓子', en: 'SNACKS', match: ['菓子', 'スナック', '特売'] },
  { id: 'grocery', name: '加工食品', en: 'GROCERY', match: ['加工', '缶'] },
  { id: 'drink', name: '飲料', en: 'DRINKS', match: ['飲料', 'ドリンク', 'ジュース'] },
  { id: 'dairy', name: '日配', en: 'DAIRY', match: ['日配', '乳', 'チーズ', '卵'] },
  { id: 'meat', name: '精肉', en: 'MEAT', match: ['精肉', '肉'] },
  { id: 'fish', name: '鮮魚', en: 'FISH', match: ['鮮魚', '魚', '寿司'] },
  { id: 'deli', name: '惣菜', en: 'DELI', match: ['惣菜', '弁当'] },
  { id: 'bakery', name: 'ベーカリー', en: 'BAKERY', match: ['ベーカリー', 'パン'] },
  { id: 'produce', name: '青果', en: 'PRODUCE', match: ['青果', '野菜', '果物'] },
  { id: 'frozen', name: '冷凍食品', en: 'FROZEN', match: ['冷凍', 'アイス'] },
  { id: 'liquor', name: '酒', en: 'LIQUOR', match: ['酒', 'ビール', 'ワイン'] },
  { id: 'dried', name: '塩干', en: 'DRIED', match: ['塩干', '乾物'] },
] as const;

export function storeCat(id: string | undefined): StoreCat | undefined {
  return STORE_CATS.find((c) => c.id === id);
}

export function isStoreCatId(v: unknown): v is string {
  return typeof v === 'string' && STORE_CATS.some((c) => c.id === v);
}

/**
 * 棚の売り場を決める。指定（cat）→ ラベルの文字 → 棚の順番（index）の順。
 * 順番から決める分はステージのデータだけで決まるので、全クライアントで同じ見た目になる
 */
export function resolveStoreCat(cat: string | undefined, label: string, index: number): StoreCat {
  const given = storeCat(cat);
  if (given) return given;
  if (label) {
    const hit = STORE_CATS.find((c) => c.match.some((m) => label.includes(m)));
    if (hit) return hit;
  }
  return STORE_CATS[((index % STORE_CATS.length) + STORE_CATS.length) % STORE_CATS.length];
}
