/* ====================================================================
   パズドラ アシスト検討応援ツール V1.1.7 - app.js
   ==================================================================== */

// ==================== グローバルデータ ====================
let allMonsters = [];
let assistMonsters = [];   // アシスト可能 (assist=1 かつ awakens[0]=49)
let skillMap = {};
let awakenNames = {};
let attrNames = {};
let typeNames = {};
let awakenMultipliers = {}; // 覚醒ID → 火力倍率（CSVから読み込み）
let awakenNameToIdMap = {};  // 覚醒名→覚醒ID 逆引きマップ（消滅アシスト付与覚醒パース用）
let vanishGrantedCache = {}; // モンスターNo → 付与覚醒ID配列キャッシュ
let reverseTransformMap = {}; // 変身先No → [変身元No, ...] の逆引きマップ

// ==================== UI状態 ====================
let currentStep = 0;
const baseMonsters = [null, null, null, null, null, null];
// 超覚醒/シンクロ覚醒の選択状態
const baseSuperAwakens = [null, null, null, null, null, null];  // 各スロットの選択された超覚醒ID (null=なし)
const baseSynchroAwakens = [false, false, false, false, false, false]; // 各スロットのシンクロ覚醒ON/OFF
const baseFormViewMode = [0, 0, 0, 0, 0, 0]; // 各スロットの表示形態インデックス (0=変身前, 1=変身後1段目, ...)

// STEP1: 各スロットの条件
const slotConditions = Array.from({ length: 6 }, () => ({
  requiredAwakens: [],
  attrConditions: [],         // 属性条件（複数選択・OR条件。空=条件なし。0=無属性も有効値）
  typeConditions: [],         // タイプ条件（複数選択・OR条件。空=条件なし）
  skillUsable: true,
  resonance: false,
  dpsPriority: false,
  skillKeyword: "",
  minTurn: null,              // スキルマターンn以下（skill.minTurn <= n）
  maxTurn: null,              // スキル初期ターンn以上（skill.baseTurn >= n）
  requiredDpsMultiplier: null, // 火力倍率下限
}));

// STEP2: 有効な火力覚醒
let selectedDpsAwakens = new Set();

// STEP3: パーティ全体の必要覚醒 {awakenId: count}
let partyRequiredAwakens = {};
let requiredSB = 0;
let delayAsSB = false;
// ヘイスト必要数条件（オプション）
let hasteCondEnabled = false;
let requiredHaste = 0;

// ヘイスト条件が有効かどうか
function isHasteCondActive() {
  return hasteCondEnabled && requiredHaste > 0;
}

// ヘイスト条件判定用の実効値（遅延加算ONの場合は最大遅延を加算）
function getEffectiveHaste(haste, maxDelay) {
  return (haste || 0) + (delayAsSB ? (maxDelay || 0) : 0);
}

// ヘイスト条件を満たしているか（条件OFF時は常にtrue）
function isHasteRequirementMet(haste, maxDelay) {
  if (!isHasteCondActive()) return true;
  return getEffectiveHaste(haste, maxDelay) >= requiredHaste;
}

// ==================== チームHP代用モード（V1.1.7） ====================
// ステータス倍率の高いベースに付けた「HP強化」を、チームHP強化の代わりとして計上する
const TEAM_HP_AWAKEN_ID = 46;   // チームHP強化
const HP_UP_AWAKEN_ID = 1;      // HP強化
const HP_DOWN_AWAKEN_ID = 65;   // HP弱化（HP強化と相殺）
const RESONANCE_AWAKEN_ID = 138; // アシスト共鳴（ベースとアシストの組み合わせ条件付き）
const SELF_POWER_AWAKEN_ID = 139; // 自力（消滅アシスト装備時のみ有効）
// 無条件で掛かるステータス倍率覚醒（倍率値は覚醒スキル倍率表.csv の値を優先、無ければ既定値）
const STAT_MULT_AWAKEN_DEFAULTS = {
  127: 1.5, // 全パラメータ強化
  142: 1.8, // 全パラメータ強化＋
  145: 1.5, // 希望のソウル
  146: 1.5, // 勇気のソウル
  147: 1.5, // 幸運のソウル
  130: 1.5, // 熟成（ダンジョン階層で可変。CSV値を使用）
};
const CONDITIONAL_STAT_MULT_DEFAULTS = { 138: 3, 139: 3 };

let teamHpSubEnabled = false;  // 代用を認めるトグル
let teamHpRate = 300000;       // 現在のチーム合計HPレート
let hpUpValue = 3000;          // HP強化1個の効果
let hpSubMinRatio = 0.3;       // 計上下限（HP強化1個あたりチームHP何個分以上なら計上するか）
let teamHpEquivCache = new Map(); // `${slotIdx}:${monsterNo}` → 換算情報

/** 浮動小数の比較誤差吸収用 */
const HP_SUB_EPS = 1e-9;

/** チームHP強化1個の価値（HP量） */
function getTeamHpUnitValue() {
  return teamHpRate * 0.05;
}

/** 代用モードが実際に有効か（トグルON かつ チームHP強化が必要覚醒に指定され、入力値が正） */
function isTeamHpSubActive() {
  return teamHpSubEnabled
    && (partyRequiredAwakens[TEAM_HP_AWAKEN_ID] || 0) > 0
    && teamHpRate > 0 && hpUpValue > 0;
}

/** ステータス倍率覚醒の倍率値を取得（CSV優先） */
function getStatMultValue(id) {
  const def = STAT_MULT_AWAKEN_DEFAULTS[id] || CONDITIONAL_STAT_MULT_DEFAULTS[id];
  if (!def) return 1;
  const csv = awakenMultipliers[id];
  return (csv && csv > 0) ? csv : def;
}

/**
 * ベース×アシストの組み合わせでのステータス倍率を算出
 * - ベース: 変身後の覚醒 + 超覚醒 + シンクロ覚醒
 * - アシスト: 付与/継承される覚醒（全パラ・ソウル等）も倍率に含める
 * - 共鳴: hasResonance(ベース, アシスト) を満たす場合のみ
 * - 自力: 消滅アシストを装備した場合のみ
 * @returns {{mult:number, parts:string[]}} 倍率と内訳ラベル
 */
function getSlotStatMultiplier(slotIdx, assist) {
  let mult = 1;
  const parts = [];
  const base = baseMonsters[slotIdx];
  const isAny = assist && String(assist.no).startsWith('any-');
  const apply = (id, from) => {
    const v = getStatMultValue(id);
    if (v > 1) { mult *= v; parts.push(`${awakenName(id)}${from}×${v}`); }
  };
  if (base) {
    for (const id of getBaseAwakensWithExtra(slotIdx)) {
      if (id === RESONANCE_AWAKEN_ID) {
        if (assist && hasResonance(base, assist)) apply(id, '');
      } else if (id === SELF_POWER_AWAKEN_ID) {
        if (assist && !isAny && isVanishingAssist(assist)) apply(id, '');
      } else if (STAT_MULT_AWAKEN_DEFAULTS[id]) {
        apply(id, '');
      }
    }
  }
  // アシスト側の倍率覚醒（ベースに継承される）
  if (assist) {
    for (const id of getEffectiveAwakensForSearch(assist)) {
      if (STAT_MULT_AWAKEN_DEFAULTS[id]) apply(id, '(アシスト)');
    }
  }
  return { mult, parts };
}

/**
 * スロット×アシストの「チームHP換算値」を取得（キャッシュあり）
 * 換算値 = HP強化数 × HP強化値 × 倍率 ÷ チームHP1個の価値
 * HP強化1個あたりの換算が計上下限未満の場合は 0
 * @returns {{equiv:number, perAwaken:number, hpUpCount:number, mult:number, parts:string[]}}
 */
function getTeamHpEquivInfo(slotIdx, m) {
  const empty = { equiv: 0, perAwaken: 0, hpUpCount: 0, mult: 1, parts: [] };
  if (!m || !isTeamHpSubActive()) return empty;
  const key = `${slotIdx}:${m.no}`;
  const cached = teamHpEquivCache.get(key);
  if (cached) return cached;

  const aw = getEffectiveAwakensForSearch(m);
  const hpUpCount = aw.filter(a => a === HP_UP_AWAKEN_ID).length - aw.filter(a => a === HP_DOWN_AWAKEN_ID).length;
  let info = empty;
  if (hpUpCount > 0) {
    const { mult, parts } = getSlotStatMultiplier(slotIdx, m);
    const perAwaken = hpUpValue * mult / getTeamHpUnitValue();
    const counted = perAwaken + HP_SUB_EPS >= hpSubMinRatio;
    info = { equiv: counted ? hpUpCount * perAwaken : 0, perAwaken, hpUpCount, mult, parts };
  }
  teamHpEquivCache.set(key, info);
  return info;
}

/** スロット×アシストのチームHP換算値（数値のみ） */
function getTeamHpEquiv(slotIdx, m) {
  return getTeamHpEquivInfo(slotIdx, m).equiv;
}

/** 6体のピック（index=スロット）からチームHP換算値の合計を算出 */
function getTeamHpSubTotal(picks) {
  if (!picks || !isTeamHpSubActive()) return 0;
  let total = 0;
  for (let i = 0; i < 6; i++) total += getTeamHpEquiv(i, picks[i]);
  return total;
}

/**
 * 要求覚醒の保有数（代用モード時はチームHP強化にHP換算分を加算）
 * @param {number} aid - 要求覚醒ID
 * @param {Object|Array} counts - アシスト覚醒カウント
 * @param {number} hpSub - チームHP換算値の合計
 */
function getRequiredHave(aid, counts, hpSub = 0) {
  const base = getVirtualCount(aid, counts);
  if (aid === TEAM_HP_AWAKEN_ID && hpSub > 0 && isTeamHpSubActive()) return base + hpSub;
  return base;
}

/** 充足判定（浮動小数誤差を吸収） */
function isHaveEnough(have, target) {
  return have + HP_SUB_EPS >= target;
}

/** 表示用の数値整形（小数1桁、整数ならそのまま） */
function formatHpSubNum(v) {
  const r = Math.round(v * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

// 除外リスト
let excludedMonsterNos = new Set();

// 同種アシスト複数採用
let allowDuplicateAssists = false;

// STEP1: 入力制限を手動解除したスロット
let step1UnlockedSlots = new Set();  // STEP3トグル
let duplicateMaxCount = 2;          // 初期値: 2体まで
// 個別モンスターの採用数制限 { monsterNo: maxCount }
let monsterDupLimits = {};

// 計算制御
let stopRequested = false;
let dfsIterCount = 0;
let isOptimizing = false;   // 計算実行中フラグ
let pendingRecalc = false;  // 計算中に条件変更があった場合の再計算予約フラグ

// 固定アシスト { slotIdx: monster }
let pinnedAssists = {};

// ブックマーク候補
let bookmarkedResults = [];
let bookmarkFabTimer = null;

// 比較表のユーザー入力保持
let comparisonTableUserTitle = '';
let comparisonTableUserMemo = '';

// 検索モード（true: 高速=スコアリング絞り込み, false: 総当たり=全数探索）
let searchModeFast = true;
let searchModePopupActive = false;

// PDC QRコード元データ保持（QRコード出力機能用）
let pdcQrRawData = null; // QR読み込み時の元文字列全体

// ==================== PDC IDマッピング ====================
// monster_data.json の覚醒ID と PDC QRコード上のID は大部分が一致するが、一部不一致がある
// 不一致分のみを定義（一致するIDはそのまま使用）
// ※105以降は monster_data / PDC ともに連番で一致するため定義不要
//   （V1.1.5 新覚醒 143〜153：加速/15強/希望・勇気・幸運のソウル/アシスト無効耐性/縦消し攻撃 も同一IDで変換）
//   （Ver.23.7 新覚醒 154〜160：手裏剣/額当て/消せないドロップ耐性・各色 も同一IDとして扱う）
const LOCAL_TO_PDC_AWAKEN_MAP = {
  35: 38,   // バランスキラー
  36: 35,   // 攻撃キラー
  37: 36,   // 体力キラー
  38: 37,   // 回復キラー
  39: 42,   // 進化用キラー
  40: 39,   // 能力覚醒用キラー
  42: 40,   // 売却用キラー
  98: 97,   // 自動回復＋
  99: 98,   // 火ドロップ強化＋
  100: 99,  // 水ドロップ強化＋
  101: 100, // 木ドロップ強化＋
  102: 101, // 光ドロップ強化＋
  103: 102, // 闇ドロップ強化＋
  104: 103, // 回復ドロップ強化＋
};
// PDC ID → monster_data ID の逆引きテーブル
const PDC_TO_LOCAL_AWAKEN_MAP = {};
for (const [local, pdc] of Object.entries(LOCAL_TO_PDC_AWAKEN_MAP)) {
  PDC_TO_LOCAL_AWAKEN_MAP[pdc] = parseInt(local);
}

/** monster_data ID → PDC QRコード用ID に変換 */
function localToPdcAwakenId(id) {
  return LOCAL_TO_PDC_AWAKEN_MAP[id] !== undefined ? LOCAL_TO_PDC_AWAKEN_MAP[id] : id;
}

/** PDC QRコード用ID → monster_data ID に変換 */
function pdcToLocalAwakenId(pdcId) {
  return PDC_TO_LOCAL_AWAKEN_MAP[pdcId] !== undefined ? PDC_TO_LOCAL_AWAKEN_MAP[pdcId] : pdcId;
}

// ==================== 火力覚醒ペアリング ====================
// ベース覚醒 → ＋覚醒 のマッピング
// STEP2ではベースのみ表示し、選択時に＋版も自動選択
// ※列強化x3(116-120)・コンボ強化＋(121-125)・バインド回復＋(115)は廃止済みだが、
//   旧データ（monster_data.json未更新時）との互換のためペアは残している
const DPS_AWAKEN_PAIRS = {
  27: 96,    // 2way → 2way+
  43: 107,   // 7強 → 7強+
  61: 111,   // 10強 → 10強+
  22: 116,   // 火列 → 火列x3
  23: 117,   // 水列 → 水列x3
  24: 118,   // 木列 → 木列x3
  25: 119,   // 光列 → 光列x3
  26: 120,   // 闇列 → 闇列x3
  73: 121,   // 火コンボ → 火コンボ+
  74: 122,   // 水コンボ → 水コンボ+
  75: 123,   // 木コンボ → 木コンボ+
  76: 124,   // 光コンボ → 光コンボ+
  77: 125,   // 闇コンボ → 闇コンボ+
  78: 110,   // 十字 → 十字+
  79: 112,   // 3色 → 3色+
  80: 113,   // 4色 → 4色+
  81: 114,   // 5色 → 5色+
  60: 108,   // L字 → L字+
  48: 109,   // 無効貫通 → 無効貫通+
  20: 115,   // バインド回復 → バインド回復+（115は Ver.23.7 で廃止）
};

// STEP2で表示するベース火力覚醒ID（＋版は自動で含まれる）
const DPS_BASE_IDS = [
  27, 43, 61,          // 2way, 7強, 10強
  22, 23, 24, 25, 26,  // 列強化
  73, 74, 75, 76, 77,  // コンボ強化
  78, 60, 48,          // 十字, L字, 無効貫通
  79, 80, 81,          // 多色
  82,                  // 超つなげ
  57, 58,              // HP50%
  126,                 // T字
  106,                 // 浮遊
  133, 134, 135,       // 同時攻撃
  141,                 // 達人多色
  20,                  // バインド回復（Ver.23.7 で攻撃4倍に調整）
  154,                 // 手裏剣（Ver.23.7 新覚醒）
  45, 50,              // 追加攻撃, 超追加攻撃
  59,                  // 回復L字
  71, 72,              // ドロップ加護
  128, 129,            // 陽/陰の加護
  130,                 // 熟成
  44,                  // ガードブレイク
  138,                 // アシスト共鳴
  139,                 // 自力
  131, 132,            // 部位破壊, アフタヌーンティ
  143,                 // 加速
  144,                 // 超絶コンボ強化（15強）
  149, 150, 151, 152, 153, // 縦消し攻撃（火/水/木/光/闇）
  // キラー
  31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42,
];

// 表示除外する覚醒ID
const HIDDEN_AWAKEN_IDS = new Set([0, 49]);
// 統合により廃止された覚醒ID（表示はするが選択不可＝グレーアウト）
//   98: 自動回復＋ → 自動回復 / 115: バインド回復＋ → バインド回復（Ver.23.7）
//   116-120: 列強化x3 → 列強化（Ver.23.6） / 121-125: コンボ強化＋ → コンボ強化（Ver.23.7）
const DEPRECATED_AWAKEN_IDS = new Set([98, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125]);
function isDeprecatedAwaken(id) { return DEPRECATED_AWAKEN_IDS.has(id); }
const DASH_NAMES = new Set(['-', 'null', '']);
// STEP3覚醒グリッドから除外するID（SB系は下部の数値入力で管理）
const PARTY_HIDDEN_AWAKEN_IDS = new Set([21, 56, 105]);

// ==================== 覚醒上位互換マッピング ====================
// 下位覚醒ID → { upId: 上位覚醒ID, ratio: 上位1個=下位N個 }
// ※廃止済みの上位覚醒（98/115/116-125）は旧データ互換のため残している
const UPGRADE_AWAKEN_MAP = {
  27: { upId: 96, ratio: 2 },    // 2体攻撃 → 2体攻撃+
  43: { upId: 107, ratio: 2 },   // 7強 → 7強+
  61: { upId: 111, ratio: 2 },   // 10強 → 10強+
  22: { upId: 116, ratio: 3 },   // 火列 → 火列x3
  23: { upId: 117, ratio: 3 },   // 水列 → 水列x3
  24: { upId: 118, ratio: 3 },   // 木列 → 木列x3
  25: { upId: 119, ratio: 3 },   // 光列 → 光列x3
  26: { upId: 120, ratio: 3 },   // 闇列 → 闇列x3
  73: { upId: 121, ratio: 2 },   // 火コンボ → 火コンボ+
  74: { upId: 122, ratio: 2 },   // 水コンボ → 水コンボ+
  75: { upId: 123, ratio: 2 },   // 木コンボ → 木コンボ+
  76: { upId: 124, ratio: 2 },   // 光コンボ → 光コンボ+
  77: { upId: 125, ratio: 2 },   // 闇コンボ → 闇コンボ+
  78: { upId: 110, ratio: 2 },   // 十字 → 十字+
  60: { upId: 108, ratio: 2 },   // L字 → L字+
  48: { upId: 109, ratio: 2 },   // 無効貫通 → 無効貫通+
  79: { upId: 112, ratio: 2 },   // 3色 → 3色+
  80: { upId: 113, ratio: 2 },   // 4色 → 4色+
  81: { upId: 114, ratio: 2 },   // 5色 → 5色+
  20: { upId: 115, ratio: 2 },   // バインド回復 → バインド回復+
  21: { upId: 56, ratio: 2 },    // スキルブースト → スキルブースト+
  9: { upId: 98, ratio: 2 },    // 自動回復 → 自動回復+
  51: { upId: 97, ratio: 2 },    // スキルチャージ → スキルチャージ+
  11: { upId: 68, ratio: 5 },    // 暗闇耐性 → 暗闇耐性+
  12: { upId: 69, ratio: 5 },    // お邪魔耐性 → お邪魔耐性+
  13: { upId: 70, ratio: 5 },    // 毒耐性 → 毒耐性+
  127: { upId: 142, ratio: 1.2 }, // 全パラ → 全パラ+
  29: { upId: 104, ratio: 2 },   // 回復ドロ強 → 回復ドロ強+
};

// 逆引き: 上位覚醒ID → { downId: 下位覚醒ID, ratio: 上位1個=下位N個 }
const DOWNGRADE_AWAKEN_MAP = {};
for (const [downId, val] of Object.entries(UPGRADE_AWAKEN_MAP)) {
  DOWNGRADE_AWAKEN_MAP[val.upId] = { downId: parseInt(downId), ratio: val.ratio };
}

// ==================== ソウル系覚醒（複合覚醒）マッピング ====================
// ソウル覚醒ID → { 構成覚醒ID: 個数 }
// ソウル覚醒1個で、構成覚醒を指定個数ぶん保有しているものとして扱う
const SOUL_AWAKEN_COMPONENTS = {
  145: { 56: 1, 127: 1 }, // 希望のソウル = スキルブースト＋×1（スキブ2個分） + 全パラメータ強化×1
  146: { 28: 2, 127: 1 }, // 勇気のソウル = 封印耐性×2 + 全パラメータ強化×1
  147: { 53: 2, 127: 1 }, // 幸運のソウル = 操作時間延長＋×2 + 全パラメータ強化×1
};
const SOUL_AWAKEN_IDS = new Set(Object.keys(SOUL_AWAKEN_COMPONENTS).map(Number));

/**
 * 覚醒配列/カウントオブジェクトから、指定覚醒IDの「直接の保有数」を取得
 */
function getDirectAwakenCount(awakenId, awakens) {
  if (!awakens) return 0;
  if (Array.isArray(awakens)) return awakens.filter(a => a === awakenId).length;
  return awakens[awakenId] || 0;
}

/**
 * ソウル系覚醒による、指定覚醒IDへの加算数を取得
 * @param {number} awakenId - 構成覚醒ID（例: 28 封印耐性）
 * @param {Array|Object} awakens - 覚醒配列またはカウントオブジェクト
 * @returns {number} ソウル由来の加算数
 */
function getSoulBonusCount(awakenId, awakens) {
  let bonus = 0;
  for (const soulId of SOUL_AWAKEN_IDS) {
    const per = SOUL_AWAKEN_COMPONENTS[soulId][awakenId];
    if (!per) continue;
    bonus += getDirectAwakenCount(soulId, awakens) * per;
  }
  return bonus;
}

/**
 * 直接保有数 + ソウル系覚醒による加算数
 */
function getCountWithSoul(awakenId, awakens) {
  return getDirectAwakenCount(awakenId, awakens) + getSoulBonusCount(awakenId, awakens);
}

/**
 * 1個の覚醒が持つスキブ量（ターン）を返す
 * スキブ=1, スキブ＋=2, スキブマイナス=-1, ソウル系はその構成覚醒から算出
 */
function getAwakenSBTurns(a) {
  if (a === 21) return 1;
  if (a === 56) return 2;
  if (a === 105) return -1;
  const comps = SOUL_AWAKEN_COMPONENTS[a];
  if (comps) {
    return (comps[21] || 0) * 1 + (comps[56] || 0) * 2 - (comps[105] || 0);
  }
  return 0;
}

/**
 * カウントオブジェクトにソウル系覚醒の構成覚醒を加算した結果を返す（表示用）
 * ソウル覚醒自体のカウントもそのまま残す
 * @param {Object} counts - {覚醒ID: 個数}
 * @returns {{counts: Object, soulAdded: Object}} 加算後カウントと、ソウルによる加算数
 */
function expandSoulCounts(counts) {
  const expanded = { ...counts };
  const soulAdded = {};
  for (const soulId of SOUL_AWAKEN_IDS) {
    const n = counts[soulId] || 0;
    if (!n) continue;
    for (const [cid, per] of Object.entries(SOUL_AWAKEN_COMPONENTS[soulId])) {
      expanded[cid] = (expanded[cid] || 0) + n * per;
      soulAdded[cid] = (soulAdded[cid] || 0) + n * per;
    }
  }
  return { counts: expanded, soulAdded };
}

/**
 * 指定覚醒IDの仮想カウントにソウル系覚醒の加算が含まれているか判定
 * （上位/下位互換経由の加算も含む）
 */
function hasSoulContribution(awakenId, awakens) {
  if (!awakens) return false;
  const hasSoul = [...SOUL_AWAKEN_IDS].some(id => getDirectAwakenCount(id, awakens) > 0);
  if (!hasSoul) return false;
  // ソウルを除外したカウントと比較
  let withoutSoul;
  if (Array.isArray(awakens)) {
    withoutSoul = awakens.filter(a => !SOUL_AWAKEN_IDS.has(a));
  } else {
    withoutSoul = { ...awakens };
    for (const id of SOUL_AWAKEN_IDS) delete withoutSoul[id];
  }
  return getVirtualCount(awakenId, awakens) !== getVirtualCount(awakenId, withoutSoul);
}

/**
 * 「（ソウル加算あり）」注記のHTMLを返す
 * @param {number} [addedCount] - ソウルによる加算数（ツールチップ表示用、省略可）
 */
function soulNoteHtml(addedCount) {
  const title = addedCount ? `ソウル系覚醒による加算 +${addedCount}` : 'ソウル系覚醒による加算を含みます';
  return `<span class="soul-note" title="${title}">（ソウル加算あり）</span>`;
}

/**
 * 要求覚醒 rAid の充足判定に、覚醒 a が関係するか（上位/下位互換・5色ドロ強・ソウル構成を含む）
 */
function isAwakenRelatedTo(rAid, a) {
  if (rAid === a) return true;
  const upgrade = UPGRADE_AWAKEN_MAP[rAid];
  const downgrade = DOWNGRADE_AWAKEN_MAP[rAid];
  if (upgrade && upgrade.upId === a) return true;
  if (downgrade && downgrade.downId === a) return true;
  // 5色ドロ強の特殊関係
  if ([99, 100, 101, 102, 103].includes(rAid) && a === 137) return true;
  if (rAid === 137 && [99, 100, 101, 102, 103].includes(a)) return true;
  // ソウル系覚醒: 構成覚醒のいずれかが関係していれば関係あり
  const comps = SOUL_AWAKEN_COMPONENTS[a];
  if (comps) {
    return Object.keys(comps).map(Number).some(cid => isAwakenRelatedTo(rAid, cid));
  }
  return false;
}

/**
 * 指定覚醒IDの「仮想的な保有数」を算出（上位覚醒による代替カウント含む）
 * ※ソウル系覚醒（希望/勇気/幸運のソウル）の構成覚醒も加算する
 * @param {number} awakenId - 判定対象の覚醒ID
 * @param {Array|Object} awakens - 覚醒配列またはカウントオブジェクト {id: count}
 * @returns {number} 仮想的な保有数
 */
function getVirtualCount(awakenId, awakens) {
  // 直接保有数 + ソウル系覚醒による加算
  let count = getCountWithSoul(awakenId, awakens);

  // 下位覚醒を指定した場合: 上位覚醒の保有数をratio倍で加算（ソウル由来の上位覚醒も含む）
  const upgrade = UPGRADE_AWAKEN_MAP[awakenId];
  if (upgrade) {
    const upCount = getCountWithSoul(upgrade.upId, awakens);
    count += upCount * upgrade.ratio;
  }

  // 上位覚醒を指定した場合: 下位覚醒の保有数を1/ratio倍で加算（ソウル由来の下位覚醒も含む）
  const downgrade = DOWNGRADE_AWAKEN_MAP[awakenId];
  if (downgrade) {
    const downCount = getCountWithSoul(downgrade.downId, awakens);
    count += downCount / downgrade.ratio;
  }

  // 5色ドロップ強化の特殊処理
  // 各属性ドロ強+(99-103)を要求した場合、5色ドロ強(137)は0.5個分
  if ([99, 100, 101, 102, 103].includes(awakenId)) {
    const fiveColorCount = Array.isArray(awakens)
      ? awakens.filter(a => a === 137).length
      : (awakens[137] || 0);
    count += fiveColorCount * 0.5;
  }

  // 5色ドロ強(137)を要求した場合、属性ドロ強+全5種がそれぞれ1個以上あれば代替
  if (awakenId === 137) {
    const eleDropCounts = [99, 100, 101, 102, 103].map(id =>
      Array.isArray(awakens) ? awakens.filter(a => a === id).length : (awakens[id] || 0)
    );
    count += Math.floor(Math.min(...eleDropCounts));
  }

  return count;
}

// ==================== データ読み込み ====================

async function loadAllData() {
  try {
    const [monsterRes, skillRes] = await Promise.all([
      fetch('./monster_data.json'),
      fetch('./skill_list.json'),
    ]);
    if (!monsterRes.ok || !skillRes.ok) throw new Error('API fetch failed');

    // データベースの更新日時を取得して表示
    const lastModified = monsterRes.headers.get('Last-Modified');
    const dateElem = document.getElementById('db-update-date');
    if (dateElem) {
      if (lastModified) {
        const d = new Date(lastModified);
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        dateElem.textContent = `データベース最終更新: ${yyyy}-${mm}-${dd}`;
      } else {
        dateElem.textContent = `データベース最終更新: 日付取得不可`;
      }
    }

    allMonsters = await monsterRes.json();
    skillMap = await skillRes.json();

    // ヘイスト・遅延をスキルにパース
    for (const key of Object.keys(skillMap)) {
      const s = skillMap[key];
      s.hasteTurns = 0;
      s.delayTurns = 0;
      if (s.description) {
        const hm = s.description.match(/自分以外のスキルが(\d+)ターン溜まる/);
        if (hm) s.hasteTurns = parseInt(hm[1]);
        const dm = s.description.match(/敵の行動を(\d+)ターン遅らせる/);
        if (dm) s.delayTurns = parseInt(dm[1]);
      }
    }

    // アシスト可能モンスター: assist=1
    assistMonsters = allMonsters.filter(m => m.assist === 1);

    await loadCSVMappings();
    buildReverseTransformMap();
    return true;
  } catch (err) {
    console.error('Data load error:', err);
    const loadingText = document.querySelector('.loading-text');
    if (loadingText) loadingText.textContent = 'データの読み込みに失敗しました。ページを再読み込みしてください。';
    return false;
  }
}

// ==================== オープニングアニメーション ====================

function playOpeningAnimation() {
  return new Promise(resolve => {
    const rainbowRects = document.querySelectorAll('.rainbow-rect');
    const burstGroup = document.getElementById('burst-particles');
    const title = document.querySelector('.opening-title');

    // ① 四角いマークが6つ並んでいる (HTML/CSSで初期表示)

    // ② 虹色の四角が6つ下からやってきて、①にくっつく
    setTimeout(() => {
      rainbowRects.forEach((rect, i) => {
        setTimeout(() => {
          rect.classList.add('rainbow-move');
        }, i * 100);
      });
    }, 500);

    // ③ ポップな虹色に弾けて、タイトル表示
    // floatUpGummy は 1.2s (1200ms)
    // 最後の四角の開始が 500 + 500 = 1000ms
    // よって 1000ms + 1200ms = 2200ms 付近ですべてのアニメーションが完了
    setTimeout(() => {
      // 爆発エフェクトの生成
      createBurstEffect(burstGroup);

      // 虹色四角を消してタイトルを表示
      rainbowRects.forEach(rect => rect.style.display = 'none');
      document.querySelector('.slots-group').style.display = 'none';

      title.classList.add('pop-in');

      // アニメーション完了 (少し余韻を残す)
      setTimeout(resolve, 2000);
    }, 2200);
  });
}

function createBurstEffect(parent) {
  const colors = ['#ff5f5f', '#ffbd5f', '#fff15f', '#5fff7d', '#5fb8ff', '#b85fff'];
  const centerX = [70, 125, 180, 235, 290, 345];
  const centerY = 120;

  centerX.forEach((cx, i) => {
    const color = colors[i];
    for (let j = 0; j < 12; j++) {
      const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      const angle = (Math.PI * 2 * j) / 12;
      const dist = 30 + Math.random() * 40;
      const tx = Math.cos(angle) * dist;
      const ty = Math.sin(angle) * dist;

      circle.setAttribute('cx', cx);
      circle.setAttribute('cy', centerY);
      circle.setAttribute('r', 2 + Math.random() * 4);
      circle.style.fill = color;
      circle.style.setProperty('--tx', `${tx}px`);
      circle.style.setProperty('--ty', `${ty}px`);
      circle.classList.add('particle');

      parent.appendChild(circle);
    }
  });
}

async function loadCSVMappings() {
  try {
    // CSV更新が即反映されるようブラウザキャッシュを使わず取得
    const noCache = { cache: 'no-cache' };
    const [awakRes, attrRes, typeRes, multRes] = await Promise.all([
      fetch('./awakens/awakens_name.csv', noCache),
      fetch('./attributes/attributes_name.csv', noCache),
      fetch('./type/type_name.csv', noCache),
      fetch('./awakens/覚醒スキル倍率表.csv', noCache),
    ]);
    const awakText = await awakRes.text();
    awakText.trim().split('\n').forEach(line => {
      const parts = line.replace('\r', '').split(',');
      if (parts.length >= 2 && parts[0] !== 'no') awakenNames[parseInt(parts[0])] = parts[1];
    });
    const attrText = await attrRes.text();
    attrText.trim().split('\n').forEach(line => {
      const parts = line.replace('\r', '').split(',');
      if (parts.length >= 2 && parts[0] !== 'no') attrNames[parseInt(parts[0])] = parts[1];
    });
    const typeText = await typeRes.text();
    typeText.trim().split('\n').forEach(line => {
      const parts = line.replace('\r', '').split(',');
      if (parts.length >= 2 && parts[0] !== 'no') typeNames[parseInt(parts[0])] = parts[1];
    });
    // 覚醒倍率テーブル読み込み（「特殊な倍率」列を使用）
    const multText = await multRes.text();
    multText.trim().split('\n').forEach(line => {
      const parts = line.replace('\r', '').split(',');
      // CSV: スキルNo, 汎用倍率, 覚醒種類, 特殊な倍率
      if (parts.length >= 4 && parts[0] !== 'スキルNo') {
        const id = parseInt(parts[0]);
        const mult = parseFloat(parts[3]);
        if (!isNaN(id) && !isNaN(mult)) awakenMultipliers[id] = mult;
      }
    });
    // 覚醒名→ID 逆引きマップを構築（消滅アシスト付与覚醒パース用）
    awakenNameToIdMap = buildAwakenNameToIdMap();
  } catch (err) { console.warn('CSV mapping load warning:', err); }
}

// ==================== ユーティリティ ====================

function getRoleName(slotIdx) {
  if (slotIdx === 0) return 'リーダー';
  if (slotIdx >= 1 && slotIdx <= 4) return `サブ${slotIdx}`;
  if (slotIdx === 5) return '助っ人';
  return `スロット${slotIdx + 1}`;
}

function getActiveAwakens(monster) {
  return (monster.awakens || []).filter(a => a !== 0 && a !== 49);
}

function getAllAwakens(monster) {
  // 覚醒アシスト(49)含めて全覚醒を返す（0は除外）
  return (monster.awakens || []).filter(a => a !== 0);
}

function hasAwakenAssist(monster) {
  if (!monster || !Array.isArray(monster.awakens)) return false;
  // アシスト不問モードの any-x は無条件で有効とする
  if (String(monster.no).startsWith('any-')) return true;
  return monster.awakens[0] === 49;
}

// ==================== 消滅アシスト: 付与覚醒パース ====================

/**
 * 覚醒名→覚醒ID の逆引きマップを構築
 * スキル説明文に記載される覚醒名の表記ゆれ（全角/半角＋、括弧付き、x/×）に対応
 */
function buildAwakenNameToIdMap() {
  const map = {};
  for (const [idStr, name] of Object.entries(awakenNames)) {
    if (!name || name === 'null' || name === '-') continue;
    const nid = parseInt(idStr);
    // 原本
    map[name] = nid;
    // 全角＋→半角+ に正規化した版
    const halfPlus = name.replace(/＋/g, '+');
    if (halfPlus !== name) map[halfPlus] = nid;
    // 括弧を除去した版（例: "超コンボ強化（10強）" → "超コンボ強化"）
    const noParens = name.replace(/[（(][^）)]*[）)]/g, '').trim();
    if (noParens !== name) {
      map[noParens] = nid;
      const noParensHalf = noParens.replace(/＋/g, '+');
      if (noParensHalf !== noParens) map[noParensHalf] = nid;
    }
    // x→× の正規化（列強化x3等）
    const xToTimes = name.replace(/x/g, '×');
    if (xToTimes !== name) map[xToTimes] = nid;
    // ×→x の正規化
    const timesToX = name.replace(/×/g, 'x');
    if (timesToX !== name) map[timesToX] = nid;
  }
  // 特殊な表記ゆれ対応
  if (awakenNames[132]) map['アフタヌーンティー'] = 132;  // CSV: アフタヌーンティ
  return map;
}

/**
 * 消滅アシストかどうかを判定
 * @param {Object} monster - モンスターオブジェクト
 * @returns {boolean}
 */
function isVanishingAssist(monster) {
  const s = getSkillInfo(monster);
  if (!s) return false;
  return (s.description || '').includes('このアシストが消滅');
}

/**
 * 消滅アシストのスキル説明文から付与される覚醒スキルIDの配列をパースする
 * 消滅アシストでない場合はnullを返す
 * @param {Object} monster - モンスターオブジェクト
 * @returns {number[]|null} 付与覚醒ID配列またはnull
 */
function getVanishGrantedAwakens(monster) {
  // キャッシュチェック
  if (vanishGrantedCache[monster.no] !== undefined) return vanishGrantedCache[monster.no];

  const s = getSkillInfo(monster);
  if (!s) { vanishGrantedCache[monster.no] = null; return null; }
  const desc = s.description || '';
  if (!desc.includes('このアシストが消滅')) { vanishGrantedCache[monster.no] = null; return null; }

  // [xxx] パターンを全て抽出
  const matches = desc.match(/\[([^\]]+)\]/g);
  if (!matches) { vanishGrantedCache[monster.no] = null; return null; }

  const results = [];
  for (const match of matches) {
    const name = match.slice(1, -1); // 括弧除去
    // そのまま検索
    let id = awakenNameToIdMap[name];
    if (id === undefined) {
      // 全角＋→半角+ に正規化して再検索
      const norm = name.replace(/＋/g, '+').replace(/×/g, 'x');
      id = awakenNameToIdMap[norm];
    }
    if (id === undefined) {
      // 半角+→全角＋ に正規化して再検索
      const norm2 = name.replace(/\+/g, '＋').replace(/x/g, '×');
      id = awakenNameToIdMap[norm2];
    }
    if (id !== undefined) {
      results.push(id);
    }
  }

  const ret = results.length > 0 ? results : null;
  vanishGrantedCache[monster.no] = ret;
  return ret;
}

/**
 * 覚醒充足判定用の「有効覚醒」を取得
 * - 消滅アシスト（覚醒付与型）: 付与覚醒を返す（消滅後に有効となる覚醒）
 * - 通常アシスト / 覚醒付与なし消滅アシスト: getActiveAwakens(monster) を返す
 * @param {Object} monster - モンスターオブジェクト
 * @returns {number[]} 覚醒ID配列
 */
