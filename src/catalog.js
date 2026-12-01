/**
 * 利用条件（ライセンス）とカテゴリの定義。
 *
 * FR-03: 商用利用・改変・再配布の可否と作者表示の要否が判別できる形で示す。
 * 標準ライセンスは要件定義書 §11 で未決のため、ここでは一般的な
 * クリエイティブ・コモンズ系を候補として用意している。サービス開始前に法務確認のうえ見直すこと。
 */
export const LICENSES = [
  {
    id: 'CC0-1.0',
    name: 'CC0（パブリックドメイン）',
    url: 'https://creativecommons.org/publicdomain/zero/1.0/deed.ja',
    commercial: true,
    modify: true,
    redistribute: true,
    attribution: false,
    shareAlike: false,
    summary: '誰でも、どんな目的でも、作者表示なしで自由に利用・改変・再配布できます。',
  },
  {
    id: 'CC-BY-4.0',
    name: 'CC BY 4.0（表示）',
    url: 'https://creativecommons.org/licenses/by/4.0/deed.ja',
    commercial: true,
    modify: true,
    redistribute: true,
    attribution: true,
    shareAlike: false,
    summary: '作者名を表示すれば、商用を含めて自由に利用・改変・再配布できます。',
  },
  {
    id: 'CC-BY-SA-4.0',
    name: 'CC BY-SA 4.0（表示-継承）',
    url: 'https://creativecommons.org/licenses/by-sa/4.0/deed.ja',
    commercial: true,
    modify: true,
    redistribute: true,
    attribution: true,
    shareAlike: true,
    summary: '作者名を表示し、改変物を同じライセンスで公開すれば、商用を含めて利用できます。',
  },
  {
    id: 'CC-BY-NC-4.0',
    name: 'CC BY-NC 4.0（表示-非営利）',
    url: 'https://creativecommons.org/licenses/by-nc/4.0/deed.ja',
    commercial: false,
    modify: true,
    redistribute: true,
    attribution: true,
    shareAlike: false,
    summary: '作者名を表示すれば、非営利目的に限り利用・改変・再配布できます。',
  },
  {
    id: 'CC-BY-NC-SA-4.0',
    name: 'CC BY-NC-SA 4.0（表示-非営利-継承）',
    url: 'https://creativecommons.org/licenses/by-nc-sa/4.0/deed.ja',
    commercial: false,
    modify: true,
    redistribute: true,
    attribution: true,
    shareAlike: true,
    summary: '作者名を表示し、非営利目的で、改変物を同じライセンスで公開する場合に利用できます。',
  },
  {
    id: 'CC-BY-ND-4.0',
    name: 'CC BY-ND 4.0（表示-改変禁止）',
    url: 'https://creativecommons.org/licenses/by-nd/4.0/deed.ja',
    commercial: true,
    modify: false,
    redistribute: true,
    attribution: true,
    shareAlike: false,
    summary: '作者名を表示し、改変しなければ、商用を含めて利用・再配布できます。',
  },
  {
    id: 'EW3D-FREE-USE',
    name: 'EmpathyWorld3D 無料利用ライセンス（再配布不可）',
    url: '/licenses#EW3D-FREE-USE',
    commercial: true,
    modify: true,
    redistribute: false,
    attribution: false,
    shareAlike: false,
    summary:
      '作品・ゲーム・映像などに組み込んで商用を含め自由に使えます。モデルデータ単体での再配布・販売はできません。',
  },
];

const LICENSE_MAP = new Map(LICENSES.map((l) => [l.id, l]));

export function getLicense(id) {
  return LICENSE_MAP.get(id) ?? null;
}

export const CATEGORIES = [
  { id: 'character', name: 'キャラクター・人物' },
  { id: 'animal', name: '動物・生き物' },
  { id: 'architecture', name: '建物・建築' },
  { id: 'vehicle', name: '乗り物' },
  { id: 'furniture', name: '家具・インテリア' },
  { id: 'prop', name: '小物・アイテム' },
  { id: 'nature', name: '自然・環境' },
  { id: 'weapon', name: '武器・防具' },
  { id: 'food', name: '食べ物' },
  { id: 'tech', name: '機械・科学技術' },
  { id: 'art', name: 'アート・抽象' },
  { id: 'other', name: 'その他' },
];

const CATEGORY_MAP = new Map(CATEGORIES.map((c) => [c.id, c]));

export function getCategory(id) {
  return CATEGORY_MAP.get(id) ?? null;
}

export const REPORT_REASONS = [
  { id: 'copyright', name: '著作権・商標権などの権利侵害' },
  { id: 'portrait', name: '肖像権・プライバシーの侵害' },
  { id: 'inappropriate', name: '不適切な内容（過度な暴力・性的表現など）' },
  { id: 'misinformation', name: '誤った情報（作者・ライセンス・説明の偽り）' },
  { id: 'malware', name: 'マルウェア・不正ファイルの疑い' },
  { id: 'spam', name: 'スパム・宣伝' },
  { id: 'other', name: 'その他' },
];

export function getReportReason(id) {
  return REPORT_REASONS.find((r) => r.id === id) ?? null;
}

/**
 * 対応ファイル形式（要件定義書 §11 で未決 → 初期値）。
 * preview: ブラウザー上でプレビューできるか（FR-04）。
 */
export const FORMATS = [
  { ext: 'glb', name: 'glTF Binary', preview: true },
  { ext: 'gltf', name: 'glTF（埋め込み形式）', preview: true },
  { ext: 'vrm', name: 'VRM', preview: true },
  { ext: 'obj', name: 'Wavefront OBJ', preview: true },
  { ext: 'stl', name: 'STL', preview: true },
  { ext: 'ply', name: 'PLY', preview: true },
  { ext: 'fbx', name: 'FBX', preview: true },
  { ext: 'zip', name: 'ZIPアーカイブ（テクスチャ同梱など）', preview: false },
];

export function getFormat(ext) {
  return FORMATS.find((f) => f.ext === ext) ?? null;
}