function getEffectiveAwakensForSearch(monster) {
  if (!hasAwakenAssist(monster)) return [];
  const granted = getVanishGrantedAwakens(monster);
  if (granted) return granted;
  return getActiveAwakens(monster);
}

function getMonsterSB(monster) {
  if (!hasAwakenAssist(monster)) return 0;
  let sb = 0;
  for (const a of (monster.awakens || [])) {
    // スキブ=1, スキブ＋=2, スキブマイナス=-1, 希望のソウル=2（スキブ＋1個分）
    sb += getAwakenSBTurns(a);
  }
  return sb;
}

function getSkillInfo(monster) {
  const sid = Array.isArray(monster.skill) ? monster.skill[0] : monster.skill;
  return (sid && skillMap[sid]) ? skillMap[sid] : null;
}

/**
 * アシストモンスターの火力倍率を計算（STEP2で選択された覚醒のみ有効）
 * @param {Object} monster - アシストモンスター
 * @returns {number} 倍率の乗算値（1 = 倍率なし）
 */
function calcDpsMultiplier(monster, base = null) {
  const active = getEffectiveAwakensForSearch(monster);
  let multiplier = 1;
  const skipLevitation = base && baseHasLevitation(base);

  for (const a of active) {
    if (selectedDpsAwakens.has(a) && awakenMultipliers[a] && awakenMultipliers[a] > 1) {
      if (a === 106 && skipLevitation) continue; // ベースが既に浮遊持ちならアシストの浮遊は計上しない
      multiplier *= awakenMultipliers[a];
    }
  }
  return multiplier;
}

function getHasteTurns(monster) {
  const s = getSkillInfo(monster);
  return s ? s.hasteTurns : 0;
}

function getDelayTurns(monster) {
  const s = getSkillInfo(monster);
  return s ? s.delayTurns : 0;
}

function hasResonance(base, assist) {
  if (!base || !assist) return false;
  const bAttr = (base.attributes || [])[0];
  const aAttr = (assist.attributes || [])[0];
  if (bAttr !== aAttr || !bAttr) return false;
  const bTypes = (base.types || []).filter(t => t > 0);
  const aTypes = (assist.types || []).filter(t => t > 0);
  return bTypes.some(t => aTypes.includes(t));
}

// 浮遊の変身チェック: ベースが変身後も含めて浮遊を持っているか（超覚醒/シンクロ覚醒も考慮）
function baseHasLevitation(base) {
  if (!base) return false;
  const slotIdx = baseMonsters.indexOf(base);
  if (slotIdx >= 0) {
    const allAw = getBaseAwakensWithExtra(slotIdx);
    return allAw.includes(106);
  }
  // baseMonsters配列にない場合はfallback
  const aw = getBaseAwakensContribution(base);
  return aw.includes(106);
}

/**
 * ベースモンスターのアシスト無しの状態での「最終形態」の覚醒を取得（変身対応）
 * ※超覚醒/シンクロ覚醒は含まない基本覚醒のみ
 */
function getBaseAwakensContribution(base) {
  if (!base) return [];
  let current = base;
  let visited = new Set();
  while (current && !visited.has(current.no)) {
    visited.add(current.no);
    const skill = getSkillInfo(current);
    if (skill && skill.changeMonsterNo) {
      const next = allMonsters.find(m => m.no === skill.changeMonsterNo);
      if (next) { current = next; continue; }
    }
    break;
  }
  return current.awakens || [];
}

/**
 * 変身逆引きマップを構築（データ読み込み後に1回だけ呼ぶ）
 * reverseTransformMap[targetNo] = [sourceNo1, sourceNo2, ...]
 */
function buildReverseTransformMap() {
  reverseTransformMap = {};
  for (const m of allMonsters) {
    const skill = getSkillInfo(m);
    if (!skill) continue;
    const cmn = skill.changeMonsterNo;
    if (cmn == null) continue;
    // changeMonsterNoはintまたはlist
    const targets = Array.isArray(cmn) ? cmn : [cmn];
    for (const t of targets) {
      if (!reverseTransformMap[t]) reverseTransformMap[t] = [];
      reverseTransformMap[t].push(m.no);
    }
  }
}

/**
 * ベースモンスターの変身チェーンを配列で取得（双方向対応）
 * 逆引きマップで始点まで遡り、前方に全チェーンを辿る
 * @param {Object} base - ベースモンスター
 * @returns {Array} [{no, name, awakens, ...}, ...] 変身チェーンのモンスター配列（1個なら変身なし）
 */
function getTransformChain(base) {
  if (!base) return [];

  // ステップ1: 逆引きで始点（変身チェーンの最初）まで遡る
  let startNo = base.no;
  const visitedBack = new Set([startNo]);
  while (reverseTransformMap[startNo]) {
    const sources = reverseTransformMap[startNo];
    // 始点は逆引き元が1つだけ（分岐変身の逆引きで複数ある場合は最初を使う）
    const srcNo = sources[0];
    if (visitedBack.has(srcNo)) break; // 循環防止
    visitedBack.add(srcNo);
    startNo = srcNo;
  }

  const startMon = allMonsters.find(m => m.no === startNo);
  if (!startMon) return [base]; // 見つからなければベース自身のみ

  // ステップ2: 始点から前方にチェーンを辿る
  const chain = [startMon];
  const visited = new Set([startMon.no]);

  // BFS的に辿る（分岐変身に対応）
  let i = 0;
  while (i < chain.length) {
    const current = chain[i];
    const skill = getSkillInfo(current);
    if (skill && skill.changeMonsterNo != null) {
      const targets = Array.isArray(skill.changeMonsterNo) ? skill.changeMonsterNo : [skill.changeMonsterNo];
      for (const tNo of targets) {
        if (visited.has(tNo)) continue;
        const next = allMonsters.find(m => m.no === tNo);
        if (next) {
          chain.push(next);
          visited.add(next.no);
        }
      }
    }
    i++;
  }

  return chain;
}

/**
 * 指定スロットの現在の表示形態のモンスターデータを取得
 * @param {number} slotIdx
 * @returns {Object|null} 表示形態のモンスター
 */
function getViewFormMonster(slotIdx) {
  const base = baseMonsters[slotIdx];
  if (!base) return null;
  const chain = getTransformChain(base);
  const idx = Math.min(baseFormViewMode[slotIdx], chain.length - 1);
  return chain[idx];
}

/**
 * 変身形態を切り替える
 * @param {number} slotIdx
 * @param {number} formIdx - 形態インデックス
 */
function setFormView(slotIdx, formIdx) {
  const base = baseMonsters[slotIdx];
  if (!base) return;
  const chain = getTransformChain(base);
  baseFormViewMode[slotIdx] = Math.min(formIdx, chain.length - 1);
  // STEP1とSTEP3の表示を更新
  if (typeof updateStep1BaseInfo === 'function') updateStep1BaseInfo();
  if (typeof updateStep3BaseConfirmation === 'function') updateStep3BaseConfirmation();
}

/**
 * ベースモンスターの基本覚醒 + 超覚醒 + シンクロ覚醒を統合して取得
 * → 変身チェーンを追跡した最終形態の覚醒 + 超覚醒/シンクロ覚醒
 * → optimizeの覚醒条件判定（ダンジョン中の覚醒効果）に使用
 * @param {number} slotIdx - スロットインデックス (0-5)
 * @returns {Array} 覚醒IDの配列
 */
function getBaseAwakensWithExtra(slotIdx) {
  const base = baseMonsters[slotIdx];
  if (!base) return [];
  const baseAw = [...getBaseAwakensContribution(base)];
  // 超覚醒を追加
  if (baseSuperAwakens[slotIdx] != null) {
    baseAw.push(baseSuperAwakens[slotIdx]);
  }
  // シンクロ覚醒を追加
  if (baseSynchroAwakens[slotIdx] && base.synchroAwaken && typeof base.synchroAwaken === 'object') {
    const synchroId = base.synchroAwaken.awaken;
    if (synchroId != null) {
      baseAw.push(synchroId);
    }
  }
  return baseAw;
}

/**
 * ベースモンスターの変身前（本体）覚醒 + 超覚醒 + シンクロ覚醒を取得
 * → 変身を追跡せず、ベース本体の覚醒を返す
 * → SB計算（ダンジョン開始前）、STEP3表示、比較表に使用
 * @param {number} slotIdx - スロットインデックス (0-5)
 * @returns {Array} 覚醒IDの配列（0と覚醒アシスト(49)を除外）
 */
function getBaseFormAwakensWithExtra(slotIdx) {
  const base = baseMonsters[slotIdx];
  if (!base) return [];
  const baseAw = [...getActiveAwakens(base)]; // 変身追跡なし、0/49除外済み
  // 超覚醒を追加
  if (baseSuperAwakens[slotIdx] != null) {
    baseAw.push(baseSuperAwakens[slotIdx]);
  }
  // シンクロ覚醒を追加
  if (baseSynchroAwakens[slotIdx] && base.synchroAwaken && typeof base.synchroAwaken === 'object') {
    const synchroId = base.synchroAwaken.awaken;
    if (synchroId != null) {
      baseAw.push(synchroId);
    }
  }
  return baseAw;
}

function awakenIcon(id) { return `awakens/icon/${id}.png`; }
function attrIcon(id) { return `attributes/icon/${id}.png`; }
function typeIcon(id) { return `type/icon/${id}.png`; }
function awakenName(id) { return awakenNames[id] || `覚醒${id}`; }
function attrName(id) { return attrNames[id] || `属性${id}`; }
function typeName(id) { return typeNames[id] || `タイプ${id}`; }

/**
 * 覚醒アイコンのHTMLを生成
 * @param {number} id 覚醒ID
 * @param {boolean} isIneffective 既にベースが持っているなどの理由で効果がない場合
 * @param {boolean} isDisabled 覚醒アシストが無効な場合など
 */
function renderAwakenIcon(id, isIneffective = false, isDisabled = false) {
  const src = awakenIcon(id);
  const title = awakenName(id);
  const classes = [];
  if (isDisabled) classes.push('disabled-awaken');
  if (isIneffective) classes.push('ineffective-awaken');
  
  const imgHtml = `<img src="${src}" title="${title}" class="${classes.join(' ')}">`;
  
  if (isIneffective) {
    return `<div class="awaken-icon-wrapper">${imgHtml}<span class="ineffective-awaken-overlay">❌</span></div>`;
  }
  return imgHtml;
}

// 有効な覚醒IDリスト（表示用）
function getValidAwakenIds() {
  return Object.keys(awakenNames)
    .map(Number)
    .filter(id => !isNaN(id) && !HIDDEN_AWAKEN_IDS.has(id) && !DASH_NAMES.has(awakenNames[id]))
    .sort((a, b) => a - b);
}

// モンスターのアイコンHTMLを生成（画像なしの場合は代替SVGを使用）
function getMonsterIconHtml(no) {
  const fallbackSvg = "data:image/svg+xml;charset=UTF-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' fill='%23333' rx='10'/%3E%3Ctext x='50' y='45' font-size='18' fill='%23aaa' text-anchor='middle' font-family='sans-serif'%3Eアイコン%3C/text%3E%3Ctext x='50' y='70' font-size='18' fill='%23aaa' text-anchor='middle' font-family='sans-serif'%3E無し%3C/text%3E%3C/svg%3E";
  return `<img src="monster_icons/icon_${no}.jpg" class="monster-icon" onerror="this.onerror=null; this.src='${fallbackSvg}';">`;
}

// ==================== UI初期化 ====================

function initUI() {
  initBaseSlots();
  initCondSlots();
  initDpsAwakensGrid();
  initPartyAwakensGrid();
  initStepIndicator();
}

function initStepIndicator() {
  document.querySelectorAll('.step-dot').forEach(dot => {
    dot.addEventListener('click', () => {
      const step = parseInt(dot.dataset.step);
      if (!isNaN(step)) goToStep(step);
    });
  });
}

function goToStep(step) {
  currentStep = step;
  document.querySelectorAll('.step-panel').forEach(p => p.classList.remove('active'));
  const panel = document.getElementById(`step-${step}`);
  if (panel) panel.classList.add('active');

  document.querySelectorAll('.step-dot').forEach(d => {
    const s = parseInt(d.dataset.step);
    d.classList.remove('active', 'completed');
    if (s === step) d.classList.add('active');
    else if (s < step) d.classList.add('completed');
  });
  document.querySelectorAll('.step-line').forEach(l => {
    const s = parseInt(l.dataset.line);
    l.classList.toggle('completed', s < step);
  });

  // ステップ遷移時の情報更新
  if (step === 1) updateStep1BaseInfo();
  if (step === 2) updateStep2Summary();
  if (step === 3) {
    updateStep3PreAssistNote();
    updateStep3BaseConfirmation();
    updateStep3PreAssistConfirmation();
    updateTeamHpSubUI();
  }

  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ==================== STEP 0: ベースモンスタースロット ====================

function initBaseSlots() {
  const container = document.getElementById('base-slot-contents');
  container.innerHTML = '';

  for (let i = 0; i < 6; i++) {
    const div = document.createElement('div');
    div.className = `slot-content ${i === 0 ? 'active' : ''}`;
    div.id = `base-slot-${i}`;
    div.innerHTML = `
      <div class="search-wrapper">
        <span class="search-icon">🔍</span>
        <input type="text" class="search-input" id="base-search-${i}"
               placeholder="No. or モンスター名を入力" autocomplete="off">
      </div>
      <div class="search-results" id="base-results-${i}"></div>
      <div class="monster-info" id="base-info-${i}"></div>
      <div class="pre-assist-pinned" id="pre-assist-pinned-${i}" style="display:none"></div>
      <details class="pre-assist-details" id="pre-assist-details-${i}" style="margin-top:8px">
        <summary class="field-label" style="cursor:pointer; outline:none; font-size:0.85rem;">📎 アシスト（任意）</summary>
        <div class="search-wrapper" style="margin-top:6px">
          <span class="search-icon">🔍</span>
          <input type="text" class="search-input" id="assist-search-${i}"
                 placeholder="アシストNo. or 名前を入力" autocomplete="off">
        </div>
        <div class="search-results" id="assist-results-${i}"></div>
      </details>
    `;
    container.appendChild(div);

    const input = div.querySelector(`#base-search-${i}`);
    const results = div.querySelector(`#base-results-${i}`);
    input.addEventListener('input', () => searchMonsters(input.value, results, i));
    input.addEventListener('focus', () => { if (input.value.length > 0) results.classList.add('show'); });
    document.addEventListener('click', (e) => { if (!div.contains(e.target)) results.classList.remove('show'); });

    // アシスト検索
    const assistInput = div.querySelector(`#assist-search-${i}`);
    const assistResults = div.querySelector(`#assist-results-${i}`);
    assistInput.addEventListener('input', () => searchAssistMonsters(assistInput.value, assistResults, i));
    assistInput.addEventListener('focus', () => { if (assistInput.value.length > 0) assistResults.classList.add('show'); });
    document.addEventListener('click', (e) => { if (!div.contains(e.target)) assistResults.classList.remove('show'); });
  }

  // タブ切替
  document.querySelectorAll('#base-slot-tabs .slot-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      const slot = parseInt(tab.dataset.slot);
      document.querySelectorAll('#base-slot-tabs .slot-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      document.querySelectorAll('#base-slot-contents .slot-content').forEach(c => c.classList.remove('active'));
      document.getElementById(`base-slot-${slot}`).classList.add('active');
      const input = document.getElementById(`base-search-${slot}`);
      if (input) input.focus();
    });
  });
}

function searchMonsters(query, resultsEl, slotIdx) {
  resultsEl.innerHTML = '';
  if (!query || query.length < 1) { resultsEl.classList.remove('show'); return; }
  const q = query.trim().toLowerCase();
  let matches = [];
  if (/^\d+$/.test(q)) {
    matches = allMonsters.filter(m => String(m.no).startsWith(q)).slice(0, 30);
  } else {
    matches = allMonsters.filter(m => m.name && m.name.toLowerCase().includes(q)).slice(0, 30);
  }
  if (matches.length === 0) {
    resultsEl.innerHTML = '<div style="padding:10px;color:var(--text-muted);font-size:0.82rem">該当なし</div>';
    resultsEl.classList.add('show');
    return;
  }
  matches.forEach(m => {
    const item = document.createElement('div');
    item.className = 'search-result-item';
    item.innerHTML = `<span class="mon-no">No.${m.no}</span><span class="mon-name">${getMonsterIconHtml(m.no)} ${m.name}</span>`;
    item.addEventListener('click', () => selectBaseMonster(slotIdx, m));
    resultsEl.appendChild(item);
  });
  resultsEl.classList.add('show');
}

function selectBaseMonster(slotIdx, monster) {
  baseMonsters[slotIdx] = monster;
  // ベースが変わったら超覚醒/シンクロ覚醒をリセット
  baseSuperAwakens[slotIdx] = null;
  baseSynchroAwakens[slotIdx] = false;
  // 表示形態をチェーン内でのベース位置に設定（最終段階設定時もその段階から表示）
  const chain = getTransformChain(monster);
  const posInChain = chain.findIndex(m => m.no === monster.no);
  baseFormViewMode[slotIdx] = posInChain >= 0 ? posInChain : 0;

  const info = document.getElementById(`base-info-${slotIdx}`);
  const results = document.getElementById(`base-results-${slotIdx}`);
  const input = document.getElementById(`base-search-${slotIdx}`);
  results.classList.remove('show');
  input.value = `No.${monster.no} ${monster.name}`;

  const attrs = (monster.attributes || []).filter((a, idx) => a != null && (a > 0 || (idx === 0 && a === 0)));
  const types = (monster.types || []).filter(t => t > 0);
  const awakens = getActiveAwakens(monster);

  // 超覚醒の有無判定
  const superAwakens = monster.superAwakens;
  const hasSuperAwakens = Array.isArray(superAwakens) && superAwakens.length > 0 && superAwakens[0] !== null;
  // シンクロ覚醒の有無判定
  const synchroAwaken = monster.synchroAwaken;
  const hasSynchroAwaken = synchroAwaken && typeof synchroAwaken === 'object' && synchroAwaken.awaken != null;

  let extraHtml = '';
  // 超覚醒選択行（シンクロ覚醒と同じスタイル）
  if (hasSuperAwakens) {
    const selectedSA = baseSuperAwakens[slotIdx];
    extraHtml += `
      <div class="synchro-awaken-section" id="super-awaken-section-${slotIdx}" style="margin-top:6px;">
        <div class="synchro-awaken-row" style="border-color:rgba(245,158,11,0.3); background:rgba(245,158,11,0.06);">
          ${selectedSA != null ? `<img src="${awakenIcon(selectedSA)}" title="${awakenName(selectedSA)}" style="width:20px;height:20px;vertical-align:middle;margin-right:4px;">` : '<span style="display:inline-block;width:20px;height:20px;margin-right:4px;"></span>'}
          <span style="font-size:0.82rem; color:var(--text-secondary);">超覚醒: <span id="super-awaken-label-${slotIdx}">${selectedSA != null ? awakenName(selectedSA) : '未選択'}</span></span>
          <button class="btn-super-awaken-select-mini" onclick="openSuperAwakenPopup(${slotIdx})" style="margin-left:auto;">${selectedSA != null ? '変更' : '選択'}</button>
        </div>
      </div>
    `;
  }
  // シンクロ覚醒トグル
  if (hasSynchroAwaken) {
    const synchroId = synchroAwaken.awaken;
    extraHtml += `
      <div class="synchro-awaken-section" id="synchro-awaken-section-${slotIdx}" style="margin-top:6px;">
        <div class="synchro-awaken-row">
          <img src="${awakenIcon(synchroId)}" title="${awakenName(synchroId)}" style="width:20px;height:20px;vertical-align:middle;margin-right:4px;">
          <span style="font-size:0.82rem; color:var(--text-secondary);">シンクロ覚醒: ${awakenName(synchroId)}</span>
          <label class="toggle-switch" style="margin-left:auto;">
            <input type="checkbox" id="synchro-toggle-${slotIdx}" onchange="toggleSynchroAwaken(${slotIdx}, this.checked)">
            <span class="toggle-slider"></span>
          </label>
        </div>
      </div>
    `;
  }

  info.innerHTML = `
    <span class="mon-id">No.${monster.no}</span>
    <span class="mon-name-display">${getMonsterIconHtml(monster.no)} ${monster.name}</span>
    <div class="mon-attrs">${attrs.map(a => `<img src="${attrIcon(a)}" title="${attrName(a)}">`).join('')}</div>
    <div class="mon-types">${types.map(t => `<img src="${typeIcon(t)}" title="${typeName(t)}">`).join('')}</div>
    <div class="mon-awakens">${awakens.map(a => `<img src="${awakenIcon(a)}" title="${awakenName(a)}">`).join('')}</div>
    ${extraHtml}
    <div class="mon-skill" style="font-size:0.8rem; margin-top:4px; color:var(--text-muted);">
      ${(function () {
      const s = getSkillInfo(monster);
      return s ? `スキル：${s.name} (CT: ${s.baseTurn}→${s.minTurn})` : '';
    })()}
    </div>
  `;
  info.classList.add('show');

  const tab = document.querySelector(`#base-slot-tabs .slot-tab[data-slot="${slotIdx}"]`);
  if (tab) {
    tab.innerHTML = `<span class="tab-no">No.${monster.no}</span><span class="tab-name">${monster.name}</span>`;
  }

  // ベースが変わったので、もし事前アシストがあれば表示（浮遊の活性状態など）を更新する
  if (pinnedAssists[slotIdx]) {
    updatePreAssistDisplay(slotIdx);
  }
}

/**
 * 超覚醒選択ポップアップを表示
 */
function openSuperAwakenPopup(slotIdx) {
  const monster = baseMonsters[slotIdx];
  if (!monster || !Array.isArray(monster.superAwakens)) return;

  // 既存のポップアップがあれば削除
  const existing = document.getElementById('super-awaken-popup-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'super-awaken-popup-overlay';
  overlay.className = 'modal-overlay';
  overlay.style.display = 'flex';

  const currentSelected = baseSuperAwakens[slotIdx];

  let gridHtml = `
    <div class="super-awaken-option ${currentSelected == null ? 'selected' : ''}" data-awaken-id="none">
      <div class="super-awaken-option-inner">
        <span style="font-size:1.2rem; color:var(--text-muted);">✕</span>
        <span class="super-awaken-option-name">なし</span>
      </div>
    </div>
  `;
  for (const awakenId of monster.superAwakens) {
    if (awakenId == null) continue;
    const isSelected = currentSelected === awakenId;
    gridHtml += `
      <div class="super-awaken-option ${isSelected ? 'selected' : ''}" data-awaken-id="${awakenId}">
        <div class="super-awaken-option-inner">
          <img src="${awakenIcon(awakenId)}" title="${awakenName(awakenId)}" style="width:28px;height:28px;">
          <span class="super-awaken-option-name">${awakenName(awakenId)}</span>
        </div>
      </div>
    `;
  }

  overlay.innerHTML = `
    <div class="modal-content" style="max-width:400px; width:90%;">
      <div class="modal-header">
        <h2>超覚醒を選択</h2>
        <span class="modal-close" onclick="closeSuperAwakenPopup()">&times;</span>
      </div>
      <div class="modal-body" style="padding:16px;">
        <div style="font-size:0.85rem; color:var(--text-muted); margin-bottom:12px;">
          ${getMonsterIconHtml(monster.no)} <strong>${monster.name}</strong> の超覚醒
        </div>
        <div class="super-awaken-grid" id="super-awaken-grid">
          ${gridHtml}
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  // オーバーレイクリックで閉じる
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeSuperAwakenPopup();
  });

  // 各選択肢のクリックイベント
  overlay.querySelectorAll('.super-awaken-option').forEach(opt => {
    opt.addEventListener('click', () => {
      const id = opt.dataset.awakenId;
      if (id === 'none') {
        baseSuperAwakens[slotIdx] = null;
      } else {
        const awakenId = parseInt(id);
        // 同じものをもう一度クリックで解除
        baseSuperAwakens[slotIdx] = (baseSuperAwakens[slotIdx] === awakenId) ? null : awakenId;
      }
      updateSuperAwakenButton(slotIdx);
      closeSuperAwakenPopup();
    });
  });
}

/**
 * 超覚醒ポップアップを閉じる
 */
function closeSuperAwakenPopup() {
  const overlay = document.getElementById('super-awaken-popup-overlay');
  if (overlay) overlay.remove();
}

/**
 * 超覚醒ボタンの表示を更新
 */
function updateSuperAwakenButton(slotIdx) {
  const selected = baseSuperAwakens[slotIdx];
  // STEP0とSTEP1の両方のラベルを更新
  const labelIds = [`super-awaken-label-${slotIdx}`, `step1-super-awaken-label-${slotIdx}`];
  
  for (const labelId of labelIds) {
    const label = document.getElementById(labelId);
    if (!label) continue;
    if (selected != null) {
      label.textContent = awakenName(selected);
    } else {
      label.textContent = '未選択';
    }
  }
  // STEP0の行全体を再描画（アイコンとボタンラベルも更新）
  const section = document.getElementById(`super-awaken-section-${slotIdx}`);
  if (section) {
    const base = baseMonsters[slotIdx];
    if (base && Array.isArray(base.superAwakens) && base.superAwakens.length > 0) {
      section.innerHTML = `
        <div class="synchro-awaken-row" style="border-color:rgba(245,158,11,0.3); background:rgba(245,158,11,0.06);">
          ${selected != null ? `<img src="${awakenIcon(selected)}" title="${awakenName(selected)}" style="width:20px;height:20px;vertical-align:middle;margin-right:4px;">` : '<span style="display:inline-block;width:20px;height:20px;margin-right:4px;"></span>'}
          <span style="font-size:0.82rem; color:var(--text-secondary);">超覚醒: <span id="super-awaken-label-${slotIdx}">${selected != null ? awakenName(selected) : '未選択'}</span></span>
          <button class="btn-super-awaken-select-mini" onclick="openSuperAwakenPopup(${slotIdx})" style="margin-left:auto;">${selected != null ? '変更' : '選択'}</button>
        </div>
      `;
    }
  }
  // STEP1のベース情報も更新
  if (typeof updateStep1BaseInfo === 'function') {
    updateStep1BaseInfo();
  }
}

/**
 * シンクロ覚醒ON/OFFトグル
 */
function toggleSynchroAwaken(slotIdx, isOn) {
  baseSynchroAwakens[slotIdx] = isOn;
  // STEP0のトグルも同期
  const step0Toggle = document.getElementById(`synchro-toggle-${slotIdx}`);
  if (step0Toggle && step0Toggle.checked !== isOn) step0Toggle.checked = isOn;
  // STEP1のトグルも同期
  const step1Toggle = document.getElementById(`step1-synchro-toggle-${slotIdx}`);
  if (step1Toggle && step1Toggle.checked !== isOn) step1Toggle.checked = isOn;
}

// ==================== STEP0: アシスト事前入力 ====================

function searchAssistMonsters(query, resultsEl, slotIdx) {
  resultsEl.innerHTML = '';
  if (!query || query.length < 1) { resultsEl.classList.remove('show'); return; }
  const q = query.trim().toLowerCase();
  let matches = [];
  if (/^\d+$/.test(q)) {
    matches = assistMonsters.filter(m => String(m.no).startsWith(q)).slice(0, 30);
  } else {
    matches = assistMonsters.filter(m => m.name && m.name.toLowerCase().includes(q)).slice(0, 30);
  }
  if (matches.length === 0) {
    resultsEl.innerHTML = '<div style="padding:10px;color:var(--text-muted);font-size:0.82rem">該当なし</div>';
    resultsEl.classList.add('show');
    return;
  }
  matches.forEach(m => {
    const item = document.createElement('div');
    item.className = 'search-result-item';
    item.innerHTML = `<span class="mon-no">No.${m.no}</span><span class="mon-name">${getMonsterIconHtml(m.no)} ${m.name}</span>`;
    item.addEventListener('click', () => selectPreAssist(slotIdx, m));
    resultsEl.appendChild(item);
  });
  resultsEl.classList.add('show');
}

function selectPreAssist(slotIdx, monster) {
  pinnedAssists[slotIdx] = monster;
  updatePreAssistDisplay(slotIdx);
  
  const details = document.getElementById(`pre-assist-details-${slotIdx}`);
  const assistInput = document.getElementById(`assist-search-${slotIdx}`);
  const assistResults = document.getElementById(`assist-results-${slotIdx}`);

  assistResults.classList.remove('show');
  if (assistInput) assistInput.value = '';
  if (details) details.removeAttribute('open');
}

/**
 * STEP 0 の事前アシスト表示を更新する
 * ベースモンスターの変更時にも呼び出される
 */
function updatePreAssistDisplay(slotIdx) {
  const monster = pinnedAssists[slotIdx];
  if (!monster) return;

  const pinned = document.getElementById(`pre-assist-pinned-${slotIdx}`);
  if (!pinned) return;

  const attrs = (monster.attributes || []).filter((a, idx) => a != null && (a > 0 || (idx === 0 && a === 0)));
  const types = (monster.types || []).filter(t => t > 0);
  const awakens = getAllAwakens(monster);
  const skill = getSkillInfo(monster);

  const skipLevitation = baseMonsters[slotIdx] && baseHasLevitation(baseMonsters[slotIdx]);

  let awakensHtml = '';
  if (isVanishingAssist(monster) && getVanishGrantedAwakens(monster)) {
    const granted = getVanishGrantedAwakens(monster);
    awakensHtml = `
      <div class="vanish-original">
        ${awakens.map(a => renderAwakenIcon(a, a === 106 && skipLevitation, !hasAwakenAssist(monster))).join('')}
      </div>
      <span class="vanish-plus">＋</span>
      <div class="vanish-granted">
        ${granted.map(a => renderAwakenIcon(a, a === 106 && skipLevitation, !hasAwakenAssist(monster))).join('')}
      </div>
    `;
  } else {
    awakensHtml = awakens.map(a => renderAwakenIcon(a, a === 106 && skipLevitation, !hasAwakenAssist(monster))).join('');
  }

  pinned.innerHTML = `
    <div class="pre-assist-card">
      <div class="pre-assist-header">
        <span class="pre-assist-pin-icon">📍</span>
        <span class="assist-slot-label">事前アシスト</span>
        <button class="btn-remove-pre-assist" onclick="removePreAssist(${slotIdx})">❌ 解除</button>
      </div>
      <div class="assist-id-name">
        ${getMonsterIconHtml(monster.no)}
        <span class="assist-id">No.${monster.no}</span>
        <span class="assist-name">${monster.name}</span>
      </div>
      <div class="assist-meta">
        ${attrs.map(a => `<img src="${attrIcon(a)}" title="${attrName(a)}">`).join('')}
        ${types.map(t => `<img src="${typeIcon(t)}" title="${typeName(t)}">`).join('')}
      </div>
      <div class="assist-awakens">
        ${awakensHtml}
      </div>
      <div class="assist-skill" style="font-size:0.78rem; color:var(--text-muted); margin-top:2px;">
        ${skill ? `${skill.name} (CT: ${skill.baseTurn}→${skill.minTurn})` : ''}
      </div>
    </div>
  `;
  pinned.style.display = 'block';
}

function removePreAssist(slotIdx) {
  delete pinnedAssists[slotIdx];
  const pinned = document.getElementById(`pre-assist-pinned-${slotIdx}`);
  if (pinned) {
    pinned.innerHTML = '';
    pinned.style.display = 'none';
  }
}

// ==================== STEP 1: 条件スロット ====================

function initCondSlots() {
  const container = document.getElementById('cond-slot-contents');
  container.innerHTML = '';

  // 全有効覚醒IDを取得
  const allAwakenIds = getValidAwakenIds();

  for (let i = 0; i < 6; i++) {
    const div = document.createElement('div');
    div.className = `slot-content ${i === 0 ? 'active' : ''}`;
    div.id = `cond-slot-${i}`;

    const attrIcons = [1, 2, 3, 4, 5, 0].map(id =>
      `<div class="icon-btn" data-type="attr" data-id="${id}" data-slot="${i}" title="${attrName(id)}"><img src="${attrIcon(id)}"></div>`
    ).join('');

    const typeIds = Object.keys(typeNames).map(Number).sort((a, b) => a - b);
    const typeIcons = typeIds.map(id =>
      `<div class="icon-btn" data-type="type" data-id="${id}" data-slot="${i}" title="${typeName(id)}"><img src="${typeIcon(id)}"></div>`
    ).join('');

    // 全覚醒を表示
    // 廃止覚醒はグレーアウト表示（選択不可）
    const awakenIcons = allAwakenIds.map(id => isDeprecatedAwaken(id)
      ? `<div class="icon-btn deprecated-awaken-btn" data-type="reqawaken" data-id="${id}" data-slot="${i}" data-deprecated="1" title="${awakenName(id)}（廃止）"><img src="${awakenIcon(id)}"></div>`
      : `<div class="icon-btn" data-type="reqawaken" data-id="${id}" data-slot="${i}" title="${awakenName(id)}"><img src="${awakenIcon(id)}"></div>`
    ).join('');

    div.innerHTML = `
      <div class="base-summary-panel" id="cond-base-info-${i}" style="display:none"></div>
      <div class="toggle-row" style="margin-top:12px; margin-bottom:8px; padding-bottom:8px; border-bottom:1px dashed var(--border-color);">
        <span class="toggle-label" style="font-weight:bold; color:var(--text-main);">アシスト不問<span style="font-size:0.75rem; font-weight:normal; color:var(--text-muted); margin-left:6px;">（助っ人枠をフレンド運用する場合やベースモンスターにアシストをつけない場合はON推奨）</span></span>
        <label class="toggle-switch">
          <input type="checkbox" class="assist-any-toggle" data-slot="${i}">
          <span class="toggle-slider"></span>
        </label>
      </div>
      <div id="assist-any-disable-target-${i}">
      <div class="field-label" id="req-awaken-label-${i}" style="margin-top:8px">✨ 必須覚醒（タップで追加、右クリックで減少）</div>
      <div class="icon-grid cond-awaken-grid" data-slot="${i}">${awakenIcons}</div>
      <div class="field-label" style="margin-top:8px">選択中の覚醒：</div>
      <div class="selected-conditions" id="cond-selected-${i}">
        <span style="color:var(--text-muted);font-size:0.8rem">なし</span>
      </div>
      </div>
      <div id="assist-any-disable-target-2-${i}">
        <details class="skill-detail-details" style="margin-top:12px">
          <summary class="field-label" style="cursor:pointer; outline:none;">🔍 詳細条件（属性・タイプ・スキル）</summary>
          <div style="margin-top:8px;">
            <div class="field-label" style="font-size:0.82rem">🎨 属性条件（複数選択可・いずれかに一致、再クリックで解除）</div>
            <div class="icon-grid cond-attr-grid" data-slot="${i}">${attrIcons}</div>
            
            <div class="field-label" style="font-size:0.82rem; margin-top:8px">🏷️ タイプ条件（複数選択可・いずれかに一致、再クリックで解除）</div>
            <div class="icon-grid cond-type-grid" data-slot="${i}">${typeIcons}</div>

            <div class="field-label" style="font-size:0.82rem; margin-top:12px">📝 スキルキーワード条件（任意・複数語句はスペース区切り）</div>
            <input type="text" class="keyword-input" data-slot="${i}" placeholder="例：覚醒無効　ダメージ吸収" 
                   style="width:100%; padding:8px; border-radius:4px; border:1px solid var(--border-color); background:var(--bg-card); color:var(--text-main); font-size:0.85rem;">
            <p style="font-size:0.75rem; color:var(--text-muted); margin-top:4px;">※ヘイスト、遅延必要数は後ほど入力するため、原則ここには記入不要です。</p>
            <div class="num-input-row" style="margin-top:8px">
              <label style="font-size:0.82rem">⏱️ スキルマ ターン以下:</label>
              <input type="number" class="num-input min-turn-input" data-slot="${i}" min="1" placeholder="なし"
                     style="width:70px; padding:4px 8px; border-radius:4px; border:1px solid var(--border-color); background:var(--bg-card); color:var(--text-main); font-size:0.85rem;">
            </div>
            <p style="font-size:0.72rem; color:var(--text-muted); margin-top:2px; margin-left:4px;">※アシストスキルを使いたい時に</p>
            <div class="num-input-row" style="margin-top:4px">
              <label style="font-size:0.82rem">⏱️ スキル初期 ターン以上:</label>
              <input type="number" class="num-input max-turn-input" data-slot="${i}" min="1" placeholder="なし"
                     style="width:70px; padding:4px 8px; border-radius:4px; border:1px solid var(--border-color); background:var(--bg-card); color:var(--text-main); font-size:0.85rem;">
            </div>
            <p style="font-size:0.72rem; color:var(--text-muted); margin-top:2px; margin-left:4px;">※アシストスキルを貯めたくない時に</p>
          </div>
        </details>
      </div>
      <div id="assist-any-disable-target-3-${i}" class="preassist-active-allowed">
        <div class="toggle-row" style="margin-top:12px">
          <span class="toggle-label">⚡ アシストスキル使用可否（変身キャラ等はOFF推奨）</span>
          <label class="toggle-switch">
            <input type="checkbox" class="skill-usable-toggle" data-slot="${i}" checked>
            <span class="toggle-slider"></span>
          </label>
        </div>
        <div class="toggle-row">
          <span class="toggle-label">🔗 アシスト共鳴条件（ベース指定時のみ有効）</span>
          <label class="toggle-switch">
            <input type="checkbox" class="resonance-toggle" data-slot="${i}">
            <span class="toggle-slider"></span>
          </label>
        </div>
        <div class="toggle-row">
          <span class="toggle-label">🔥 火力優先（DPS覚醒の評価大幅アップ）</span>
          <label class="toggle-switch">
            <input type="checkbox" class="dps-priority-toggle" data-slot="${i}">
            <span class="toggle-slider-fire"></span>
          </label>
        </div>
        <div class="dps-multiplier-row-simple" id="dps-mult-row-${i}" style="display:none; margin-top:4px; margin-left:24px;">
          <label style="font-size:0.82rem">🔥 必要火力倍率（x倍以上）:</label>
          <input type="number" class="num-input dps-mult-input" data-slot="${i}" min="1" step="0.5" placeholder="なし"
                 style="width:80px; padding:4px 8px; border-radius:4px; border:1px solid var(--border-color); background:var(--bg-card); color:var(--text-main); font-size:0.85rem;">
          <p style="font-size:0.72rem; color:var(--text-muted); margin-top:2px;">※任意 — STEP2で選択された覚醒の倍率の乗算値</p>
        </div>
      </div>
      <div class="slot-tabs-bottom" id="cond-slot-tabs-bottom-${i}">
        ${[0, 1, 2, 3, 4, 5].map(j => `<div class="slot-tab slot-tab-sm ${j === i ? 'active' : ''}" data-slot="${j}" data-from-bottom="1">${getRoleName(j)}</div>`).join('')}
      </div>
      <div class="cond-base-bottom-info" id="cond-base-bottom-${i}" style="display:none"></div>
      <div class="cond-preassist-overlay" id="cond-preassist-overlay-${i}" style="display:none">
        <div class="preassist-overlay-content">
          <span class="preassist-overlay-icon">📍</span>
          <span>アシスト指定済み — STEP0で設定済みのため入力不要です</span>
        </div>
      </div>
    `;
    container.appendChild(div);
  }

  // タブ切替（上部・下部共通）
  function switchCondSlot(slot) {
    document.querySelectorAll('#cond-slot-tabs .slot-tab').forEach(t => {
      t.classList.toggle('active', parseInt(t.dataset.slot) === slot);
    });
    document.querySelectorAll('#cond-slot-contents .slot-content').forEach(c => c.classList.remove('active'));
    document.getElementById(`cond-slot-${slot}`).classList.add('active');
    // 下部タブも更新
    for (let k = 0; k < 6; k++) {
      document.querySelectorAll(`#cond-slot-tabs-bottom-${k} .slot-tab-sm`).forEach(t => {
        t.classList.toggle('active', parseInt(t.dataset.slot) === slot);
      });
    }
  }
  document.querySelectorAll('#cond-slot-tabs .slot-tab').forEach(tab => {
    tab.addEventListener('click', () => switchCondSlot(parseInt(tab.dataset.slot)));
  });
  container.addEventListener('click', e => {
    const bt = e.target.closest('.slot-tab-sm');
    if (bt) switchCondSlot(parseInt(bt.dataset.slot));
  });

  // 属性/タイプ（複数選択・OR条件。再クリックで解除）
  container.addEventListener('click', (e) => {
    const btn = e.target.closest('.icon-btn[data-type="attr"], .icon-btn[data-type="type"]');
    if (!btn) return;
    const type = btn.dataset.type;
    const id = parseInt(btn.dataset.id);
    const slot = parseInt(btn.dataset.slot);
    // attrConditionsは0(無属性)も有効な値として扱う
    const list = type === 'attr' ? slotConditions[slot].attrConditions : slotConditions[slot].typeConditions;
    const idx = list.indexOf(id);
    if (idx >= 0) {
      list.splice(idx, 1);
      btn.classList.remove('selected');
    } else {
      list.push(id);
      btn.classList.add('selected');
    }
  });

  // 必須覚醒クリック（追加）
  container.addEventListener('click', (e) => {
    const btn = e.target.closest('.icon-btn[data-type="reqawaken"]');
    if (!btn) return;
    const id = parseInt(btn.dataset.id);
    if (isDeprecatedAwaken(id)) return; // 廃止覚醒は選択不可
    const slot = parseInt(btn.dataset.slot);
    slotConditions[slot].requiredAwakens.push(id);
    updateCondSelectedDisplay(slot);
  });

  // 右クリック（削除）
  container.addEventListener('contextmenu', (e) => {
    const btn = e.target.closest('.icon-btn[data-type="reqawaken"]');
    if (!btn) return;
    e.preventDefault();
    const id = parseInt(btn.dataset.id);
    const slot = parseInt(btn.dataset.slot);
    const idx = slotConditions[slot].requiredAwakens.lastIndexOf(id);
    if (idx >= 0) slotConditions[slot].requiredAwakens.splice(idx, 1);
    updateCondSelectedDisplay(slot);
  });

  // トグル
  container.addEventListener('change', (e) => {
    if (e.target.classList.contains('assist-any-toggle')) {
      const slot = parseInt(e.target.dataset.slot);
      slotConditions[slot].assistAny = e.target.checked;
      const label = document.getElementById(`req-awaken-label-${slot}`);
      if (label) {
        label.textContent = e.target.checked ? "✨ アシスト不問枠に最低限要求する条件（タップで追加）" : "✨ 必須覚醒（タップで追加、右クリックで減少）";
      }
      updateAssistAnyUIVisual(slot);
    }
    if (e.target.classList.contains('skill-usable-toggle'))
      slotConditions[parseInt(e.target.dataset.slot)].skillUsable = e.target.checked;
    if (e.target.classList.contains('resonance-toggle'))
      slotConditions[parseInt(e.target.dataset.slot)].resonance = e.target.checked;
    if (e.target.classList.contains('dps-priority-toggle')) {
      const slot = parseInt(e.target.dataset.slot);
      slotConditions[slot].dpsPriority = e.target.checked;
      // 火力優先ON/OFFで倍率入力行の表示を切り替え
      const multRow = document.getElementById(`dps-mult-row-${slot}`);
      if (multRow) multRow.style.display = e.target.checked ? 'block' : 'none';
      if (!e.target.checked) {
        slotConditions[slot].requiredDpsMultiplier = null;
        const multInput = multRow ? multRow.querySelector('.dps-mult-input') : null;
        if (multInput) multInput.value = '';
      }
    }
    // ターン数入力
    if (e.target.classList.contains('min-turn-input')) {
      const val = e.target.value.trim();
      slotConditions[parseInt(e.target.dataset.slot)].minTurn = val ? parseInt(val) : null;
    }
    if (e.target.classList.contains('max-turn-input')) {
      const val = e.target.value.trim();
      slotConditions[parseInt(e.target.dataset.slot)].maxTurn = val ? parseInt(val) : null;
    }
    // 火力倍率入力
    if (e.target.classList.contains('dps-mult-input')) {
      const val = e.target.value.trim();
      slotConditions[parseInt(e.target.dataset.slot)].requiredDpsMultiplier = val ? parseFloat(val) : null;
    }
  });

  // キーワード入力
  container.addEventListener('input', (e) => {
    if (e.target.classList.contains('keyword-input')) {
      slotConditions[parseInt(e.target.dataset.slot)].skillKeyword = e.target.value;
    }
  });
}

/**
 * アシスト不問のON/OFFに応じて、詳細条件項目のグレーアウト状態を更新する
 */
function updateAssistAnyUIVisual(slot) {
  const isAny = slotConditions[slot].assistAny;
  const targets = [
    document.getElementById(`assist-any-disable-target-2-${slot}`),
    document.getElementById(`assist-any-disable-target-3-${slot}`)
  ];

  targets.forEach(t => {
    if (t) {
      if (isAny) t.classList.add('disabled-section');
      else t.classList.remove('disabled-section');
    }
  });

  // ラベルテキストの更新もここで行う（トグル時以外にも呼び出されるため）
  const label = document.getElementById(`req-awaken-label-${slot}`);
  if (label) {
    label.textContent = isAny ? "✨ アシスト不問枠に最低限要求する条件（タップで追加）" : "✨ 必須覚醒（タップで追加、右クリックで減少）";
  }
}

function updateCondSelectedDisplay(slot) {
  const display = document.getElementById(`cond-selected-${slot}`);
  const awakens = slotConditions[slot].requiredAwakens;
  if (awakens.length === 0) {
    display.innerHTML = '<span style="color:var(--text-muted);font-size:0.8rem">なし</span>';
    return;
  }
  const counts = {};
  awakens.forEach(id => { counts[id] = (counts[id] || 0) + 1; });
  display.innerHTML = Object.entries(counts).map(([id, cnt]) =>
    `<div class="condition-tag">
      <img src="${awakenIcon(id)}" title="${awakenName(id)}">
      ${cnt > 1 ? `×${cnt}` : awakenName(id)}
      <span class="remove-tag" data-id="${id}" data-slot="${slot}">&times;</span>
    </div>`
  ).join('');
  display.querySelectorAll('.remove-tag').forEach(btn => {
    btn.addEventListener('click', () => {
      const rid = parseInt(btn.dataset.id);
      const sidx = parseInt(btn.dataset.slot);
      const idx = slotConditions[sidx].requiredAwakens.lastIndexOf(rid);
      if (idx >= 0) slotConditions[sidx].requiredAwakens.splice(idx, 1);
      updateCondSelectedDisplay(sidx);
    });
  });
}

// --- STEP1: ベースモンスター情報を各スロットに表示 + アシスト固定済グレーアウト ---
function updateStep1BaseInfo() {
  // 初期状態の反映（アシスト不問のON/OFF）
  for (let i = 0; i < 6; i++) {
    updateAssistAnyUIVisual(i);
  }
  for (let i = 0; i < 6; i++) {
    const panel = document.getElementById(`cond-base-info-${i}`);
    const bottomPanel = document.getElementById(`cond-base-bottom-${i}`);
    const overlay = document.getElementById(`cond-preassist-overlay-${i}`);
    const slotDiv = document.getElementById(`cond-slot-${i}`);
    const base = baseMonsters[i];
    const pinned = pinnedAssists[i];

    // アシスト固定済グレーアウト（解除済みスロットはスキップ）
    if (pinned && !step1UnlockedSlots.has(i)) {
      if (slotDiv) slotDiv.classList.add('slot-preassist-locked');
      if (overlay) {
        const pAttrs = (pinned.attributes || []).filter((a, idx) => a != null && (a > 0 || (idx === 0 && a === 0)));
        const pAwakens = getAllAwakens(pinned);
        overlay.innerHTML = `
          <div class="preassist-overlay-content">
            <span class="preassist-overlay-icon">📍</span>
            <div>
              <div style="font-weight:700; margin-bottom:4px;">アシスト指定済み</div>
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                <span style="display:inline-flex;align-items:center;gap:4px;">${getMonsterIconHtml(pinned.no)} No.${pinned.no} ${pinned.name}</span>
                ${pAttrs.map(a => `<img src="${attrIcon(a)}" style="width:16px;height:16px">`).join('')}
              </div>
              <div style="display:flex;gap:2px;flex-wrap:wrap;margin-top:4px;">
                ${pAwakens.map(a => `<img src="${awakenIcon(a)}" style="width:16px;height:16px" title="${awakenName(a)}">`).join('')}
              </div>
              <div style="font-size:0.75rem;color:var(--text-muted);margin-top:4px;">
                STEP0で設定済みのため、このスロットの条件入力は不要です
              </div>
              <button class="btn-unlock-preassist" onclick="unlockStep1Slot(${i})">🔓 入力制限を解除</button>
            </div>
          </div>
        `;
        overlay.style.display = 'flex';
      }
    } else {
      if (slotDiv) slotDiv.classList.remove('slot-preassist-locked');
      if (overlay) overlay.style.display = 'none';
    }

    // ベースモンスター情報（上部）
    if (base) {
      // 変身チェーン取得
      const chain = getTransformChain(base);
      const currentFormIdx = Math.min(baseFormViewMode[i], chain.length - 1);
      const viewMon = chain[currentFormIdx]; // 表示中の形態
      const awakens = getActiveAwakens(viewMon);
      const attrs = (viewMon.attributes || []).filter((a, idx) => a != null && (a > 0 || (idx === 0 && a === 0)));
      const types = (viewMon.types || []).filter(t => t > 0);

      // 変身切替タブHTML
      let transformTabHtml = '';
      if (chain.length > 1) {
        transformTabHtml = `<div class="transform-tabs" style="display:flex; gap:4px; margin-bottom:6px; flex-wrap:wrap;">`;
        chain.forEach((form, fIdx) => {
          const isActive = fIdx === currentFormIdx;
          const tabLabel = fIdx === 0 ? '変身前' : '変身後' + (chain.length > 2 ? fIdx : '');
          transformTabHtml += `<button class="transform-tab ${isActive ? 'active' : ''}" onclick="setFormView(${i}, ${fIdx})" title="No.${form.no} ${form.name}">${getMonsterIconHtml(form.no)} ${tabLabel}</button>`;
        });
        transformTabHtml += `</div>`;
      }

      // 上部にアシスト情報も表示
      let preAssistInfoHtml = '';
      if (pinned) {
        const pAttrs = (pinned.attributes || []).filter((a, idx) => a != null && (a > 0 || (idx === 0 && a === 0)));
        const pAwakens = getAllAwakens(pinned);
        const pSkill = getSkillInfo(pinned);
        preAssistInfoHtml = `
          <div class="step1-preassist-info">
            <div class="summary-title" style="font-size:0.8rem;">📍 事前アシスト</div>
            <div class="base-summary-row" style="display:flex; align-items:center; gap:8px;">
              <span class="bs-label" style="color:var(--accent-gold);">No.${pinned.no}</span>
              ${getMonsterIconHtml(pinned.no)}
              <span class="bs-name">${pinned.name}</span>
              <span style="font-size:0.75rem; color:var(--text-muted); margin-left:8px;">
                ${pSkill ? `(CT: ${pSkill.baseTurn}→${pSkill.minTurn})` : ''}
              </span>
              ${pAttrs.map(a => `<img src="${attrIcon(a)}" style="width:16px;height:16px" title="${attrName(a)}">`).join('')}
            </div>
            <div class="base-summary-row">
              <span class="bs-label">覚醒</span>
              <div class="bs-awakens">${pAwakens.map(a => `<img src="${awakenIcon(a)}" title="${awakenName(a)}" class="${hasAwakenAssist(pinned) ? '' : 'disabled-awaken'}">`).join('')}</div>
            </div>
          </div>
        `;
      }

      panel.innerHTML = `
        <div class="summary-title">📋 ベースモンスター</div>
        ${transformTabHtml}
        <div class="base-summary-row" style="display:flex; align-items:center; gap:8px;">
          <span class="bs-label">No.${viewMon.no}</span>
          ${getMonsterIconHtml(viewMon.no)}
          <span class="bs-name">${viewMon.name}</span>
          <span style="font-size:0.75rem; color:var(--text-muted); margin-left:8px;">
            ${(function () {
          const s = getSkillInfo(base);
          return s ? `(CT: ${s.baseTurn}→${s.minTurn})` : '';
        })()}
          </span>
          ${attrs.map(a => `<img src="${attrIcon(a)}" style="width:18px;height:18px" title="${attrName(a)}">`).join('')}
          ${types.map(t => `<img src="${typeIcon(t)}" style="width:18px;height:18px" title="${typeName(t)}">`).join('')}
        </div>
        <div class="base-summary-row">
          <span class="bs-label">覚醒</span>
          <div class="bs-awakens">${awakens.map(a => `<img src="${awakenIcon(a)}" title="${awakenName(a)}">`).join('')}
            ${baseSuperAwakens[i] != null ? `<span style="margin:0 2px;color:var(--accent-gold);font-size:0.7rem;">+</span><img src="${awakenIcon(baseSuperAwakens[i])}" title="超覚醒: ${awakenName(baseSuperAwakens[i])}" style="width:18px;height:18px;border:1px solid var(--accent-gold);border-radius:3px;">` : ''}
            ${baseSynchroAwakens[i] && base.synchroAwaken && base.synchroAwaken.awaken != null ? `<span style="margin:0 2px;color:var(--accent-blue);font-size:0.7rem;">+</span><img src="${awakenIcon(base.synchroAwaken.awaken)}" title="シンクロ覚醒: ${awakenName(base.synchroAwaken.awaken)}" style="width:18px;height:18px;border:1px solid var(--accent-blue);border-radius:3px;">` : ''}
          </div>
        </div>
        ${(function() {
          const superAwakens = base.superAwakens;
          const hasSA = Array.isArray(superAwakens) && superAwakens.length > 0 && superAwakens[0] !== null;
          const hasSynchro = base.synchroAwaken && typeof base.synchroAwaken === 'object' && base.synchroAwaken.awaken != null;
          let extraHtml = '';
          if (hasSA) {
            const selected = baseSuperAwakens[i];
            extraHtml += `<div class="synchro-awaken-section" style="margin-top:4px;"><div class="synchro-awaken-row" style="border-color:rgba(245,158,11,0.3); background:rgba(245,158,11,0.06);">${selected != null ? `<img src="${awakenIcon(selected)}" title="${awakenName(selected)}" style="width:20px;height:20px;vertical-align:middle;margin-right:4px;">` : '<span style="display:inline-block;width:20px;height:20px;margin-right:4px;"></span>'}<span style="font-size:0.82rem; color:var(--text-secondary);">超覚醒: <span id="step1-super-awaken-label-${i}">${selected != null ? awakenName(selected) : '未選択'}</span></span><button class="btn-super-awaken-select-mini" onclick="openSuperAwakenPopup(${i})" style="margin-left:auto;">${selected != null ? '変更' : '選択'}</button></div></div>`;
          }
          if (hasSynchro) {
            const synchroId = base.synchroAwaken.awaken;
            extraHtml += `<div class="synchro-awaken-section" style="margin-top:4px;"><div class="synchro-awaken-row"><img src="${awakenIcon(synchroId)}" title="${awakenName(synchroId)}" style="width:20px;height:20px;vertical-align:middle;margin-right:4px;"><span style="font-size:0.82rem; color:var(--text-secondary);">シンクロ覚醒: ${awakenName(synchroId)}</span><label class="toggle-switch" style="margin-left:auto;"><input type="checkbox" id="step1-synchro-toggle-${i}" ${baseSynchroAwakens[i] ? 'checked' : ''} onchange="toggleSynchroAwaken(${i}, this.checked); updateStep1BaseInfo();"><span class="toggle-slider"></span></label></div></div>`;
          }
          return extraHtml;
        })()}
        ${preAssistInfoHtml}
      `;
      panel.style.display = 'block';

      // 下部スロットボタン下にもベース情報を再掲
      if (bottomPanel) {
        bottomPanel.innerHTML = `
          <div class="base-bottom-card">
            <div class="base-bottom-row">
              <span class="bs-label">No.${base.no}</span>
              <span class="bs-name">${base.name}</span>
              ${attrs.map(a => `<img src="${attrIcon(a)}" style="width:16px;height:16px" title="${attrName(a)}">`).join('')}
              ${types.map(t => `<img src="${typeIcon(t)}" style="width:16px;height:16px" title="${typeName(t)}">`).join('')}
            </div>
            <div class="base-bottom-awakens">
              ${awakens.map(a => `<img src="${awakenIcon(a)}" style="width:16px;height:16px" title="${awakenName(a)}">`).join('')}
            </div>
          </div>
        `;
        bottomPanel.style.display = 'block';
      }
    } else {
      panel.innerHTML = '';
      panel.style.display = 'none';
      if (bottomPanel) {
        bottomPanel.innerHTML = '';
        bottomPanel.style.display = 'none';
      }
    }
  }
}

// --- STEP1: 入力制限解除 ---
function unlockStep1Slot(slotIdx) {
  step1UnlockedSlots.add(slotIdx);
  updateStep1BaseInfo();
}

// ==================== STEP 2: 火力覚醒グリッド ====================

function initDpsAwakensGrid() {
  const grid = document.getElementById('dps-awakens-grid');
  grid.innerHTML = '';

  // デフォルトで選択済みにするID（7強・10強・浮遊）
  const DEFAULT_SELECTED = new Set([43, 61, 106]);

  // ベース版のみ表示
  DPS_BASE_IDS.filter(id => awakenNames[id] && !DASH_NAMES.has(awakenNames[id])).forEach(id => {
    const btn = document.createElement('div');
    btn.className = 'icon-btn';
    btn.title = awakenName(id);
    btn.dataset.dpsId = id;
    btn.innerHTML = `<img src="${awakenIcon(id)}">`;
    btn.addEventListener('click', () => {
      const plusId = DPS_AWAKEN_PAIRS[id];
      if (selectedDpsAwakens.has(id)) {
        selectedDpsAwakens.delete(id);
        if (plusId) selectedDpsAwakens.delete(plusId);
        btn.classList.remove('selected');
      } else {
        selectedDpsAwakens.add(id);
        if (plusId) selectedDpsAwakens.add(plusId);
        btn.classList.add('selected');
      }
      updateDpsSelectedDisplay();
    });
    grid.appendChild(btn);

    // デフォルト選択
    if (DEFAULT_SELECTED.has(id)) {
      const plusId = DPS_AWAKEN_PAIRS[id];
      selectedDpsAwakens.add(id);
      if (plusId) selectedDpsAwakens.add(plusId);
      btn.classList.add('selected');
    }
  });
  updateDpsSelectedDisplay();
}

function updateDpsSelectedDisplay() {
  const display = document.getElementById('selected-dps-awakens');
  if (selectedDpsAwakens.size === 0) {
    display.innerHTML = '<span style="color:var(--text-muted);font-size:0.8rem">まだ選択されていません</span>';
    return;
  }
  // ベース版のみ表示（＋版は「含む」と表記）
  const items = [];
  for (const id of selectedDpsAwakens) {
    const plusId = DPS_AWAKEN_PAIRS[id];
    if (plusId && selectedDpsAwakens.has(plusId)) {
      // ベース版の場合のみ表示
      items.push(`<div class="condition-tag clickable-tag" data-id="${id}" style="cursor:pointer" title="クリックで解除"><img src="${awakenIcon(id)}">${awakenName(id)} <span style="color:var(--text-muted)">(+含む)</span></div>`);
    } else if (!Object.values(DPS_AWAKEN_PAIRS).includes(id)) {
      // ＋版でないもの（ペアを持たないもの）のみ表示
      items.push(`<div class="condition-tag clickable-tag" data-id="${id}" style="cursor:pointer" title="クリックで解除"><img src="${awakenIcon(id)}">${awakenName(id)}</div>`);
    }
  }
  display.innerHTML = items.join('');

  // 選択解除のクリックイベント追加
  display.querySelectorAll('.clickable-tag').forEach(tag => {
    tag.addEventListener('click', () => {
      const id = parseInt(tag.dataset.id);
      const plusId = DPS_AWAKEN_PAIRS[id];
      selectedDpsAwakens.delete(id);
      if (plusId) selectedDpsAwakens.delete(plusId);

      // グリッドの選択状態も更新
      const gridBtn = document.querySelector(`#dps-awakens-grid .icon-btn[data-dps-id="${id}"]`);
      if (gridBtn) gridBtn.classList.remove('selected');

      updateDpsSelectedDisplay();
    });
  });
}

// --- STEP2: 前ステップの条件サマリー表示 ---
function updateStep2Summary() {
  const el = document.getElementById('step2-prev-summary');
  let html = '<div class="prev-conditions-panel"><div class="summary-title" style="font-size:0.8rem;color:var(--accent-gold);font-weight:700;margin-bottom:6px">📋 指定済み条件</div>';

  for (let i = 0; i < 6; i++) {
    const base = baseMonsters[i];
    const cond = slotConditions[i];
    let parts = [];

    if (base) parts.push(`<strong>${base.name}</strong>`);
    else parts.push('<span style="color:var(--text-muted)">ベース未指定</span>');

    // 属性/タイプ条件（複数時はOR条件のため「/」区切りで表示）
    if (cond.attrConditions.length > 0) parts.push(cond.attrConditions.map(id => `<img src="${attrIcon(id)}" title="${attrName(id)}">`).join('/'));
    if (cond.typeConditions.length > 0) parts.push(cond.typeConditions.map(id => `<img src="${typeIcon(id)}" title="${typeName(id)}">`).join('/'));
    if (cond.requiredAwakens.length > 0) {
      const counts = {};
      cond.requiredAwakens.forEach(id => { counts[id] = (counts[id] || 0) + 1; });
      for (const [id, cnt] of Object.entries(counts)) {
        parts.push(`<img src="${awakenIcon(id)}" title="${awakenName(id)}">${cnt > 1 ? `×${cnt}` : ''}`);
      }
    }
    if (!cond.skillUsable) parts.push('<span style="color:var(--accent-red)">スキル不使用</span>');

    html += `<div class="prev-cond-row"><span class="prev-cond-label">${getRoleName(i)}:</span>${parts.join(' ')}</div>`;
  }
  html += '</div>';
  el.innerHTML = html;
}

// --- STEP3: 事前アシスト案内の更新 ---
function updateStep3PreAssistNote() {
  const note = document.getElementById('step3-preassist-note');
  if (!note) return;
  const pinnedEntries = Object.entries(pinnedAssists);
  if (pinnedEntries.length === 0) {
    note.style.display = 'none';
    return;
  }
  const listHtml = pinnedEntries.map(([idx, m]) => `
    <div style="display:inline-flex; align-items:center; gap:8px; background:var(--bg-main); padding:4px 10px; border-radius:12px; border:1px solid var(--border-color); margin-bottom:6px; margin-right:8px; box-shadow: 0 1px 3px rgba(0,0,0,0.2);">
      <div style="display:flex; flex-direction:column; line-height:1.2;">
        <span style="font-size:0.65rem; color:var(--text-muted);">${getRoleName(parseInt(idx))}</span>
        <span style="font-size:0.65rem; color:var(--accent-gold);">No.${m.no}</span>
      </div>
      ${getMonsterIconHtml(m.no)}
      <span style="font-size:0.75rem; font-weight:600; white-space:nowrap;">${m.name}</span>
    </div>
  `).join('');

  note.innerHTML = `
    <div class="preassist-note-card" style="display:flex; align-items:flex-start; gap:12px;">
      <span class="preassist-note-icon" style="font-size:1.2rem; margin-top:2px;">📍</span>
      <div style="flex:1;">
        <div style="font-weight:bold; margin-bottom:10px; color:var(--text-primary); border-bottom:1px solid var(--border-color); padding-bottom:4px;">事前入力済みアシスト:</div>
        <div style="display:flex; flex-wrap:wrap; margin-bottom:8px;">
          ${listHtml}
        </div>
        <div style="font-size:0.8rem; color:var(--text-muted); margin-top:8px; background:rgba(0,0,0,0.1); padding:8px; border-radius:8px;">
          上記を含めた<strong>アシスト6体で必要となる覚醒数とスキブ数</strong>を入力してください。
        </div>
      </div>
    </div>
  `;
  note.style.display = 'block';
}

// --- STEP3: ベースキャラクター確認の更新 ---
function updateStep3BaseConfirmation() {
  const container = document.getElementById('step3-base-confirmation');
  const cardsContainer = document.getElementById('step3-base-cards-container');
  const summaryContainer = document.getElementById('step3-base-awaken-summary');

  if (!container || !cardsContainer || !summaryContainer) return;

  // Check if any base monster is selected in STEP0
  const validBases = baseMonsters.filter(m => m !== null && m !== undefined);
  if (validBases.length === 0) {
    container.style.display = 'none';
    return;
  }

  // Render cards
  cardsContainer.innerHTML = '';
  const allBaseAwakens = [];

  for (let i = 0; i < 6; i++) {
    const base = baseMonsters[i];
    if (!base) continue;

    // 変身チェーン取得
    const chain = getTransformChain(base);
    const currentFormIdx = Math.min(baseFormViewMode[i], chain.length - 1);
    const viewMon = chain[currentFormIdx]; // 表示中の形態

    const attrs = (viewMon.attributes || []).filter((a, idx) => a != null && (a > 0 || (idx === 0 && a === 0)));
    const types = (viewMon.types || []).filter(t => t > 0);
    const awakens = getActiveAwakens(viewMon);
    const skill = getSkillInfo(viewMon);

    // サマリー用: 表示中の形態の覚醒 + 超覚醒/シンクロ覚醒
    const viewAwakens = [...awakens];
    if (baseSuperAwakens[i] != null) viewAwakens.push(baseSuperAwakens[i]);
    if (baseSynchroAwakens[i] && base.synchroAwaken && base.synchroAwaken.awaken != null) {
      viewAwakens.push(base.synchroAwaken.awaken);
    }
    allBaseAwakens.push(...viewAwakens);

    // 変身切替タブHTML
    let transformTabHtml = '';
    if (chain.length > 1) {
      transformTabHtml = `<div style="display:flex; gap:2px; margin-bottom:3px; flex-wrap:wrap;">`;
      chain.forEach((form, fIdx) => {
        const isActive = fIdx === currentFormIdx;
        const tabLabel = fIdx === 0 ? '変身前' : '変身後' + (chain.length > 2 ? fIdx : '');
        transformTabHtml += `<button class="transform-tab-sm ${isActive ? 'active' : ''}" onclick="setFormView(${i}, ${fIdx})" title="No.${form.no} ${form.name}">${tabLabel}</button>`;
      });
      transformTabHtml += `</div>`;
    }

    // Create compact card
    const card = document.createElement('div');
    card.className = 'compact-base-card';
    card.style.cssText = 'flex: 1 1 30%; min-width: 140px; background: var(--bg-card); border: 1px solid var(--border-color); border-radius: 6px; padding: 6px; font-size: 0.75rem; box-shadow: 0 1px 3px rgba(0,0,0,0.1); display: flex; flex-direction: column; gap: 3px;';

    card.innerHTML = `
      ${transformTabHtml}
      <div style="font-weight: bold; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; border-bottom: 1px solid var(--border-color); padding-bottom: 2px; display: flex; align-items: center; gap: 8px;">
        ${getMonsterIconHtml(viewMon.no)}
        <div style="display: flex; flex-direction: column;">
          <span style="color:var(--text-muted); font-size:0.65rem;">No.${viewMon.no}</span>
          <span style="font-size: 0.72rem;">${viewMon.name}</span>
        </div>
      </div>
      <div>
        ${attrs.map(a => `<img src="${attrIcon(a)}" title="${attrName(a)}" style="width:14px;height:14px;vertical-align:middle;">`).join('')}
        ${types.map(t => `<img src="${typeIcon(t)}" title="${typeName(t)}" style="width:14px;height:14px;vertical-align:middle;margin-left:2px;">`).join('')}
      </div>
      <div style="display:flex; flex-wrap:wrap; gap:1px;">
        ${awakens.map(a => `<img src="${awakenIcon(a)}" title="${awakenName(a)}" style="width:16px;height:16px;">`).join('')}
        ${baseSuperAwakens[i] != null ? `<span style="margin:0 2px;color:var(--accent-gold);font-size:0.7rem;">+</span><img src="${awakenIcon(baseSuperAwakens[i])}" title="超覚醒: ${awakenName(baseSuperAwakens[i])}" style="width:16px;height:16px;border:1px solid var(--accent-gold);border-radius:3px;">` : ''}
        ${baseSynchroAwakens[i] && base.synchroAwaken && base.synchroAwaken.awaken != null ? `<span style="margin:0 2px;color:var(--accent-blue);font-size:0.7rem;">+</span><img src="${awakenIcon(base.synchroAwaken.awaken)}" title="シンクロ覚醒: ${awakenName(base.synchroAwaken.awaken)}" style="width:16px;height:16px;border:1px solid var(--accent-blue);border-radius:3px;">` : ''}
      </div>
      <div style="color:var(--text-main); line-height:1.3; background: var(--bg-main); padding: 4px; border-radius: 4px; border: 1px solid var(--border-color); margin-top: 2px;">
        ${skill ? `<div style="font-weight:bold; color:var(--accent-gold); margin-bottom:2px; font-size:0.72rem;">${skill.name} (CT:${skill.baseTurn}→${skill.minTurn})</div><div style="display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; text-overflow:ellipsis; font-size:0.7rem; color:var(--text-muted);">${skill.description || 'スキルなし'}</div>` : '<div style="color:var(--text-muted);">スキル情報なし</div>'}
      </div>
    `;
    cardsContainer.appendChild(card);
  }

  // Render summary
  const rawBaseCounts = {};
  allBaseAwakens.forEach(id => {
    rawBaseCounts[id] = (rawBaseCounts[id] || 0) + 1;
  });
  // ソウル系覚醒の構成覚醒を加算（注記表示用に加算数も保持）
  const { counts: awakenCounts, soulAdded: baseSoulAdded } = expandSoulCounts(rawBaseCounts);

  const awakenIds = Object.keys(awakenCounts).map(Number);

  // Sort: Skill Boost (21) and Skill Boost+ (56) first, then by ID
  awakenIds.sort((a, b) => {
    if (a === 21 && b !== 21) return -1;
    if (b === 21 && a !== 21) return 1;
    if (a === 56 && b !== 56) return -1;
    if (b === 56 && a !== 56) return 1;
    return a - b;
  });

  if (awakenIds.length > 0) {
    const summaryHtml = awakenIds.map(id =>
      `<span style="display:inline-flex; align-items:center; margin-right:6px; margin-bottom:4px; background:var(--bg-main); padding:2px 6px; border-radius:12px; border:1px solid var(--border-color); box-shadow:inset 0 1px 2px rgba(0,0,0,0.2);">
        <img src="${awakenIcon(id)}" title="${awakenName(id)}" style="width:16px;height:16px; margin-right:4px;"> ×<span style="font-weight:bold; margin-left:2px;">${awakenCounts[id]}</span>${baseSoulAdded[id] ? soulNoteHtml(baseSoulAdded[id]) : ''}
      </span>`
    ).join('');
    summaryContainer.innerHTML = `<div style="font-weight:bold; margin-bottom:6px; color:var(--text-main);"><span class="emoji">📊</span> 【ベース覚醒合計】</div><div style="display:flex; flex-wrap:wrap;">${summaryHtml}</div>`;
    summaryContainer.style.display = 'block';
  } else {
    summaryContainer.style.display = 'none';
  }

  container.style.display = 'block';
}

// --- STEP3: 事前アシストモンスター確認の更新 ---
function updateStep3PreAssistConfirmation() {
  const container = document.getElementById('step3-preassist-confirmation');
  const cardsContainer = document.getElementById('step3-preassist-cards-container');
  const awakenSummary = document.getElementById('step3-preassist-awaken-summary');
  const sbSummary = document.getElementById('step3-preassist-sb-summary');

  if (!container || !cardsContainer || !awakenSummary || !sbSummary) return;

  // 事前アシストが1つもなければ非表示
  const pinnedEntries = Object.entries(pinnedAssists);
  if (pinnedEntries.length === 0) {
    container.style.display = 'none';
    return;
  }

  // カードレンダリング
  cardsContainer.innerHTML = '';
  const allAssistAwakens = [];
  let totalSB = 0;
  let totalSbPlus = 0;
  let totalSbMinus = 0;
  let totalHaste = 0;
  let maxDelay = 0;
  let totalDelay = 0;
  let soulSbAdded = false; // ソウル系覚醒によるスキブ加算有無

  for (let i = 0; i < 6; i++) {
    const pinned = pinnedAssists[i];
    if (!pinned) continue;

    const base = baseMonsters[i];
    const attrs = (pinned.attributes || []).filter((a, idx) => a != null && (a > 0 || (idx === 0 && a === 0)));
    const types = (pinned.types || []).filter(t => t > 0);
    const awakens = getAllAwakens(pinned);
    const activeAwakens = getActiveAwakens(pinned);
    const skill = getSkillInfo(pinned);

    // 覚醒合計用
    if (hasAwakenAssist(pinned)) {
      allAssistAwakens.push(...activeAwakens);
    }

    // スキブ計算
    if (hasAwakenAssist(pinned)) {
      for (const a of (pinned.awakens || [])) {
        if (a === 21) totalSB++;
        if (a === 56) totalSbPlus++;
        if (a === 105) totalSbMinus++;
        // ソウル系覚醒（希望のソウル）: スキブ＋として加算
        const soulComps = SOUL_AWAKEN_COMPONENTS[a];
        if (soulComps) {
          totalSB += soulComps[21] || 0;
          totalSbPlus += soulComps[56] || 0;
          if (soulComps[21] || soulComps[56]) soulSbAdded = true;
        }
      }
    }

    // ヘイスト・遅延（スキル使用可能時のみ）
    if (slotConditions[i].skillUsable) {
      totalHaste += getHasteTurns(pinned);
      const d = getDelayTurns(pinned);
      totalDelay += d;
      if (d > maxDelay) maxDelay = d;
    }

    // コンパクトカード生成
    const card = document.createElement('div');
    card.className = 'compact-base-card';
    card.style.cssText = 'flex: 1 1 30%; min-width: 140px; background: var(--bg-card); border: 1px solid var(--accent-gold-dim); border-radius: 6px; padding: 6px; font-size: 0.75rem; box-shadow: 0 1px 3px rgba(0,0,0,0.1); display: flex; flex-direction: column; gap: 3px;';

    card.innerHTML = `
      <div style="font-weight: bold; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; border-bottom: 1px solid var(--border-color); padding-bottom: 2px; display: flex; align-items: center; gap: 8px;">
        ${getMonsterIconHtml(pinned.no)}
        <div style="display: flex; flex-direction: column;">
          <span style="color:var(--text-muted); font-size:0.65rem;">${getRoleName(i)}</span>
          ${base ? `<span style="font-size:0.65rem; color:var(--text-muted);"> (${base.name})</span>` : ''}
        </div>
      </div>
      <div style="margin-top:2px;">
        <span style="color:var(--accent-gold); font-size:0.65rem; margin-right:4px;">No.${pinned.no}</span>
        <span style="font-size:0.75rem;">${pinned.name}</span>
      </div>
      <div>
        ${attrs.map(a => `<img src="${attrIcon(a)}" title="${attrName(a)}" style="width:14px;height:14px;vertical-align:middle;">`).join('')}
        ${types.map(t => `<img src="${typeIcon(t)}" title="${typeName(t)}" style="width:14px;height:14px;vertical-align:middle;margin-left:2px;">`).join('')}
      </div>
      <div style="display:flex; flex-wrap:wrap; gap:1px;">
        ${awakens.map(a => `<img src="${awakenIcon(a)}" title="${awakenName(a)}" style="width:16px;height:16px;" class="${hasAwakenAssist(pinned) ? '' : 'disabled-awaken'}">`).join('')}
      </div>
      <div style="color:var(--text-main); line-height:1.3; background: var(--bg-main); padding: 4px; border-radius: 4px; border: 1px solid var(--border-color); margin-top: 2px;">
        ${skill ? `<div style="font-weight:bold; color:var(--accent-gold); margin-bottom:2px; font-size:0.72rem;">${skill.name} (CT:${skill.baseTurn}→${skill.minTurn})</div><div style="display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; text-overflow:ellipsis; font-size:0.7rem; color:var(--text-muted);">${skill.description || 'スキルなし'}</div>` : '<div style="color:var(--text-muted);">スキル情報なし</div>'}
      </div>
    `;
    cardsContainer.appendChild(card);
  }

  // 覚醒合計サマリー
  const rawAssistCounts = {};
  allAssistAwakens.forEach(id => {
    rawAssistCounts[id] = (rawAssistCounts[id] || 0) + 1;
  });
  // ソウル系覚醒の構成覚醒を加算（注記表示用に加算数も保持）
  const { counts: awakenCounts, soulAdded: assistSoulAdded } = expandSoulCounts(rawAssistCounts);

  const awakenIds = Object.keys(awakenCounts).map(Number);
  awakenIds.sort((a, b) => {
    if (a === 21 && b !== 21) return -1;
    if (b === 21 && a !== 21) return 1;
    if (a === 56 && b !== 56) return -1;
    if (b === 56 && a !== 56) return 1;
    return a - b;
  });

  if (awakenIds.length > 0) {
    const summaryHtml = awakenIds.map(id =>
      `<span style="display:inline-flex; align-items:center; margin-right:6px; margin-bottom:4px; background:var(--bg-main); padding:2px 6px; border-radius:12px; border:1px solid var(--border-color); box-shadow:inset 0 1px 2px rgba(0,0,0,0.2);">
        <img src="${awakenIcon(id)}" title="${awakenName(id)}" style="width:16px;height:16px; margin-right:4px;"> ×<span style="font-weight:bold; margin-left:2px;">${awakenCounts[id]}</span>${assistSoulAdded[id] ? soulNoteHtml(assistSoulAdded[id]) : ''}
      </span>`
    ).join('');
    awakenSummary.innerHTML = `<div style="font-weight:bold; margin-bottom:6px; color:var(--text-main);"><span class="emoji">📊</span> 【事前アシスト覚醒合計】</div><div style="display:flex; flex-wrap:wrap;">${summaryHtml}</div>`;
    awakenSummary.style.display = 'block';
  } else {
    awakenSummary.style.display = 'none';
  }

  // 実質スキブ数の計算・表示
  const netSB = Math.max(0, totalSB - totalSbMinus);
  const netSbPlusTurns = totalSbPlus * 2;
  const delayValue = delayAsSB ? maxDelay : 0;
  const effectiveSB = netSB + netSbPlusTurns + totalHaste + delayValue;

  sbSummary.innerHTML = `
    <div style="font-weight:bold; margin-bottom:6px; color:var(--text-main);"><span class="emoji">⚡</span> 【事前アシスト 実質スキブ数】</div>
    <div class="sb-breakdown" style="padding:0; border:none; box-shadow:none;">
      <div class="sb-row">スキブ覚醒: <span class="sb-val">${netSB}ターン</span></div>
      <div class="sb-row">SB+: <span class="sb-val">${totalSbPlus}個 (=${netSbPlusTurns}ターン)</span>${soulSbAdded ? soulNoteHtml() : ''}</div>
      <div class="sb-row">有効ヘイスト: <span class="sb-val">${totalHaste}ターン</span> <span style="color:var(--text-muted);font-size:0.72rem">(スキル使用可のスロットのみ)</span></div>
      <div class="sb-row">遅延: <span class="sb-val">最大${maxDelay}ターン (合計${totalDelay}ターン) ${delayAsSB ? '(加算あり)' : '(加算なし)'}</span></div>
      <div class="sb-total">実質スキブ合計: ${effectiveSB}ターン</div>
      ${isHasteCondActive() ? `<div class="sb-row">うちヘイスト判定値: <span class="sb-val">${getEffectiveHaste(totalHaste, maxDelay)}ターン</span> <span style="color:var(--text-muted);font-size:0.72rem">(条件: ${requiredHaste}ターン以上${delayAsSB ? '・遅延加算あり' : ''})</span></div>` : ''}
    </div>
  `;
  sbSummary.style.display = 'block';

  container.style.display = 'block';
}

// ==================== STEP 3: パーティ覚醒グリッド（全覚醒表示） ====================

function initPartyAwakensGrid() {
  const grid = document.getElementById('party-awakens-grid');
  grid.innerHTML = '';

  // SB系覚醒(21/56/105)を除外（下部の数値入力で管理するため）
  const allIds = getValidAwakenIds().filter(id => !PARTY_HIDDEN_AWAKEN_IDS.has(id));

  allIds.forEach(id => {
    const btn = document.createElement('div');
    btn.className = 'icon-btn';
    btn.title = awakenName(id);
    btn.dataset.id = id;
    btn.innerHTML = `<img src="${awakenIcon(id)}">`;

    // 廃止覚醒はグレーアウト表示（選択不可）
    if (isDeprecatedAwaken(id)) {
      btn.classList.add('deprecated-awaken-btn');
      btn.dataset.deprecated = '1';
      btn.title = `${awakenName(id)}（廃止）`;
      btn.addEventListener('contextmenu', (e) => e.preventDefault());
      grid.appendChild(btn);
      return;
    }

    btn.addEventListener('click', () => {
      partyRequiredAwakens[id] = (partyRequiredAwakens[id] || 0) + 1;
      updatePartyBadge(btn, id);
      updatePartyRequiredDisplay();
    });
    btn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (partyRequiredAwakens[id] > 0) {
        partyRequiredAwakens[id]--;
        if (partyRequiredAwakens[id] === 0) delete partyRequiredAwakens[id];
        updatePartyBadge(btn, id);
        updatePartyRequiredDisplay();
      }
    });
    grid.appendChild(btn);
  });

  document.getElementById('required-sb').addEventListener('change', (e) => { requiredSB = parseInt(e.target.value) || 0; updateHasteCondUI(); });
  document.getElementById('delay-as-sb').addEventListener('change', (e) => { delayAsSB = e.target.checked; updatePreAssistConfirmationSafe(); });
  // ヘイスト必要数条件
  document.getElementById('haste-cond-enabled').addEventListener('change', (e) => {
    hasteCondEnabled = e.target.checked;
    updateHasteCondUI();
  });
  document.getElementById('required-haste').addEventListener('change', (e) => {
    requiredHaste = Math.max(0, parseInt(e.target.value) || 0);
    e.target.value = requiredHaste;
    updateHasteCondUI();
  });
  // チームHP代用モード
  document.getElementById('team-hp-sub-enabled').addEventListener('change', (e) => {
    teamHpSubEnabled = e.target.checked;
    updateTeamHpSubUI();
  });
  const bindHpSubNum = (elId, setter, fallback, isInt) => {
    const el = document.getElementById(elId);
    if (!el) return;
    el.addEventListener('change', (e) => {
      let v = isInt ? parseInt(e.target.value) : parseFloat(e.target.value);
      if (isNaN(v) || v < 0 || (isInt && v <= 0)) v = fallback;
      setter(v);
      e.target.value = v;
      updateTeamHpSubUI();
    });
  };
  bindHpSubNum('team-hp-rate', v => { teamHpRate = v; }, 300000, true);
  bindHpSubNum('hp-up-value', v => { hpUpValue = v; }, 3000, true);
  bindHpSubNum('hp-sub-min-ratio', v => { hpSubMinRatio = v; }, 0.3, false);
  updateTeamHpSubUI();
}

// チームHP代用モードUIの表示切替・ベースごとのプレビュー表示
function updateTeamHpSubUI() {
  teamHpEquivCache = new Map(); // 設定変更時は換算キャッシュを破棄
  const sec = document.getElementById('team-hp-sub-section');
  if (sec) sec.style.display = teamHpSubEnabled ? 'block' : 'none';
  const info = document.getElementById('team-hp-sub-info');
  const preview = document.getElementById('team-hp-sub-preview');
  if (!teamHpSubEnabled) return;

  const unit = getTeamHpUnitValue();
  const needMult = unit > 0 && hpUpValue > 0 ? (hpSubMinRatio * unit / hpUpValue) : 0;
  if (info) {
    let txt = `チームHP強化1個の価値：${teamHpRate.toLocaleString()} × 5% = <b>${Math.round(unit).toLocaleString()}</b><br>`;
    txt += `計上対象：HP強化1個あたり${formatHpSubNum(hpSubMinRatio)}個分以上（＝ステータス倍率 ×${formatHpSubNum(needMult)} 以上のスロット）`;
    if (!(partyRequiredAwakens[TEAM_HP_AWAKEN_ID] > 0)) {
      txt += '<br><span style="color:var(--accent-red);">※ 必要覚醒に「チームHP強化」が指定されていないため、現在は無効です。</span>';
    }
    info.innerHTML = txt;
  }
  if (!preview) return;
  // ベースごとの倍率プレビュー（アシスト未定のため、条件付き倍率は「条件成立時」の値も併記）
  let html = '';
  for (let s = 0; s < 6; s++) {
    const base = baseMonsters[s];
    if (!base) continue;
    const aw = getBaseAwakensWithExtra(s);
    let fixed = 1;
    const parts = [];
    let cond = 1;
    const condParts = [];
    for (const id of aw) {
      if (id === RESONANCE_AWAKEN_ID || id === SELF_POWER_AWAKEN_ID) {
        cond *= getStatMultValue(id);
        condParts.push(`${awakenName(id)}×${getStatMultValue(id)}${id === RESONANCE_AWAKEN_ID ? '（共鳴条件を満たすアシストのみ）' : '（消滅アシストのみ）'}`);
      } else if (STAT_MULT_AWAKEN_DEFAULTS[id]) {
        fixed *= getStatMultValue(id);
        parts.push(`${awakenName(id)}×${getStatMultValue(id)}`);
      }
    }
    if (fixed <= 1 && cond <= 1) continue;
    const per = v => unit > 0 ? hpUpValue * v / unit : 0;
    const label = (v) => {
      const p = per(v);
      const ok = p + HP_SUB_EPS >= hpSubMinRatio;
      return `<span class="${ok ? 'hp-sub-ok' : 'hp-sub-ng'}">HP強化1個=${formatHpSubNum(p)}個分${ok ? '' : '（下限未満）'}</span>`;
    };
    html += `<div class="hp-sub-preview-row"><b>${getRoleName(s)}（${base.name}）</b>：`;
    html += `${parts.length ? parts.join('・') : '倍率なし'} → ${label(fixed)}`;
    if (cond > 1) html += `<br>　条件成立時：${condParts.join('・')} → 倍率×${formatHpSubNum(fixed * cond)} ${label(fixed * cond)}`;
    html += '</div>';
  }
  preview.innerHTML = html
    ? `<div class="field-label" style="margin-top:6px">ベース別の換算目安（アシスト側の全パラ・ソウルは含まない）</div>${html}`
    : '<div class="hint-text">ステータス倍率覚醒を持つベースが指定されていません（ベース未指定のスロットは倍率×1で計算します）。</div>';
}

// ヘイスト条件UIの表示切替・警告表示
function updateHasteCondUI() {
  const sec = document.getElementById('haste-cond-section');
  if (sec) sec.style.display = hasteCondEnabled ? 'block' : 'none';
  const warn = document.getElementById('haste-cond-warning');
  if (warn) warn.style.display = (hasteCondEnabled && requiredSB > 0 && requiredHaste > requiredSB) ? 'block' : 'none';
  updatePreAssistConfirmationSafe();
}

// 事前アシスト確認の再描画（関数が存在する場合のみ）
function updatePreAssistConfirmationSafe() {
  try { updateStep3PreAssistConfirmation(); } catch (e) { /* 無視 */ }
}

function updatePartyBadge(btn, id) {
  const ex = btn.querySelector('.count-badge');
  if (ex) ex.remove();
  const count = partyRequiredAwakens[id] || 0;
  if (count > 0) {
    const badge = document.createElement('span');
    badge.className = 'count-badge';
    badge.textContent = count;
    btn.appendChild(badge);
    btn.classList.add('selected');
  } else {
    btn.classList.remove('selected');
  }
}

function updatePartyRequiredDisplay() {
  // チームHP代用UIの有効/無効表示も追従させる
  if (typeof updateTeamHpSubUI === 'function') { try { updateTeamHpSubUI(); } catch (e) { /* 無視 */ } }
  const display = document.getElementById('party-required-display');
  const entries = Object.entries(partyRequiredAwakens).filter(([, c]) => c > 0);
  if (entries.length === 0) {
    display.innerHTML = '<span style="color:var(--text-muted);font-size:0.8rem">まだ指定されていません</span>';
    return;
  }
  display.innerHTML = entries.map(([id, cnt]) =>
    `<div class="condition-tag clickable-tag" data-id="${id}" style="cursor:pointer" title="クリックで1つ減らす"><img src="${awakenIcon(id)}" title="${awakenName(id)}">${awakenName(id)} ×${cnt}</div>`
  ).join('');

  // 選択解除のクリックイベント追加
  display.querySelectorAll('.clickable-tag').forEach(tag => {
    tag.addEventListener('click', () => {
      const id = parseInt(tag.dataset.id);
      if (partyRequiredAwakens[id] > 0) {
        partyRequiredAwakens[id]--;
        if (partyRequiredAwakens[id] === 0) delete partyRequiredAwakens[id];

        // グリッドのバッジ更新
        const gridBtn = document.querySelector(`#party-awakens-grid .icon-btn[data-id="${id}"]`);
        if (gridBtn) updatePartyBadge(gridBtn, id);

        updatePartyRequiredDisplay();
      }
    });
  });
}

// ==================== 最適化エンジン ====================

function stopOptimization() {
  stopRequested = true;
  pendingRecalc = false; // ユーザーが明示的に停止した場合は再計算予約もクリア
  const st = document.getElementById('progress-status');
  if (st) st.textContent = '計算を停止中...';
}

// 計算中は再計算を予約し、非計算中は即座に再計算を実行する安全な呼び出し
function safeRunOptimization() {
  if (isOptimizing) {
    pendingRecalc = true;
    showPendingRecalcNotice();
  } else {
    runOptimization();
  }
}

// 計算中に条件変更があった場合の通知表示
function showPendingRecalcNotice() {
  const st = document.getElementById('progress-status');
  if (!st) return;
  const currentText = st.textContent;
  // 既に通知が含まれている場合は追加しない
  if (currentText.includes('※')) return;
  st.textContent = currentText + ' ※条件変更あり：計算完了後に自動で再計算します';
}

function showProgressUI() {
  const rc = document.getElementById('result-container');
  const desc = document.getElementById('result-desc');
  const ps = document.getElementById('calc-progress-section');
  const st = document.getElementById('progress-status');
  const bar = document.getElementById('progress-bar-inner');
  if (rc) rc.innerHTML = '';
  if (desc) desc.textContent = '';
  if (ps) ps.style.display = 'block';
  if (st) st.textContent = '計算を開始しています...';
  if (bar) { bar.style.width = '0%'; }
}

function hideProgressUI() {
  const ps = document.getElementById('calc-progress-section');
  if (ps) ps.style.display = 'none';
}

function createBubbleEffect(btnRect) {
  const colors = ['#f0c040', '#ffffff', '#ff9900', '#f5d160'];
  for (let i = 0; i < 15; i++) {
    const bubble = document.createElement('div');
    bubble.className = 'bubble-particle';
    const size = 5 + Math.random() * 10;
    bubble.style.width = size + 'px';
    bubble.style.height = size + 'px';
    const startX = btnRect.left + btnRect.width * Math.random();
    const startY = btnRect.top + btnRect.height * Math.random();
    bubble.style.left = startX + 'px';
    bubble.style.top = startY + 'px';
    bubble.style.background = colors[Math.floor(Math.random() * colors.length)];
    document.body.appendChild(bubble);

    const angle = Math.random() * Math.PI * 2;
    const distance = 40 + Math.random() * 80;
    const endX = startX + Math.cos(angle) * distance;
    const endY = startY + Math.sin(angle) * distance;
    const duration = 500 + Math.random() * 400;

    bubble.animate([
      { transform: `translate(0, 0) scale(1)`, opacity: 1 },
      { transform: `translate(${Math.cos(angle) * distance * 0.7}px, ${Math.sin(angle) * distance * 0.7}px) scale(1.2)`, opacity: 0.8, offset: 0.6 },
      { transform: `translate(${endX - startX}px, ${endY - startY}px) scale(0)`, opacity: 0 }
    ], { duration: duration, easing: 'cubic-bezier(0.175, 0.885, 0.32, 1.275)' });
    setTimeout(() => bubble.remove(), duration);
  }
}

function triggerLiquidSearchAnimation(btnSearch) {
  return new Promise(resolve => {
    if (btnSearch.classList.contains('animating')) return resolve();

    const mockFab = document.getElementById('fab-recalc');
    const gooeyContainer = document.getElementById('gooey-container');
    if (!mockFab || !gooeyContainer) return resolve();

    const btnRect = btnSearch.getBoundingClientRect();
    const fabRect = mockFab.getBoundingClientRect();

    createBubbleEffect(btnRect);

    const btnText = btnSearch.querySelector('.btn-text');
    if (btnText) btnText.style.opacity = '0';
    btnSearch.style.background = 'transparent';
    btnSearch.style.boxShadow = 'none';
    btnSearch.classList.add('animating');
    gooeyContainer.innerHTML = '';

    const fabGooeyTarget = document.createElement('div');
    fabGooeyTarget.style.position = 'fixed';
    fabGooeyTarget.style.left = fabRect.left + 'px';
    fabGooeyTarget.style.top = fabRect.top + 'px';
    fabGooeyTarget.style.width = fabRect.width + 'px';
    fabGooeyTarget.style.height = fabRect.height + 'px';
    fabGooeyTarget.style.borderRadius = '50%';
    fabGooeyTarget.style.background = 'var(--gradient-gold)';
    fabGooeyTarget.style.zIndex = '1';
    gooeyContainer.appendChild(fabGooeyTarget);

    const liquidBlob = document.createElement('div');
    liquidBlob.className = 'liquid-blob';
    liquidBlob.style.width = btnRect.width + 'px';
    liquidBlob.style.height = btnRect.height + 'px';
    liquidBlob.style.left = btnRect.left + 'px';
    liquidBlob.style.top = btnRect.top + 'px';
    liquidBlob.style.borderRadius = '12px';
    liquidBlob.style.opacity = '1';
    gooeyContainer.appendChild(liquidBlob);

    const dropCount = 3;
    const drops = [];
    for (let i = 0; i < dropCount; i++) {
      const drop = document.createElement('div');
      drop.className = 'liquid-drop';
      drop.style.width = '30px';
      drop.style.height = '30px';
      drop.style.left = (btnRect.left + btnRect.width / 2 - 15) + 'px';
      drop.style.top = (btnRect.top + btnRect.height / 2 - 15) + 'px';
      drop.style.opacity = '1';
      gooeyContainer.appendChild(drop);
      drops.push(drop);
    }

    const startX = btnRect.left + btnRect.width / 2;
    const startY = btnRect.top + btnRect.height / 2;
    const startW = btnRect.width;
    const startH = btnRect.height;
    const endX = fabRect.left + fabRect.width / 2;
    const endY = fabRect.top + fabRect.height / 2;
    const angle = Math.atan2(endY - startY, endX - startX);

    let startTime = null;
    const duration = 750;
    const easeInOutCubic = (t) => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    const easeInExpo = (t) => t === 0 ? 0 : Math.pow(2, 10 * t - 10);

    function animateLiquid(timestamp) {
      if (!startTime) startTime = timestamp;
      let progress = (timestamp - startTime) / duration;
      if (progress > 1) progress = 1;

      let currentX = startX, currentY = startY, currentW = startW, currentH = startH;
      let scaleX = 1, scaleY = 1, br = 12;

      if (progress < 0.3) {
        const p = progress / 0.3;
        const ease = easeInOutCubic(p);
        br = 12 + ease * (startH / 2 - 12);
        currentW = startW * (1 - ease * 0.4);
        currentH = startH * (1 + ease * 0.2);
      } else {
        const p = (progress - 0.3) / 0.7;
        const ease = easeInExpo(p);
        currentX = startX + (endX - startX) * ease;
        currentY = startY + (endY - startY) * ease;
        br = startH / 2;
        currentW = startW * 0.6 * (1 - ease) + (fabRect.width * ease);
        currentH = startH * 1.2 * (1 - ease) + (fabRect.height * ease);
        const stretch = 1 + Math.sin(p * Math.PI) * 1.5;
        scaleX = stretch;
        scaleY = 1 / Math.sqrt(stretch);
      }

      liquidBlob.style.borderRadius = `${br}px`;
      liquidBlob.style.width = currentW + 'px';
      liquidBlob.style.height = currentH + 'px';
      liquidBlob.style.left = (currentX - currentW / 2) + 'px';
      liquidBlob.style.top = (currentY - currentH / 2) + 'px';

      if (progress >= 0.3) {
        liquidBlob.style.transform = `rotate(${angle}rad) scale(${scaleX}, ${scaleY})`;
      } else {
        liquidBlob.style.transform = `translate(0,0)`;
      }

      drops.forEach((drop, idx) => {
        const delay = 0.3 + (idx + 1) * 0.08;
        let dp = (progress - delay) / (1 - delay);
        if (dp < 0) dp = 0;
        if (dp > 1) dp = 1;
        const dease = easeInExpo(dp);
        const dx = startX + (endX - startX) * dease;
        const dy = startY + (endY - startY) * dease;
        const ds = 1 - Math.pow(dp, 2);
        drop.style.left = (dx - 15) + 'px';
        drop.style.top = (dy - 15) + 'px';
        drop.style.transform = `scale(${ds})`;
      });

      if (progress < 1) {
        requestAnimationFrame(animateLiquid);
      } else {
        liquidBlob.style.opacity = '0';
        drops.forEach(d => d.style.opacity = '0');
        setTimeout(() => {
          gooeyContainer.innerHTML = '';
          setTimeout(() => {
            btnSearch.style.display = '';
            btnSearch.classList.remove('animating');
            btnSearch.style.background = '';
            btnSearch.style.boxShadow = '';
            if (btnText) btnText.style.opacity = '1';
          }, 600);
          resolve();
        }, 50);
      }
    }
    requestAnimationFrame(animateLiquid);
  });
}

async function runOptimization(e) {
  const btnOptimize = document.getElementById('btn-optimize');
  const fabRecalcEl = document.getElementById('fab-recalc');

  // アニメーションの対象となるため先にFAB枠を表示しておく
  if (fabRecalcEl) {
    fabRecalcEl.style.display = 'block';
    void fabRecalcEl.offsetWidth; // 強制リフロー
  }

  if (btnOptimize && e && e.type === 'click') {
    await triggerLiquidSearchAnimation(btnOptimize);
  } else if (btnOptimize) {
    triggerPopEffect(btnOptimize);
  }

  const btn = document.getElementById('recalc-btn-el');
  const label = document.getElementById('recalc-label');
  const iconDefault = document.getElementById('recalc-icon-default');
  const iconLoading = document.getElementById('recalc-icon-loading');
  const iconStop = document.getElementById('recalc-icon-stop');

  // アニメーション: 縮小 (丸いアイコン化)
  if (btn) {
    btn.classList.add('mini');
    btn.classList.add('loading-state');
    btn.classList.remove('hint-state', 'stop-state');
    if (iconLoading) iconLoading.style.display = 'flex';
    if (iconDefault) iconDefault.style.display = 'none';
    if (iconStop) iconStop.style.display = 'none';
  }

  // 1.5秒後に「赤いボタンに変化＆展開」し、「計算停止はここをクリック」と表示
  setTimeout(() => {
    if (btn && btn.classList.contains('loading-state')) {
      btn.classList.remove('mini');
      btn.classList.add('hint-state');
      btn.classList.remove('loading-state');
      // アイコンの切り替えはCSS側でopacity制御されるため、display操作を最小限に
      if (iconLoading) iconLoading.style.display = 'none';
      if (iconStop) iconStop.style.display = 'flex';
      if (label) {
        label.textContent = '計算停止はここをクリック';
        // style.display = 'block' は初期化時にセット済みかCSSで制御
      }
    }
  }, 1500);

  // さらに2.5秒後（計4.0秒後）に、縮小し、ストップマークだけのアイコンに（連続性のあるアニメーション）
  setTimeout(() => {
    if (btn && btn.classList.contains('hint-state')) {
      btn.classList.remove('hint-state');
      btn.classList.add('mini');
      btn.classList.add('stop-state');
      // labelの非表示は、CSSの .mini .fab-label で opacity:0 と width:0 になるため、
      // 0.8sのtransitionの間、徐々に消えていく。
    }
  }, 4000);

  goToStep(4);
  stopRequested = false;
  dfsIterCount = 0;
  isOptimizing = true;
  pendingRecalc = false;
  showProgressUI();

  // 火力解除セクションを隠す
  const dpsSec = document.getElementById('dps-toggle-section');
  if (dpsSec) dpsSec.style.display = 'none';

  // リアルタイム表示用にresult-containerをクリア
  const rc = document.getElementById('result-container');
  if (rc) rc.innerHTML = '';
  const desc = document.getElementById('result-desc');
  if (desc) desc.textContent = '';

  // 少し待ってからUIが更新されるのを確認
  await new Promise(r => setTimeout(r, 30));

  try {
    const results = await optimize();
    hideProgressUI();
    resetRecalcBtn();
    isOptimizing = false;
    displayResults(results);

    // 計算中に条件変更があった場合、自動で再計算を実行
    if (pendingRecalc) {
      pendingRecalc = false;
      runOptimization();
    }
  } catch (err) {
    hideProgressUI();
    resetRecalcBtn();
    isOptimizing = false;
    console.error('Optimization error:', err);

    // 火力優先が原因で0件の場合の救済措置
    const hasDpsPriority = slotConditions.some(c => c.dpsPriority);
    if (hasDpsPriority) {
      showDpsToggleSection();
    }

    const rc2 = document.getElementById('result-container');
    if (rc2) {
      rc2.innerHTML = `<div class="empty-state"><div class="emoji-lg">⚠️</div><p>${err.message}</p></div>`;
    }

    // エラー時も条件変更があれば再計算
    if (pendingRecalc) {
      pendingRecalc = false;
      runOptimization();
    }
  }
}

function showDpsToggleSection() {
  const sec = document.getElementById('dps-toggle-section');
  const container = document.getElementById('dps-priority-toggles-container');
  if (!sec || !container) return;
  sec.style.display = 'block';
  container.innerHTML = '';

  slotConditions.forEach((c, i) => {
    if (c.dpsPriority) {
      const div = document.createElement('div');
      div.className = 'toggle-row';
      div.innerHTML = `
        <span class="toggle-label">${getRoleName(i)} の火力優先を解除</span>
        <label class="toggle-switch">
          <input type="checkbox" onchange="toggleDpsPriority(${i}, this.checked)">
          <span class="toggle-slider-fire"></span>
        </label>
      `;
      container.appendChild(div);
    }
  });
}

function toggleDpsPriority(slotIdx, isChecked) {
  // ONOFFを反転させて再計算
  slotConditions[slotIdx].dpsPriority = !isChecked;
  safeRunOptimization();
}

async function optimize() {
  const MAX_RETRIES = 6;
  let retryCount = 0;
  let currentBottleneck = null;
  const allSolutions = [];   // 全リトライを通じた累積された解（完全一致のみ）
  const seenUids = new Set(); // 重複排除用
  // チームHP代用: 設定・ベース変更を反映するため換算キャッシュをリセット
  teamHpEquivCache = new Map();
  const hpSubActive = isTeamHpSubActive();

  while (retryCount <= MAX_RETRIES) {
    if (stopRequested) break;

    const slotCandidates = [];
    const bottleneckTracker = { sb: 0, haste: 0, awakens: {} };

    // 0. 固定スロット数に応じて候補上限を動的に設定
    const pinnedCount = Object.keys(pinnedAssists).length;
    const unpinnedCount = 6 - pinnedCount;
    let candidateLimit;
    if (unpinnedCount <= 1) candidateLimit = 200;
    else if (unpinnedCount <= 2) candidateLimit = 150;
    else if (unpinnedCount <= 3) candidateLimit = 100;
    else if (unpinnedCount <= 4) candidateLimit = 80;
    else candidateLimit = 60;

    // リトライ判定: 拡張
    // フィードバックに基づき、リトライごとに候補数を+100ずつ加算（累進的）
    if (retryCount > 0) {
      candidateLimit += retryCount * 100;
    }

    // 1. ベースモンスターによる初期状態の集計
    // ★ SB計算はアシストのみで判定するため initialSB = 0
    const initialAwakens = {};
    let initialSB = 0; // アシストのみでSBを集計するので0から開始
    baseMonsters.forEach((b, idx) => {
      if (!b) return;
      // ベースの覚醒はinitialAwakensに含める（覚醒条件判定用）
      // 超覚醒/シンクロ覚醒も含めて集計
      const aw = getBaseAwakensWithExtra(idx);
      aw.forEach(id => {
        if (id === 0 || id === 49) return;
        initialAwakens[id] = (initialAwakens[id] || 0) + 1;
      });
    });

    // 1.5. 固定スロットのSB貢献を事前計算し、残りのSB不足を算出
    let pinnedSB = 0;
    let pinnedHaste = 0;
    let pinnedMaxDelay = 0;
    let pinnedHpSub = 0; // 固定アシストのチームHP換算値
    const pinnedAwakens = {};
    for (const [slotIdx, monster] of Object.entries(pinnedAssists)) {
      pinnedSB += getMonsterSB(monster);
      const idx = parseInt(slotIdx);
      pinnedHpSub += getTeamHpEquiv(idx, monster);
      if (slotConditions[idx].skillUsable) {
        pinnedSB += getHasteTurns(monster);
        if (delayAsSB) pinnedSB += getDelayTurns(monster);
        // ヘイスト条件用
        pinnedHaste += getHasteTurns(monster);
        pinnedMaxDelay = Math.max(pinnedMaxDelay, getDelayTurns(monster));
      }
      // 固定アシストの覚醒を集計（充足度判定用）
      // 消滅アシストの場合は付与覚醒を使用
      getEffectiveAwakensForSearch(monster).forEach(id => {
        pinnedAwakens[id] = (pinnedAwakens[id] || 0) + 1;
      });
    }
    const remainingSBNeeded = Math.max(0, requiredSB - pinnedSB);
    // ヘイスト条件の残り必要数（条件OFF時は0）
    const remainingHasteNeeded = isHasteCondActive() ? Math.max(0, requiredHaste - getEffectiveHaste(pinnedHaste, pinnedMaxDelay)) : 0;

    // 2. パーティの要求覚醒に基づき、候補全体での「希少性」を算出
    const awakenScarcity = calculateAwakenScarcity();

    // SB枠サイズ: SB不足が大きいほど多くのSB候補を確保
    const sbSlotSize = remainingSBNeeded > 10 ? 20 : (remainingSBNeeded > 5 ? 15 : 10);

    for (let i = 0; i < 6; i++) {
      const raw = filterCandidatesForSlot(i);
      if (raw.length === 0) {
        const base = baseMonsters[i];
        throw new Error(`${getRoleName(i)}${base ? `(${base.name})` : ''}に条件を満たすアシストがありません。条件を緩めてください。`);
      }

      // 検索モードに応じて候補制限を切替
      // searchModeFast=false（じっくり検索）: 候補制限なしの全数探索
      // searchModeFast=true（高速検索）: スコアリングで候補を絞り込み
      if (!searchModeFast && unpinnedCount <= 3) {
        slotCandidates.push(raw);
      } else {
        // 通常モード: スコアリングで候補を絞り込み
        raw.forEach(m => { m._score = scoreMonsterWithScarcity(m, i, awakenScarcity, pinnedAwakens, remainingSBNeeded, currentBottleneck, remainingHasteNeeded, pinnedHpSub); });

        const selectedMap = new Map();

        raw.sort((a, b) => b._score - a._score);
        raw.slice(0, 20).forEach(m => selectedMap.set(m.no, m));

        const sbSorted = [...raw].sort((a, b) => {
          const sba = getMonsterSB(a) + (slotConditions[i].skillUsable ? getHasteTurns(a) : 0);
          const sbb = getMonsterSB(b) + (slotConditions[i].skillUsable ? getHasteTurns(b) : 0);
          return sbb - sba || b._score - a._score;
        });
        sbSorted.slice(0, sbSlotSize).forEach(m => selectedMap.set(m.no, m));

        // SB閾値候補: 残りSB不足に貢献できるモンスターを無条件で追加
        if (remainingSBNeeded > 0 && !pinnedAssists[i]) {
          const sbThreshold = Math.max(2, Math.ceil(remainingSBNeeded / Math.max(1, unpinnedCount)));
          raw.filter(m => {
            const sb = getMonsterSB(m) + (slotConditions[i].skillUsable ? getHasteTurns(m) : 0);
            return sb >= sbThreshold;
          }).forEach(m => selectedMap.set(m.no, m));
        }

        // ヘイスト条件ON時: ヘイスト（+遅延）持ちの候補を確保
        if (remainingHasteNeeded > 0 && !pinnedAssists[i] && slotConditions[i].skillUsable) {
          const hasteOf = (m) => getHasteTurns(m) + (delayAsSB ? getDelayTurns(m) : 0);
          const hasteSorted = raw.filter(m => hasteOf(m) > 0).sort((a, b) => {
            return hasteOf(b) - hasteOf(a) || b._score - a._score;
          });
          hasteSorted.slice(0, sbSlotSize).forEach(m => selectedMap.set(m.no, m));
          // 残り必要数に単独で大きく貢献できる候補は無条件で追加
          const hasteThreshold = Math.max(2, Math.ceil(remainingHasteNeeded / Math.max(1, unpinnedCount)));
          hasteSorted.filter(m => hasteOf(m) >= hasteThreshold).forEach(m => selectedMap.set(m.no, m));
        }

        const hpSorted = [...raw].sort((a, b) => {
          const hpa = getEffectiveAwakensForSearch(a).filter(aw => aw === 46).length;
          const hpb = getEffectiveAwakensForSearch(b).filter(aw => aw === 46).length;
          return hpb - hpa || b._score - a._score;
        });
        hpSorted.slice(0, 5).forEach(m => selectedMap.set(m.no, m));

        // チームHP代用枠: HP強化の換算値が高い候補を確保（計上下限を満たすもののみ）
        if (hpSubActive && !pinnedAssists[i]) {
          const target46 = partyRequiredAwakens[TEAM_HP_AWAKEN_ID] || 0;
          const have46 = getRequiredHave(TEAM_HP_AWAKEN_ID, pinnedAwakens, pinnedHpSub);
          if (!isHaveEnough(have46, target46)) {
            raw.filter(m => getTeamHpEquiv(i, m) > 0)
              .sort((a, b) => getTeamHpEquiv(i, b) - getTeamHpEquiv(i, a) || b._score - a._score)
              .slice(0, 5)
              .forEach(m => selectedMap.set(m.no, m));
          }
        }

        // 未充足の要求覚醒のみ専門家枠を確保
        for (const id of Object.keys(partyRequiredAwakens)) {
          const aid = parseInt(id);
          const fulfilled = getRequiredHave(aid, pinnedAwakens, pinnedHpSub); // 上位互換・ソウル加算・HP代用込み
          const target = partyRequiredAwakens[aid];
          if (isHaveEnough(fulfilled, target)) continue; // 既に固定アシストで充足済み → スキップ
          const specialists = raw
            .filter(m => getVirtualCount(aid, getEffectiveAwakensForSearch(m)) > 0)
            .sort((a, b) => {
              const ca = getVirtualCount(aid, getEffectiveAwakensForSearch(a));
              const cb = getVirtualCount(aid, getEffectiveAwakensForSearch(b));
              return cb - ca || b._score - a._score;
            })
            .slice(0, 2);
          specialists.forEach(m => selectedMap.set(m.no, m));
        }

        let finalRaw = Array.from(selectedMap.values());
        finalRaw.sort((a, b) => b._score - a._score);
        slotCandidates.push(finalRaw.slice(0, candidateLimit));
      }
    }

    const searchOrder = [0, 1, 2, 3, 4, 5].sort((a, b) => slotCandidates[a].length - slotCandidates[b].length);

    // 全組み合わせ数を算出（進捗計算用）
    let totalCombinations = 1;
    for (let i = 0; i < 6; i++) totalCombinations *= slotCandidates[i].length;

    // runDFS を呼び出し。発見済みの解とUIDリストを渡す
    await runDFS(slotCandidates, searchOrder, initialAwakens, initialSB, totalCombinations, retryCount, currentBottleneck, bottleneckTracker, allSolutions, seenUids);

    // 完全一致候補が累積で30件以上見つかった場合、あるいはユーザーが停止した場合は終了
    if (allSolutions.length >= 30 || stopRequested) {
      return allSolutions;
    }

    // 0件だった場合、または30件に満たない場合、ボトルネックを解析して次のリトライへ
    let maxFailCount = bottleneckTracker.sb;
    let nextBottleneck = 'sb';
    // ヘイスト条件がボトルネックの場合
    if ((bottleneckTracker.haste || 0) > maxFailCount) {
      maxFailCount = bottleneckTracker.haste;
      nextBottleneck = 'haste';
    }
    for (const [aid, count] of Object.entries(bottleneckTracker.awakens)) {
      if (count > maxFailCount) {
        maxFailCount = count;
        nextBottleneck = aid;
      }
    }

    currentBottleneck = maxFailCount > 0 ? nextBottleneck : 'sb';
    retryCount++;
  } // end while loop

  // リトライを使い切っても1件も見つからなかった場合
  if (allSolutions.length === 0) {
    throw new Error('条件を満たす組み合わせが見つかりませんでした。検索範囲を最大まで拡張しましたが解がありません。条件を緩和してください。');
  }

  return allSolutions;
}

function getBottleneckName(b) {
  if (b === 'sb') return 'スキルブースト';
  if (b === 'haste') return 'ヘイスト';
  const name = awakenNames[b];
  return name ? name : '特定覚醒';
}

/**
 * 要求覚醒の「希少性」を候補モンスター全体から算出
 */
function calculateAwakenScarcity() {
  const scarcity = {};
  const totalPool = assistMonsters.length;
  for (const id of Object.keys(partyRequiredAwakens)) {
    const aid = parseInt(id);
    const count = assistMonsters.filter(m => getVirtualCount(aid, getEffectiveAwakensForSearch(m)) > 0).length;
    // 少ないほど1に近い重み (0.1 ~ 1.0)
    scarcity[aid] = Math.max(0.1, 1 - (count / totalPool));
  }
  return scarcity;
}

// 「上限あり」覚醒ID（耐性・ドロ強等: 充足後は無駄）
const CAPPED_AWAKEN_IDS = new Set([
  11, 12, 13, 68, 69, 70,         // 暗闇/お邪魔/毒耐性 及び +版
  54, 55,                          // 雲/操作不可耐性
  28,                              // 封印耐性
  14, 15,                          // スキルバインド/覚醒無効回復
  99, 100, 101, 102, 103, 104,     // ドロップ強化+（火/水/木/光/闇/回復）
  19, 16, 17, 29, 30, 18,         // ドロップ強化（通常版）
  62,                              // スキル遅延耐性
  63,                              // 防御貫通
]);

/**
 * 固定アシストの充足度と覚醒タイプ別分類を加味したスコアリング
 * @param {Object} fulfilledAwakens - 固定アシストが既に提供している覚醒カウント
 * @param {number} remainingSBNeeded - 固定スロットのSBを差し引いた残りの必要SB
 */
function scoreMonsterWithScarcity(monster, slotIdx, scarcityMap, fulfilledAwakens, remainingSBNeeded, bottleneck = null, remainingHasteNeeded = 0, fulfilledHpSub = 0) {
  let score = 0;
  const active = getEffectiveAwakensForSearch(monster);
  // チームHP代用: この候補のHP換算値（代用モードOFF時は0）
  const hpEquiv = getTeamHpEquiv(slotIdx, monster);

  // ボトルネック特化ボーナス加点
  if (bottleneck) {
    if (bottleneck === 'sb') {
      const sb = getMonsterSB(monster) + (slotConditions[slotIdx].skillUsable ? getHasteTurns(monster) + (delayAsSB ? getDelayTurns(monster) : 0) : 0);
      if (sb > 0) score += sb * 5000;
    } else if (bottleneck === 'haste') {
      // ヘイスト条件がボトルネック: ヘイスト（+遅延）持ちを最優先
      const h = slotConditions[slotIdx].skillUsable ? getHasteTurns(monster) + (delayAsSB ? getDelayTurns(monster) : 0) : 0;
      if (h > 0) score += h * 5000;
    } else {
      const aid = parseInt(bottleneck);
      if (getRequiredHave(aid, active, hpEquiv) > 0) {
        score += 10000; // 該当の不足覚醒を持つ候補を最優先
      }
    }
  }
  const cond = slotConditions[slotIdx];
  const base = baseMonsters[slotIdx];

  // パーティ必要覚醒の充足（固定アシストで既に満たした分を差し引いて判定）
  for (const [id, target] of Object.entries(partyRequiredAwakens)) {
    const aid = parseInt(id);
    // チームHPはHP強化の代用分を加算（本物のチームHPを優先するため代用分は0.9倍で評価）
    const countInMonster = aid === TEAM_HP_AWAKEN_ID
      ? getVirtualCount(aid, active) + hpEquiv * 0.9
      : getVirtualCount(aid, active);
    const have = getRequiredHave(aid, fulfilledAwakens, fulfilledHpSub); // 上位互換・ソウル加算・HP代用込み
    const needed = Math.max(0, target - have);

    // 不足している覚醒にのみ高得点
    score += Math.min(countInMonster, needed) * 1000;

    // 「上限なし」覚醒（火力・HP・回復等）: 充足後も追加が有利
    if (!CAPPED_AWAKEN_IDS.has(aid) && countInMonster > needed) {
      score += (countInMonster - needed) * 100; // 充足超過分も加点（控えめ）
    }

    // 希少性ボーナス（不足している場合のみ）
    if (needed > 0 && countInMonster > 0 && scarcityMap[aid]) {
      score += scarcityMap[aid] * 500;
    }
  }

  // 火力覚醒評価（火力優先フラグ時に大幅加点）
  const dpsWeight = cond.dpsPriority ? 80 : 5;
  for (const a of active) {
    if (selectedDpsAwakens.has(a)) score += dpsWeight;
    if (a === 106 && !baseHasLevitation(base)) {
      score += cond.dpsPriority ? 400 : 80;
    }
  }

  // チームHP / チーム回復（常に有利なので無条件加点）
  score += active.filter(a => a === 46).length * 40;
  score += active.filter(a => a === 47).length * 25;

  // SB（残SB不足に応じて重み付けを動的に増加）
  const sbNeeded = remainingSBNeeded || 0;
  const sbWeight = sbNeeded > 0 ? Math.max(50, sbNeeded * 50) : (requiredSB > 0 ? Math.max(50, requiredSB * 20) : 50);
  const monsterSB = getMonsterSB(monster);
  score += monsterSB * sbWeight;
  if (sbNeeded > 0 && monsterSB >= 2) {
    score += monsterSB * 300;
  }
  if (cond.skillUsable) {
    const hasteSB = getHasteTurns(monster);
    const delaySB = getDelayTurns(monster);
    score += hasteSB * (sbNeeded > 0 ? 100 : 30);
    score += delaySB * (sbNeeded > 0 ? 80 : 20);
    // ヘイスト条件の不足分がある場合は追加加点
    if (remainingHasteNeeded > 0) {
      const h = hasteSB + (delayAsSB ? delaySB : 0);
      score += Math.min(h, remainingHasteNeeded) * 800;
    }
  }

  return score;
}

/**
 * 枝刈り付き深さ優先探索 (DFS) - 非同期版
 * @param {Array} slotCandidates - 各スロットの候補モンスターリスト
 * @param {Array} searchOrder - 探索順序
 * @param {Object} initialAwakens - ベースモンスターから得られる初期覚醒カウント
 * @param {number} initialSB - 初期SB（アシストのみなので0）
 * @param {number} totalCombinations - 全組み合わせ数（進捗計算用）
 */
async function runDFS(slotCandidates, searchOrder, initialAwakens, initialSB, totalCombinations, retryCount = 0, currentBottleneck = null, bottleneckTracker = null, globalBestSolutions = [], globalSeenUids = new Set()) {
  const MAX_RESULTS = 30;
  dfsIterCount = 0;
  const YIELD_INTERVAL = 3000; // N反復ごとにUIに制御を返す

  // 完全一致解はリトライ間で共有するため引数を使用
  const fullMatchSolutions = globalBestSolutions;
  // 各リトライ内でのスコア上位解（条件未達成含む、fallback用）
  const bestSolutions = []; 

  // 枝刈り用の残り「探索ステップ」での最大提供可能量
  const maxRemains = Array.from({ length: 7 }, () => ({ awakens: {}, sb: 0, haste: 0, hpSub: 0 }));
  for (let d = 5; d >= 0; d--) {
    const slotIdx = searchOrder[d];
    const prev = maxRemains[d + 1];
    const current = { awakens: { ...prev.awakens }, sb: prev.sb, haste: prev.haste, hpSub: prev.hpSub };
    let maxSlotSB = 0;
    let maxSlotHaste = 0; // ヘイスト条件枝刈り用（遅延加算ONなら遅延も含めた上限）
    let maxSlotHpSub = 0; // チームHP代用の枝刈り用（スロット内のHP換算最大値）
    const slotAwakensMax = {};
    slotCandidates[slotIdx].forEach(m => {
      const sb = getMonsterSB(m) + (slotConditions[slotIdx].skillUsable ? getHasteTurns(m) + (delayAsSB ? getDelayTurns(m) : 0) : 0);
      if (sb > maxSlotSB) maxSlotSB = sb;
      const h = slotConditions[slotIdx].skillUsable ? getHasteTurns(m) + (delayAsSB ? getDelayTurns(m) : 0) : 0;
      if (h > maxSlotHaste) maxSlotHaste = h;
      const hs = getTeamHpEquiv(slotIdx, m);
      if (hs > maxSlotHpSub) maxSlotHpSub = hs;
      const act = getEffectiveAwakensForSearch(m);
      const counts = {};
      act.forEach(a => counts[a] = (counts[a] || 0) + 1);
      for (const [aid, c] of Object.entries(counts)) {
        if (!slotAwakensMax[aid] || c > slotAwakensMax[aid]) slotAwakensMax[aid] = c;
      }
    });
    current.sb += maxSlotSB;
    current.haste += maxSlotHaste;
    current.hpSub += maxSlotHpSub;
    for (const [aid, c] of Object.entries(slotAwakensMax)) {
      current.awakens[aid] = (current.awakens[aid] || 0) + c;
    }
    maxRemains[d] = current;
  }

  // リアルタイム表示用: 完全一致結果を即座にUIに追加
  function addRealtimeResult(solution) {
    const rc = document.getElementById('result-container');
    const st = document.getElementById('progress-status');
    if (st) {
      let statusText = `計算中... 完全一致 ${fullMatchSolutions.length}件 発見`;
      if (pendingRecalc) statusText += ' ※条件変更あり：計算完了後に自動で再計算します';
      if (retryCount > 0) statusText = `検索拡大(${retryCount}回目): 完全一致 ${fullMatchSolutions.length}件 発見`;
      st.textContent = statusText;
    }
    if (!rc) return;
    const card = buildResultCard(solution, fullMatchSolutions.length - 1, true);
    rc.appendChild(card);
    bindCardEvents(card, solution, fullMatchSolutions.length - 1);
  }

  // 非同期 solve
  async function solve(depth, currentPicks, currentAwakens, currentAssistAwakens, currentSB, currentMaxDelay, currentScore, currentHaste = 0, currentHpSub = 0) {
    if (stopRequested) return;

    if (depth === 6) {
      dfsIterCount++;

      // UI更新タイミング
      if (dfsIterCount % YIELD_INTERVAL === 0) {
        const progress = Math.min(99, (dfsIterCount / totalCombinations) * 100);
        const bar = document.getElementById('progress-bar-inner');
        const st = document.getElementById('progress-status');
        if (bar) bar.style.width = `${progress.toFixed(1)}%`;
        if (st) {
          if (retryCount > 0) st.textContent = `検索拡大(${retryCount}回目): ${progress.toFixed(1)}% ... 【${getBottleneckName(currentBottleneck)}】優先 (完全一致 ${fullMatchSolutions.length}件)`;
          else st.textContent = `計算中... ${progress.toFixed(1)}% (完全一致 ${fullMatchSolutions.length}件)`;
        }
        await new Promise(r => setTimeout(r, 0));
      }

      if (!checkRequirementsMet(currentAssistAwakens, currentSB + (delayAsSB ? currentMaxDelay : 0), currentHpSub)) return;
      // ヘイスト必要数条件（OFF時は常に通過）
      if (!isHasteRequirementMet(currentHaste, currentMaxDelay)) return;

      const solution = {
        picks: Array.from({ length: 6 }),
        awakenCounts: { ...currentAwakens },
        assistAwakenCounts: { ...currentAssistAwakens },
        score: currentScore,
        sbTotal: currentSB,
        maxDelay: currentMaxDelay,
        hasteTotal: currentHaste,
        hpSubTotal: currentHpSub // チームHP代用の換算合計（代用モードOFF時は0）
      };
      currentPicks.forEach(p => {
        solution.picks[p.slotIdx] = p.monster;
      });

      // 重複チェック: モンスターNoの組み合わせ（ソート済み）をUIDとする
      const uid = solution.picks.map(p => p.no).sort((a, b) => a - b).join('-');
      if (globalSeenUids.has(uid)) return;

      // 暫定ベスト（不完全一致含む）への追加
      bestSolutions.push(solution);
      bestSolutions.sort((a, b) => b.score - a.score);
      if (bestSolutions.length > MAX_RESULTS) bestSolutions.pop();

      // 完全一致ならリアルタイム表示
      if (isFullyMetDirect(solution)) {
        globalSeenUids.add(uid);
        fullMatchSolutions.push(solution);
        addRealtimeResult(solution);
        // 合計30件以上で自動停止
        if (fullMatchSolutions.length >= 30) {
          stopRequested = true;
          const st2 = document.getElementById('progress-status');
          if (st2) st2.textContent = `候補が多数見つかりました（${fullMatchSolutions.length}件）。計算を停止します。条件を絞り込んでください。`;
        }
      }
      return;
    }

    // 枝刈り
    if (!canPotentiallyMeetRequirements(depth, currentAwakens, currentSB, maxRemains, bottleneckTracker, currentHaste, currentMaxDelay, currentHpSub)) return;

    const slotIdx = searchOrder[depth];
    // 同種採用の制御
    const usedCounts = {};
    currentPicks.forEach(p => { usedCounts[p.monster.no] = (usedCounts[p.monster.no] || 0) + 1; });
    for (const m of slotCandidates[slotIdx]) {
      if (stopRequested) return;
      const currentCount = usedCounts[m.no] || 0;
      if (!allowDuplicateAssists) {
        if (currentCount >= 1) continue;
      } else {
        const limit = monsterDupLimits[m.no] !== undefined ? monsterDupLimits[m.no] : duplicateMaxCount;
        if (currentCount >= limit) continue;
      }

      // 浅い部分で定期的にUIへ
      if (depth <= 1) {
        dfsIterCount++;
        if (dfsIterCount % YIELD_INTERVAL === 0) {
          const progress = Math.min(99, (dfsIterCount / totalCombinations) * 100);
          const bar = document.getElementById('progress-bar-inner');
          const st = document.getElementById('progress-status');
          if (bar) bar.style.width = `${progress.toFixed(1)}%`;
          if (st) {
            if (retryCount > 0) st.textContent = `検索拡大(${retryCount}回目): ${progress.toFixed(1)}% ... 【${getBottleneckName(currentBottleneck)}】優先 (完全一致 ${fullMatchSolutions.length}件)`;
            else st.textContent = `計算中... ${progress.toFixed(1)}% (完全一致 ${fullMatchSolutions.length}件)`;
          }
          await new Promise(r => setTimeout(r, 0));
        }
      }

      const nextAwakens = { ...currentAwakens };
      const nextAssistAwakens = { ...currentAssistAwakens };
      const active = getEffectiveAwakensForSearch(m);
      let monsterScore = 0;

      const awakenCounts = {};
      active.forEach(a => { awakenCounts[a] = (awakenCounts[a] || 0) + 1; });

      for (const [aStr, count] of Object.entries(awakenCounts)) {
        const a = parseInt(aStr);
        const cap = getAwakenCap(a);
        const currentCount = currentAwakens[a] || 0;
        const addCount = Math.min(count, Math.max(0, cap - currentCount));
        nextAwakens[a] = currentCount + addCount;
        // アシスト専用カウントも更新
        nextAssistAwakens[a] = (currentAssistAwakens[a] || 0) + count;
        const overCount = count - addCount;

        for (let k = 0; k < addCount; k++) {
          // 上位互換含めた仮想カウントで充足貢献を判定
          const tempCounts = { ...nextAwakens };
          tempCounts[a] = currentCount + k + 1;
          const isNeeded = Object.entries(partyRequiredAwakens).some(([rid, target]) => {
            const rAid = parseInt(rid);
            // 上位/下位互換・5色ドロ強・ソウル構成覚醒の関係をチェック
            if (!isAwakenRelatedTo(rAid, a)) return false;
            return getVirtualCount(rAid, tempCounts) <= target;
          });
          if (isNeeded) {
            monsterScore += 2000;
          }
          if (selectedDpsAwakens.has(a)) {
            monsterScore += slotConditions[slotIdx].dpsPriority ? 200 : 20;
          }
          if (a === 106 && !baseHasLevitation(baseMonsters[slotIdx])) {
            monsterScore += slotConditions[slotIdx].dpsPriority ? 500 : 150;
          }
        }
        monsterScore += overCount * 1;
      }

      monsterScore += (awakenCounts[46] || 0) * 20;

      // チームHP代用: HP強化の換算分を累積し、不足を埋める分だけ加点（本物のチームHP=2000より控えめ）
      const hpSubAdd = getTeamHpEquiv(slotIdx, m);
      const nextHpSub = currentHpSub + hpSubAdd;
      if (hpSubAdd > 0) {
        const target46 = partyRequiredAwakens[TEAM_HP_AWAKEN_ID] || 0;
        const remain46 = target46 - getRequiredHave(TEAM_HP_AWAKEN_ID, nextAssistAwakens, currentHpSub);
        if (remain46 > 0) monsterScore += Math.min(hpSubAdd, remain46) * 1800;
      }

      monsterScore += getMonsterSB(m) * 50;
      let nextSB = currentSB + getMonsterSB(m);
      let nextMaxDelay = currentMaxDelay;
      let nextHaste = currentHaste;
      if (slotConditions[slotIdx].skillUsable) {
        nextSB += getHasteTurns(m);
        nextHaste += getHasteTurns(m);
        monsterScore += getHasteTurns(m) * 30;
        monsterScore += getDelayTurns(m) * 20;
        nextMaxDelay = Math.max(currentMaxDelay, getDelayTurns(m));
      }

      // ヘイスト条件の不足を埋める候補を加点
      if (isHasteCondActive()) {
        const effNextHaste = getEffectiveHaste(nextHaste, nextMaxDelay);
        const effCurHaste = getEffectiveHaste(currentHaste, currentMaxDelay);
        if (effCurHaste < requiredHaste) {
          monsterScore += (Math.min(effNextHaste, requiredHaste) - effCurHaste) * 100;
        }
      }

      const effectiveNextSB = nextSB + (delayAsSB ? nextMaxDelay : 0);
      const effectiveCurrentSB = currentSB + (delayAsSB ? currentMaxDelay : 0);
      if (effectiveNextSB < requiredSB) {
        monsterScore += (effectiveNextSB - effectiveCurrentSB) * 100;
      }

      // アシストボーナス加点: ベースの主属性とアシストの主属性が一致、またはアシストが無属性の場合
      const baseMon = baseMonsters[slotIdx];
      if (baseMon && m.attributes) {
        const baseAttr = (baseMon.attributes || [])[0];
        const assistAttr = (m.attributes || [])[0];
        if (baseAttr != null && (assistAttr === 0 || assistAttr === baseAttr)) {
          monsterScore += 15;
        }
      }

      await solve(depth + 1, [...currentPicks, { slotIdx, monster: m }], nextAwakens, nextAssistAwakens, nextSB, nextMaxDelay, currentScore + monsterScore, nextHaste, nextHpSub);
    }
  }

  await solve(0, [], { ...(initialAwakens || {}) }, {}, initialSB || 0, 0, 0);

  // 完了時にプログレスバーを100%に
  const bar = document.getElementById('progress-bar-inner');
  if (bar) bar.style.width = '100%';
  const st = document.getElementById('progress-status');
  if (st) st.textContent = stopRequested ? `計算を停止しました (完全一致 ${fullMatchSolutions.length}件)` : `計算完了 (完全一致 ${fullMatchSolutions.length}件)`;

  return bestSolutions;
}

function getAwakenCap(id) {
  // 耐性
  if ([11, 12, 13, 68, 69, 70].includes(id)) return 100; // 実際には内部で+換算が必要だが簡易化
  if ([54, 55].includes(id)) return 1;
  if (id === 28) return 5;
  if (id >= 99 && id <= 104) return 2;
  return 99;
}

function checkRequirementsMet(awakens, sb, hpSub = 0) {
  for (const [id, target] of Object.entries(partyRequiredAwakens)) {
    const aid = parseInt(id);
    // 上位互換マッチング対応: getVirtualCountで仮想カウント（チームHPは代用分を加算）
    const have = getRequiredHave(aid, awakens, hpSub);
    if (!isHaveEnough(have, target)) return false;
  }
  if (requiredSB > 0 && sb < requiredSB) return false;
  return true;
}

function canPotentiallyMeetRequirements(slot, currentAwakens, currentSB, maxRemains, bottleneckTracker = null, currentHaste = 0, currentMaxDelay = 0, currentHpSub = 0) {
  const remain = maxRemains[slot];
  for (const [id, target] of Object.entries(partyRequiredAwakens)) {
    const aid = parseInt(id);
    // 上位互換マッチング対応（チームHPは代用分の現在値＋残りスロット上限を加算）
    const currentHave = getRequiredHave(aid, currentAwakens, currentHpSub);
    const potentialMax = getRequiredHave(aid, remain.awakens, remain.hpSub || 0);

    if (!isHaveEnough(currentHave + potentialMax, target)) {
      if (bottleneckTracker) bottleneckTracker.awakens[aid] = (bottleneckTracker.awakens[aid] || 0) + 1;
      return false;
    }
  }

  // SB枝刈り (DFSにmaxDelayを渡していないので少し甘めに判定)
  if (currentSB + remain.sb + 5 < requiredSB) {
    if (bottleneckTracker) bottleneckTracker.sb++;
    return false; // 5は最大遅延の猶予
  }

  // ヘイスト条件枝刈り（残りスロットのヘイスト(+遅延)上限を足しても届かない場合）
  if (isHasteCondActive()) {
    if (getEffectiveHaste(currentHaste, currentMaxDelay) + (remain.haste || 0) < requiredHaste) {
      if (bottleneckTracker) bottleneckTracker.haste = (bottleneckTracker.haste || 0) + 1;
      return false;
    }
  }

  return true;
}

function filterCandidatesForSlot(slotIdx) {
  const cond = slotConditions[slotIdx];
  const base = baseMonsters[slotIdx];

  // 固定済みのスロットは該当モンスターのみを返す
  if (pinnedAssists[slotIdx]) {
    const pinned = assistMonsters.find(m => m.no === pinnedAssists[slotIdx].no);
    return pinned ? [pinned] : [];
  }

  // アシスト不問モード
  if (cond.assistAny) {
    return [{
      no: `any-${slotIdx}`,
      name: '不問',
      // OR条件で複数選択時は属性/タイプが確定しないため、1つ選択時のみ反映
      attributes: cond.attrConditions.length === 1 ? [cond.attrConditions[0]] : [],
      types: cond.typeConditions.length === 1 ? [cond.typeConditions[0]] : [],
      awakens: [...cond.requiredAwakens],
      skill: null
    }];
  }

  return assistMonsters.filter(m => {
    if (excludedMonsterNos.has(m.no)) return false;
    const active = getEffectiveAwakensForSearch(m);

    // 必須覚醒チェック（上位互換マッチング対応）
    if (cond.requiredAwakens.length > 0) {
      const req = {};
      cond.requiredAwakens.forEach(id => { req[id] = (req[id] || 0) + 1; });
      for (const [id, cnt] of Object.entries(req)) {
        if (getVirtualCount(parseInt(id), active) < cnt) return false;
      }
    }

    // 属性条件（主属性のみ判定。複数選択時はOR条件：いずれか1つに一致すればOK。0=無属性）
    if (cond.attrConditions.length > 0) {
      const mAttr = (m.attributes || [])[0];
      if (!cond.attrConditions.includes(mAttr)) return false;
    }

    // タイプ条件（複数選択時はOR条件：いずれか1つを持っていればOK）
    if (cond.typeConditions.length > 0) {
      const mTypes = (m.types || []).filter(t => t > 0);
      if (!cond.typeConditions.some(t => mTypes.includes(t))) return false;
    }

    // アシスト共鳴
    if (cond.resonance && base && !hasResonance(base, m)) return false;

    // 強制火力設定時: 選択中の火力覚醒を少なくとも1つ持っていること
    if (cond.forcedDps && selectedDpsAwakens.size > 0) {
      // 消滅アシストの場合は付与覚醒で火力判定（activeは既にgetEffectiveAwakensForSearchで取得済み）
      if (!active.some(a => selectedDpsAwakens.has(a))) return false;
    }

    // スキルキーワード検索
    if (cond.skillKeyword && cond.skillKeyword.trim() !== "") {
      const keywords = cond.skillKeyword.trim().toLowerCase().split(/[\s　]+/).filter(k => k !== "");
      if (keywords.length > 0) {
        const skill = getSkillInfo(m);
        if (!skill) return false;
        const skillName = (skill.name || "").toLowerCase();
        const skillDesc = (skill.description || "").toLowerCase();
        const fullText = skillName + " " + skillDesc;
        const isMatch = keywords.every(k => fullText.includes(k));
        if (!isMatch) return false;
      }
    }

    // スキルターン数条件
    if (cond.minTurn != null || cond.maxTurn != null) {
      const skill = getSkillInfo(m);
      if (!skill) return false;
      // 最短ターン条件: スキルマターンが入力値以下
      if (cond.minTurn != null && skill.minTurn > cond.minTurn) return false;
      // 最長ターン条件: スキル初期ターンが入力値以上
      if (cond.maxTurn != null && skill.baseTurn < cond.maxTurn) return false;
    }

    // 火力倍率条件
    if (cond.requiredDpsMultiplier != null && cond.requiredDpsMultiplier > 1) {
      const mult = calcDpsMultiplier(m, base);
      if (mult < cond.requiredDpsMultiplier) return false;
    }

    return true;
  });
}

function scoreMonster(monster, slotIdx) {
  let score = 0;
  const active = getEffectiveAwakensForSearch(monster);
  const cond = slotConditions[slotIdx];
  const base = baseMonsters[slotIdx];

  // パーティ必要覚醒の充足（充足を最優先するため大幅に強化）
  for (const [id, cnt] of Object.entries(partyRequiredAwakens)) {
    const aid = parseInt(id);
    const countInMonster = getVirtualCount(aid, active);
    score += Math.min(countInMonster, cnt) * 1000;
  }

  // 火力覚醒評価
  const dpsWeight = cond.dpsPriority ? 40 : 5;
  for (const a of active) {
    if (selectedDpsAwakens.has(a)) score += dpsWeight;
    // 浮遊の特別扱い
    if (a === 106) {
      if (!baseHasLevitation(base)) {
        score += cond.dpsPriority ? 300 : 80; // さらに強力に加点
      }
    }
  }

  // チームHP/回復 (重要なので加点)
  const teamHpCount = active.filter(a => a === 46).length;
  score += teamHpCount * 25; // 15→25
  const teamRcvCount = active.filter(a => a === 47).length;
  score += teamRcvCount * 10; // 5→10

  // SB
  score += getMonsterSB(monster) * 50;

  // ヘイスト/遅延
  if (cond.skillUsable) {
    score += getHasteTurns(monster) * 30;
    score += getDelayTurns(monster) * 20;
  }

  // 変身ペナルティ
  const skill = getSkillInfo(monster);
  if (skill && skill.changeMonsterNo && cond.skillUsable) score -= 30;

  return score;
}

function evaluateState(state) {
  let score = state.score;
  const aw = state.awakenCounts;

  // 耐性キャップ処理 (毒:13, お邪魔:12, 暗闇:11, 雲:54, 操作不可:55, 封印:28, ドロ強)
  // ＋版: 毒+:70, お邪魔+:69, 暗闇+:68
  const checkCap = (baseId, plusId, cap) => {
    let total = (aw[baseId] || 0) * 20 + (aw[plusId] || 0) * 100;
    if (total > cap) {
      // 100%を超えた分のボーナスを減衰（ここでは既にstate.scoreに含まれている分から引くのは難しいので、状態評価値として加点する方式に）
      // ただしbeamSearch内でstate.scoreを都度更新しているため、ここでは「充足ボーナス」を追加で与える
    }
  };

  // 実際には beamSearch 内で state.score を計算する際に「キャップを超えた加点をしない」ようにするのが理想的。
  // ここでは beamSearch を修正する。
  return score;
}

// beamSearch は DFS に置き換えられたため削除

// ==================== 結果表示 ====================

// 結果（state）のチームHP代用換算合計を取得（現在の設定で再計算。picksが不完全ならDFS値）
function getStateHpSub(state) {
  if (!isTeamHpSubActive()) return 0;
  if (state.picks && state.picks.length === 6 && state.picks.every(Boolean)) return getTeamHpSubTotal(state.picks);
  return state.hpSubTotal || 0;
}

// DFS中のisFullyMet（calcSBBreakdownを使わず、DFS計算値で判定）
// アシストのみの覚醒カウントで充足を判定（上位互換対応）
function isFullyMetDirect(state) {
  const counts = state.assistAwakenCounts || state.awakenCounts;
  const hpSub = getStateHpSub(state);
  for (const [id, cnt] of Object.entries(partyRequiredAwakens)) {
    if (!isHaveEnough(getRequiredHave(parseInt(id), counts, hpSub), cnt)) return false;
  }
  const effectiveSB = state.sbTotal + (delayAsSB ? (state.maxDelay || 0) : 0);
  if (requiredSB > 0 && effectiveSB < requiredSB) return false;
  if (isHasteCondActive() && state.hasteTotal !== undefined && !isHasteRequirementMet(state.hasteTotal, state.maxDelay || 0)) return false;
  return true;
}

// 結果カード1枚を生成する関数（リアルタイム表示・最終表示の両方で使用）
function buildResultCard(result, idx, isRealtime) {
  const card = document.createElement('div');
  card.className = `result-pattern ${isRealtime ? 'realtime-result' : ''}`;
  const met = isFullyMet(result);

  // ブックマークボタンと充足判定をヘッダーに配置
  const isBookmarked = bookmarkedResults.some(b => JSON.stringify(b.picks.map(p => p.no)) === JSON.stringify(result.picks.map(p => p.no)));

  const allBaseFilled = baseMonsters.every(b => b !== null);
  const sig = JSON.stringify(result.picks.map(p => p.no));
  // チームHP代用バッジ: 本物のチームHPだけでは不足し、HP強化の代用で補っている場合
  let hpSubBadge = '';
  if (isTeamHpSubActive()) {
    const hs = getStateHpSub(result);
    const real46 = getVirtualCount(TEAM_HP_AWAKEN_ID, result.assistAwakenCounts || result.awakenCounts);
    if (hs > 0 && real46 < (partyRequiredAwakens[TEAM_HP_AWAKEN_ID] || 0)) {
      hpSubBadge = `<span class="hp-sub-badge" title="HP強化でチームHP強化を代用しています">❤️ HP代用 +${formatHpSubNum(hs)}</span>`;
    }
  }
  let html = `
    <div class="result-header">
      <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
        <span class="result-rank">${idx === 0 ? '🥇' : idx === 1 ? '🥈' : idx === 2 ? '🥉' : `#${idx + 1}`} パターン${idx + 1}</span>
        <button class="btn-bookmark-card ${isBookmarked ? 'active' : ''}" data-idx="${idx}" data-sig='${sig}' title="ブックマークを保存/解除">
          <svg class="icon-svg" viewBox="0 0 24 24"><path d="M17,3H7C5.9,3,5,3.9,5,5v16l7-3l7,3V5C19,3.9,18.1,3,17,3z"></path></svg>
          <span class="btn-text">${isBookmarked ? 'ブックマーク解除' : 'ブックマーク'}</span>
        </button>
        ${allBaseFilled ? `<button class="btn-qr-card" data-sig='${sig}' title="QRコードを表示">
          <svg class="icon-svg" viewBox="0 0 24 24"><path d="M3 11h2v2H3zm0-4h2v2H3zm4 4h2v2H7zM7 3h2v2H7zm0 4h2v2H7zM3 3h2v2H3zm14 8h2v2h-2zm0-4h2v2h-2zm-4 4h2v2h-2zm0-8h2v2h-2zm4 0h2v2h-2zm-4 4h2v2h-2zm4 8h2v2h-2zm-4 0h2v2h-2zm-4 0h2v2H7zm0 4h2v2H7zm4 0h2v2h-2zm4 0h2v2h-2zm4-4h2v2h-2zm0 4h2v2h-2zm-8-8h2v2h-2zM3 15h2v2H3zm0 4h2v2H3z"></path></svg>
          <span class="btn-text">QRコード</span>
        </button>` : ''}
        ${hpSubBadge}
      </div>
      <span class="result-score ${met ? 'ok' : ''}">${met ? '✅ 条件充足' : '⚠️ 部分充足'}</span>
    </div>
  `;

  html += '<div class="result-assist-list">';
  // パターン内の同種カウントを算出
  const dupCounts = {};
  result.picks.forEach(p => { dupCounts[p.no] = (dupCounts[p.no] || 0) + 1; });
  const dupSeen = {}; // 同種の出現順を追跡
  for (let i = 0; i < 6; i++) {
    const m = result.picks[i];
    const allAw = getAllAwakens(m);
    const attrs = (m.attributes || []).filter((a, idx) => a != null && (a > 0 || (idx === 0 && a === 0)));
    const types = (m.types || []).filter(t => t > 0);
    const skill = getSkillInfo(m);
    const baseMon = baseMonsters[i];
    const hasDps = allAw.some(a => selectedDpsAwakens.has(a));
    const needsDpsWarning = slotConditions[i].dpsPriority && !hasDps;

    const isPinned = pinnedAssists[i] && pinnedAssists[i].no === m.no;
    // 同種採用判定: パターン内で同一モンスターが複数スロットに存在するか
    const isDuplicate = dupCounts[m.no] > 1;
    // 他の全スロットのいずれかで固定されているモンスターかどうかも判定（同期表示用）
    // ただし同種採用時（isDuplicate）はスロット単位で独立判定
    const isMonsterPinnedAnywhere = !isDuplicate && Object.values(pinnedAssists).some(p => p.no === m.no);
    const isExcluded = excludedMonsterNos.has(m.no);

    // 同種採用: この出現が何体目かを追跡
    dupSeen[m.no] = (dupSeen[m.no] || 0) + 1;
    // 採用数制限済みの判定: 許容数を超えた分のみ制限表示
    const dupLimit = monsterDupLimits[m.no];
    const isDupLimited = allowDuplicateAssists && dupLimit !== undefined && dupSeen[m.no] > dupLimit;

    const skipLevitation = baseMon && baseHasLevitation(baseMon);
    let awakensHtml = '';
    if (isVanishingAssist(m) && getVanishGrantedAwakens(m)) {
      const granted = getVanishGrantedAwakens(m);
      awakensHtml = `
        <div class="vanish-original">
          ${allAw.map(a => renderAwakenIcon(a, a === 106 && skipLevitation, !hasAwakenAssist(m))).join('')}
        </div>
        <span class="vanish-plus">＋</span>
        <div class="vanish-granted">
          ${granted.map(a => renderAwakenIcon(a, a === 106 && skipLevitation, !hasAwakenAssist(m))).join('')}
        </div>
      `;
    } else {
      awakensHtml = allAw.map(a => renderAwakenIcon(a, a === 106 && skipLevitation, !hasAwakenAssist(m))).join('');
    }

    const isAssistAny = String(m.no).startsWith('any-');

    if (isAssistAny) {
      const anyAwakensHtml = m.awakens.length > 0 
        ? `<div class="assist-awakens-sm" style="margin-top:4px"><span style="font-size:0.75rem; color:var(--text-muted)">【最低限の要求覚醒】</span><br>${m.awakens.map(a => `<img src="${awakenIcon(a)}" title="${awakenName(a)}">`).join('')}</div>`
        : '<div class="assist-awakens-sm" style="margin-top:4px; font-size:0.75rem; color:var(--text-muted)">【要求覚醒なし】</div>';

      html += `
        <div class="result-assist-card assist-any-state" data-slot-idx="${i}">
          <div class="assist-card-header">
            <span class="assist-slot-label">${getRoleName(i)}${baseMon ? ` (${baseMon.name})` : ''}</span>
          </div>
          <div class="assist-id-name" style="justify-content:center; padding:12px 0;">
            <span class="assist-name" style="font-size:1.1rem; color:var(--text-muted);">アシスト不問</span>
          </div>
          ${anyAwakensHtml}
        </div>
      `;
    } else {
      html += `
        <div class="result-assist-card ${needsDpsWarning ? 'dps-warning' : ''} ${isExcluded ? 'excluded-state' : ''} ${isDupLimited ? 'dup-limited-state' : ''}" data-monster-no="${m.no}" data-slot-idx="${i}">
          ${isExcluded ? `<button class="btn-restore-exclusion" data-no="${m.no}">除外解除</button>` : ''}
          ${isDupLimited ? '<div class="dup-limited-overlay">採用数制限済み</div>' : ''}
          <div class="assist-card-header">
            <span class="assist-slot-label">${getRoleName(i)}${baseMon ? ` (${baseMon.name})` : ''}</span>
            <div class="assist-card-actions">
              <button class="btn-pin ${isPinned || (isMonsterPinnedAnywhere && !pinnedAssists[i]) ? 'pinned' : ''}" data-slot="${i}" data-no="${m.no}" title="${isPinned ? '固定解除' : 'このアシストを固定'}">
                ${isPinned || (isMonsterPinnedAnywhere && !pinnedAssists[i]) ? '📍固定中' : '📌'}
              </button>
              <button class="btn-exclude" data-no="${m.no}">❌ 除外</button>
            </div>
          </div>
          ${isDuplicate ? `<span class="dup-badge">🔁 複数採用（${dupCounts[m.no]}体）</span>` : ''}
          ${needsDpsWarning ? `
            <div class="dps-warning-banner">
              <span class="warn-icon">⚠️</span> 火力覚醒が盛れませんでした
              <button class="btn-forced-dps" data-slot="${i}">火力必須で再計算</button>
            </div>
          ` : ''}
          <div class="assist-id-name">
            ${getMonsterIconHtml(m.no)}
            <span class="assist-id">No.${m.no}</span>
            <span class="assist-name">${m.name}</span>
          </div>
          <div class="assist-meta">
            ${attrs.map(a => `<img src="${attrIcon(a)}" title="${attrName(a)}">`).join('')}
            ${types.map(t => `<img src="${typeIcon(t)}" title="${typeName(t)}">`).join('')}
          </div>
          <div class="assist-awakens">
            ${awakensHtml}
          </div>
          <div class="assist-skill">
            <div class="skill-name-line">${skill ? skill.name : '不明'}<span class="skill-turn">${skill ? ` (CT: ${skill.baseTurn}→${skill.minTurn})` : ''}</span></div>
            <div class="skill-desc">${skill ? skill.description : ''}</div>
          </div>
        </div>
      `;
    }
  }
  html += '</div>';

  // SBブレイクダウン（ベースとアシスト分離表示）
  const sb = calcSBBreakdown(result);
  html += `
    <div class="sb-breakdown">
      <div class="sb-row">ベースSB合計: <span class="sb-val">${sb.baseSBTotal}ターン</span>${sb.baseSoulSbAdded ? soulNoteHtml() : ''} <span style="color:var(--text-muted);font-size:0.75rem">(参考値)</span></div>
      <div class="sb-row">アシスト覚醒SB: <span class="sb-val">${sb.assistAwakenSB}</span></div>
      <div class="sb-row">アシストSB+: <span class="sb-val">${sb.assistSbPlus}個 (=${sb.assistSbPlus * 2}ターン)</span>${sb.soulSbAdded ? soulNoteHtml() : ''}</div>
      <div class="sb-row">ヘイスト: <span class="sb-val">${sb.haste}ターン</span></div>
      <div class="sb-row">遅延: <span class="sb-val">最大${sb.maxDelay}ターン (合計${sb.totalDelay}ターン) ${delayAsSB ? '(加算あり)' : '(加算なし)'}</span></div>
      <div class="sb-total">アシストスキブ合計: ${sb.assistTotal}ターン ${requiredSB > 0 ? (sb.assistTotal >= requiredSB ? '✅' : '❌ 不足') : ''}</div>
      ${isHasteCondActive() ? `<div class="sb-total">うちヘイスト${delayAsSB ? '(+遅延)' : ''}: ${sb.hasteEffective}ターン / 必要${requiredHaste}ターン ${sb.hasteOk ? '✅' : '❌ 不足'}</div>` : ''}
    </div>
  `;

  // 覚醒充足表 + 不足覚醒の再計算ボタン
  if (Object.keys(partyRequiredAwakens).length > 0) {
    html += '<div class="summary-box" style="margin-top:8px"><div class="field-label">覚醒充足状況</div>';
    const resultHpSub = getStateHpSub(result);
    for (const [id, cnt] of Object.entries(partyRequiredAwakens)) {
      const assistCounts = result.assistAwakenCounts || result.awakenCounts;
      const aid = parseInt(id);
      const realHave = getVirtualCount(aid, assistCounts);
      const have = getRequiredHave(aid, assistCounts, resultHpSub);
      const ok = isHaveEnough(have, cnt);
      const soulNote = hasSoulContribution(aid, assistCounts) ? soulNoteHtml() : '';
      // チームHP代用分の注記
      const isHpRow = aid === TEAM_HP_AWAKEN_ID && resultHpSub > 0;
      const hpSubNote = isHpRow
        ? `<span class="hp-sub-note" title="HP強化によるチームHP代用分">（HP強化代用 +${formatHpSubNum(resultHpSub)}個分）</span>`
        : '';
      const haveText = isHpRow ? `${realHave}+${formatHpSubNum(resultHpSub)}` : `${have}`;
      const neededCount = Math.ceil(cnt - have - HP_SUB_EPS);
      html += `<div class="summary-row">
        <span class="summary-label" style="display:flex;align-items:center;gap:4px;flex-wrap:wrap">
          <img src="${awakenIcon(id)}" style="width:18px;height:18px"> ${awakenName(id)}${soulNote}${hpSubNote}
        </span>
        <span class="summary-value-group">
          <span class="summary-value ${ok ? 'ok' : 'ng'}">${haveText}/${cnt} ${ok ? '✅' : '❌'}</span>
          ${!ok ? `<button class="btn-recalc-awaken" data-awaken-id="${id}" data-needed="${neededCount}">＋必須にして再計算</button>` : ''}
        </span>
      </div>`;
      // 代用の内訳（スロット別）
      if (isHpRow) {
        const unit = getTeamHpUnitValue();
        html += '<div class="hp-sub-breakdown">';
        for (let s = 0; s < 6; s++) {
          const info = getTeamHpEquivInfo(s, result.picks[s]);
          if (info.equiv <= 0) continue;
          html += `<div class="hp-sub-breakdown-row">${getRoleName(s)}: HP強化×${info.hpUpCount} × ${hpUpValue.toLocaleString()} × 倍率${formatHpSubNum(info.mult)}
            = ${Math.round(info.hpUpCount * hpUpValue * info.mult).toLocaleString()} → <b>${formatHpSubNum(info.equiv)}個分</b>
            <span class="hp-sub-parts">(${info.parts.join(' / ')})</span></div>`;
        }
        html += `<div class="hp-sub-breakdown-row hp-sub-unit">※ チームHP強化1個 = ${Math.round(unit).toLocaleString()}（HPレート${teamHpRate.toLocaleString()}×5%）</div>`;
        html += '</div>';
      }
    }
    html += '</div>';
  }

  card.innerHTML = html;
  return card;
}

function displayResults(results) {
  const container = document.getElementById('result-container');
  const desc = document.getElementById('result-desc');
  const baseDisplay = document.getElementById('result-base-display');

  // ベースモンスター表示
  const hasBase = baseMonsters.some(b => b !== null);
  if (hasBase) {
    let baseHtml = '<div class="result-base-row">';
    for (let i = 0; i < 6; i++) {
      const b = baseMonsters[i];
      if (b) {
        const skill = getSkillInfo(b);
        const awakens = getActiveAwakens(b);
        baseHtml += `
          <div class="result-base-cell">
            <div class="rbc-label">${getRoleName(i)} ベース</div>
            <div class="rbc-name" title="${b.name}">${getMonsterIconHtml(b.no)} No.${b.no} ${b.name}</div>
            <div class="rbc-skill">
              ${skill ? `<strong>${skill.name}</strong><br>(CT:${skill.baseTurn}→${skill.minTurn})<br>${skill.description}` : 'スキル不明'}
            </div>
            <div class="rbc-awakens">
              ${awakens.map(a => `<img src="${awakenIcon(a)}" title="${awakenName(a)}">`).join('')}
              ${baseSuperAwakens[i] != null ? `<span style="margin:0 2px;color:var(--accent-gold);font-size:0.65rem;">+</span><img src="${awakenIcon(baseSuperAwakens[i])}" title="超覚醒: ${awakenName(baseSuperAwakens[i])}" style="border:1px solid var(--accent-gold);border-radius:3px;">` : ''}
              ${baseSynchroAwakens[i] && b.synchroAwaken && b.synchroAwaken.awaken != null ? `<span style="margin:0 2px;color:var(--accent-blue);font-size:0.65rem;">+</span><img src="${awakenIcon(b.synchroAwaken.awaken)}" title="シンクロ覚醒: ${awakenName(b.synchroAwaken.awaken)}" style="border:1px solid var(--accent-blue);border-radius:3px;">` : ''}
            </div>
          </div>`;
      } else {
        baseHtml += `
          <div class="result-base-cell">
            <div class="rbc-label">${getRoleName(i)} ベース</div>
            <div class="rbc-name">未指定</div>
          </div>`;
      }
    }
    baseHtml += '</div>';
    baseDisplay.innerHTML = baseHtml;
  } else {
    baseDisplay.innerHTML = '';
  }

  // 30回表示に合わせ、FABを表示
  const fabRecalc = document.getElementById('fab-recalc');
  const fabBookmarks = document.getElementById('fab-bookmarks');
  if (fabRecalc) fabRecalc.style.display = 'block';
  if (fabBookmarks) {
    fabBookmarks.style.display = bookmarkedResults.length > 0 ? 'block' : 'none';
  }

  if (results.length === 0) {
    if (container) {
      container.innerHTML = '<div class="empty-state"><div class="emoji-lg">😢</div><p>条件を満たす組み合わせが見つかりませんでした</p></div>';
    }
    return;
  }

  // ソート：完全一致を優先しつつスコア順
  results.sort((a, b) => {
    const metA = isFullyMet(a) ? 1 : 0;
    const metB = isFullyMet(b) ? 1 : 0;
    if (metA !== metB) return metB - metA;
    return b.score - a.score;
  });

  // ★修正: 完全一致/部分一致の件数を分けて表示
  const fullMatchCount = results.filter(r => isFullyMet(r)).length;
  const partialMatchCount = results.length - fullMatchCount;
  if (desc) {
    let msg = '';
    if (fullMatchCount > 0) msg += `✅ 完全一致 ${fullMatchCount}件`;
    if (partialMatchCount > 0) msg += `${fullMatchCount > 0 ? ' / ' : ''}⚠️ 部分一致 ${partialMatchCount}件`;
    if (fullMatchCount === 0) msg += '（完全に条件を満たす組み合わせは見つかりませんでした）';
    desc.textContent = msg;
  }

  if (container) container.innerHTML = '';

  // 固定セクションを更新
  updatePinnedUI();

  results.forEach((result, idx) => {
    const card = buildResultCard(result, idx, false);
    container.appendChild(card);
  });

  // ブックマーク表示を更新
  renderBookmarkSection();

  // イベント登録
  bindResultEvents(container, results);
}

// 個別カード用のイベントバインド（リアルタイム表示時に即座に呼び出し、計算中でも操作可能にする）
function bindCardEvents(card, solution, idx) {
  // 除外ボタン
  card.querySelectorAll('.btn-exclude').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const monsterNo = parseInt(btn.dataset.no);
      if (allowDuplicateAssists) {
        e.stopPropagation();
        showExcludeActionPopup(btn, monsterNo);
        return;
      }
      await performFullExclusion(monsterNo);
      // 計算中なら再計算を予約
      if (isOptimizing) {
        pendingRecalc = true;
        showPendingRecalcNotice();
      }
    });
  });

  // 除外解除イベント
  card.querySelectorAll('.btn-restore-exclusion').forEach(btn => {
    btn.addEventListener('click', () => {
      const monsterNo = parseInt(btn.dataset.no);
      restoreExclusion(monsterNo);
    });
  });

  // 強制火力ボタン
  card.querySelectorAll('.btn-forced-dps').forEach(btn => {
    btn.addEventListener('click', () => {
      const slot = parseInt(btn.dataset.slot);
      slotConditions[slot].forcedDps = true;
      safeRunOptimization();
    });
  });

  // 📌 固定ボタン
  card.querySelectorAll('.btn-pin').forEach(btn => {
    btn.addEventListener('click', () => {
      const slotIdx = parseInt(btn.dataset.slot);
      const monsterNo = parseInt(btn.dataset.no);
      const monster = assistMonsters.find(m => m.no === monsterNo);
      if (!monster) return;

      if (pinnedAssists[slotIdx] && pinnedAssists[slotIdx].no === monsterNo) {
        delete pinnedAssists[slotIdx];
      } else {
        pinnedAssists[slotIdx] = monster;
      }

      // 表示中の全パターンの同一モンスターのバッジを同期更新
      const allSameMonsters = document.querySelectorAll(`.result-assist-card[data-monster-no="${monsterNo}"] .btn-pin`);
      const isCurrentMonsterPinnedAnywhere = Object.values(pinnedAssists).some(p => p.no === monsterNo);

      allSameMonsters.forEach(pinBtn => {
        const sIdx = parseInt(pinBtn.dataset.slot);
        const isActuallyPinnedInThisSlot = pinnedAssists[sIdx] && pinnedAssists[sIdx].no === monsterNo;
        const parentPattern = pinBtn.closest('.result-pattern');
        const sameNoInPattern = parentPattern ? parentPattern.querySelectorAll(`.result-assist-card[data-monster-no="${monsterNo}"]`).length : 0;
        const isDupInPattern = sameNoInPattern > 1;

        if (isDupInPattern) {
          if (isActuallyPinnedInThisSlot) {
            pinBtn.classList.add('pinned');
            pinBtn.textContent = '📍固定中';
          } else {
            pinBtn.classList.remove('pinned');
            pinBtn.textContent = '📌';
          }
        } else {
          if (isActuallyPinnedInThisSlot || (isCurrentMonsterPinnedAnywhere && !pinnedAssists[sIdx])) {
            pinBtn.classList.add('pinned');
            pinBtn.textContent = '📍固定中';
          } else {
            pinBtn.classList.remove('pinned');
            pinBtn.textContent = '📌';
          }
        }
      });

      updatePinnedUI();
      // 計算中の固定変更は次回再計算に反映（現在は自動計算を呼ばない仕様）
    });
  });

  // ブックマークボタン
  card.querySelectorAll('.btn-bookmark-card').forEach(btn => {
    btn.addEventListener('click', () => {
      toggleBookmark(solution, btn);
    });
  });

  // QRコードボタン
  card.querySelectorAll('.btn-qr-card').forEach(btn => {
    btn.addEventListener('click', () => {
      if (solution) showQrCodePopup(solution.picks);
    });
  });
}

function bindResultEvents(container, results) {
  // 除外ボタンイベント
  container.querySelectorAll('.btn-exclude').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const monsterNo = parseInt(btn.dataset.no);

      // 同種アシストON時: ポップアップで選択
      if (allowDuplicateAssists) {
        e.stopPropagation();
        showExcludeActionPopup(btn, monsterNo);
        return;
      }

      // OFF時: 従来通り即除外
      await performFullExclusion(monsterNo);
    });
  });

  // 除外解除イベント
  container.querySelectorAll('.btn-restore-exclusion').forEach(btn => {
    btn.addEventListener('click', () => {
      const monsterNo = parseInt(btn.dataset.no);
      restoreExclusion(monsterNo);
    });
  });

  // 強制火力ボタンイベント
  container.querySelectorAll('.btn-forced-dps').forEach(btn => {
    btn.addEventListener('click', () => {
      const slot = parseInt(btn.dataset.slot);
      slotConditions[slot].forcedDps = true;
      safeRunOptimization();
    });
  });

  // 📌 固定ボタンイベント
  container.querySelectorAll('.btn-pin').forEach(btn => {
    btn.addEventListener('click', () => {
      const slotIdx = parseInt(btn.dataset.slot);
      const monsterNo = parseInt(btn.dataset.no);
      const monster = assistMonsters.find(m => m.no === monsterNo);
      if (!monster) return;

      if (pinnedAssists[slotIdx] && pinnedAssists[slotIdx].no === monsterNo) {
        delete pinnedAssists[slotIdx];
      } else {
        pinnedAssists[slotIdx] = monster;
      }

      // 表示中の全パターンの同一モンスターのバッジを同期更新
      // 同種採用時（同一パターン内で同じnoが複数スロットにいる場合）はスロット単位で独立制御
      const allSameMonsters = document.querySelectorAll(`.result-assist-card[data-monster-no="${monsterNo}"] .btn-pin`);
      const isCurrentMonsterPinnedAnywhere = Object.values(pinnedAssists).some(p => p.no === monsterNo);

      allSameMonsters.forEach(pinBtn => {
        const sIdx = parseInt(pinBtn.dataset.slot);
        const isActuallyPinnedInThisSlot = pinnedAssists[sIdx] && pinnedAssists[sIdx].no === monsterNo;

        // 同種複数採用の判定: このボタンの親パターン内で同じnoが複数あるか
        const parentPattern = pinBtn.closest('.result-pattern');
        const sameNoInPattern = parentPattern ? parentPattern.querySelectorAll(`.result-assist-card[data-monster-no="${monsterNo}"]`).length : 0;
        const isDupInPattern = sameNoInPattern > 1;

        if (isDupInPattern) {
          // 同種複数採用パターン: そのスロットの実際の固定状態のみを反映
          if (isActuallyPinnedInThisSlot) {
            pinBtn.classList.add('pinned');
            pinBtn.textContent = '📍固定中';
          } else {
            pinBtn.classList.remove('pinned');
            pinBtn.textContent = '📌';
          }
        } else {
          // 通常（同種なし）: 従来通り他スロットにも連動
          if (isActuallyPinnedInThisSlot || (isCurrentMonsterPinnedAnywhere && !pinnedAssists[sIdx])) {
            pinBtn.classList.add('pinned');
            pinBtn.textContent = '📍固定中';
          } else {
            pinBtn.classList.remove('pinned');
            pinBtn.textContent = '📌';
          }
        }
      });

      updatePinnedUI();
      // runOptimization(); // フィードバックに基づき自動計算を停止
    });
  });

  // ブックマークボタン
  container.querySelectorAll('.btn-bookmark-card').forEach(btn => {
    btn.addEventListener('click', () => {
      const idx = parseInt(btn.dataset.idx);
      const res = results ? results[idx] : null;
      if (!res) return;
      toggleBookmark(res, btn);
    });
  });

  // QRコードボタン
  container.querySelectorAll('.btn-qr-card').forEach(btn => {
    btn.addEventListener('click', () => {
      const sig = btn.dataset.sig;
      const res = results ? results.find(r => JSON.stringify(r.picks.map(p => p.no)) === sig) : null;
      if (res) showQrCodePopup(res.picks);
    });
  });

  updateExclusionUI();
}

function restoreExclusion(monsterNo) {
  excludedMonsterNos.delete(monsterNo);
  updateExclusionUI();
  // 表示のグレーアウトを解除
  document.querySelectorAll(`.result-assist-card[data-monster-no="${monsterNo}"]`).forEach(c => {
    c.classList.remove('excluded-state');
    const rb = c.querySelector('.btn-restore-exclusion');
    if (rb) rb.remove();
  });
}

function toggleBookmark(result, clickedBtn = null) {
  const sig = JSON.stringify(result.picks.map(p => p.no));
  const idx = bookmarkedResults.findIndex(b => JSON.stringify(b.picks.map(p => p.no)) === sig);
  const isAdding = idx < 0;

  if (isAdding) {
    bookmarkedResults.push(result);
  } else {
    bookmarkedResults.splice(idx, 1);
  }

  // 同一結果（同じモンスターNoの組み合わせ）を指すすべてのボタンの表示を同期
  // クオーテーションのエスケープに注意
  const escapedSig = sig.replace(/'/g, "\\'");
  const syncButtons = document.querySelectorAll(`.btn-bookmark-card[data-sig='${escapedSig}']`);

  syncButtons.forEach(btn => {
    btn.classList.toggle('active', isAdding);
    const textSpan = btn.querySelector('.btn-text');
    if (textSpan) {
      textSpan.textContent = isAdding ? 'ブックマーク解除' : 'ブックマーク';
    }
  });

  renderBookmarkSection();
  updateBookmarkFAB();
}

function renderBookmarkSection() {
  const section = document.getElementById('bookmark-section');
  const container = document.getElementById('bookmark-list-container');
  const countSpan = document.getElementById('bookmark-count');
  const modalList = document.getElementById('bookmark-modal-list');
  const emptyMsg = document.getElementById('bookmark-empty-msg');

  if (bookmarkedResults.length === 0) {
    if (section) section.style.display = 'none';
    if (emptyMsg) emptyMsg.style.display = 'block';
    if (modalList) modalList.innerHTML = '';
    return;
  }

  if (section) section.style.display = 'block';
  if (countSpan) countSpan.textContent = bookmarkedResults.length;
  if (emptyMsg) emptyMsg.style.display = 'none';

  const renderTo = (el) => {
    el.innerHTML = '';
    bookmarkedResults.forEach((res, i) => {
      const card = buildResultCard(res, i, false);
      // ブックマーク内はブックマークボタンのテキストを「ブックマーク解除」にする
      const bBtn = card.querySelector('.btn-bookmark-card');
      if (bBtn) {
        const textSpan = bBtn.querySelector('.btn-text');
        if (textSpan) textSpan.textContent = 'ブックマーク解除';
        bBtn.classList.add('active');
        bBtn.addEventListener('click', () => {
          toggleBookmark(res);
          // 両方のリストを再描画
          renderBookmarkSection();
          // メインの結果表示側のボタン状態もあれば同期させたいが、再描画されるので基本OK
        });
      }
      // QRコードボタン
      const qrBtn = card.querySelector('.btn-qr-card');
      if (qrBtn) {
        qrBtn.addEventListener('click', () => {
          showQrCodePopup(res.picks);
        });
      }
      el.appendChild(card);
    });
  };

  if (container) renderTo(container);
  if (modalList) renderTo(modalList);
}

function updateBookmarkFAB() {
  const fab = document.getElementById('fab-bookmarks');
  if (!fab) return;

  const hasBookmarks = bookmarkedResults.length > 0;
  fab.style.display = hasBookmarks ? 'block' : 'none';

  if (hasBookmarks) {
    const btn = fab.querySelector('.fab-btn');
    if (!btn) return;

    // タイマーリセット（再展開）
    if (bookmarkFabTimer) clearTimeout(bookmarkFabTimer);
    btn.classList.remove('mini');

    // 1.5秒後に縮小
    bookmarkFabTimer = setTimeout(() => {
      btn.classList.add('mini');
      bookmarkFabTimer = null;
    }, 1500);
  }
}

function toggleBookmarkOverlay() {
  const modal = document.getElementById('bookmark-modal-overlay');
  if (!modal) return;
  const isShow = modal.style.display === 'flex';
  modal.style.display = isShow ? 'none' : 'flex';
  if (!isShow) renderBookmarkSection();
}

// ==================== ブックマーク比較表 ====================

function openComparisonTable() {
  // ブックマークモーダルを閉じる
  const bmModal = document.getElementById('bookmark-modal-overlay');
  if (bmModal) bmModal.style.display = 'none';

  // 比較表モーダルを開く
  const modal = document.getElementById('comparison-table-modal');
  if (!modal) return;
  modal.style.display = 'flex';
  renderComparisonTable();
}

function closeComparisonTable() {
  const modal = document.getElementById('comparison-table-modal');
  if (modal) modal.style.display = 'none';
}

function renderComparisonTable() {
  const container = document.getElementById('comparison-table-content');
  if (!container || bookmarkedResults.length === 0) {
    if (container) container.innerHTML = '<div style="text-align:center; padding:40px; color:var(--text-muted);">ブックマークされた候補がありません。</div>';
    return;
  }

  const results = bookmarkedResults;
  const patternCount = results.length;

  // パターンごとのアクセントカラー
  const patternColors = [
    'linear-gradient(135deg, #8b5cf6, #6d28d9)',
    'linear-gradient(135deg, #3b82f6, #1e40af)',
    'linear-gradient(135deg, #06b6d4, #0891b2)',
    'linear-gradient(135deg, #10b981, #059669)',
    'linear-gradient(135deg, #f59e0b, #d97706)',
    'linear-gradient(135deg, #ef4444, #dc2626)',
    'linear-gradient(135deg, #ec4899, #be185d)',
    'linear-gradient(135deg, #8b5cf6, #7c3aed)',
  ];

  let html = '<div class="ct-wrap">';

  // ===== タイトル入力欄 =====
  html += `<input type="text" class="bookmark-mod-title" placeholder="タイトルを入力..." value="${comparisonTableUserTitle.replace(/"/g, '&quot;')}">`;


  // ===== 全体コンテナ =====
  html += '<div style="display:flex; justify-content:space-between; gap:20px; align-items:stretch; flex-wrap:wrap;">';

  // ===== 左側：前提条件セクション =====
  html += '<div class="ct-prereq" style="flex:1.5; margin-bottom:0; min-width:320px;">';
  html += '<div class="ct-prereq-title">📋 現在の指定条件</div>';

  // ===== ベースモンスターと個別条件 =====
  const hasBase = baseMonsters.some(b => b !== null);
  const hasSlotConds = slotConditions.some(c =>
    c.requiredAwakens.length > 0 || c.attrConditions.length > 0 || c.typeConditions.length > 0 ||
    !c.skillUsable || c.resonance || c.dpsPriority ||
    c.skillKeyword || c.minTurn !== null || c.maxTurn !== null
  );
  if (hasBase || hasSlotConds) {
    html += '<div class="ct-prereq-row" style="align-items:flex-start; margin-bottom:8px;">';
    html += '<div class="ct-prereq-slot-conds" style="display:grid; grid-template-columns:repeat(auto-fill, minmax(280px, 1fr)); gap:6px; flex:1; align-items:start;">';
    for (let slot = 0; slot < 6; slot++) {
      const b = baseMonsters[slot];
      const c = slotConditions[slot];
      const hasC = c.requiredAwakens.length > 0 || c.attrConditions.length > 0 || c.typeConditions.length > 0 ||
        !c.skillUsable || c.resonance || c.dpsPriority ||
        c.skillKeyword || c.minTurn !== null || c.maxTurn !== null;

      // 何も指定がない枠はスキップ（未指定テキストも不要でスッキリさせる）
      if (!b && !hasC) continue;

      html += `<div class="ct-prereq-slot-card">`;
      html += `<div class="ct-prereq-slot-header">`;

      let slotLabelHtml = `<span class="ct-base-chip" style="background:var(--bg-secondary); border-color:var(--accent-purple-dim); color:var(--text-primary); font-weight:600;">${getRoleName(slot)} 未指定</span>`;
      if (b) {
        slotLabelHtml = `<span class="ct-base-chip" style="background:var(--bg-secondary); border-color:var(--accent-purple-dim); color:var(--text-primary); font-weight:600; display:inline-flex; align-items:center; gap:4px;">${getRoleName(slot)} ${getMonsterIconHtml(b.no)} No.${b.no} ${b.name}</span>`;
      }

      html += slotLabelHtml;
      html += `</div>`; // header end

      if (hasC) {
        html += `<div class="ct-prereq-slot-body" style="display:flex; flex-wrap:wrap; gap:4px; align-items:center; padding-top:4px;">`;
        if (!c.skillUsable) html += `<span class="ct-aw-chip" style="background:rgba(239, 68, 68, 0.15); border-color:rgba(239, 68, 68, 0.5); color:#fca5a5;">🚫 スキル不使用</span>`;
        if (c.resonance) html += `<span class="ct-aw-chip" style="background:rgba(59, 130, 246, 0.15); border-color:rgba(59, 130, 246, 0.5); color:#93c5fd;">🔗 アシスト共鳴</span>`;
        if (c.dpsPriority) html += `<span class="ct-aw-chip" style="background:rgba(245, 158, 11, 0.15); border-color:rgba(245, 158, 11, 0.5); color:#fcd34d;">⚔️ 火力枠</span>`;

        // 属性/タイプ条件（OR条件のため「/」区切りでアイコン表示）
        if (c.attrConditions.length > 0) html += `<span class="ct-aw-chip" style="color:var(--text-secondary)">属性:${c.attrConditions.map(id => `<img src="${attrIcon(id)}" title="${attrName(id)}">`).join('/')}</span>`;
        if (c.typeConditions.length > 0) html += `<span class="ct-aw-chip" style="color:var(--text-secondary)">タイプ:${c.typeConditions.map(id => `<img src="${typeIcon(id)}" title="${typeName(id)}">`).join('/')}</span>`;

        c.requiredAwakens.forEach(id => {
          html += `<span class="ct-aw-chip"><img src="${awakenIcon(id)}" title="${awakenName(id)}"></span>`;
        });

        if (c.skillKeyword) html += `<span class="ct-aw-chip" style="color:var(--text-secondary)">スキル:「${c.skillKeyword}」</span>`;
        if (c.minTurn !== null) html += `<span class="ct-aw-chip" style="color:var(--text-secondary)">マ${c.minTurn}T以下</span>`;
        if (c.maxTurn !== null) html += `<span class="ct-aw-chip" style="color:var(--text-secondary)">初期${c.maxTurn}T以上</span>`;
        html += `</div>`; // body end
      }

      html += `</div>`; // card end
    }
    html += '</div></div>';
  }

  // 必要覚醒
  const reqAwakens = Object.entries(partyRequiredAwakens);
  if (reqAwakens.length > 0) {
    html += '<div class="ct-prereq-row"><span class="ct-prereq-label">パーティ全体の覚醒条件：</span><div class="ct-prereq-awakens">';
    reqAwakens.forEach(([id, cnt]) => {
      html += `<span class="ct-aw-chip"><img src="${awakenIcon(id)}" title="${awakenName(id)}">×${cnt}</span>`;
    });
    html += '</div></div>';
  }

  // チームHP代用モード設定
  if (isTeamHpSubActive()) {
    html += `<div class="ct-prereq-row" style="margin-top:8px;"><span class="ct-prereq-label">チームHP代用：</span>
      <div class="ct-prereq-awakens" style="font-size:0.8rem;">HPレート${teamHpRate.toLocaleString()}（1個=${Math.round(getTeamHpUnitValue()).toLocaleString()}）/ HP強化${hpUpValue.toLocaleString()} / 下限${formatHpSubNum(hpSubMinRatio)}個分</div></div>`;
  }

  // 必要SB
  if (requiredSB > 0) {
    html += `<div class="ct-prereq-row" style="margin-top:12px;"><span class="ct-prereq-label">スキブ数条件：</span>`;
    html += `<div class="ct-prereq-sb-cond">
      <span class="ct-prereq-sb-num">${requiredSB}</span>
      <span class="ct-prereq-sb-unit">ターン</span>
    </div></div>`;
  }
  // ヘイスト必要数条件
  if (isHasteCondActive()) {
    html += `<div class="ct-prereq-row" style="margin-top:8px;"><span class="ct-prereq-label">うちヘイスト必要数${delayAsSB ? '(遅延加算あり)' : ''}：</span>`;
    html += `<div class="ct-prereq-sb-cond">
      <span class="ct-prereq-sb-num">${requiredHaste}</span>
      <span class="ct-prereq-sb-unit">ターン</span>
    </div></div>`;
  }

  html += '</div>'; // ct-prereq 終了

  // ===== 中央：ベース覚醒合計セクション =====
  html += '<div class="ct-base-awaken-summary" style="background:var(--bg-card); border:1px solid var(--border-color); border-radius:8px; padding:12px; min-width:280px;">';
  html += '<div class="ct-prereq-title" style="margin-bottom:8px; font-size:0.9rem;">⭐ ベース覚醒合計</div>';

  // ベースモンスター全体の覚醒を集計（超覚醒/シンクロ覚醒含む、変身前）
  const rawCtBaseCounts = {};
  for (let s = 0; s < 6; s++) {
    const b = baseMonsters[s];
    if (!b) continue;
    const aw = getBaseFormAwakensWithExtra(s);
    aw.forEach(a => { rawCtBaseCounts[a] = (rawCtBaseCounts[a] || 0) + 1; });
  }
  // ソウル系覚醒の構成覚醒を加算
  const { counts: baseCounts, soulAdded: ctBaseSoulAdded } = expandSoulCounts(rawCtBaseCounts);

  const baseAwakenIds = Object.keys(baseCounts).map(Number);

  // Sort: SB (21) and SB+ (56) first, then by ID ascending (same as STEP3)
  baseAwakenIds.sort((a, b) => {
    if (a === 21 && b !== 21) return -1;
    if (b === 21 && a !== 21) return 1;
    if (a === 56 && b !== 56) return -1;
    if (b === 56 && a !== 56) return 1;
    return a - b;
  });

  if (baseAwakenIds.length > 0) {
    html += '<div style="display:grid; grid-template-columns:repeat(6, 1fr); gap:6px 8px; justify-content:start;">';
    baseAwakenIds.forEach(id => {
      html += `<div style="display:flex; align-items:center; gap:2px; font-size:0.8rem; color:var(--text-secondary);">
        <img src="${awakenIcon(id)}" title="${awakenName(id)}" style="width:16px; height:16px; border-radius:3px;">
        <span style="font-weight:600;">×${baseCounts[id]}</span>${ctBaseSoulAdded[id] ? soulNoteHtml(ctBaseSoulAdded[id]) : ''}
      </div>`;
    });
    html += '</div>';
  } else {
    html += '<div style="color:var(--text-muted); font-size:0.85rem;">ベースモンスターが設定されていません</div>';
  }

  html += '</div>'; // ct-base-awaken-summary 終了

  // ===== 右側：MEMO欄 =====
  html += '<div class="ct-memo-section" style="flex:1.2; display:flex; flex-direction:column; background:var(--bg-card); border:1px solid var(--border-color); border-radius:8px; padding:12px; min-width:200px;">';
  html += '<div class="ct-prereq-title" style="margin-bottom:6px; font-size:0.9rem;">📝 MEMO</div>';
  html += `<textarea class="bookmark-mod-memo" placeholder="メモを入力..." style="flex:1; width:100%; resize:none; background:var(--bg-input); border:1px solid var(--border-color); border-radius:6px; padding:6px 8px; color:var(--text-primary); font-family:var(--font-main); font-size:0.85rem; outline:none; transition:border-color 0.2s; min-height:60px;">${comparisonTableUserMemo.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</textarea>`;
  html += '</div>';

  html += '</div>'; // 左右コンテナ 終了

  // ===== 比較テーブル =====
  html += '<div class="ct-table-scroll"><table class="ct-table">';

  // ヘッダー行
  html += '<thead><tr><th class="ct-corner"></th>';
  results.forEach((_, i) => {
    const met = isFullyMet(results[i]);
    html += `<th class="ct-pattern-header" style="background:${patternColors[i % patternColors.length]}">
      <div class="ct-pattern-num">パターン${i + 1}</div>
      <div class="ct-pattern-badge ${met ? 'met' : 'unmet'}">${met ? '✅ 条件充足' : '⚠️ 部分充足'}</div>
    </th>`;
  });
  html += '</tr></thead>';

  // ボディ
  html += '<tbody>';

  // スロット行（リーダー〜助っ人）
  for (let slot = 0; slot < 6; slot++) {
    const baseMon = baseMonsters[slot];
    html += `<tr>`;
    html += `<td class="ct-slot-label">
      <div class="ct-role">${getRoleName(slot)}</div>
      ${baseMon ? `<div class="ct-base-name" title="${baseMon.name}" style="display:flex; align-items:center; gap:4px; justify-content:center;">${getMonsterIconHtml(baseMon.no)} No.${baseMon.no} ${baseMon.name}</div>` : ''}
      ${baseMon && (baseSuperAwakens[slot] != null || (baseSynchroAwakens[slot] && baseMon.synchroAwaken && baseMon.synchroAwaken.awaken != null)) ? `<div style="display:flex; align-items:center; gap:2px; justify-content:center; margin-top:2px;">${baseSuperAwakens[slot] != null ? `<img src="${awakenIcon(baseSuperAwakens[slot])}" title="超覚醒: ${awakenName(baseSuperAwakens[slot])}" style="width:14px;height:14px;border:1px solid var(--accent-gold);border-radius:2px;">` : ''}${baseSynchroAwakens[slot] && baseMon.synchroAwaken && baseMon.synchroAwaken.awaken != null ? `<img src="${awakenIcon(baseMon.synchroAwaken.awaken)}" title="シンクロ覚醒: ${awakenName(baseMon.synchroAwaken.awaken)}" style="width:14px;height:14px;border:1px solid var(--accent-blue);border-radius:2px;">` : ''}</div>` : ''}
    </td>`;

    results.forEach((res) => {
      const m = res.picks[slot];
      if (!m) {
        html += '<td class="ct-cell"><span class="ct-empty">—</span></td>';
        return;
      }
      
      if (String(m.no).startsWith('any-')) {
        html += `<td class="ct-cell" style="background: repeating-linear-gradient(45deg, rgba(0,0,0,0.03), rgba(0,0,0,0.03) 10px, transparent 10px, transparent 20px);">
          <div class="ct-monster-name" style="color:var(--text-muted); text-align:center; margin-top:12px; font-weight:bold;">アシスト不問</div>
          ${m.awakens.length > 0 ? `<div class="ct-cell-awakens" style="justify-content:center; margin-top:8px;">${m.awakens.map(a => `<img src="${awakenIcon(a)}" title="${awakenName(a)}">`).join('')}</div>` : ''}
        </td>`;
      } else {
        const allAw = getAllAwakens(m);
        html += `<td class="ct-cell">
          <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 4px; min-height: 56px; padding-top: 4px;">
            <div style="margin-top: 2px; display: flex;">${getMonsterIconHtml(m.no)}</div>
            <div style="display: flex; flex-direction: column; overflow: hidden; justify-content: center;">
              <div class="ct-monster-id" style="font-size: 0.65rem;">No.${m.no}</div>
              <div class="ct-monster-name" title="${m.name}" style="font-size: 0.72rem; line-height: 1.2;">${m.name}</div>
            </div>
          </div>
          <div class="ct-cell-awakens">${allAw.slice(0, 9).map(a => `<img src="${awakenIcon(a)}" title="${awakenName(a)}" class="${hasAwakenAssist(m) ? '' : 'disabled-awaken'}">`).join('')}${allAw.length > 9 ? '<span class="ct-aw-more">+' + (allAw.length - 9) + '</span>' : ''}</div>
        </td>`;
      }
    });
    html += '</tr>';
  }

  // ===== 集計行: 覚醒合計 =====
  html += '<tr class="ct-summary-row">';
  html += '<td class="ct-slot-label ct-summary-label">覚醒合計</td>';
  results.forEach((res) => {
    // 全6体の覚醒をカウント
    const rawCounts = {};
    for (let s = 0; s < 6; s++) {
      const m = res.picks[s];
      if (!m || !hasAwakenAssist(m)) continue;
      const aw = getAllAwakens(m);
      aw.forEach(a => { rawCounts[a] = (rawCounts[a] || 0) + 1; });
    }
    // ソウル系覚醒の構成覚醒を加算
    const { counts, soulAdded } = expandSoulCounts(rawCounts);
    // 主な覚醒ID（SB関連+要件覚醒を優先表示）
    const priorityIds = [21, 56, 105]; // SB, SB+, SBマイナス
    const reqIds = reqAwakens.map(([id]) => parseInt(id));
    const importantIds = [...new Set([...priorityIds, ...reqIds])];
    const otherIds = Object.keys(counts).map(Number).filter(id => !importantIds.includes(id)).sort((a, b) => a - b);
    const displayIds = [...importantIds.filter(id => counts[id]), ...otherIds];

    html += '<td class="ct-cell ct-summary-cell">';
    html += '<div class="ct-aw-summary">';
    displayIds.forEach(id => {
      const isReq = reqIds.includes(id);
      html += `<span class="ct-aw-count ${isReq ? 'ct-aw-req' : ''}"><img src="${awakenIcon(id)}" title="${awakenName(id)}"><span>×${counts[id]}</span>${soulAdded[id] ? soulNoteHtml(soulAdded[id]) : ''}</span>`;
    });
    html += '</div></td>';
  });
  html += '</tr>';

  // ===== 集計行: SBブレイクダウン =====
  html += '<tr class="ct-summary-row ct-sb-row">';
  html += '<td class="ct-slot-label ct-summary-label">⚡ 実質スキブ</td>';
  results.forEach((res) => {
    const sb = calcSBBreakdown(res);
    const sbOk = requiredSB <= 0 || sb.assistTotal >= requiredSB;
    html += `<td class="ct-cell ct-sb-cell">
      <div class="ct-sb-main ${sbOk ? 'ct-sb-ok' : 'ct-sb-ng'}">
        <span class="ct-sb-num">${sb.assistTotal}</span>
        <span class="ct-sb-unit">ターン</span>
        ${requiredSB > 0 ? `<span class="ct-sb-badge ${sbOk ? 'ok' : 'ng'}">${sbOk ? '✅' : '❌'}</span>` : ''}
      </div>`;
      // 比較表：遅延をスキブに加算しない場合は括弧書きにする
      const delayText = delayAsSB ? `最大${sb.maxDelay}(計${sb.totalDelay})` : `(最大${sb.maxDelay}/計${sb.totalDelay})`;
      html += `<div class="ct-sb-detail">
        SB:${sb.assistAwakenSB} / SB+:${sb.assistSbPlus * 2}${sb.soulSbAdded ? soulNoteHtml() : ''} / ヘイスト:${sb.haste} / 遅延:${delayText}
      </div>`;
      // ヘイスト必要数条件の判定表示
      if (isHasteCondActive()) {
        html += `<div class="ct-sb-detail">うちヘイスト${delayAsSB ? '(+遅延)' : ''}: ${sb.hasteEffective}/${requiredHaste} ${sb.hasteOk ? '✅' : '❌'}</div>`;
      }
      html += `
    </td>`;
  });
  html += '</tr>';

  // ===== 集計行: 覚醒充足状況（要件覚醒がある場合のみ） =====
  if (reqAwakens.length > 0) {
    html += '<tr class="ct-summary-row ct-fulfill-row">';
    html += '<td class="ct-slot-label ct-summary-label">覚醒充足</td>';
    results.forEach((res) => {
      const assistCounts = res.assistAwakenCounts || res.awakenCounts;
      html += '<td class="ct-cell ct-fulfill-cell"><div class="ct-fulfill-list">';
      reqAwakens.forEach(([id, cnt]) => {
        const have = getVirtualCount(parseInt(id), assistCounts);
        const ok = have >= cnt;
        const soulNote = hasSoulContribution(parseInt(id), assistCounts) ? soulNoteHtml() : '';
        html += `<span class="ct-fulfill-item ${ok ? 'ok' : 'ng'}"><img src="${awakenIcon(id)}">${have}/${cnt} ${ok ? '✅' : '❌'}${soulNote}</span>`;
      });
      html += '</div></td>';
    });
    html += '</tr>';
  }

  // ===== 集計行: QRコード（ベースモンスター全入力時のみ） =====
  const allBaseFilledForQr = baseMonsters.every(b => b !== null);
  if (allBaseFilledForQr) {
    html += '<tr class="ct-summary-row ct-qr-row">';
    html += '<td class="ct-slot-label ct-summary-label">📱 QRコード</td>';
    results.forEach((_, i) => {
      html += `<td class="ct-cell ct-qr-cell" id="ct-qr-cell-${i}"><div class="ct-qr-loading">生成中...</div></td>`;
    });
    html += '</tr>';
  }

  html += '</tbody></table></div>';

  // ===== ウォーターマーク =====
  html += '<div class="ct-watermark">🐲 アシスト検討応援ツール</div>';

  html += '</div>';

  container.innerHTML = html;

  // ユーザー入力の変更をグローバル変数に保持
  const titleEl = container.querySelector('.bookmark-mod-title');
  if (titleEl) {
    titleEl.addEventListener('input', () => { comparisonTableUserTitle = titleEl.value; });
  }
  const memoEl = container.querySelector('.bookmark-mod-memo');
  if (memoEl) {
    memoEl.addEventListener('input', () => { comparisonTableUserMemo = memoEl.value; });
  }

  // QRコードを非同期で描画
  if (allBaseFilledForQr) {
    results.forEach((res, i) => {
      const cell = document.getElementById(`ct-qr-cell-${i}`);
      if (cell) {
        renderQrCodeInCell(cell, res.picks);
      }
    });
  }
}

async function saveComparisonAsImage() {
  const content = document.getElementById('comparison-table-content');
  if (!content) return;

  const btn = document.querySelector('#comparison-table-modal .btn-gold');
  const originalHTML = btn ? btn.innerHTML : '';
  if (btn) {
    btn.innerHTML = '⏳ 画像を準備しています...';
    btn.classList.add('processing');
    btn.disabled = true;
  }

  // 重い画像生成処理へ進む前にメインスレッドを解放し、ブラウザへUI再描画(ボタンの黄色・テキスト変更)を促す
  await new Promise(resolve => setTimeout(resolve, 50));

  // --- 見切れ対策: 一時的にDOMを展開 ---
  const originalStyle = {
    width: content.style.width,
    maxWidth: content.style.maxWidth,
    overflow: content.style.overflow,
    overflowX: content.style.overflowX
  };

  // --- スクロール位置リセット: モーダルボディのスクロールを先頭に戻して画像化レイアウト崩れを防止 ---
  const modalBody = document.querySelector('#comparison-table-modal .modal-body');
  const savedScrollTop = modalBody ? modalBody.scrollTop : 0;
  if (modalBody) modalBody.scrollTop = 0;

  // 📝 html2canvasはinput/textareaの現在の入力値を自動で拾わない場合があるため、
  // 描画前にDOMのvalue/textContent属性に明示的に書き込む
  const titleInput = content.querySelector('.bookmark-mod-title');
  let titleWasHidden = false;
  if (titleInput) {
    if (!titleInput.value.trim()) {
      titleInput.style.display = 'none';
      titleWasHidden = true;
    } else {
      titleInput.setAttribute('value', titleInput.value);
    }
  }
  const memoInput = content.querySelector('.bookmark-mod-memo');
  let memoClone = null;
  if (memoInput) {
    // text wrapping issue in html2canvas workaround: safely replace textarea with a <div> during capture.
    memoClone = document.createElement('div');
    memoClone.className = memoInput.className;
    memoClone.style.cssText = memoInput.style.cssText;
    memoClone.style.whiteSpace = 'pre-wrap';
    memoClone.style.wordBreak = 'break-word';
    memoClone.style.overflow = 'hidden';
    memoClone.textContent = memoInput.value;
    memoInput.parentNode.insertBefore(memoClone, memoInput);
    memoInput.style.display = 'none';
  }

  const scrollContainer = content.querySelector('.ct-table-scroll');
  let originalScrollStyle = null;
  if (scrollContainer) {
    originalScrollStyle = {
      overflow: scrollContainer.style.overflow,
      overflowX: scrollContainer.style.overflowX,
      width: scrollContainer.style.width
    };
    scrollContainer.style.overflow = 'visible';
    scrollContainer.style.overflowX = 'visible';
    scrollContainer.style.width = scrollContainer.scrollWidth + 'px';
  }

  content.style.width = content.scrollWidth + 'px';
  content.style.maxWidth = 'none';
  content.style.overflow = 'visible';
  content.style.overflowX = 'visible';

  // スクロールバー等の描画更新を待つ
  await new Promise(resolve => setTimeout(resolve, 50));

  try {
    // QRコード(qrcodejs)対策: canvasを非表示にしてimgのみ表示
    // qrcodejsのcanvasをhtml2canvasがキャプチャするとtainted canvasになりtoDataURL()が失敗するため
    // data URIのimg要素だけ表示させることで安全にキャプチャ可能にする
    const qrCells = content.querySelectorAll('.ct-qr-cell');
    const qrOriginalStates = [];
    qrCells.forEach(cell => {
      const cvs = cell.querySelector('canvas');
      const img = cell.querySelector('img');
      qrOriginalStates.push({
        canvas: cvs ? cvs.style.display : null,
        img: img ? img.style.display : null
      });
      if (cvs) cvs.style.display = 'none';
      if (img) img.style.display = 'inline-block';
    });

    // html2canvas でキャプチャ
    const canvas = await html2canvas(content, {
      backgroundColor: '#0d0b1a',
      scale: 3, // 解像度向上のため scale2 から 3 へ引き上げ
      useCORS: true,
      allowTaint: true,
      logging: false,
      scrollX: 0,
      scrollY: 0,
      width: content.scrollWidth,
      height: content.scrollHeight,
      windowWidth: content.scrollWidth,
      windowHeight: content.scrollHeight,
    });

    // QRコードの表示状態を元に戻す
    qrCells.forEach((cell, idx) => {
      const cvs = cell.querySelector('canvas');
      const img = cell.querySelector('img');
      const orig = qrOriginalStates[idx];
      if (cvs && orig.canvas !== null) cvs.style.display = orig.canvas;
      if (img && orig.img !== null) img.style.display = orig.img;
    });

    // --- DOMを元の状態に戻す ---
    if (memoInput && memoClone) {
      memoClone.parentNode.removeChild(memoClone);
      memoInput.style.display = 'block';
    }
    if (titleInput && titleWasHidden) {
      titleInput.style.display = 'block';
    }

    content.style.width = originalStyle.width;
    content.style.maxWidth = originalStyle.maxWidth;
    content.style.overflow = originalStyle.overflow;
    content.style.overflowX = originalStyle.overflowX;

    if (scrollContainer && originalScrollStyle) {
      scrollContainer.style.overflow = originalScrollStyle.overflow;
      scrollContainer.style.overflowX = originalScrollStyle.overflowX;
      scrollContainer.style.width = originalScrollStyle.width;
    }

    // スクロール位置を復元
    if (modalBody) modalBody.scrollTop = savedScrollTop;

    // DataURL → Blob → ダウンロード
    const dataUrl = canvas.toDataURL('image/png');
    const byteString = atob(dataUrl.split(',')[1]);
    const mimeType = dataUrl.split(',')[0].split(':')[1].split(';')[0];
    const ab = new ArrayBuffer(byteString.length);
    const ia = new Uint8Array(ab);
    for (let i = 0; i < byteString.length; i++) {
      ia[i] = byteString.charCodeAt(i);
    }
    const blob = new Blob([ab], { type: mimeType });

    const now = new Date();
    const ts = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
    const fileName = `ブックマーク比較表_${ts}.png`;

    // ダウンロード実行
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.style.display = 'none';
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();

    // クリーンアップ（少し遅延させて確実にダウンロード開始させる）
    setTimeout(() => {
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      if (btn) {
        btn.innerHTML = originalHTML;
        btn.classList.remove('processing');
        btn.disabled = false;
      }
    }, 500);
  } catch (e) {
    // エラー時もDOMを元に戻す
    content.style.width = originalStyle.width;
    content.style.maxWidth = originalStyle.maxWidth;
    content.style.overflow = originalStyle.overflow;
    content.style.overflowX = originalStyle.overflowX;

    if (scrollContainer && originalScrollStyle) {
      scrollContainer.style.overflow = originalScrollStyle.overflow;
      scrollContainer.style.overflowX = originalScrollStyle.overflowX;
      scrollContainer.style.width = originalScrollStyle.width;
    }

    // スクロール位置を復元
    if (modalBody) modalBody.scrollTop = savedScrollTop;

    console.error('画像保存エラー:', e);
    if (btn) {
      btn.innerHTML = originalHTML;
      btn.classList.remove('processing');
      btn.disabled = false;
    }
    alert('画像の保存に失敗しました: ' + e.message);
  }
}


function updateExclusionUI() {
  const section = document.getElementById('exclusion-manager-section');
  const container = document.getElementById('exclusion-list-container');
  if (!section || !container) return; // 防御的
  if (excludedMonsterNos.size === 0) {
    section.style.display = 'none';
    return;
  }
  section.style.display = 'block';
  container.innerHTML = '';

  Array.from(excludedMonsterNos).forEach(no => {
    const m = allMonsters.find(mon => mon.no === no);
    if (!m) return;
    const div = document.createElement('div');
    div.className = 'exclusion-item';
    div.innerHTML = `
      <span class="ex-no">No.${m.no}</span>
      <span class="ex-name">${m.name}</span>
      <button class="btn-restore" data-no="${m.no}">↩️ 戻す</button>
    `;
    div.querySelector('.btn-restore').addEventListener('click', () => {
      excludedMonsterNos.delete(no);
      updateExclusionUI();
      safeRunOptimization();
    });
    container.appendChild(div);
  });
}

function clearAllExclusions() {
  excludedMonsterNos.clear();
  updateExclusionUI();
  safeRunOptimization();
}

// ==================== 同種アシスト / 除外ポップアップ ====================

// 従来の除外処理を関数化
async function performFullExclusion(monsterNo) {
  const allSimilarCards = document.querySelectorAll(`.result-assist-card[data-monster-no="${monsterNo}"]`);
  allSimilarCards.forEach(c => c.classList.add('exclusion-effect'));

  await new Promise(r => setTimeout(r, 400));
  excludedMonsterNos.add(monsterNo);
  // 個別制限があれば削除（除外が優先）
  delete monsterDupLimits[monsterNo];

  allSimilarCards.forEach(c => {
    c.classList.remove('exclusion-effect');
    c.classList.add('excluded-state');
    if (!c.querySelector('.btn-restore-exclusion')) {
      const restoreBtn = document.createElement('button');
      restoreBtn.className = 'btn-restore-exclusion';
      restoreBtn.dataset.no = monsterNo;
      restoreBtn.textContent = '除外解除';
      restoreBtn.addEventListener('click', () => restoreExclusion(monsterNo));
      c.prepend(restoreBtn);
    }
  });

  updateExclusionUI();
  updateDupLimitUI();
}

// 除外アクション選択ポップアップ（同種アシストON時）
let activeExcludePopup = null;
function showExcludeActionPopup(anchorBtn, monsterNo) {
  hideExcludeActionPopup(); // 既存を閉じる

  const monster = allMonsters.find(m => m.no === monsterNo);
  const monsterName = monster ? monster.name : `No.${monsterNo}`;

  const popup = document.createElement('div');
  popup.className = 'exclude-action-popup show';
  popup.innerHTML = `
    <div class="popup-title" style="color:var(--accent-red)">
      <svg class="popup-title-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <circle cx="12" cy="12" r="10" />
        <line x1="12" y1="8" x2="12" y2="12" />
        <line x1="12" y1="16" x2="12.01" y2="16" />
      </svg>
      ${monsterName}
    </div>

    <div class="exclude-action-btn change-limit" data-no="${monsterNo}">
      <div class="mode-icon-wrap" style="background:linear-gradient(135deg, #3b82f6, #6366f1); box-shadow:0 2px 12px rgba(59,130,246,0.4);">
        <svg class="mode-icon-svg" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 20h9"/>
          <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>
        </svg>
      </div>
      <div class="mode-text">
        <div class="mode-label">🔢 複数採用数の変更</div>
        <div class="mode-desc">このモンスターの最大採用数を変更</div>
      </div>
      <svg class="mode-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="9 18 15 12 9 6" />
      </svg>
    </div>

    <div class="exclude-action-btn full-exclude" data-no="${monsterNo}">
      <div class="mode-icon-wrap" style="background:linear-gradient(135deg, #ef4444, #dc2626); box-shadow:0 2px 12px rgba(239,68,68,0.4);">
        <svg class="mode-icon-svg" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="10"/>
          <line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/>
        </svg>
      </div>
      <div class="mode-text">
        <div class="mode-label">🚫 完全除外</div>
        <div class="mode-desc">候補から完全に除外する</div>
      </div>
      <svg class="mode-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="9 18 15 12 9 6" />
      </svg>
    </div>
  `;

  // ポップアップイベント
  popup.querySelector('.change-limit').addEventListener('click', (e) => {
    e.stopPropagation();
    showDupLimitSelector(popup, monsterNo, monsterName);
  });

  popup.querySelector('.full-exclude').addEventListener('click', async (e) => {
    e.stopPropagation();
    hideExcludeActionPopup();
    await performFullExclusion(monsterNo);
  });

  // アンカーの親カードに配置
  const card = anchorBtn.closest('.result-assist-card');
  if (card) {
    // 既存のスタイルを保存し、ポップアップが最前面＆見切れないようにオーバーライド
    popup.dataset.origZIndex = card.style.zIndex || '';
    popup.dataset.origOverflow = card.style.overflow || '';

    card.style.position = 'relative';
    card.style.zIndex = '999';
    card.style.overflow = 'visible';

    card.appendChild(popup);

    // 画面端見切れ対策（DOM追加後に位置計算）
    requestAnimationFrame(() => {
      const rect = popup.getBoundingClientRect();
      const viewportWidth = window.innerWidth;

      if (rect.right > viewportWidth - 10) {
        // 右端がはみ出ている場合、右寄せにする
        popup.style.left = 'auto';
        popup.style.right = '0';
        popup.style.transform = 'translate(0, -50%)';
      } else if (rect.left < 10) {
        // 左端がはみ出ている場合、左寄せにする
        popup.style.left = '10px';
        popup.style.right = 'auto';
        popup.style.transform = 'translate(0, -50%)';
      }
    });
  }

  activeExcludePopup = popup;

  // 外部クリックで閉じる
  setTimeout(() => {
    document.addEventListener('click', handleExcludePopupOutsideClick);
  }, 10);
}

function handleExcludePopupOutsideClick(e) {
  if (activeExcludePopup && !activeExcludePopup.contains(e.target)) {
    hideExcludeActionPopup();
  }
}

function hideExcludeActionPopup() {
  if (activeExcludePopup) {
    // 親カードのスタイルを元に戻す
    const card = activeExcludePopup.closest('.result-assist-card');
    if (card) {
      card.style.zIndex = activeExcludePopup.dataset.origZIndex || '';
      card.style.overflow = activeExcludePopup.dataset.origOverflow || '';
    }

    activeExcludePopup.remove();
    activeExcludePopup = null;
  }
  document.removeEventListener('click', handleExcludePopupOutsideClick);
}

// 採用数選択UI（ポップアップ内に展開）
function showDupLimitSelector(popup, monsterNo, monsterName) {
  // ボタンを選択UIに置換
  const currentLimit = monsterDupLimits[monsterNo] !== undefined ? monsterDupLimits[monsterNo] : duplicateMaxCount;
  popup.innerHTML = `
    <div class="popup-title" style="color:var(--accent-blue)">
      <svg class="popup-title-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <circle cx="12" cy="12" r="10" />
        <line x1="12" y1="8" x2="12" y2="12" />
        <line x1="12" y1="16" x2="12.01" y2="16" />
      </svg>
      ${monsterName}の最大採用数
    </div>
    <div class="dup-limit-selector">
      ${[1, 2, 3, 4, 5, 6].map(n => `
        <button class="dup-limit-option ${n === currentLimit ? 'active' : ''}" data-count="${n}">
          ${n}体
        </button>
      `).join('')}
    </div>
  `;

  popup.querySelectorAll('.dup-limit-option').forEach(opt => {
    opt.addEventListener('click', (e) => {
      e.stopPropagation();
      const count = parseInt(opt.dataset.count);
      applyDupLimit(monsterNo, count);
      hideExcludeActionPopup();
    });
  });
}

// 採用数制限を適用し、UIをリアルタイム反映
function applyDupLimit(monsterNo, maxCount) {
  monsterDupLimits[monsterNo] = maxCount;
  updateDupLimitUI();

  // 全パターンを走査して、制限超過分にグレーアウトを適用
  const allCards = document.querySelectorAll('.result-pattern');
  allCards.forEach(pattern => {
    const monCards = pattern.querySelectorAll(`.result-assist-card[data-monster-no="${monsterNo}"]`);
    let seen = 0;
    monCards.forEach(c => {
      seen++;
      if (seen > maxCount) {
        c.classList.add('dup-limited-state');
        if (!c.querySelector('.dup-limited-overlay')) {
          const overlay = document.createElement('div');
          overlay.className = 'dup-limited-overlay';
          overlay.textContent = '採用数制限済み';
          c.prepend(overlay);
        }
      } else {
        c.classList.remove('dup-limited-state');
        const existing = c.querySelector('.dup-limited-overlay');
        if (existing) existing.remove();
      }
    });
  });
}

// STEP3: 同種アシスト設定トグル
function toggleDuplicateAssists(checked) {
  allowDuplicateAssists = checked;
  const section = document.getElementById('duplicate-count-section');
  if (section) section.style.display = checked ? 'block' : 'none';
}

function updateDuplicateMaxCount(val) {
  const v = parseInt(val);
  if (v >= 2 && v <= 6) duplicateMaxCount = v;
}

// 採用数制限管理UI
function updateDupLimitUI() {
  const section = document.getElementById('dup-limit-manager-section');
  const container = document.getElementById('dup-limit-list-container');
  if (!section || !container) return;

  const entries = Object.entries(monsterDupLimits);
  if (entries.length === 0) {
    section.style.display = 'none';
    return;
  }
  section.style.display = 'block';
  container.innerHTML = '';

  entries.forEach(([noStr, limit]) => {
    const no = parseInt(noStr);
    const m = allMonsters.find(mon => mon.no === no);
    if (!m) return;
    const div = document.createElement('div');
    div.className = 'exclusion-item';
    div.innerHTML = `
      <span class="ex-no">No.${m.no}</span>
      <span class="ex-name">${m.name}</span>
      <span class="dup-limit-count">${limit}体まで</span>
      <button class="btn-restore" data-no="${m.no}">↩️ 解除</button>
    `;
    div.querySelector('.btn-restore').addEventListener('click', () => {
      delete monsterDupLimits[no];
      updateDupLimitUI();
      // 制限解除をUI反映
      const allCards = document.querySelectorAll(`.result-assist-card[data-monster-no="${no}"]`);
      allCards.forEach(c => {
        c.classList.remove('dup-limited-state');
        const overlay = c.querySelector('.dup-limited-overlay');
        if (overlay) overlay.remove();
      });
    });
    container.appendChild(div);
  });
}

function clearAllDupLimits() {
  const nos = Object.keys(monsterDupLimits);
  monsterDupLimits = {};
  updateDupLimitUI();
  // 全カードの制限状態を解除
  nos.forEach(noStr => {
    const allCards = document.querySelectorAll(`.result-assist-card[data-monster-no="${noStr}"]`);
    allCards.forEach(c => {
      c.classList.remove('dup-limited-state');
      const overlay = c.querySelector('.dup-limited-overlay');
      if (overlay) overlay.remove();
    });
  });
}


function updatePinnedUI() {
  const section = document.getElementById('pinned-section');
  const list = document.getElementById('pinned-list');
  const optimizeSection = document.getElementById('optimize-section');
  if (!section || !list) return;

  const entries = Object.entries(pinnedAssists);
  if (entries.length === 0) {
    section.style.display = 'none';
    if (optimizeSection) optimizeSection.style.display = 'none';
    return;
  }

  section.style.display = 'block';
  list.innerHTML = '';

  for (const [slotIdx, monster] of entries) {
    const div = document.createElement('div');
    div.className = 'pinned-item';
    div.innerHTML = `
      <span class="pinned-slot">${getRoleName(parseInt(slotIdx))}</span>
      <span class="pinned-no">No.${monster.no}</span>
      <span class="pinned-name">${monster.name}</span>
      <button class="btn-unpin" data-slot="${slotIdx}">❌ 解除</button>
    `;
    div.querySelector('.btn-unpin').addEventListener('click', () => {
      delete pinnedAssists[slotIdx];
      updatePinnedUI();
    });
    list.appendChild(div);
  }

  // 固定して再計算ボタンを追加
  const existingRecalc = list.querySelector('.btn-pinned-recalc');
  if (!existingRecalc) {
    const recalcBtn = document.createElement('button');
    recalcBtn.className = 'btn btn-gold btn-sm btn-pinned-recalc';
    recalcBtn.style.marginTop = '10px';
    recalcBtn.textContent = '🔄 固定して再計算';
    recalcBtn.addEventListener('click', () => safeRunOptimization());
    list.appendChild(recalcBtn);
  }

  // 全6体固定時: 最適化セクションをアニメーション付きで表示
  if (optimizeSection) {
    if (entries.length === 6) {
      const wasHidden = optimizeSection.style.display === 'none' || !optimizeSection.style.display;
      optimizeSection.style.display = 'block';
      // 結果と進捗をクリア
      const results = document.getElementById('optimize-results');
      if (results) results.innerHTML = '';
      const prog = document.getElementById('optimize-progress');
      if (prog) prog.style.display = 'none';

      // 初回表示時: アニメーション + 自動スクロール
      if (wasHidden) {
        optimizeSection.classList.remove('optimize-unlock-anim');
        void optimizeSection.offsetWidth; // reflow
        optimizeSection.classList.add('optimize-unlock-anim');

        // バブルエフェクト
        const card = optimizeSection.querySelector('.optimize-card');
        if (card) {
          for (let b = 0; b < 8; b++) {
            const bubble = document.createElement('div');
            bubble.className = 'optimize-bubble';
            bubble.style.left = `${10 + Math.random() * 80}%`;
            bubble.style.animationDelay = `${Math.random() * 0.4}s`;
            bubble.style.animationDuration = `${0.6 + Math.random() * 0.4}s`;
            card.appendChild(bubble);
            setTimeout(() => bubble.remove(), 1200);
          }
        }

        // 自動スクロール
        setTimeout(() => {
          optimizeSection.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 300);
      }
    } else {
      optimizeSection.style.display = 'none';
    }
  }
}

function clearAllPins() {
  pinnedAssists = {};
  updatePinnedUI();
  safeRunOptimization();
}

function isFullyMet(state) {
  // アシストのみの覚醒カウントで充足を判定（上位互換対応・チームHP代用対応）
  const counts = state.assistAwakenCounts || state.awakenCounts;
  const hpSub = getStateHpSub(state);
  for (const [id, cnt] of Object.entries(partyRequiredAwakens)) {
    if (!isHaveEnough(getRequiredHave(parseInt(id), counts, hpSub), cnt)) return false;
  }
  if (requiredSB > 0) {
    const sb = calcSBBreakdown(state);
    if (sb.assistTotal < requiredSB) return false;
  }
  // ヘイスト必要数条件
  if (isHasteCondActive()) {
    const sb = calcSBBreakdown(state);
    if (!sb.hasteOk) return false;
  }
  return true;
}

function calcSBBreakdown(state) {
  // ベースSB（参考値）— 超覚醒/シンクロ覚醒分も含む（変身前の覚醒を使用）
  let baseAwakenSB = 0, baseSbPlus = 0, baseSbMinus = 0;
  let baseSoulSbAdded = false; // ベースのソウル系覚醒によるスキブ加算有無
  baseMonsters.forEach((b, idx) => {
    if (!b) return;
    const aw = getBaseFormAwakensWithExtra(idx);
    for (const a of aw) {
      if (a === 21) baseAwakenSB++;
      if (a === 56) baseSbPlus++;
      if (a === 105) baseSbMinus++;
      // ソウル系覚醒（希望のソウル）: スキブ＋として加算
      const soulComps = SOUL_AWAKEN_COMPONENTS[a];
      if (soulComps) {
        baseAwakenSB += soulComps[21] || 0;
        baseSbPlus += soulComps[56] || 0;
        if (soulComps[21] || soulComps[56]) baseSoulSbAdded = true;
      }
    }
  });
  const netBaseSB = Math.max(0, baseAwakenSB - baseSbMinus);
  const baseSBTotal = netBaseSB + baseSbPlus * 2;

  // アシストSB（判定用）
  let assistAwakenSB = 0, assistSbPlus = 0, assistSbMinus = 0, haste = 0, maxDelay = 0, totalDelay = 0;
  let soulSbAdded = false; // ソウル系覚醒によるスキブ加算有無
  for (let i = 0; i < state.picks.length; i++) {
    const m = state.picks[i];
    if (hasAwakenAssist(m)) {
      for (const a of (m.awakens || [])) {
        if (a === 21) assistAwakenSB++;
        if (a === 56) assistSbPlus++;
        if (a === 105) assistSbMinus++;
        // ソウル系覚醒（希望のソウル）: スキブ＋として加算
        const soulComps = SOUL_AWAKEN_COMPONENTS[a];
        if (soulComps) {
          assistAwakenSB += soulComps[21] || 0;
          assistSbPlus += soulComps[56] || 0;
          if (soulComps[21] || soulComps[56]) soulSbAdded = true;
        }
      }
    }
    if (slotConditions[i].skillUsable) {
      haste += getHasteTurns(m);
      const d = getDelayTurns(m);
      totalDelay += d;
      if (d > maxDelay) maxDelay = d;
    }
  }
  const netAssistAwakenSB = Math.max(0, assistAwakenSB - assistSbMinus);
  let assistTotal = netAssistAwakenSB + assistSbPlus * 2 + haste;
  if (delayAsSB) assistTotal += maxDelay;

  // ヘイスト条件判定値（遅延加算ONなら最大遅延を加算）
  const hasteEffective = getEffectiveHaste(haste, maxDelay);
  const hasteOk = isHasteRequirementMet(haste, maxDelay);

  return { baseSBTotal, assistAwakenSB: netAssistAwakenSB, assistSbPlus, haste, maxDelay, totalDelay, assistTotal, soulSbAdded, baseSoulSbAdded, hasteEffective, hasteOk };
}

// ==================== 最適化検索（6体確定後の向上策） ====================

/**
 * モンスターの採用上限数を取得
 */
function getMonsterDuplicateLimit(monsterNo) {
  if (!allowDuplicateAssists) return 1;
  return monsterDupLimits[monsterNo] !== undefined ? monsterDupLimits[monsterNo] : duplicateMaxCount;
}

/**
 * 組み合わせ全体の採用数制限をチェック
 */
function checkDuplicateLimits(picks) {
  const counts = {};
  for (const m of Object.values(picks)) {
    if (!m) continue;
    counts[m.no] = (counts[m.no] || 0) + 1;
    if (counts[m.no] > getMonsterDuplicateLimit(m.no)) return false;
  }
  return true;
}

const OPTIMIZE_STRATEGIES = {
  fire: { label: '🔥 火力向上', targetAwakens: [], useDpsMult: true },
  heal: { label: '🩷 回復力向上', targetAwakens: [47, 104, 3], useDpsMult: false },
  tank: { label: '💪 耐久力向上', targetAwakens: [46, 4, 5, 6, 7, 8, 1], useDpsMult: false },
  operate: { label: '☝️ 操作性向上', targetAwakens: [53], useDpsMult: false },
};

/**
 * 現在のベースライン（6体固定状態）の覚醒カウント・SB・各スロット倍率を取得
 */
function getCurrentBaseline() {
  const awakenCounts = {};
  let totalSB = 0;
  const slotMultipliers = {};

  for (let i = 0; i < 6; i++) {
    const m = pinnedAssists[i];
    if (!m) continue;
    const active = getEffectiveAwakensForSearch(m);
    active.forEach(a => { awakenCounts[a] = (awakenCounts[a] || 0) + 1; });
    totalSB += getMonsterSB(m);
    if (slotConditions[i].skillUsable) {
      totalSB += getHasteTurns(m);
      if (delayAsSB) totalSB += getDelayTurns(m);
    }
    slotMultipliers[i] = calcDpsMultiplier(m, baseMonsters[i]);
  }

  return { awakenCounts, totalSB, slotMultipliers };
}

/**
 * 候補モンスターが覚醒要件・SB要件・火力倍率要件を維持しているかチェック
 */
function checkOptimizeConstraints(newPicks, baseline) {
  const newAwakenCounts = {};
  let newTotalSB = 0;
  let newHaste = 0;
  let newMaxDelay = 0;

  for (let i = 0; i < 6; i++) {
    const m = newPicks[i];
    if (!m) continue;
    const active = getEffectiveAwakensForSearch(m);
    active.forEach(a => { newAwakenCounts[a] = (newAwakenCounts[a] || 0) + 1; });
    newTotalSB += getMonsterSB(m);
    if (slotConditions[i].skillUsable) {
      newTotalSB += getHasteTurns(m);
      if (delayAsSB) newTotalSB += getDelayTurns(m);
      newHaste += getHasteTurns(m);
      newMaxDelay = Math.max(newMaxDelay, getDelayTurns(m));
    }
  }

  // 覚醒要件チェック（アシスト合計で維持 — 上位互換・チームHP代用対応）
  const newHpSub = getTeamHpSubTotal(newPicks);
  for (const [id, target] of Object.entries(partyRequiredAwakens)) {
    const aid = parseInt(id);
    const have = getRequiredHave(aid, newAwakenCounts, newHpSub);
    if (!isHaveEnough(have, target)) return false;
  }

  // SB要件チェック
  if (requiredSB > 0 && newTotalSB < requiredSB) return false;

  // ヘイスト必要数条件チェック
  if (!isHasteRequirementMet(newHaste, newMaxDelay)) return false;

  // 火力倍率: 各キャラごとに維持
  for (let i = 0; i < 6; i++) {
    const newMult = calcDpsMultiplier(newPicks[i], baseMonsters[i]);
    if (newMult < baseline.slotMultipliers[i]) return false;
  }

  return true;
}

/**
 * 方針に応じた改善スコアを計算
 */
function calcOptimizeScore(newPicks, baseline, strategy) {
  const strat = OPTIMIZE_STRATEGIES[strategy];
  let score = 0;

  if (strategy === 'fire') {
    // 火力向上: 各スロットの倍率向上を評価
    for (let i = 0; i < 6; i++) {
      const newMult = calcDpsMultiplier(newPicks[i], baseMonsters[i]);
      const oldMult = baseline.slotMultipliers[i];
      if (newMult > oldMult) {
        score += (newMult - oldMult) * 100;
      }
    }
  } else {
    // 対象覚醒の増分を評価
    const newAwakenCounts = {};
    for (let i = 0; i < 6; i++) {
      const m = newPicks[i];
      if (!m) continue;
      getEffectiveAwakensForSearch(m).forEach(a => { newAwakenCounts[a] = (newAwakenCounts[a] || 0) + 1; });
    }

    for (const aid of strat.targetAwakens) {
      // ソウル系覚醒による加算も含めて比較（例: 幸運のソウル → 操作時間延長＋×2）
      const oldCount = getCountWithSoul(aid, baseline.awakenCounts);
      const newCount = getCountWithSoul(aid, newAwakenCounts);
      const diff = newCount - oldCount;
      if (diff > 0) {
        // 優先度の高い覚醒に高いウェイト
        const weight = (aid === strat.targetAwakens[0] || aid === strat.targetAwakens[1]) ? 100 : 50;
        score += diff * weight;
      }
    }
  }

  return score;
}

/**
 * 最適化検索メイン関数
 */
let optimizeStopRequested = false;

async function runOptimizeSearch(strategy) {
  const resultsEl = document.getElementById('optimize-results');
  const progressEl = document.getElementById('optimize-progress');
  const progressStatus = document.getElementById('optimize-progress-status');
  if (!resultsEl) return;

  optimizeStopRequested = false;
  teamHpEquivCache = new Map(); // チームHP代用: 換算キャッシュをリセット
  resultsEl.innerHTML = '';
  if (progressEl) progressEl.style.display = 'block';
  if (progressStatus) progressStatus.textContent = '最適化検索中...';

  // FABをローディング状態に
  const fabBtn = document.getElementById('recalc-btn-el');
  const fabIconLoading = document.getElementById('recalc-icon-loading');
  const fabIconDefault = document.getElementById('recalc-icon-default');
  const fabIconStop = document.getElementById('recalc-icon-stop');
  const fabLabel = document.getElementById('recalc-label');
  if (fabBtn) {
    fabBtn.classList.add('mini', 'loading-state');
    fabBtn.classList.remove('hint-state', 'stop-state');
    if (fabIconLoading) fabIconLoading.style.display = 'flex';
    if (fabIconDefault) fabIconDefault.style.display = 'none';
    if (fabIconStop) fabIconStop.style.display = 'none';
  }
  // 1.5秒後にストップボタンに変化
  const fabHintTimer = setTimeout(() => {
    if (fabBtn && fabBtn.classList.contains('loading-state')) {
      fabBtn.classList.remove('mini', 'loading-state');
      fabBtn.classList.add('hint-state');
      if (fabIconLoading) fabIconLoading.style.display = 'none';
      if (fabIconStop) fabIconStop.style.display = 'flex';
      if (fabLabel) fabLabel.textContent = '最適化停止はここをクリック';
    }
  }, 1500);
  const fabStopTimer = setTimeout(() => {
    if (fabBtn && fabBtn.classList.contains('hint-state')) {
      fabBtn.classList.remove('hint-state');
      fabBtn.classList.add('mini', 'stop-state');
    }
  }, 4000);

  // FABクリックで停止
  const origOnclick = document.getElementById('fab-recalc')?.onclick;
  const fabRecalc = document.getElementById('fab-recalc');
  if (fabRecalc) {
    fabRecalc.onclick = () => {
      optimizeStopRequested = true;
      clearTimeout(fabHintTimer);
      clearTimeout(fabStopTimer);
      resetRecalcBtn();
      if (progressStatus) progressStatus.textContent = '検索を停止しました';
    };
  }

  // ボタンのアクティブ状態を更新
  document.querySelectorAll('.optimize-strategy-btn').forEach(btn => btn.classList.remove('active'));
  const clickedBtn = document.querySelector(`.optimize-strategy-btn.${strategy}`);
  if (clickedBtn) clickedBtn.classList.add('active');

  await new Promise(r => setTimeout(r, 50)); // UI更新待ち

  const baseline = getCurrentBaseline();
  const currentPicks = {};
  for (let i = 0; i < 6; i++) currentPicks[i] = pinnedAssists[i];

  const improvements = [];
  const usedNos = new Set(Object.values(pinnedAssists).map(m => m.no));

  // 1体入替パターン
  for (let i = 0; i < 6; i++) {
    const originalMonster = currentPicks[i];
    if (!originalMonster) continue;

    // 対象スロットの候補モンスターを取得（固定を一時的に解除してフィルタリング）
    const savedPin = pinnedAssists[i];
    delete pinnedAssists[i];
    const candidates = filterCandidatesForSlot(i);
    pinnedAssists[i] = savedPin;

    for (const candidate of candidates) {
      if (candidate.no === originalMonster.no) continue;
      const newPicks = { ...currentPicks };
      newPicks[i] = candidate;

      // 重複採用制限チェック
      if (!checkDuplicateLimits(newPicks)) continue;

      if (!checkOptimizeConstraints(newPicks, baseline)) continue;

      const score = calcOptimizeScore(newPicks, baseline, strategy);
      if (score > 0) {
        improvements.push({
          slots: [i],
          before: [originalMonster],
          after: [candidate],
          score,
          newPicks,
        });
      }
    }

    // UI応答性のため定期的にyield
    if (i % 2 === 0) {
      if (progressStatus) progressStatus.textContent = `最適化検索中... スロット${i + 1}/6 (${improvements.length}件該当あり)`;
      await new Promise(r => setTimeout(r, 0));
      if (optimizeStopRequested) break;
    }
  }

  // 2体入替パターン（全数探索 + 非同期yield）
  if (progressStatus) progressStatus.textContent = `最適化検索中... 2体入替パターン探索中 (${improvements.length}件該当あり)`;
  await new Promise(r => setTimeout(r, 0));

  let checkCount = 0;
  for (let i = 0; i < 5; i++) {
    for (let j = i + 1; j < 6; j++) {
      const origI = currentPicks[i];
      const origJ = currentPicks[j];
      if (!origI || !origJ) continue;

      // 候補取得（全数）
      const savedPinI = pinnedAssists[i];
      const savedPinJ = pinnedAssists[j];
      delete pinnedAssists[i];
      delete pinnedAssists[j];
      const candidatesI = filterCandidatesForSlot(i);
      const candidatesJ = filterCandidatesForSlot(j);
      pinnedAssists[i] = savedPinI;
      pinnedAssists[j] = savedPinJ;

      for (const ci of candidatesI) {
        if (optimizeStopRequested) break;
        if (ci.no === origI.no) continue;

        for (const cj of candidatesJ) {
          if (optimizeStopRequested) break;
          if (cj.no === origJ.no || cj.no === ci.no) continue;

          checkCount++;
          // 非同期yield: 5000回ごとにUIに制御を返す
          if (checkCount % 5000 === 0) {
            if (progressStatus) progressStatus.textContent = `最適化検索中... ${checkCount.toLocaleString()}件チェック済 (${improvements.length}件該当あり)`;
            await new Promise(r => setTimeout(r, 0));
          }

          const newPicks = { ...currentPicks };
          newPicks[i] = ci;
          newPicks[j] = cj;

          // 重複採用制限チェック
          if (!checkDuplicateLimits(newPicks)) continue;

          if (!checkOptimizeConstraints(newPicks, baseline)) continue;

          const score = calcOptimizeScore(newPicks, baseline, strategy);
          if (score > 0) {
            improvements.push({
              slots: [i, j],
              before: [origI, origJ],
              after: [ci, cj],
              score,
              newPicks,
            });
          }
        }
      }

      if (optimizeStopRequested) break;
      await new Promise(r => setTimeout(r, 0));
    }
    if (optimizeStopRequested) break;
  }

  // スコア順でソート
  improvements.sort((a, b) => b.score - a.score);

  if (progressEl) progressEl.style.display = 'none';

  // FABをリセット & onclickを元に戻す
  clearTimeout(fabHintTimer);
  clearTimeout(fabStopTimer);
  resetRecalcBtn();
  if (fabRecalc && origOnclick) fabRecalc.onclick = origOnclick;

  // 結果表示
  displayOptimizeResults(improvements.slice(0, 10), baseline, strategy);
}

/**
 * BEFORE/AFTERカードで最適化結果を表示
 */
function displayOptimizeResults(results, baseline, strategy) {
  const container = document.getElementById('optimize-results');
  if (!container) return;
  container.innerHTML = '';

  const strat = OPTIMIZE_STRATEGIES[strategy];

  if (results.length === 0) {
    container.innerHTML = `
      <div class="empty-state" style="padding:20px; text-align:center;">
        <div class="emoji-lg">😊</div>
        <p>現在の組み合わせが既に最適です！<br>${strat.label}の改善候補は見つかりませんでした。</p>
      </div>
    `;
    return;
  }

  container.innerHTML = `<div class="optimize-results-header">
    <span class="strategy-badge ${strategy}">${strat.label}</span>
    <span style="color:var(--text-muted); font-size:0.82rem">${results.length}件の改善候補</span>
  </div>`;

  results.forEach((result, idx) => {
    const card = document.createElement('div');
    card.className = 'optimize-result-card';

    let slotsHtml = result.slots.map((slotIdx, k) => {
      const before = result.before[k];
      const after = result.after[k];
      const baseMon = baseMonsters[slotIdx];
      const getAwakensHtml = (m) => {
        if (!m) return '';
        const allAw = getAllAwakens(m);
        if (isVanishingAssist(m) && getVanishGrantedAwakens(m)) {
          const granted = getVanishGrantedAwakens(m);
          return `<div class="vanish-original">${allAw.map(a => `<img src="${awakenIcon(a)}" title="${awakenName(a)}">`).join('')}</div><span class="vanish-plus" style="margin:0 2px;">＋</span><div class="vanish-granted">${granted.map(a => `<img src="${awakenIcon(a)}" title="${awakenName(a)}">`).join('')}</div>`;
        }
        return allAw.map(a => `<img src="${awakenIcon(a)}" title="${awakenName(a)}" class="${hasAwakenAssist(m) ? '' : 'disabled-awaken'}">`).join('');
      };

      const beforeAwakensHtml = getAwakensHtml(before);
      const afterAwakensHtml = getAwakensHtml(after);
      const beforeSkill = getSkillInfo(before);
      const afterSkill = getSkillInfo(after);
      const beforeMult = calcDpsMultiplier(before, baseMonsters[slotIdx]);
      const afterMult = calcDpsMultiplier(after, baseMonsters[slotIdx]);
      const multDiff = afterMult - beforeMult;

      return `
        <div class="optimize-slot-row">
            ${getRoleName(slotIdx)}${baseMon ? ` (${baseMon.name})` : ''}
          <div class="optimize-compare">
            <div class="optimize-before">
              <div class="optimize-compare-label">BEFORE</div>
              <div class="optimize-mon-name" style="display:flex; align-items:center; gap:4px; justify-content:center;">${getMonsterIconHtml(before.no)} No.${before.no} ${before.name}</div>
              <div class="optimize-awakens">${beforeAwakensHtml}</div>
              ${beforeSkill ? `<div class="optimize-skill">${beforeSkill.name} (${beforeSkill.baseTurn}→${beforeSkill.minTurn})</div>` : ''}
              ${beforeMult > 1 ? `<div class="optimize-mult">倍率: x${beforeMult.toFixed(1)}</div>` : ''}
            </div>
            <div class="optimize-arrow">→</div>
            <div class="optimize-after">
              <div class="optimize-compare-label">AFTER</div>
              <div class="optimize-mon-name" style="display:flex; align-items:center; gap:4px; justify-content:center;">${getMonsterIconHtml(after.no)} No.${after.no} ${after.name}</div>
              <div class="optimize-awakens">${afterAwakensHtml}</div>
              ${afterSkill ? `<div class="optimize-skill">${afterSkill.name} (${afterSkill.baseTurn}→${afterSkill.minTurn})</div>` : ''}
              ${afterMult > 1 ? `<div class="optimize-mult ${multDiff > 0 ? 'improved' : ''}">倍率: x${afterMult.toFixed(1)}${multDiff > 0 ? ` (+${multDiff.toFixed(1)})` : ''}</div>` : ''}
            </div>
          </div>
        </div>
      `;
    }).join('');

    // 覚醒差分の計算
    const diffHtml = buildAwakenDiffHtml(result.newPicks, baseline, strategy);

    card.innerHTML = `
      <div class="optimize-card-header">
        <span class="optimize-rank">${idx === 0 ? '🥇' : idx === 1 ? '🥈' : idx === 2 ? '🥉' : `#${idx + 1}`}</span>
        <span class="optimize-score-label">改善スコア: ${result.score.toFixed(0)}</span>
      </div>
      ${slotsHtml}
      ${diffHtml}
      <div class="optimize-actions">
        <button class="btn btn-gold btn-sm btn-apply-optimize" data-idx="${idx}">✅ この変更を適用</button>
      </div>
    `;

    // 適用ボタンのイベント
    card.querySelector('.btn-apply-optimize').addEventListener('click', (e) => {
      const applyBtn = e.currentTarget;

      // pinnedAssistsを更新
      for (let i = 0; i < 6; i++) {
        pinnedAssists[i] = result.newPicks[i];
      }
      updatePinnedUI();

      // ボタンを「適用済み」に変更
      applyBtn.textContent = '✅ 適用済み';
      applyBtn.disabled = true;
      applyBtn.style.opacity = '0.6';

      // 結果をハイライト
      const stLabel = document.getElementById('optimize-progress-status');
      if (stLabel) {
        stLabel.textContent = '適用完了！';
      }

      // 適用された組み合わせパターンを結果カードとして表示
      const awakenCounts = {};
      const assistAwakenCounts = {};
      let sbTotal = 0;
      for (let i = 0; i < 6; i++) {
        const m = result.newPicks[i];
        if (!m) continue;
        // ベース覚醒を含むカウント
        const base = baseMonsters[i];
        if (base) {
          getBaseAwakensContribution(base).forEach(id => {
            if (id === 0 || id === 49) return;
            awakenCounts[id] = (awakenCounts[id] || 0) + 1;
          });
        }
        // アシスト覚醒カウント
        getEffectiveAwakensForSearch(m).forEach(a => {
          awakenCounts[a] = (awakenCounts[a] || 0) + 1;
          assistAwakenCounts[a] = (assistAwakenCounts[a] || 0) + 1;
        });
        // SB計算
        sbTotal += getMonsterSB(m);
        if (slotConditions[i].skillUsable) {
          sbTotal += getHasteTurns(m);
          if (delayAsSB) sbTotal += getDelayTurns(m);
        }
      }

      const appliedResult = {
        picks: result.newPicks,
        awakenCounts,
        assistAwakenCounts,
        score: 0,
        sbTotal
      };

      // 既存の適用結果表示を削除（再適用時の重複防止）
      const existingApplied = card.parentElement.querySelector('.optimize-applied-result');
      if (existingApplied) existingApplied.remove();

      // resultカードを生成して表示
      const appliedWrapper = document.createElement('div');
      appliedWrapper.className = 'optimize-applied-result';
      appliedWrapper.innerHTML = `
        <div class="section-title" style="margin-top:16px;font-size:0.9rem;color:var(--accent-gold)">
          <span class="emoji">📋</span> 適用された組み合わせ
        </div>
      `;
      const resultCard = buildResultCard(appliedResult, 0, false);
      appliedWrapper.appendChild(resultCard);
      card.after(appliedWrapper);

      // 表示位置にスクロール
      setTimeout(() => {
        appliedWrapper.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 100);
    });

    container.appendChild(card);
  });
}

/**
 * 覚醒差分HTMLを生成
 */
function buildAwakenDiffHtml(newPicks, baseline, strategy) {
  const newAwakenCounts = {};
  for (let i = 0; i < 6; i++) {
    const m = newPicks[i];
    if (!m) continue;
    getEffectiveAwakensForSearch(m).forEach(a => { newAwakenCounts[a] = (newAwakenCounts[a] || 0) + 1; });
  }

  // ソウル系覚醒の構成覚醒を加算した上で比較
  const { counts: oldExpanded, soulAdded: oldSoulAdded } = expandSoulCounts(baseline.awakenCounts);
  const { counts: newExpanded, soulAdded: newSoulAdded } = expandSoulCounts(newAwakenCounts);

  // 全覚醒IDを集める（旧・新の両方）
  const allIds = new Set([
    ...Object.keys(oldExpanded).map(Number),
    ...Object.keys(newExpanded).map(Number),
  ]);

  // 変化のある覚醒のみ抽出
  let diffItems = [];
  for (const aid of allIds) {
    const oldCount = oldExpanded[aid] || 0;
    const newCount = newExpanded[aid] || 0;
    const diff = newCount - oldCount;
    if (diff !== 0) {
      const hasSoul = !!(oldSoulAdded[aid] || newSoulAdded[aid]);
      diffItems.push({ id: aid, diff, oldCount, newCount, hasSoul });
    }
  }

  if (diffItems.length === 0) return '';

  // 増加を先、減少を後に並べる
  diffItems.sort((a, b) => b.diff - a.diff);

  const diffHtmlItems = diffItems.map(d => {
    const cls = d.diff > 0 ? 'optimize-diff-added' : 'optimize-diff-removed';
    const sign = d.diff > 0 ? '+' : '';
    return `<span class="${cls}"><img src="${awakenIcon(d.id)}" title="${awakenName(d.id)}">${d.oldCount}→${d.newCount}(${sign}${d.diff})${d.hasSoul ? soulNoteHtml() : ''}</span>`;
  }).join('');

  return `<div class="optimize-diff-section">
    <span class="optimize-diff-label">覚醒合計変化:</span>
    ${diffHtmlItems}
  </div>`;
}

// ==================== 初期化 ====================

document.addEventListener('DOMContentLoaded', async () => {
  // iOS/Safariなどのタッチデバイスで CSS :active を有効化するためのハック
  document.addEventListener('touchstart', function() {}, {passive: true});

  const overlay = document.getElementById('loading-overlay');
  const opening = document.getElementById('opening-animation');

  initInfoModal();

  // データ読み込みとアニメーションを同時に開始
  const [success] = await Promise.all([
    loadAllData(),
    playOpeningAnimation()
  ]);

  if (success) {
    initUI();
    // アニメーション終了後にフェードアウト
    opening.classList.add('fade-out');
    setTimeout(() => {
      opening.style.display = 'none';
    }, 600);
    console.log(`データ読込完了: 全${allMonsters.length} 体, アシスト候補${assistMonsters.length} 体, スキル${Object.keys(skillMap).length} 件`);
  } else {
    // 失敗時は通常のローディング表示に切り替え
    opening.style.display = 'none';
    overlay.style.display = 'flex';
  }
});

// ==================== インフォメーションモーダル ====================
function initInfoModal() {
  const btnShow = document.getElementById('btn-show-info');
  const btnClose = document.getElementById('btn-close-info');
  const overlay = document.getElementById('info-modal-overlay');
  const textContent = document.getElementById('info-text-content');

  if (!btnShow || !overlay) return;

  let isLoaded = false;

  btnShow.addEventListener('click', async () => {
    overlay.style.display = 'flex';
    if (!isLoaded) {
      try {
        const res = await fetch('./取扱説明書.txt');
        if (res.ok) {
          const text = await res.text();
          textContent.textContent = text;
          isLoaded = true;
        } else {
          textContent.textContent = '取扱説明書の読み込みに失敗しました。';
        }
      } catch (err) {
        textContent.textContent = '取扱説明書の読み込みエラー: ' + err.message;
      }
    }
  });

  btnClose.addEventListener('click', () => {
    overlay.style.display = 'none';
  });

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) {
      overlay.style.display = 'none';
    }
  });
}

// FABクリックハンドラ
function handleRecalcClick(event) {
  const btn = document.getElementById('recalc-btn-el');

  // ポップアップ表示中はFABクリックを無視（ポップアップ内ボタンで処理）
  if (searchModePopupActive) return;

  triggerPopEffect(document.getElementById('fab-recalc'));

  if (btn && (btn.classList.contains('stop-state') || btn.classList.contains('hint-state'))) {
    stopOptimization();
    resetRecalcBtn();
  } else if (btn && btn.classList.contains('loading-state')) {
    // ローディング中はクリックを無視
    return;
  } else {
    // 固定3体以上の場合、検索モード選択ポップアップを表示
    const pinnedCount = Object.keys(pinnedAssists).length;
    if (pinnedCount >= 3) {
      showSearchModePopup();
    } else {
      searchModeFast = true; // 2体以下は常に高速（デフォルト）
      runOptimization();
    }
  }
}

// 検索モード選択ポップアップの表示
function showSearchModePopup() {
  searchModePopupActive = true;
  const popup = document.getElementById('search-mode-popup');
  const backdrop = document.getElementById('search-mode-backdrop');
  if (!popup || !backdrop) return;

  // ボタンをリセット
  popup.querySelectorAll('.search-mode-btn').forEach(b => {
    b.classList.remove('sucking', 'fade-away');
    b.style.display = 'flex';
  });

  popup.classList.remove('hide');
  popup.classList.add('show');
  backdrop.classList.remove('hide');
  backdrop.classList.add('show');
}

// 検索モード選択ポップアップの非表示
function hideSearchModePopup() {
  const popup = document.getElementById('search-mode-popup');
  const backdrop = document.getElementById('search-mode-backdrop');
  if (!popup || !backdrop) return;

  popup.classList.remove('show');
  popup.classList.add('hide');
  backdrop.classList.remove('show');
  backdrop.classList.add('hide');
  setTimeout(() => {
    popup.style.display = '';
    popup.classList.remove('hide');
    backdrop.style.display = '';
    backdrop.classList.remove('hide');
    searchModePopupActive = false;
  }, 350);
}

// 検索モード選択後の処理
function selectSearchMode(mode, clickedBtn) {
  // バブルエフェクト
  triggerPopEffect(clickedBtn);

  // もう一方をフェードアウト
  const popup = document.getElementById('search-mode-popup');
  popup.querySelectorAll('.search-mode-btn').forEach(b => {
    if (b !== clickedBtn) b.classList.add('fade-away');
  });

  // 選択ボタンを吸い込み
  setTimeout(() => {
    clickedBtn.classList.add('sucking');
  }, 100);

  // ポップアップ消去 & 計算開始
  setTimeout(() => {
    const backdrop = document.getElementById('search-mode-backdrop');
    popup.classList.remove('show');
    popup.classList.add('hide');
    if (backdrop) {
      backdrop.classList.remove('show');
      backdrop.classList.add('hide');
    }
  }, 500);

  setTimeout(() => {
    searchModePopupActive = false;
    // 検索モードをセット
    searchModeFast = (mode === 'fast');
    runOptimization();
  }, 700);
}

// 弾けるエフェクト
function triggerPopEffect(parent) {
  if (!parent) return;
  const colors = ['#8b5cf6', '#d946ef', '#f59e0b', '#10b981', '#3b82f6'];
  const count = 12;

  for (let i = 0; i < count; i++) {
    const p = document.createElement('div');
    p.className = 'burst-particle';
    const angle = (i / count) * Math.PI * 2;
    const dist = 40 + Math.random() * 40;
    const tx = Math.cos(angle) * dist;
    const ty = Math.sin(angle) * dist;

    p.style.setProperty('--tx', `${tx}px`);
    p.style.setProperty('--ty', `${ty}px`);
    p.style.backgroundColor = colors[Math.floor(Math.random() * colors.length)];
    p.style.left = '50%';
    p.style.top = '50%';

    parent.appendChild(p);
    setTimeout(() => p.remove(), 700);
  }
}

// 再計算ボタンの状態リセット
function resetRecalcBtn() {
  const btn = document.getElementById('recalc-btn-el');
  const label = document.getElementById('recalc-label');
  const iconDefault = document.getElementById('recalc-icon-default');
  const iconLoading = document.getElementById('recalc-icon-loading');
  const iconStop = document.getElementById('recalc-icon-stop');

  if (btn) {
    btn.classList.remove('fab-shrink', 'fab-expand', 'loading-state', 'stop-state', 'hint-state', 'mini');
    if (label) {
      label.textContent = '再計算';
      label.style.display = 'block';
    }
    if (iconDefault) iconDefault.style.display = 'block';
    if (iconLoading) iconLoading.style.display = 'none';
    if (iconStop) iconStop.style.display = 'none';
  }
  // ポップアップも非表示に
  hideSearchModePopup();
}

// ==================== QR Code Import Logic ====================

let qrStream = null;

function openQrModal() {
  const modal = document.getElementById('qr-modal-overlay');
  modal.style.display = 'flex';
  const fileStatus = document.getElementById('qr-file-status');
  if (fileStatus) fileStatus.textContent = '';
  const fileInput = document.getElementById('qr-file-input');
  if (fileInput) fileInput.value = '';
}

function closeQrModal() {
  const modal = document.getElementById('qr-modal-overlay');
  modal.style.display = 'none';
  stopQrCamera();
}

function stopQrCamera() {
  if (qrStream) {
    qrStream.getTracks().forEach(track => track.stop());
    qrStream = null;
  }
  const video = document.getElementById('qr-video');
  if (video) video.srcObject = null;
  const container = document.getElementById('qr-video-container');
  if (container) container.style.display = 'none';
}

async function startQrCamera() {
  const video = document.getElementById('qr-video');
  const container = document.getElementById('qr-video-container');
  const btn = document.getElementById('qr-camera-btn');
  const canvas = document.getElementById('qr-canvas');
  const ctx = canvas.getContext('2d');

  try {
    qrStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    video.srcObject = qrStream;
    video.setAttribute('playsinline', true);
    video.play();
    container.style.display = 'block';

    const scanCode = () => {
      if (!qrStream) return;
      if (video.readyState === video.HAVE_ENOUGH_DATA) {
        canvas.height = video.videoHeight;
        canvas.width = video.videoWidth;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);

        // Wait for jsQR to be loaded
        if (typeof jsQR !== 'undefined') {
          const code = jsQR(imageData.data, imageData.width, imageData.height, {
            inversionAttempts: "attemptBoth",
          });
          if (code) {
            console.log("Found QR code via Camera:", code.data);
            processPdcQrData(code.data);
            return;
          }
        }
      }
      requestAnimationFrame(scanCode);
    };
    requestAnimationFrame(scanCode);
  } catch (err) {
    console.error("Camera error:", err);
    alert('カメラの起動に失敗しました。権限を確認してください。');
  }
}

// File Upload Event
document.addEventListener('DOMContentLoaded', () => {
  const fileInput = document.getElementById('qr-file-input');
  if (fileInput) {
    fileInput.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (!file) return;

      const fileStatus = document.getElementById('qr-file-status');
      fileStatus.textContent = '読み込み中...';

      const reader = new FileReader();
      reader.onload = (event) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.getElementById('qr-canvas');
          const ctx = canvas.getContext('2d');
          canvas.width = img.width;
          canvas.height = img.height;
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

          // --- 強力な多重解析ロジック ---
          if (typeof jsQR !== 'undefined') {
            const tryDecode = (data, w, h) => {
              return jsQR(data, w, h, { inversionAttempts: "attemptBoth" });
            };

            let code = null;

            // パターン1: オリジナル画像
            const originalData = ctx.getImageData(0, 0, img.width, img.height);
            code = tryDecode(originalData.data, originalData.width, originalData.height);

            // パターン2: 余白付き画像 (クワイエットゾーン不足対策)
            if (!code) {
              const padding = Math.max(20, Math.floor(img.width * 0.1));
              const paddedCanvas = document.createElement('canvas');
              paddedCanvas.width = img.width + padding * 2;
              paddedCanvas.height = img.height + padding * 2;
              const pCtx = paddedCanvas.getContext('2d');
              pCtx.fillStyle = '#ffffff';
              pCtx.fillRect(0, 0, paddedCanvas.width, paddedCanvas.height);
              pCtx.drawImage(img, padding, padding);
              const paddedData = pCtx.getImageData(0, 0, paddedCanvas.width, paddedCanvas.height);
              code = tryDecode(paddedData.data, paddedData.width, paddedData.height);
            }

            // パターン3: グレースケール & 強コントラスト (低画質・暗い画像対策)
            if (!code) {
              const contrastCanvas = document.createElement('canvas');
              contrastCanvas.width = img.width;
              contrastCanvas.height = img.height;
              const cCtx = contrastCanvas.getContext('2d');
              cCtx.filter = 'grayscale(100%) contrast(200%) brightness(120%)';
              cCtx.drawImage(img, 0, 0);
              const contrastData = cCtx.getImageData(0, 0, img.width, img.height);
              code = tryDecode(contrastData.data, contrastData.width, contrastData.height);
            }

            // パターン4: 2倍に拡大 (小さなQRコード・エイリアシング対策)
            if (!code) {
              const scaleCanvas = document.createElement('canvas');
              const sSize = 2; // 2x upscale
              scaleCanvas.width = img.width * sSize;
              scaleCanvas.height = img.height * sSize;
              const sCtx = scaleCanvas.getContext('2d');
              sCtx.imageSmoothingEnabled = false; // エッジをぼかさないようにピクセル補間をオフ
              sCtx.drawImage(img, 0, 0, scaleCanvas.width, scaleCanvas.height);
              // さらに余白も追加
              const finalCanvas = document.createElement('canvas');
              const p = 40;
              finalCanvas.width = scaleCanvas.width + p * 2;
              finalCanvas.height = scaleCanvas.height + p * 2;
              const fCtx = finalCanvas.getContext('2d');
              fCtx.fillStyle = '#ffffff';
              fCtx.fillRect(0, 0, finalCanvas.width, finalCanvas.height);
              fCtx.drawImage(scaleCanvas, p, p);
              const finalData = fCtx.getImageData(0, 0, finalCanvas.width, finalCanvas.height);
              code = tryDecode(finalData.data, finalData.width, finalData.height);
            }

            if (code) {
              fileStatus.textContent = '読み込み成功！';
              processPdcQrData(code.data);
            } else {
              fileStatus.textContent = 'エラー：QRコードが見つかりませんでした。画質や余白を確認してください。';
              setTimeout(() => { fileStatus.textContent = ''; }, 5000);
            }
          } else {
            fileStatus.textContent = 'jsQRライブラリが読み込まれていません。';
          }
        };
        img.src = event.target.result;
      };
      reader.readAsDataURL(file);
    });
  }
});

function processPdcQrData(data) {
  closeQrModal();

  // Basic validation for PDC QR starts with `1,0]` or similar structures
  if (!data.includes(']')) {
    alert("PDCのパーティQRコードとして認識できませんでした。");
    return;
  }

  // QRコード出力機能用：元データ全体を保持
  pdcQrRawData = data;

  // Parse blocks separated by `}`
  const blocks = data.split('}');

  // Process each block to find base and assist IDs
  let successCount = 0;

  for (const block of blocks) {
    const items = block.split(',');

    // Check if block contains a slot index indicator prefixed with "0f"
    const slotItem = items.find(i => i.startsWith('0f'));
    if (!slotItem) continue;

    const slotStr = slotItem.substring(2);
    const slotIdx = parseInt(slotStr, 36);

    // Leader(0), Subs(1-4), Helper(5)
    if (isNaN(slotIdx) || slotIdx < 0 || slotIdx > 5) continue;

    // Find Base ID prefixed with "00"
    const baseItem = items.find(i => i.startsWith('00') && i.length > 2);
    // Find Assist ID prefixed with "09"
    const assistItem = items.find(i => i.startsWith('09') && i.length > 2);

    if (baseItem) {
      const baseIdStr = baseItem.substring(2);
      const baseId = parseInt(baseIdStr, 36);

      const baseMonster = allMonsters.find(m => m.no === baseId);
      if (baseMonster) {
        selectBaseMonster(slotIdx, baseMonster);
        successCount++;

        // 超覚醒の読み込み（08プレフィックス）
        const superAwakenItem = items.find(i => i.startsWith('08') && i.length > 2);
        if (superAwakenItem) {
          const pdcSuperAwakenId = parseInt(superAwakenItem.substring(2), 36);
          if (pdcSuperAwakenId > 0) {
            const localId = pdcToLocalAwakenId(pdcSuperAwakenId);
            // モンスターのsuperAwakensに含まれるか確認
            if (Array.isArray(baseMonster.superAwakens) && baseMonster.superAwakens.includes(localId)) {
              baseSuperAwakens[slotIdx] = localId;
              updateSuperAwakenButton(slotIdx);
            }
          }
        }

        // シンクロ覚醒の読み込み（0gプレフィックス）
        const synchroItem = items.find(i => i.startsWith('0g') && i.length > 2);
        if (synchroItem) {
          const pdcSynchroId = parseInt(synchroItem.substring(2), 36);
          if (pdcSynchroId > 0 && baseMonster.synchroAwaken && typeof baseMonster.synchroAwaken === 'object') {
            const localId = pdcToLocalAwakenId(pdcSynchroId);
            if (baseMonster.synchroAwaken.awaken === localId) {
              baseSynchroAwakens[slotIdx] = true;
              const synchroToggle = document.getElementById(`synchro-toggle-${slotIdx}`);
              if (synchroToggle) synchroToggle.checked = true;
            }
          }
        }

        if (assistItem) {
          const assistIdStr = assistItem.substring(2);
          const assistId = parseInt(assistIdStr, 36);
          const assistMonster = assistMonsters.find(m => m.no === assistId);
          if (assistMonster) {
            selectPreAssist(slotIdx, assistMonster);
          }
        }
      }
    }
  }

  if (successCount > 0) {
    // Show visual feedback that slots are filled
    const step0Button = document.getElementById('qr-import-btn');
    const oldText = step0Button.innerText;
    step0Button.innerText = "読み込み完了！";
    step0Button.classList.add('btn-gold');
    setTimeout(() => {
      step0Button.innerText = oldText;
      step0Button.classList.remove('btn-gold');
    }, 2000);
  } else {
    alert("読み込めるモンスター情報が見つかりませんでした。");
  }
}

// ==================== QR Code Generation Logic ====================

/**
 * 数値をbase36文字列に変換
 */
function toBase36(n) {
  if (n < 0) return '-' + toBase36(-n);
  if (n === 0) return '0';
  const chars = '0123456789abcdefghijklmnopqrstuvwxyz';
  let result = '';
  while (n > 0) {
    result = chars[n % 36] + result;
    n = Math.floor(n / 36);
  }
  return result;
}

/**
 * アシスト組み合わせからPDC形式のQRコードテキストデータを生成
 * @param {Array} picks - アシストモンスター配列（6体分、result.picks）
 * @returns {string} PDC形式のQRコードデータ文字列
 */
function buildQrDataForPattern(picks) {
  if (!picks || picks.length !== 6) return null;
  if (!baseMonsters.every(b => b !== null)) return null;

  // ケース②: PDC QRコードを読み込み済みの場合
  if (pdcQrRawData) {
    return buildQrDataFromExisting(picks);
  }

  // ケース①: QR未読み込みの場合（新規構築）
  return buildQrDataFresh(picks);
}

/**
 * ケース①: QR未読み込み時 - ベース+アシストで新規にQRデータを構築
 */
function buildQrDataFresh(picks) {
  const blocks = [];
  const b36_99 = toBase36(99);  // レベル99, +99

  for (let slot = 0; slot < 6; slot++) {
    const baseMon = baseMonsters[slot];
    const assistMon = picks[slot];
    if (!baseMon) return null;

    const items = [];
    items.push('00' + toBase36(baseMon.no));  // ベースモンスターID
    items.push('0f' + slot);                   // スロットインデックス
    items.push('03' + b36_99);                 // レベル 99
    items.push('04' + b36_99);                 // +HP 99
    items.push('05' + b36_99);                 // +ATK 99
    items.push('06' + b36_99);                 // +RCV 99

    // 超覚醒
    const superAwaken = baseSuperAwakens[slot];
    if (superAwaken != null) {
      items.push('07-1');                         // 超覚醒有効フラグ
      items.push('08' + toBase36(localToPdcAwakenId(superAwaken)));
    } else {
      items.push('07-1');                         // 超覚醒なし
      items.push('080');                          // 超覚醒IDなし
    }

    // シンクロ覚醒
    if (baseSynchroAwakens[slot] && baseMon.synchroAwaken && typeof baseMon.synchroAwaken === 'object') {
      const synchroId = baseMon.synchroAwaken.awaken;
      if (synchroId != null) {
        items.push('0g' + toBase36(localToPdcAwakenId(synchroId)));
      }
    }

    // 同種モンスターの参照ID（01プレフィックス）を追加
    // 同じモンスターが複数スロットに存在する場合
    const sameBaseSlots = baseMonsters.filter(b => b && b.no === baseMon.no);
    if (sameBaseSlots.length > 1) {
      items.push('01' + toBase36(baseMon.no));
    }

    // アシストモンスター
    if (assistMon) {
      items.push('09' + toBase36(assistMon.no));  // アシストID
      items.push('0a' + b36_99);                   // アシスト+HP 99
      items.push('0b' + b36_99);                   // アシスト+ATK 99
      items.push('0c' + b36_99);                   // アシスト+RCV 99
      items.push('0d' + b36_99);                   // アシストレベル 99
      items.push('0e-1');                           // アシスト超覚醒なし
    }

    blocks.push(items.join(','));
  }

  // ヘッダー + ブロックを連結
  return '1,0]0}' + blocks.join('}');
}

/**
 * ケース②: QR読み込み済み時 - 元データのアシスト部分のみ差し替え
 */
function buildQrDataFromExisting(picks) {
  const allParts = pdcQrRawData.split('}');
  const header = allParts[0]; // "1,0]X" 部分
  const originalBlocks = allParts.slice(1);
  const b36_99 = toBase36(99);

  // 各スロットの元ブロックをスロットインデックスで探す
  const slotBlockMap = {};
  for (const block of originalBlocks) {
    const items = block.split(',');
    const slotItem = items.find(i => i.startsWith('0f'));
    if (slotItem) {
      const slotIdx = parseInt(slotItem.substring(2), 36);
      if (slotIdx >= 0 && slotIdx <= 5) {
        slotBlockMap[slotIdx] = block;
      }
    }
  }

  const newBlocks = [];
  for (let slot = 0; slot < 6; slot++) {
    const assistMon = picks[slot];
    const originalBlock = slotBlockMap[slot];

    if (!originalBlock) {
      // 元データにこのスロットがない場合は新規構築
      const baseMon = baseMonsters[slot];
      if (!baseMon) return null;
      const items = [];
      items.push('00' + toBase36(baseMon.no));
      items.push('0f' + slot);
      items.push('03' + b36_99);
      items.push('04' + b36_99);
      items.push('05' + b36_99);
      items.push('06' + b36_99);
      // 超覚醒
      const superAwaken = baseSuperAwakens[slot];
      if (superAwaken != null) {
        items.push('07-1');
        items.push('08' + toBase36(localToPdcAwakenId(superAwaken)));
      } else {
        items.push('07-1');
        items.push('080');
      }
      // シンクロ覚醒
      if (baseSynchroAwakens[slot] && baseMon.synchroAwaken && typeof baseMon.synchroAwaken === 'object') {
        const synchroId = baseMon.synchroAwaken.awaken;
        if (synchroId != null) {
          items.push('0g' + toBase36(localToPdcAwakenId(synchroId)));
        }
      }
      if (assistMon) {
        items.push('09' + toBase36(assistMon.no));
        items.push('0a' + b36_99);
        items.push('0b' + b36_99);
        items.push('0c' + b36_99);
        items.push('0d' + b36_99);
        items.push('0e-1');
      }
      newBlocks.push(items.join(','));
      continue;
    }

    // 元ブロックのアイテムを解析
    const items = originalBlock.split(',');

    // 元のアシストIDを取得
    const origAssistItem = items.find(i => i.startsWith('09') && i.length > 2);
    const origAssistId = origAssistItem ? parseInt(origAssistItem.substring(2), 36) : null;

    // アシスト関連フィールドを除去（09, 0a, 0b, 0c, 0d, 0e）
    // 超覚醒(07, 08)とシンクロ覚醒(0g)も更新するため除去して再追加する
    const nonAssistItems = items.filter(i => {
      if (i.length < 2) return true;
      const prefix = i.substring(0, 2);
      return !['09', '0a', '0b', '0c', '0d', '0e', '07', '08', '0g'].includes(prefix);
    });

    // 超覚醒/シンクロ覚醒の再追加
    const superAwaken2 = baseSuperAwakens[slot];
    if (superAwaken2 != null) {
      nonAssistItems.push('07-1');
      nonAssistItems.push('08' + toBase36(localToPdcAwakenId(superAwaken2)));
    } else {
      nonAssistItems.push('07-1');
      nonAssistItems.push('080');
    }
    const baseMon2 = baseMonsters[slot];
    if (baseSynchroAwakens[slot] && baseMon2 && baseMon2.synchroAwaken && typeof baseMon2.synchroAwaken === 'object') {
      const synchroId2 = baseMon2.synchroAwaken.awaken;
      if (synchroId2 != null) {
        nonAssistItems.push('0g' + toBase36(localToPdcAwakenId(synchroId2)));
      }
    }

    // 新しいアシスト情報を追加
    if (assistMon) {
      nonAssistItems.push('09' + toBase36(assistMon.no));

      if (origAssistId !== null && origAssistId === assistMon.no) {
        // 同じアシストの場合は元のアシスト詳細を復元
        const origAssistFields = items.filter(i => {
          if (i.length < 2) return false;
          const prefix = i.substring(0, 2);
          return ['0a', '0b', '0c', '0d', '0e'].includes(prefix);
        });
        nonAssistItems.push(...origAssistFields);
      } else {
        // 異なるアシストの場合はデフォルト値
        nonAssistItems.push('0a' + b36_99);
        nonAssistItems.push('0b' + b36_99);
        nonAssistItems.push('0c' + b36_99);
        nonAssistItems.push('0d' + b36_99);
        nonAssistItems.push('0e-1');
      }
    }

    newBlocks.push(nonAssistItems.join(','));
  }

  return header + '}' + newBlocks.join('}');
}

/**
 * QRコードをポップアップモーダルに表示
 */
function showQrCodePopup(picks) {
  const modal = document.getElementById('qr-display-modal');
  const container = document.getElementById('qr-display-canvas-container');
  const errorEl = document.getElementById('qr-display-error');
  if (!modal || !container) return;

  container.innerHTML = '';
  errorEl.style.display = 'none';

  const qrData = buildQrDataForPattern(picks);
  if (!qrData) {
    errorEl.textContent = 'ベースモンスターが6体すべて入力されていません。';
    errorEl.style.display = 'block';
    modal.style.display = 'flex';
    return;
  }

  modal.style.display = 'flex';

  try {
    new QRCode(container, {
      text: qrData,
      width: 400, // 表示サイズより大きめに生成して解像度を確保
      height: 400,
      colorDark: '#000000',
      colorLight: '#ffffff',
      correctLevel: QRCode.CorrectLevel.M
    });

    // qrcodejs自体に余白設定が乏しいため、生成後にキャンバスへ余白を乗せる等の調整はCSS側でも補完するが、
    // ここで一旦生成。
  } catch (err) {
    console.error('QR code generation error:', err);
    errorEl.textContent = 'QRコードの生成に失敗しました: ' + err.message;
    errorEl.style.display = 'block';
  }
}

/**
 * QRコード表示モーダルを閉じる
 */
function closeQrDisplayModal() {
  const modal = document.getElementById('qr-display-modal');
  if (modal) modal.style.display = 'none';
}

/**
 * 比較表のセルにQRコードをインライン描画
 * @param {HTMLElement} cell - 描画先のtdセル
 * @param {Array} picks - アシストモンスター配列
 */
function renderQrCodeInCell(cell, picks) {
  const qrData = buildQrDataForPattern(picks);
  if (!qrData) {
    cell.innerHTML = '<span style="color:var(--text-muted); font-size:0.75rem;">生成不可</span>';
    return;
  }

  try {
    cell.innerHTML = '';
    new QRCode(cell, {
      text: qrData,
      width: 400, // 解像度向上のためさらに引き上げ
      height: 400,
      colorDark: '#000000',
      colorLight: '#ffffff',
      correctLevel: QRCode.CorrectLevel.M
    });
  } catch (err) {
    cell.innerHTML = '<span style="color:var(--accent-red); font-size:0.75rem;">生成エラー</span>';
  }
}
