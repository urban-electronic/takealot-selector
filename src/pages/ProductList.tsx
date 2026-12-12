import { Fragment, useEffect, useLayoutEffect, useState, useRef } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useApi, useDataSource } from '../DataSourceContext';
import { openUrl } from '../api';
import { getStoreStorageKey, readStoreStorage, getActiveStoreId, getStores, sellerImages, previewSellerSync, applySellerSync, getFxRates, getMarketPriceStatus, saveMarketPrices, syncMarketPrices, type MarketPriceStatus, type SellerSyncResult } from '../remoteApi';
import type { Product, ProcurementRecord } from '../types';
import { formatPrice, formatPercent, SELECTION_STATUS_MAP, SHIPPING_METHODS, LINK_STATUS_OPTIONS, LINK_STATUS_MAP } from '../types';
import { ProductImage } from '../utils/imageFallback';
import { FALLBACK_FX, MARKET_META, MARKET_ORDER, buildMarketBatch, describeSkipped, formatMarketPrice, formatSyncTime, formatZar, formatZarPrice, fxCaption, marketInsights, parseMarketPrices, staleNote, toZar, visibleMarkets, type MarketCode } from '../utils/marketPrice';
import { useFxRates } from '../utils/useFxRates';
import { beijingClock, todayLocal } from '../utils/datetime';
import { isPlaceholderLabel, isSuspiciousSkuToken, skuVariants, variantLabels, variantTitles } from '../utils/variants';
import { isAgencyStoreName } from '../utils/agencyStore';
import { buildLabelBundle, saveLabelBundle } from '../utils/labelPdf';
import { isEan13 } from '../utils/ean';
import { safeSetItem } from '../utils/storage';
import { copyText } from '../utils/clipboard';
import { notifyCatalogChanged } from '../utils/catalogEvents';

/**
 * 历史产品没有 variant_titles：分支行原本每行都重复 PLID 级共享标题，
 * 多个 SKU 看起来一模一样。这里退而用「规格名 · 共享标题」给出区分度，
 * 纯展示兜底，不改数据库；后台回填成功后 titles 会优先取真实变体标题。
 */
const branchFallbackTitle = (label: string, shared: string): string => {
  const name = (shared || '').trim();
  const spec = (label || '').trim();
  if (spec && !isPlaceholderLabel(spec)) return name ? `${spec} · ${name}` : spec;
  return name || '英文品名待回抓';
};

// 需要重新抓图的行：缺图，或者分支变体的图片仍是主变体那张（同组同图）。
const imageRefetchPending = (rows: Product[]) => {
  const primaryImage = new Map<string, string>();
  rows.forEach(row => {
    if (row.variant_group && row.is_primary_variant !== false && row.product_image_url) {
      primaryImage.set(row.variant_group, row.product_image_url);
    }
  });
  return rows.filter(row => {
    if (!row.takealot_url || row.product_image_path) return false;
    if (!row.product_image_url) return true;
    return !!(row.variant_group && row.is_primary_variant === false
      && row.product_image_url === primaryImage.get(row.variant_group));
  });
};

// --- 列定义 ---
interface ColumnDef {
  key: string;
  label: string;
  defaultWidth: number;
}

const allColumns: ColumnDef[] = [
  { key: 'select', label: '勾选', defaultWidth: 40 },
  { key: 'product_no', label: '#', defaultWidth: 50 },
  { key: 'link_status', label: '链接状态', defaultWidth: 104 },
  { key: 'image', label: '图片', defaultWidth: 80 },
  { key: 'product_name', label: '标题', defaultWidth: 200 },
  { key: 'chinese_product_name', label: '中文品名', defaultWidth: 120 },
  { key: 'actual_sale_price_zar', label: '售价', defaultWidth: 132 },
  { key: 'market_prices', label: '参考价（R）', defaultWidth: 210 },
  { key: 'fee_category', label: 'Fee品类', defaultWidth: 140 },
  { key: 'competing_sellers_count', label: '竞品卖家数', defaultWidth: 90 },
  { key: 'wishlist_count', label: 'Wishlist', defaultWidth: 92 },
  { key: 'profit_margin', label: '利润率', defaultWidth: 80 },
  { key: 'profit_zar', label: '利润', defaultWidth: 80 },
  // SKU 列要同时放下 13 位数字和「复制」按钮，140 会挤成两行。
  { key: 'sku', label: 'SKU', defaultWidth: 168 },
  { key: 'minimum_price_at_20_margin', label: '最低@20%', defaultWidth: 80 },
  { key: 'minimum_price_at_15_margin', label: '最低@15%', defaultWidth: 80 },
  { key: 'shipping_method', label: '运输方式', defaultWidth: 90 },
  { key: 'selection_status', label: '状态', defaultWidth: 90 },
  { key: 'actions', label: '操作', defaultWidth: 220 },
];

// 上架建议零售价口径：RRP = 售价 × 1.5，与后端 RRP_MULTIPLIER 保持同值。
// 前端显式带这个倍数，弹窗文案也用它，避免「界面写 1.5、后端按 1.2 提交」。
const RRP_MULTIPLIER = 1.5;

const LS_VISIBLE_KEY = 'productListVisibleColumns';
const LS_ORDER_KEY = 'productListColumnOrder';
// 记录「上一次看到的完整列清单」。只用来算差集识别版本新加的列：
// 新列自动显示一次，用户主动隐藏的老列永远不复活。见 hydrateVisibleColumns。
const LS_KNOWN_COLUMNS_KEY = 'productListKnownColumns';
const LS_SELECTED_SKUS_KEY = 'productListSelectedSkus';
// 产品级勾选（按 product.id）与 SKU 级勾选是两件事：
//   - 批量上架要的是「产品」（后端按 product_id 自己拿 PLID/TSIN 换 Barcode），
//     未上架的产品本来就没有 SKU，用 SKU 集合做门禁会把要上架的行全挡在门外；
//   - 出标签、进装箱单要的是「SKU / EAN-13」，那是另一套。
// 早前只存 SKU 集合，于是「没上架的勾不上、已上架的才能勾」—— 逻辑正好反了。
const LS_SELECTED_PRODUCTS_KEY = 'productListSelectedProducts';

/** Validate saved column order against canonical allColumns keys:
 *  - Remove stale keys no longer in allColumns
 *  - Append missing new keys to the end */
function validateColumnOrder(saved: string[], canonical: string[]): string[] {
  const canonicalSet = new Set(canonical);
  const cleaned = saved.filter(k => canonicalSet.has(k));
  const cleanedSet = new Set(cleaned);
  const missing = canonical.filter(k => !cleanedSet.has(k));
  return [...cleaned, ...missing];
}

/** 列「可见性」不能复用列「顺序」的校验：顺序要把新增列补进来，可见性里缺失的
 *  key 恰恰是用户主动隐藏的列，补回来就等于刷新后设置全部复原（列设置形同虚设）。
 *  这里只过滤僵尸 key、去重，其余一律尊重用户的选择。 */
function validateVisibleColumns(saved: string[], canonical: string[]): string[] {
  const canonicalSet = new Set(canonical);
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const key of saved) {
    if (!canonicalSet.has(key) || seen.has(key)) continue;
    seen.add(key);
    cleaned.push(key);
  }
  return cleaned;
}

/** 版本升级前就存在的列。老用户没有 LS_KNOWN_COLUMNS_KEY 基线，只能靠这份
 *  清单判断「哪些列是这次新加的」；否则差集会把用户藏起来的所有列一次全放回来。
 *  有基线之后就不再读它，以后新增列自动由差集识别。 */
const UPGRADE_NEW_COLUMNS = ['wishlist_count'];

/** 列可见性初始化，兼顾两件互相冲突的事：
 *  1. 新版加的列必须让老用户看得见（否则「同步 Wishlist」跑完也看不到数字）；
 *  2. 用户主动隐藏的列不能被刷新复活（列设置形同虚设）。
 *  做法是另存一份「已知列清单」，只把差集里的新列补进来；known 立刻更新成
 *  当前完整清单，所以同一列只会自动显示一次，之后用户再隐藏就一直是隐藏。 */
function hydrateVisibleColumns(canonical: string[]): string[] {
  let saved: unknown = null;
  try {
    const raw = localStorage.getItem(LS_VISIBLE_KEY);
    if (raw) saved = JSON.parse(raw);
  } catch { /* 坏数据按首次访问处理 */ }

  if (!Array.isArray(saved)) {
    safeSetItem(LS_VISIBLE_KEY, JSON.stringify(canonical));
    safeSetItem(LS_KNOWN_COLUMNS_KEY, JSON.stringify(canonical));
    return canonical;
  }

  const visible = validateVisibleColumns(saved, canonical);
  let known: unknown = null;
  try {
    const raw = localStorage.getItem(LS_KNOWN_COLUMNS_KEY);
    if (raw) known = JSON.parse(raw);
  } catch { /* ignore */ }
  const baseline = Array.isArray(known)
    ? known
    : canonical.filter(key => !UPGRADE_NEW_COLUMNS.includes(key));
  const baselineSet = new Set(baseline);
  const visibleSet = new Set(visible);
  const fresh = canonical.filter(key => !baselineSet.has(key) && !visibleSet.has(key));
  const next = [...visible, ...fresh];
  safeSetItem(LS_VISIBLE_KEY, JSON.stringify(next));
  safeSetItem(LS_KNOWN_COLUMNS_KEY, JSON.stringify(canonical));
  return next;
}

// 「精简视图」只留判断和下单真正要扫的列；它必须用户主动点，不能偷偷改老用户的
// 默认视图——老用户 localStorage 里已经存着全套列，硬改默认值他们根本看不到效果。
const LEAN_COLUMNS = [
  'select', 'image', 'product_name', 'chinese_product_name',
  'actual_sale_price_zar', 'profit_margin', 'selection_status', 'actions',
];

function variantKind(label: string): string {
  if (/(黑|白|红|蓝|绿|黄|紫|粉|灰|棕|咖|卡其|军绿|藏蓝|颜色|色$)/.test(label)) return '颜色';
  if (/(^|\s)(XS|S|M|L|XL|XXL)(\s|$)|码|尺寸|厘米|cm|mm|英寸|inch/i.test(label)) return '尺寸';
  if (/\d+\s*(个|只|件|包|片|套|pcs|pack)/i.test(label)) return '数量';
  if (/型号|版本|代|款/.test(label)) return '型号';
  return '款式';
}

function variantSpec(label: string, allLabels: string[]): string {
  const direct = label.match(/\b(?:\d+\s*(?:GB|TB)|XXXS|XXS|XS|S|M|L|XL|XXL|XXXL|\d+(?:\.\d+)?\s*(?:cm|mm|inch|英寸|码))\b/i);
  if (direct) return direct[0].replace(/\s+/g, '').toUpperCase();
  const color = label.match(/(藏蓝|军绿|卡其|墨绿|深蓝|浅蓝|天蓝|玫红|粉红|黑色|白色|红色|蓝色|绿色|黄色|紫色|粉色|灰色|棕色|咖色|黑|白|红|蓝|绿|黄|紫|粉|灰|棕)$/);
  if (color) return color[1];
  if (allLabels.length > 1) {
    let prefix = allLabels[0];
    while (prefix && !allLabels.every(item => item.startsWith(prefix))) prefix = prefix.slice(0, -1);
    const distinct = label.slice(prefix.length).replace(/^[\s\-_/]+|[\s\-_/]+$/g, '');
    if (distinct) return distinct.slice(0, 12);
  }
  return label.slice(0, 12) || '待确认';
}

export default function ProductList({ operationsOnly = false }: { operationsOnly?: boolean } = {}) {
  const api = useApi();
  const { dataSource } = useDataSource();
  // 「同步卖家后台」的预览结果。同步只改商品主档，不改展示方式——同步完，
  // 商品就是普通产品行，用原来的搜索框和表格就能看到，没有第二套结果页。
  const [syncPlan, setSyncPlan] = useState<SellerSyncResult | null>(null);
  const [syncPlidInput, setSyncPlidInput] = useState('');
  const [syncScope, setSyncScope] = useState<{ storeId: string; plids: string[]; input: string; buyableOnly: boolean } | null>(null);
  const syncLock = useRef(false);
  useEffect(() => {
    if (!syncPlan) return;
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') setSyncPlan(null); };
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', close);
    return () => { document.body.style.overflow = previous; document.removeEventListener('keydown', close); };
  }, [syncPlan]);
  const [assistBusy, setAssistBusy] = useState(false);
  const [assistError, setAssistError] = useState('');
  /** 成功类提示单独一个状态：用 role="status" 播报，不会被读屏当成错误 */
  const [assistNotice, setAssistNotice] = useState('');
  const [wishlistBusy, setWishlistBusy] = useState(false);
  const readSellerPlan = async (createOnly: boolean, buyableOnly = false) => {
    if (syncLock.current) return;
    const input = syncPlidInput;
    const plids = [...new Set(input.trim().split(/[\s,，、]+/).filter(Boolean))];
    if (createOnly && !buyableOnly && (!plids.length || plids.length > 200 || plids.some(id => !/^[0-9]+$/.test(id)))) {
      setAssistError('请输入 1–200 个数字 PLID，用逗号或空格分隔。');
      return;
    }
    const storeId = getActiveStoreId();
    syncLock.current = true;
    setSyncScope(null);
    setAssistBusy(true); setAssistError(''); setAssistNotice('');
    try {
      if (buyableOnly && !createOnly) return;
      const plan = buyableOnly ? await previewSellerSync(undefined, true, storeId, true) : await previewSellerSync(createOnly ? plids : undefined, createOnly, storeId);
      if (getActiveStoreId() !== storeId) { setSyncPlan(null); return; }
      setSyncPlan(plan);
      if (createOnly) setSyncScope({ storeId, plids: buyableOnly ? [] : plids, input, buyableOnly });
    } catch (e) { setAssistError(e instanceof Error ? e.message : '读取失败，请重试'); }
    finally { syncLock.current = false; setAssistBusy(false); }
  };
  const previewAssist = () => void readSellerPlan(false);
  const applyAssist = async () => {
    if (!syncPlan || !syncScope || syncLock.current || syncScope.input !== syncPlidInput || !syncPlan.stats.create_count) return;
    if (getActiveStoreId() !== syncScope.storeId) {
      setSyncPlan(null); setSyncScope(null); setAssistError('店铺已切换，请在当前店铺重新预览。');
      return;
    }
    syncLock.current = true;
    setSyncScope(null);
    setAssistBusy(true); setAssistError(''); setAssistNotice('');
    try {
      const result = syncScope.buyableOnly ? await applySellerSync(syncPlan.token, undefined, true, syncScope.storeId, true) : await applySellerSync(syncPlan.token, syncScope.plids, true, syncScope.storeId);
      if (getActiveStoreId() !== syncScope.storeId) { setSyncPlan(null); return; }
      const created = result.applied?.created;
      if (created === undefined) throw new Error('未收到同步结果，请刷新列表确认后重新预览。');
      setSyncPlan(null);
      fetchProducts();
      setAssistNotice(created ? `同步完成：新增 ${created} 个商品。采购成本、库存和利润仍需人工补。` : '没有新增商品。');
    } catch (e) { setAssistError(e instanceof Error ? e.message : '同步失败，请重新预览'); }
    finally { syncLock.current = false; setAssistBusy(false); }
  };
  const navigate = useNavigate();
  const storeForImages = getActiveStoreId();
  const [pictures, setPictures] = useState<Record<string, Record<string, string>>>({});
  useEffect(() => {
    let active = true;
    setPictures({});
    if (typeof sellerImages === 'function') {
      sellerImages(storeForImages).then(rows => {
        if (active && storeForImages === getActiveStoreId()) setPictures(rows);
      }).catch(() => { /* Keep local pictures when seller data is unavailable. */ });
    }
    return () => { active = false; };
  }, [storeForImages]);
  const picture = (p: Product, sku?: string) => {
    const images = pictures[p.id];
    const primary = skuVariants(p.sku || '')[0];
    const exact = images?.[sku || primary];
    if (sku && sku !== primary) return typeof exact === 'string' ? exact : '';
    return p.product_image_url || p.product_image_path || (typeof exact === 'string' ? exact : '');
  };
  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [searchParams, setSearchParams] = useSearchParams();
  const [refreshDetail, setRefreshDetail] = useState<{ id: string; message: string } | null>(null);
  const [refreshMessages, setRefreshMessages] = useState<Record<string, string>>({});
  const batchStop = useRef(false);
  const requestSeq = useRef(0);
  const refreshTimers = useRef<Record<string, number>>({});
  useEffect(() => () => { Object.values(refreshTimers.current).forEach(timer => window.clearTimeout(timer)); }, []);
  const [refreshingIds, setRefreshingIds] = useState<Set<string>>(new Set());
  // 一键上架：单条点了就提交，批量走确认弹窗后逐个提交（逐个而不是并发，平台侧
  // 建 offer 是写操作，也不想一个失败把其余带崩，就一条一条来并把失败的攒下来）。
  const [listingIds, setListingIds] = useState<Set<string>>(new Set());
  const [listBatchPlan, setListBatchPlan] = useState<Product[] | null>(null);
  const [listBatchProgress, setListBatchProgress] = useState('');
  const [listResult, setListResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [imageBatchProgress, setImageBatchProgress] = useState('');
  const [expandedVariantRows, setExpandedVariantRows] = useState<Set<string>>(new Set());
  const [variantEditor, setVariantEditor] = useState<{ productId: string; index: number; sku: string; label: string; makePrimary: boolean } | null>(null);
  const [savingVariant, setSavingVariant] = useState(false);
  const variantDialogRef = useRef<HTMLDivElement>(null);
  const variantSavingRef = useRef(false);
  variantSavingRef.current = savingVariant;
  const variantEditorOpen = variantEditor !== null;
  useEffect(() => {
    if (!variantEditorOpen) return;
    const opener = document.activeElement as HTMLElement | null;
    const dialog = variantDialogRef.current;
    if (!dialog) return;
    const controls = () => [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]')];
    (controls()[0] || dialog).focus();
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation();
        if (!variantSavingRef.current) setVariantEditor(null);
      } else if (event.key === 'Tab') {
        const items = controls(); const first = items[0]; const last = items[items.length - 1];
        if (!first) { event.preventDefault(); dialog.focus(); }
        else if (!dialog.contains(document.activeElement) || (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
          event.preventDefault(); (event.shiftKey ? last : first).focus();
        }
      }
    };
    document.addEventListener('keydown', handleKey, true);
    return () => { document.removeEventListener('keydown', handleKey, true); if (opener?.isConnected) opener.focus(); };
  }, [variantEditorOpen]);
  const [contextProduct, setContextProduct] = useState<{ id: string; x: number; y: number } | null>(null);
  // 参考价悬停卡：坐标用 fixed 定位，避免被表格滚动容器裁掉
  const [marketTip, setMarketTip] = useState<{ product: Product; x: number; y: number } | null>(null);
  // 参考价批量录入面板。淘宝/中国官网都抓不到，14 个 SKU 一个个点进详情页太慢，
  // 这里一次贴完；SG 是后端自动同步的，面板里只读。
  const [mpPanel, setMpPanel] = useState<{ draft: Record<string, { CN: string; TB: string }> } | null>(null);
  // 面板声明了 aria-modal="true"，就要像「同步卖家后台」那个弹窗一样能被 Esc 关掉、
  // 且关掉之前背后不滚动。原来只有点「关闭 ×」或点遮罩两条路：键盘用户按 Esc 没反应，
  // 窄屏上手指划的其实是背后那张产品表（弹窗本身没锁滚动）。
  useEffect(() => {
    if (!mpPanel) return;
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') setMpPanel(null); };
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', close);
    return () => { document.body.style.overflow = previous; document.removeEventListener('keydown', close); };
  }, [mpPanel]);
  const [mpStatus, setMpStatus] = useState<MarketPriceStatus | null>(null);
  const [mpBusy, setMpBusy] = useState(false);
  const [mpMessage, setMpMessage] = useState('');
  // 多市场参考价只对**代理店**有意义（CK 这类有官方售价的品）。
  // 自营是我们自己选品、1688 采购，没有官方售价，整列 + 录入面板都不该出现。
  // 未知时先按代理处理（保持原有界面），拿到店铺名再收起来。
  const [showMarketPrice, setShowMarketPrice] = useState(true);
  useEffect(() => {
    let alive = true;
    getStores()
      .then((rows) => {
        if (!alive) return;
        const active = rows.find((row) => row.id === getActiveStoreId());
        // 店名里没写「代理」的就是自营店
        setShowMarketPrice(active ? isAgencyStoreName(active.name) : true);
      })
      .catch(() => { /* 读不到店铺就保持原样，不误伤 */ });
    return () => { alive = false; };
  }, []);
  // 兰特汇率：参考价是三地本币，折成 R 才能和 Takealot 售价直接比。
  // 加载器从 remoteApi 注入（而不是让 hook 自己 import），见 useFxRates 的注释。
  const fx = useFxRates({ load: getFxRates, fallback: FALLBACK_FX });
  const [selectedSkus, setSelectedSkus] = useState<Set<string>>(() => {
    try {
      const saved = JSON.parse(readStoreStorage(LS_SELECTED_SKUS_KEY) || '[]');
      return new Set(Array.isArray(saved) ? saved.filter((sku): sku is string => typeof sku === 'string') : []);
    } catch { return new Set(); }
  });

  // 产品级勾选：批量上架只看这个集合，未上架（无 SKU）的产品同样能勾。
  const [selectedProductIds, setSelectedProductIds] = useState<Set<string>>(() => {
    try {
      const saved = JSON.parse(readStoreStorage(LS_SELECTED_PRODUCTS_KEY) || '[]');
      return new Set(Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []);
    } catch { return new Set(); }
  });

  // 旧版本只存 SKU 勾选、没有产品勾选。升级后 localStorage 里可能留着「有 SKU 勾选、
  // 却没有产品勾选」的错位状态，表现出来就是没勾任何行、但「加入装箱单」是亮的。
  // 挂载时对齐一次：产品集合为空而 SKU 集合非空，就当遗留清掉。
  useEffect(() => {
    if (selectedProductIds.size === 0 && selectedSkus.size > 0) setSelectedSkus(new Set());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 勾/取消勾一个产品：产品 id 一定要动，SKU 集合只在有 SKU 时跟着动，
   *  这样标签/装箱单的口径不变，而没 SKU 的行也不会被排除在上架之外。 */
  const toggleProductSelection = (product: Product, checked: boolean) => {
    setSelectedProductIds(prev => {
      const next = new Set(prev);
      if (checked) next.add(product.id); else next.delete(product.id);
      return next;
    });
    const variants = skuVariants(product.sku || '');
    if (!variants.length) return;
    setSelectedSkus(prev => {
      const next = new Set(prev);
      variants.forEach(sku => { if (checked) next.add(sku); else next.delete(sku); });
      return next;
    });
  };

  const [labelLoading, setLabelLoading] = useState(false);
  // 「生成成功、但跳过了几个」不是错误，不该占用页面顶部那条红色告警：
  // `error` 同时是加载失败的位置，红字会让人以为整页没读到。
  const [labelNote, setLabelNote] = useState('');
  // SKU → 产品名，只增不减（新值覆盖旧值，空名不覆盖）。
  //
  // 为什么要缓存而不是下载时临时扫 `products`：勾选存在 localStorage 里、不随筛选
  // 变化，而 `products` 只是当前筛选结果。勾了 3 个再按关键词筛出 1 个，剩下 2 个
  // 在 `products` 里查不到名字，`buildLabelBundle()` 就会退回用 SKU 当产品名——
  // 印出来是「CK2-90151648-1」而不是商品名，而且看不出哪里错。
  //
  // 同一份缓存里顺手记中文简写（只进文件名），理由同上：被筛掉的行也要能带上中文名。
  const labelNames = useRef(new Map<string, string>());
  const labelCnNames = useRef(new Map<string, string>());
  useEffect(() => {
    products.forEach((p) => {
      const name = (p.product_name || '').trim();
      const skusOfProduct = skuVariants(p.sku || '');
      // 单 SKU 时整串中文名都属于它，不能走 variantLabels（那个按空格切，
      // '6pcs tapo垃圾袋' 会被拆成两个，长度对不上就退化成空）
      const labels = skusOfProduct.length === 1
        ? [(p.chinese_product_name || '').trim()]
        : variantLabels(p);
      skusOfProduct.forEach((sku, i) => {
        if (name) labelNames.current.set(sku, name); // 改名清空时不要把已有名字擦掉
        const cn = (labels[i] || '').trim();
        if (cn) labelCnNames.current.set(sku, cn);
      });
    });
  }, [products]);
  // 按钮上写「能真正出标签的数量」，不是勾选总数：不是合法 EAN-13 的 SKU 会被
  // 跳过（见 utils/ean.ts 的说明），写总数的话「勾 3 个只下到 1 张」看起来像文件
  // 丢了。详情页的 labelCount 就是这么算的，两页口径必须一致。
  const labelCount = Array.from(selectedSkus).filter(isEan13).length;

  // 每个 SKU 一个独立 PDF（页面 40×30），多选打包成 zip。
  // 浏览器里直接出（src/utils/labelPdf.ts），不依赖后端部署；条码不合法的 SKU 跳过。
  const downloadLabels = () => {
    const skus = Array.from(selectedSkus);
    if (!skus.length || labelLoading) return;
    setLabelLoading(true);
    setError('');
    setLabelNote('');
    try {
      // 勾选里只有 SKU，产品名和中文简写从缓存里按 SKU 反查（多规格产品一个品对应多个 SKU）。
      // 用缓存而不是 `products`：被筛选挡掉的行仍然要印出真名字，见 labelNames 的注释。
      const bundle = buildLabelBundle(
        skus.map((sku) => ({
          sku,
          name: labelNames.current.get(sku) || '',
          cn: labelCnNames.current.get(sku) || '',
        })),
        { size: '40x30' },
      );
      if (!bundle.count) {
        setError('选中的 SKU 都不是合法的 EAN-13 条码，生成不了标签');
        return;
      }
      saveLabelBundle(bundle);
      if (bundle.skipped.length) {
        setLabelNote(
          `已生成 ${bundle.count} 张标签；另有 ${bundle.skipped.length} 个 SKU 不是合法 EAN-13，已跳过`,
        );
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '生成产品标签失败');
    } finally {
      setLabelLoading(false);
    }
  };

  // 在产品库和装箱单之间切换时保留本次勾选，成功导出装箱单后由装箱单页清除。
  useEffect(() => {
    // 每次勾选都会写；配额满时若抛出会让整个列表崩掉
    safeSetItem(getStoreStorageKey(LS_SELECTED_SKUS_KEY), JSON.stringify(Array.from(selectedSkus)));
  }, [selectedSkus]);

  useEffect(() => {
    safeSetItem(getStoreStorageKey(LS_SELECTED_PRODUCTS_KEY), JSON.stringify(Array.from(selectedProductIds)));
  }, [selectedProductIds]);

  useEffect(() => {
    if (!contextProduct) return;
    const close = () => setContextProduct(null);
    window.addEventListener('click', close);
    window.addEventListener('scroll', close, true);
    return () => { window.removeEventListener('click', close); window.removeEventListener('scroll', close, true); };
  }, [contextProduct]);

  // 列宽拖拽
  const [colWidths, setColWidths] = useState<Record<string, number>>({});
  const resizeState = useRef<{ colKey: string; startX: number; startWidth: number } | null>(null);
  // 正在进行的拖拽的收尾函数；组件卸载时补调一次，别把监听器和光标留在页面上。
  const dragStop = useRef<(() => void) | null>(null);
  useEffect(() => () => { dragStop.current?.(); }, []);

  // 列设置面板
  const [colPanelOpen, setColPanelOpen] = useState(false);
  const colPanelRef = useRef<HTMLDivElement>(null);

  // 列可见性 (localStorage) — 用户隐藏的列不补全，但版本新加的列要自动显示一次，
  // 否则老用户永远看不到 Wishlist 列，同步完还以为没生效。细节见 hydrateVisibleColumns。
  const [visibleColumns, setVisibleColumns] = useState<Set<string>>(
    () => new Set(hydrateVisibleColumns(allColumns.map(c => c.key)))
  );

  // 列顺序 (localStorage) — 通用校验：过滤僵尸key、补全缺失key
  const [columnOrder, setColumnOrder] = useState<string[]>(() => {
    const canonical = allColumns.map(c => c.key);
    try {
      const saved = localStorage.getItem(LS_ORDER_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        const validated = validateColumnOrder(parsed, canonical);
        localStorage.setItem(LS_ORDER_KEY, JSON.stringify(validated));
        return validated;
      }
    } catch { /* ignore */ }
    return canonical;
  });

  // 列拖拽排序 (mouse-based to avoid HTML5 drag conflict with Tauri window drag)
  const dragStateRef = useRef<{ colKey: string; startIdx: number; targetIdx: number } | null>(null);
  const [dragTargetIdx, setDragTargetIdx] = useState<number | null>(null);

  const handleColDragStart = (e: React.MouseEvent, colKey: string, idx: number) => {
    // Only drag from the column label area, not resize handle
    if ((e.target as HTMLElement).classList.contains('col-resize-handle')) return;
    e.preventDefault();
    e.stopPropagation();
    dragStateRef.current = { colKey, startIdx: idx, targetIdx: idx };
    setDragTargetIdx(null);

    const handleMouseMove = (ev: MouseEvent) => {
      if (!dragStateRef.current) return;
      const thEls = document.querySelectorAll('.product-table thead th');
      let closestIdx = dragStateRef.current.startIdx;
      let closestDist = Infinity;
      thEls.forEach((th, i) => {
        const rect = th.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const dist = Math.abs(ev.clientX - centerX);
        if (dist < closestDist) {
          closestDist = dist;
          closestIdx = i;
        }
      });
      dragStateRef.current.targetIdx = closestIdx;
      setDragTargetIdx(closestIdx);
    };

    const handleMouseUp = () => {
      if (!dragStateRef.current) return;
      const { colKey: draggedKey, startIdx, targetIdx } = dragStateRef.current;
      if (targetIdx !== startIdx) {
        setColumnOrder(prev => {
          const next = [...prev];
          const visible = next.filter(k => visibleColumns.has(k));
          if (targetIdx >= visible.length) return prev;
          const draggedVisibleIdx = visible.indexOf(draggedKey);
          if (draggedVisibleIdx === -1) return prev;
          visible.splice(draggedVisibleIdx, 1);
          visible.splice(targetIdx, 0, draggedKey);
          // Rebuild full order: visible ones in new order, then hidden ones
          const hidden = next.filter(k => !visibleColumns.has(k));
          const newOrder = [...visible, ...hidden];
          safeSetItem(LS_ORDER_KEY, JSON.stringify(newOrder));
          return newOrder;
        });
      }
      dragStateRef.current = null;
      setDragTargetIdx(null);
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    document.body.style.cursor = 'grabbing';
    document.body.style.userSelect = 'none';
  };

  // --- 分页：从 URL 初始化 ---
  const pageFromUrl = parseInt(searchParams.get('page') || '1', 10) || 1;
  const pageSizeFromUrl = parseInt(searchParams.get('pageSize') || '20', 10) || 20;
  const [currentPage, setCurrentPage] = useState(pageFromUrl);
  const [pageSize, setPageSize] = useState(pageSizeFromUrl);
  const [jumpPage, setJumpPage] = useState('');

  // filters from URL
  const statusFilter = searchParams.get('selection_status') || '';
  const feeFilter = searchParams.get('fee_category') || '';
  const shippingFilter = (searchParams.get('shipping_method') || '').split(',').filter(Boolean);
  const linkStatusFilter = (searchParams.get('link_status') || '').split(',').filter(Boolean);
  const searchText = searchParams.get('search') || '';
  const missingField = searchParams.get('missing_field') || '';
  const multiSkuOnly = searchParams.get('multi_sku') === '1';
  const duplicateSkuOnly = searchParams.get('duplicate_sku') === '1';
  const customSkuOnly = searchParams.get('custom_sku') === '1';
  const taskMode = searchParams.get('task') || '';
  const archivedMode = searchParams.get('archived') === '1';
  const maintenanceMode = searchParams.get('maintenance') === '1';
  const [searchInput, setSearchInput] = useState(searchText);

  // URL 与输入框双向同步；输入停止 300ms 后再请求，避免每个按键都刷新列表
  useEffect(() => {
    setSearchInput(searchText);
  }, [searchText]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (searchInput !== searchText) setFilter('search', searchInput.trim());
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchInput, searchText]);

  // 多选下拉状态
  const [multiOpen, setMultiOpen] = useState<string | null>(null);

  // 点击外部关闭多选下拉
  useEffect(() => {
    if (!multiOpen) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('.multi-select-wrapper')) {
        setMultiOpen(null);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [multiOpen]);

  const toggleMultiFilter = (key: string, val: string) => {
    const current = key === 'shipping_method' ? shippingFilter : linkStatusFilter;
    const next = current.includes(val) ? current.filter(v => v !== val) : [...current, val];
    setFilter(key, next.join(','));
  };

  // --- 列宽拖拽 ---
  const handleMouseDown = (e: React.MouseEvent, colKey: string) => {
    e.preventDefault();
    e.stopPropagation();
    const th = (e.target as HTMLElement).closest('th');
    const startWidth = th?.getBoundingClientRect().width || 100;
    resizeState.current = { colKey, startX: e.clientX, startWidth };

    const handleMouseMove = (ev: MouseEvent) => {
      if (!resizeState.current) return;
      const delta = ev.clientX - resizeState.current.startX;
      const newWidth = Math.max(40, resizeState.current.startWidth + delta);
      setColWidths(prev => ({ ...prev, [colKey]: newWidth }));
    };

    // 拖到一半换页面（或点链接跳走）时 mouseup 永远不会来：
    // 监听器会留在 document 上，body 的光标也会一直是 col-resize。
    // 所以把「收尾」存进 ref，卸载时补一次。
    const stop = () => {
      resizeState.current = null;
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', stop);
      document.body.style.cursor = '';
      dragStop.current = null;
    };
    dragStop.current = stop;

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', stop);
    document.body.style.cursor = 'col-resize';
  };

  const getColWidth = (colKey: string, defaultWidth: number): number =>
    colKey === 'actual_sale_price_zar' ? Math.max(132, colWidths[colKey] || defaultWidth)
      // SKU 列再窄也留得下 13 位数字 + 复制按钮，否则数字会断成两行。
      : colKey === 'sku' ? Math.max(150, colWidths[colKey] || defaultWidth)
      // 链接状态下拉要放下「已购买」三个字 + 箭头，80px 时只剩 48px 文本区，
      // 浏览器会把值裁成「已」，看起来像数据坏了。
      : colKey === 'link_status' ? Math.max(104, colWidths[colKey] || defaultWidth)
      // 操作列从「详情 + ⋯」变成「详情 + 上架 + ⋯」，老用户存的 80px 宽度要兜住，
      // 否则「上架」被挤到第二行、行高跟着跳。
      : colKey === 'actions' ? Math.max(150, colWidths[colKey] || defaultWidth)
      : colWidths[colKey] || defaultWidth;

  // --- 列可见性 ---
  const toggleColumn = (key: string) => {
    setVisibleColumns(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      safeSetItem(LS_VISIBLE_KEY, JSON.stringify([...next]));
      return next;
    });
  };

  // 一键预设：只改可见性，不动用户拖过的列顺序（renderColumns 仍按 columnOrder 排）。
  const applyColumnPreset = (keys: string[]) => {
    const next = new Set(validateVisibleColumns(keys, allColumns.map(c => c.key)));
    safeSetItem(LS_VISIBLE_KEY, JSON.stringify([...next]));
    setVisibleColumns(next);
  };

  // 点击外部关闭列设置面板
  useEffect(() => {
    if (!colPanelOpen) return;
    const handler = (e: MouseEvent) => {
      if (colPanelRef.current && !colPanelRef.current.contains(e.target as Node)) {
        setColPanelOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [colPanelOpen]);

  // 实际渲染列（按 columnOrder，过滤 visibleColumns）
  // 实际渲染列（按 columnOrder，过滤 visibleColumns）。
  // 参考价列只在代理店出现：自营店没有官方售价，留一列空白纯属占地方。
  // 勾选列钉死在最左：列顺序存了 localStorage，早前拖过列的用户会把它留在右侧，
  // 窄屏横向一滚就找不到批量上架的入口；它也不能被列设置关掉。
  const renderColumns = (() => {
    if (operationsOnly) return ['select', 'image', 'product_name', 'sku', 'actual_sale_price_zar', 'actions'];
    const base = columnOrder.filter(key => visibleColumns.has(key) && (showMarketPrice || key !== 'market_prices'));
    return base.includes('select') ? ['select', ...base.filter(k => k !== 'select')] : ['select', ...base];
  })();
  const colDefMap = new Map(allColumns.map(c => [c.key, c]));

  // 勾选存的是 SKU，一个产品可能挂着多个 SKU：按产品去重，否则同一产品会被上两次，
  // 第二次必然撞上「本店已在该变体有报价」。勾选里包含当前筛选看不到的 SKU 时，
  // 它们无法对应到产品行，这里只处理列表里现有的行，数量直接反映在按钮上。
  const listingTargets = (() => {
    if (!selectedProductIds.size) return [] as Product[];
    return products.filter(p => selectedProductIds.has(p.id));
  })();
  // 勾选里有多少产品还没 SKU：它们能上架，但出不了标签、进不了装箱单，
  // 按钮上把这个差额说出来，免得「勾了 5 个只进 2 个」看起来像丢了。
  const selectedWithoutSku = (() => {
    if (!selectedProductIds.size) return 0;
    return products.filter(p => selectedProductIds.has(p.id) && !skuVariants(p.sku || '').length).length;
  })();
  const listBusy = listingIds.size > 0 || listBatchProgress !== '';

  // --- 数据获取 ---
  const fetchProducts = () => {
    // 请求序号：快速切换筛选时，先发的请求可能后返回并覆盖新结果
    const seq = ++requestSeq.current;
    setLoading(true);
    const params: Record<string, string> = {};
    if (statusFilter) params.selection_status = statusFilter;
    if (feeFilter) params.fee_category = feeFilter;
    if (shippingFilter.length > 0) params.shipping_method = shippingFilter.join(',');
    if (linkStatusFilter.length > 0) params.link_status = linkStatusFilter.join(',');
    if (searchText) params.search = searchText;
    if (missingField) params.missing_field = missingField;
    if (multiSkuOnly) params.multi_sku = '1';
    if (duplicateSkuOnly) params.duplicate_sku = '1';
    if (customSkuOnly) params.custom_sku = '1';
    if (archivedMode) params.archived = 'true';

    return api.getProducts(params)
      .then(rows => { if (seq === requestSeq.current) { setProducts(rows); setError(''); } })
      .catch((e: Error) => { if (seq === requestSeq.current) setError(e.message); })
      .finally(() => { if (seq === requestSeq.current) setLoading(false); });
  };

  useEffect(() => {
    fetchProducts();
    // api 随数据源切换而变化（useApi 按 dataSource memo），不放进依赖会导致
    // 切换本地/远程后列表仍是旧数据源的结果
  }, [api, dataSource, statusFilter, feeFilter, shippingFilter.join(','), linkStatusFilter.join(','), searchText, missingField, multiSkuOnly, duplicateSkuOnly, customSkuOnly, archivedMode]);

  const setFilter = (key: string, value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value) next.set(key, value);
    else next.delete(key);
    // 筛选变更回到第一页
    next.delete('page');
    setSearchParams(next);
    setCurrentPage(1);
  };

  const handleDelete = async (id: string, name: string) => {
    if (!window.confirm(`确定将「${name}」移入废品库？产品序号会永久保留。`)) return;
    try {
      await api.deleteProduct(id);
      fetchProducts();
    } catch (e: any) {
      alert(e.message);
    }
  };

  const handleRestore = async (id: string) => {
    try {
      await api.restoreProduct(id);
      fetchProducts();
    } catch (e: any) {
      alert(e.message);
    }
  };

  const handleFieldUpdate = async (id: string, field: string, value: any, reportError = (message: string) => alert(message)) => {
    try {
      const updated = await api.updateProduct(id, { [field]: value });
      setProducts((prev) => prev
        .map((p) => p.id === id ? updated : p)
        .filter((p) => {
          if (missingField === 'sku') return !p.sku;
          if (missingField === 'image') return !p.product_image_url;
          if (missingField === 'chinese_name') return !p.chinese_product_name;
          if (missingField === 'shipping') return !p.shipping_method;
          if (statusFilter) return p.selection_status === statusFilter;
          return true;
        }));
      // 中文品名/SKU 变了，装箱单那边得跟着刷新，否则用户以为改动没生效。
      notifyCatalogChanged([field]);
      return updated;
    } catch (e: any) {
      reportError(e.message);
      return null;
    }
  };
  const handleRefreshPrice = async (id: string, source: 'official' | 'seller' = getActiveStoreId() === 'default-store' ? 'seller' : 'official') => {
    window.clearTimeout(refreshTimers.current[id]);
    setRefreshMessages(prev => ({ ...prev, [id]: '' }));
    setRefreshingIds((prev) => new Set(prev).add(id));
    try {
      const result: Record<string, any> = await api.refreshPrice(id, dataSource === 'remote' ? source : 'official');
      setRefreshMessages(prev => ({ ...prev, [id]: `${result.data_source === 'seller_api' ? '本店报价' : '官网售价'}已更新 · ${beijingClock()}${(result.warnings || []).length ? '；' + result.warnings.join('；') : ''}` }));
      refreshTimers.current[id] = window.setTimeout(() => setRefreshMessages(prev => prev[id]?.includes('已更新') ? { ...prev, [id]: '' } : prev), 6000);
      setProducts((prev) =>
        prev.map((p) => {
          if (p.id !== id) return p;
          return {
            ...p,
            sku: result.sku || p.sku,
            fee_category: result.fee_category || p.fee_category,
            fee_category_confirmed: result.fee_category_confirmed ?? p.fee_category_confirmed,
            product_name: result.product_name || p.product_name,
            chinese_product_name: result.chinese_product_name || p.chinese_product_name,
            actual_sale_price_zar: result.actual_sale_price_zar ?? p.actual_sale_price_zar,
            product_image_url: result.product_image_url || p.product_image_url,
            profit_margin: result.profit_margin ?? p.profit_margin,
            profit_zar: result.profit_zar ?? p.profit_zar,
            total_cost_zar: result.total_cost_zar ?? p.total_cost_zar,
            minimum_price_at_20_margin: result.minimum_price_at_20_margin ?? p.minimum_price_at_20_margin,
            minimum_price_at_15_margin: result.minimum_price_at_15_margin ?? p.minimum_price_at_15_margin,
            selection_status: result.selection_status ?? p.selection_status,
            competing_sellers_count: result.competing_sellers_count != null ? result.competing_sellers_count : p.competing_sellers_count,
            stock_remaining: result.stock_remaining != null ? result.stock_remaining : p.stock_remaining,
            review_count: result.review_count != null ? result.review_count : p.review_count,
            rating_value: result.rating_value != null ? result.rating_value : p.rating_value,
          };
        })
      );
    } catch (e: any) {
      const message = e.message || '读取失败，原售价保留';
      setRefreshMessages(prev => ({ ...prev, [id]: message }));
    } finally {
      setRefreshingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  // ---- 一键上架 ----
  // 上架口径：售价取产品已有售价，RRP = 售价 × 1.5，不传 SKU（平台生成数字串），
  // 不传交期（= 不预售，库存等入仓）。倍数显式传给后端而不是靠默认值，
  // 这样弹窗上写的数字和真正提交的数字出自同一个常量。
  const listOneOffer = async (product: Product): Promise<{ ok: boolean; message: string; alreadyListed?: boolean }> => {
    const label = `#${product.product_no ?? ''}`;
    try {
      const result = await api.listProductOffer(product.id, { rrp_multiplier: RRP_MULTIPLIER });
      const variants = result.variants ?? [];
      const skipped = result.skipped ?? [];
      const unlistable = result.unlistable ?? [];
      const listed = variants.filter(v => v.ok);
      const failedVariants = variants.filter(v => !v.ok);
      const listedCount = result.listed_count ?? listed.length;
      if (result.product_sku !== undefined || result.sku) {
        // 后端已把本轮新 SKU 与原有 SKU 去重合并，并把规格名、各变体标题按同一
        // 顺序落库。直接用回执整行更新，否则「补上第二批变体」后本地还显示旧
        // SKU、分支名仍是「规格待识别」，标题也还是那一个共享标题。
        setProducts(prev => prev.map(row => {
          if (row.id !== product.id) return row;
          const sku = result.product_sku ?? ((row.sku || '').trim() ? row.sku : (result.sku || ''));
          return {
            ...row,
            sku,
            ...(result.chinese_product_name !== undefined ? { chinese_product_name: result.chinese_product_name } : {}),
            ...(result.variant_titles !== undefined ? { variant_titles: result.variant_titles } : {}),
          };
        }));
        notifyCatalogChanged(['sku', 'chinese_product_name']);
      }
      // 变体全部早就有报价：不是失败，只是没有可提交的东西。
      if (!listedCount && skipped.length) {
        return { ok: true, alreadyListed: true, message: `${label} 无需上架：${skipped.length} 个变体本店都已有报价` };
      }
      const facts = [`售价 R${result.selling_price}`, `RRP R${result.rrp}`];
      if (result.sku) facts.push(`SKU ${result.sku}`);
      if (listedCount > 1) facts.push(`${listedCount} 个变体`);
      else if (result.variant_label) facts.push(`变体 ${result.variant_label}`);
      if (skipped.length) facts.push(`跳过 ${skipped.length} 个已有报价变体`);
      // 目录里连 Barcode 都没有的变体：整批照上，但得把上不了的那几个点名给运营。
      if (unlistable.length) facts.push(`${unlistable.length} 个变体资料不全未上（${unlistable.map(v => v.variant_label || v.tsin || '无标签').join('、')}）`);
      if ((result.warnings || []).length) facts.push(result.warnings!.join('；'));
      // 部分变体被平台拒：成功的已经写进去了，失败的逐个点名，别让运营回门户猜。
      if (failedVariants.length) {
        const detail = failedVariants
          .map(v => `${v.variant_label || v.barcode}（${v.reason || '平台拒绝'}）`)
          .join('；');
        return {
          ok: false,
          message: `${label} 部分变体上架失败：已上 ${listedCount} 个，失败 ${failedVariants.length} 个 —— ${detail}`,
        };
      }
      return { ok: true, message: `${label} 已上架（${facts.join('，')}）` };
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e ?? '未知错误');
      return { ok: false, message: `${label} 上架失败：${reason}` };
    }
  };

  /** 回传 My Offers 数据：心愿单数 + 历史产品变体标题。
   *  上架成功后会静默跑一次；静默模式不把「同步成功」盖到上架回执上，
   *  但失败仍要说明，且措辞必须让人不会误以为是上架失败。 */
  const syncWishlistNow = async (silent = false) => {
    if (wishlistBusy) return;
    if (dataSource !== 'remote') {
      // 上架后的静默同步不该因为数据源是本地就冒一条红字，让人误以为上架失败。
      if (!silent) setAssistError('同步后台数据需要连接线上后端：请在设置里把数据源切到「线上」。');
      return;
    }
    setWishlistBusy(true);
    try {
      const result = await api.syncWishlist();
      fetchProducts();
      const filled = result.variant_titles?.updated ?? 0;
      const sampleEntries = result.wishlist_samples
        ? Object.entries(result.wishlist_samples).map(([k, v]) => `${k}=${v}`)
        : [];
      const sampleText = sampleEntries.length
        ? `；接口心愿单候选字段：${sampleEntries.join('，')}`
        : '';
      const wishlistText = result.wishlist_ok === false
        ? 'Wishlist 字段未找到（接口未返回心愿单数）'
        : `Wishlist 已回传 ${result.matched} 个产品（字段 ${result.field ?? '—'}）${sampleText}`;
      if (!silent) {
        setAssistNotice(`后台数据同步：${filled ? `已补齐 ${filled} 个历史产品的变体标题` : '变体标题无需补齐'}；${wishlistText}`);
        if (result.wishlist_ok === false) setAssistError(result.reason || '卖家接口没有返回心愿单字段');
        else setAssistError('');
      }
    } catch (e) {
      setAssistError(`后台数据同步失败：${e instanceof Error ? e.message : '未知错误'}`);
    } finally {
      setWishlistBusy(false);
    }
  };

  const handleListOffer = async (product: Product) => {
    if (listingIds.has(product.id)) return;
    setListingIds(prev => new Set(prev).add(product.id));
    setListResult(null);
    const outcome = await listOneOffer(product);
    setListingIds((prev) => {
      const next = new Set(prev);
      next.delete(product.id);
      return next;
    });
    setListResult(outcome);
    if (outcome.ok) void syncWishlistNow(true);
  };

  const runListBatch = async (targets: Product[]) => {
    setListBatchPlan(null);
    if (!targets.length) return;
    const failures: string[] = [];
    let success = 0;
    let alreadyListed = 0;
    let notSubmitted = 0;
    const listingStore = getActiveStoreId();
    for (let i = 0; i < targets.length; i += 1) {
      if (getActiveStoreId() !== listingStore) {
        notSubmitted = targets.length - i;
        break;
      }
      const product = targets[i];
      setListBatchProgress(`上架中 ${i + 1}/${targets.length}`);
      setListingIds(prev => new Set(prev).add(product.id));
      const outcome = await listOneOffer(product);
      setListingIds((prev) => {
        const next = new Set(prev);
        next.delete(product.id);
        return next;
      });
      if (outcome.alreadyListed) alreadyListed += 1;
      else if (outcome.ok) success += 1;
      else failures.push(outcome.message);
    }
    setListBatchProgress('');
    // 整批只回传一次，不跟 listOneOffer 逐个叠请求。
    if (success > 0 && getActiveStoreId() === listingStore) void syncWishlistNow(true);
    setListResult({
      ok: failures.length === 0 && notSubmitted === 0,
      message: `批量上架完成：成功 ${success} 个${alreadyListed ? `，已有报价 ${alreadyListed} 个` : ''}${failures.length ? `，失败 ${failures.length} 个 —— ${failures.join('；')}` : ''}${notSubmitted ? `，店铺已切换，${notSubmitted} 个未提交` : ''}。RRP 按售价 ×${RRP_MULTIPLIER} 提交。`,
    });
  };

  const openMarketPanel = async () => {
    const draft: Record<string, { CN: string; TB: string }> = {};
    products.forEach((p) => {
      const prices = parseMarketPrices(p.market_prices);
      draft[p.id] = {
        CN: prices.CN ? String(prices.CN.price) : '',
        TB: prices.TB ? String(prices.TB.price) : '',
      };
    });
    setMpPanel({ draft });
    setMpMessage('');
    setMpStatus(null);
    try {
      setMpStatus(await getMarketPriceStatus());
    } catch (e: any) {
      setMpMessage(e.message || '读取同步状态失败');
    }
  };

  const saveMarketPanel = async () => {
    if (!mpPanel) return;
    // 无效行（0 / 负数 / 非数字）不静默丢弃：交回去点名，面板保持打开让人改。
    const { items, skipped } = buildMarketBatch(products, mpPanel.draft);
    if (!items.length) {
      setMpMessage(skipped.length
        ? `价格必须大于 0，${describeSkipped(skipped)} 未保存`
        : '没有需要保存的改动');
      return;
    }
    setMpBusy(true);
    try {
      const result = await saveMarketPrices(items);
      fetchProducts();
      notifyCatalogChanged(['market_prices']);
      if (skipped.length) {
        setMpMessage(`已保存 ${result.saved} 条；${describeSkipped(skipped)} 价格无效（需大于 0）未保存`);
      } else {
        setMpPanel(null);
        setMpMessage(`已保存 ${result.saved} 条`);
      }
    } catch (e: any) {
      setMpMessage(e.message || '保存失败');
    } finally {
      setMpBusy(false);
    }
  };

  const runMarketSync = async () => {
    setMpBusy(true);
    try {
      const result = await syncMarketPrices();
      setMpMessage(result.message || '已开始重读官网价');
    } catch (e: any) {
      setMpMessage(e.message || '触发同步失败');
    } finally {
      setMpBusy(false);
    }
  };

  const handleRefetchMissingImages = async () => {
    // 缺图行之外，还要包含「与主变体同图」的分支：它们当初就是被抓成主图的那张，
    // 不重新抓一次永远换不成自己的变体图。
    const pending = imageRefetchPending(products);
    if (pending.length === 0) {
      alert('当前没有需要补充图片的产品：缺图行和沿用主图的分支变体都已处理。');
      return;
    }
    let success = 0; let processed = 0;
    const failures: string[] = [];
    const shared: string[] = [];
    batchStop.current = false;
    for (let index = 0; index < pending.length; index += 1) {
      if (batchStop.current) break;
      const product = pending[index];
      processed += 1;
      setImageBatchProgress(`正在补充图片 ${index + 1}/${pending.length}`);
      setRefreshingIds(prev => new Set(prev).add(product.id));
      try {
        const result: Record<string, any> = await api.refreshPrice(product.id, 'details');
        if (result.product_image_url) success += 1;
        else if (product.variant_group && product.is_primary_variant === false) shared.push(`#${product.product_no}`);
        else failures.push(`#${product.product_no}：未获取图片，请人工上传`);
      } catch (e) {
        failures.push(`#${product.product_no}：${e instanceof Error ? e.message : '读取失败'}`);
      } finally {
        setRefreshingIds(prev => { const next = new Set(prev); next.delete(product.id); return next; });
      }
    }
    setImageBatchProgress('');
    await fetchProducts();
    // 结果摘要属于"完成通知"，不是错误：用 status 播报；只有真的失败才另起 error
    setAssistNotice(`图片处理${batchStop.current ? '已停止' : '完成'}：成功 ${success} 个，已处理 ${processed}/${pending.length}，未获取图片 ${processed - success} 个。${shared.length ? `其中 ${shared.join('、')} 官网没有独立变体图，仍沿用主图。` : ''}`);
    setAssistError(failures.length ? `以下产品处理失败：${failures.join('；')}` : '');
  };

  const saveVariant = async () => {
    if (!variantEditor || variantSavingRef.current) return;
    const product = products.find(item => item.id === variantEditor.productId);
    if (!product) return;
    const skus = skuVariants(product.sku);
    const labels = variantLabels(product);
    const nextSku = variantEditor.sku.trim();
    const nextLabel = variantEditor.label.trim();
    if (!nextSku || !nextLabel) { alert('SKU 和规格名称都不能为空'); return; }
    if (skus.some((sku, index) => index !== variantEditor.index && sku === nextSku)) { alert('该 SKU 已存在于当前产品分支中'); return; }
    const oldSku = skus[variantEditor.index];
    skus[variantEditor.index] = nextSku;
    labels[variantEditor.index] = nextLabel;
    if (variantEditor.makePrimary && variantEditor.index > 0) {
      skus.unshift(...skus.splice(variantEditor.index, 1));
      labels.unshift(...labels.splice(variantEditor.index, 1));
    }
    variantSavingRef.current = true;
    setSavingVariant(true);
    try {
      const updated = await api.updateProduct(product.id, { sku: skus.join(' '), chinese_product_name: labels.join(' ') });
      setProducts(prev => prev.map(item => item.id === product.id ? updated : item));
      setSelectedSkus(prev => { const next = new Set(prev); if (next.delete(oldSku)) next.add(nextSku); return next; });
      setVariantEditor(null);
      // 分支名就是装箱单里那一行的中文名，改完必须让装箱单重新同步。
      notifyCatalogChanged(['sku', 'chinese_product_name']);
    } catch (e: any) { alert(e.message || '分支保存失败'); }
    finally { variantSavingRef.current = false; setSavingVariant(false); }
  };

  // --- 内联编辑 ---
  // SKU 不在此列：它是外部平台的唯一标识，改了就跟 Takealot 上的商品对不上，
  // 采集和调价会一起失准。这里只给复制，暂时不允许在列表里改。
  const [editingPriceId, setEditingPriceId] = useState<string | null>(null);
  const [editingPriceValue, setEditingPriceValue] = useState('');
  const [editingCnameId, setEditingCnameId] = useState<string | null>(null);
  const [editingCnameValue, setEditingCnameValue] = useState('');
  const [copiedSku, setCopiedSku] = useState<string | null>(null);
  const [copyFailedSku, setCopyFailedSku] = useState<string | null>(null);
  const inlineSession = useRef<string | null>(null);
  const inlineWriting = useRef(false);
  const inlineInput = useRef<HTMLInputElement>(null);
  const [inlineBusy, setInlineBusy] = useState(false);
  const [inlineError, setInlineError] = useState('');
  useEffect(() => { if (inlineError && !inlineBusy) inlineInput.current?.focus(); }, [inlineError, inlineBusy]);
  const beginInline = (id: string, field: string) => {
    if (inlineWriting.current) return false;
    inlineSession.current = `${id}:${field}`; setInlineError('');
    setEditingPriceId(null); setEditingCnameId(null);
    return true;
  };
  const cancelInline = (close: () => void) => {
    if (inlineWriting.current) return;
    inlineSession.current = null; setInlineError(''); close();
  };
  const commitInline = async (id: string, field: string, value: any, close: () => void) => {
    if (inlineWriting.current || inlineSession.current !== `${id}:${field}`) return;
    inlineWriting.current = true; setInlineBusy(true); setInlineError('');
    try {
      const updated = await handleFieldUpdate(id, field, value, message => setInlineError(`保存失败：${message}，回车重试`));
      if (!updated) return;
      inlineSession.current = null; close();
    } finally { inlineWriting.current = false; setInlineBusy(false); }
  };
  const inlineFeedback = <>{inlineBusy && <small role="status">保存中…</small>}{inlineError && <small id="inline-save-error" role="alert" className="text-danger">{inlineError}</small>}</>;

  const startEditPrice = (p: Product) => {
    if (!beginInline(p.id, 'actual_sale_price_zar')) return;
    setEditingPriceId(p.id);
    setEditingPriceValue(p.actual_sale_price_zar != null ? String(p.actual_sale_price_zar) : '');
  };
  const commitEditPrice = async (id: string) => {
    if (inlineWriting.current || inlineSession.current !== `${id}:actual_sale_price_zar`) return;
    const val = parseFloat(editingPriceValue);
    if (!Number.isFinite(val)) { setInlineError('请输入有效售价'); return; }
    await commitInline(id, 'actual_sale_price_zar', val, () => setEditingPriceId(null));
  };
  // 复制 SKU：只写剪贴板，不发请求。成功/失败都在按钮上就地反馈，
  // 不用 toast——用户点完手还在那一格，眼睛也在那一格。
  const copySku = async (sku: string) => {
    const ok = await copyText(sku);
    if (ok) {
      setCopiedSku(sku); setCopyFailedSku(null);
      setTimeout(() => setCopiedSku(current => current === sku ? null : current), 2000);
    } else {
      setCopyFailedSku(sku); setCopiedSku(null);
      setTimeout(() => setCopyFailedSku(current => current === sku ? null : current), 3000);
    }
  };
  const startEditCname = (p: Product) => {
    if (!beginInline(p.id, 'chinese_product_name')) return;
    setEditingCnameId(p.id);
    setEditingCnameValue(p.chinese_product_name || '');
  };
  const commitEditCname = async (id: string) => {
    // 不再 slice(0, 10)：后端列是 String 无长度限制，ProductDetail 对同一字段
    // 用的是 30（单规格）/200（多规格），这里按同一规则对齐，避免静默丢字。
    const trimmed = editingCnameValue.trim();
    await commitInline(id, 'chinese_product_name', trimmed || null, () => setEditingCnameId(null));
  };

  const feeCategories = [...new Set(products.map((p) => p.fee_category).filter(Boolean))] as string[];

  // --- 分页 ---
  const totalPages = Math.max(1, Math.ceil(products.length / pageSize));
  const safeCurrentPage = Math.min(currentPage, totalPages);
  const pagedProducts = products.slice((safeCurrentPage - 1) * pageSize, safeCurrentPage * pageSize);
  const tableScrollRef = useRef<HTMLDivElement>(null);
  const resetPageScroll = useRef(false);
  useLayoutEffect(() => {
    if (!resetPageScroll.current || !tableScrollRef.current) return;
    resetPageScroll.current = false;
    const table = tableScrollRef.current;
    table.scrollTop = 0; // Keep horizontal column position, reset only the new page's rows.
    const headerHeight = document.querySelector('.app-header')?.getBoundingClientRect().height || 0;
    window.scrollTo({ top: Math.max(0, window.scrollY + table.getBoundingClientRect().top - headerHeight - 12), behavior: 'auto' });
  }, [currentPage, pageSize]);

  const syncPageToUrl = (page: number, size: number) => {
    const next = new URLSearchParams(searchParams);
    if (page > 1) next.set('page', String(page));
    else next.delete('page');
    if (size !== 20) next.set('pageSize', String(size));
    else next.delete('pageSize');
    setSearchParams(next, { replace: true });
  };

  const handlePageSizeChange = (size: number) => {
    if (size === pageSize) return;
    resetPageScroll.current = true;
    setPageSize(size);
    setCurrentPage(1);
    syncPageToUrl(1, size);
  };

  const goToPage = (page: number) => {
    if (page === safeCurrentPage) return;
    resetPageScroll.current = true;
    setCurrentPage(page);
    syncPageToUrl(page, pageSize);
  };

  // --- 单元格渲染 ---
  // --- 采购登记弹窗 ---
  // 与补货计划页同一套交互：行内一个「采购登记」按钮，点开弹窗填数量、总价、日期、
  // 到货状态、备注。之前把数量/总价拆成两列做行内输入，表格被撑宽，还要靠回车提交，
  // 漏填只标红不好发现；弹窗能把单价核算、历史采购一起摆出来。
  // 另外登记后顺手把「未购买」的产品状态推到「已购买」——写了采购记录还显示未购买，
  // 每次都得再手动改一遍状态列。
  const [buy, setBuy] = useState<{ product: Product; qty: string; amount: string; date: string; status: 'in_transit' | 'received'; notes: string } | null>(null);
  const [buyHistory, setBuyHistory] = useState<ProcurementRecord[]>([]);
  const [buySaving, setBuySaving] = useState(false);
  const [buyError, setBuyError] = useState('');
  const buyWriting = useRef(false);

  const openBuy = (p: Product) => {
    setBuy({ product: p, qty: '', amount: '', date: todayLocal(), status: 'in_transit', notes: '' });
    setBuyError(''); setBuyHistory([]);
    // 历史采购读不到不影响登记，写成功后会刷新列表。
    api.listProcurementRecords()
      .then(all => setBuyHistory(all.filter(r => r.product_id === p.id).slice(0, 5)))
      .catch(() => { /* ignore */ });
  };
  const closeBuy = () => { if (!buyWriting.current) setBuy(null); };
  // 弹窗盖住表格后，用户第一反应是按 Esc，这里给个出口。
  useEffect(() => {
    if (!buy) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeBuy(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [buy]);

  const submitBuy = async () => {
    if (!buy || buyWriting.current) return;
    const p = buy.product;
    const qty = Number(buy.qty);
    const amount = Number(buy.amount);
    if (!Number.isSafeInteger(qty) || qty <= 0) { setBuyError('采购数量必须是大于 0 的整数'); return; }
    if (!buy.amount.trim() || !Number.isFinite(amount) || amount < 0) { setBuyError('采购总价请填写有效金额（没有花钱可以填 0）'); return; }
    buyWriting.current = true;
    setBuySaving(true); setBuyError(''); setAssistError('');
    try {
      const rec = await api.createProcurementRecord({
        product_id: p.id,
        product_no: p.product_no ?? null,
        product_name: p.product_name || p.chinese_product_name || '',
        quantity: qty,
        total_amount: amount,
        status: buy.status,
        notes: buy.notes.trim(),
        // 远程后端按服务端时间落库，本地模式用这个值
        recorded_at: buy.date,
      } as Partial<ProcurementRecord>);
      // 有采购记录的产品自动变「已购买」；已上架/已发货是更靠后的进度，不回退。
      let statusMoved = false;
      if (!p.link_status || p.link_status === '未购买') {
        try {
          const updated = await api.updateProduct(p.id, { link_status: '已购买' });
          setProducts(prev => prev.map(row => row.id === p.id ? { ...row, ...updated, link_status: updated?.link_status || '已购买' } : row));
          statusMoved = true;
          notifyCatalogChanged(['link_status']);
        } catch {
          // 状态同步失败不算登记失败：采购记录已写入，列表下次加载会再校正。
        }
      }
      setBuy(null);
      setAssistNotice(
        `已登记采购：#${p.product_no ?? ''} ${p.chinese_product_name || p.product_name || ''} · ${rec.quantity} 件 · ¥${Number(rec.total_amount || 0).toFixed(2)}（${buy.status === 'received' ? '已入库' : '在途'}）${statusMoved ? '，链接状态已自动更新为「已购买」' : ''}。`,
      );
      // 重新拉一次列表：筛选/分页口径以后端为准，也能看到状态列的新值。
      fetchProducts();
    } catch (e) {
      setBuyError(e instanceof Error ? e.message : '采购登记失败，请重试');
    } finally {
      buyWriting.current = false;
      setBuySaving(false);
    }
  };

  const renderCell = (p: Product, colKey: string) => {
    const isRefreshing = refreshingIds.has(p.id);
    switch (colKey) {
      case 'select': {
        // 勾选是产品级的：要上架的产品通常还没有 SKU（SKU 由平台建 offer 后回写），
        // 早前用「有没有 SKU」当勾选门槛，恰好把待上架的行全锁死了。
        const variants = skuVariants(p.sku);
        const checked = selectedProductIds.has(p.id);
        return (
          <input
            type="checkbox"
            aria-label={`选择产品：${p.product_no ?? p.id}`}
            checked={checked}
            onChange={() => toggleProductSelection(p, !checked)}
            title={
              p.sku
                ? (variants.length > 1 ? '勾选该产品的全部颜色分支（批量上架 / 加入装箱单 / 出标签）' : '勾选后可批量上架、加入装箱单或出标签')
                : '该产品还没有 SKU（未上架）：可勾选做批量上架；出标签和装箱单需要 SKU，会跳过它'
            }
            style={{ width: 'auto', accentColor: 'var(--color-primary, #1677ff)', cursor: 'pointer' }}
          />
        );
      }
      case 'product_no':
        return p.product_no;
      case 'image':
        return picture(p) ? (
          <ProductImage
            src={api.getImageUrl(picture(p), 160)}
            referrerPolicy="no-referrer"
            style={{ width: 68, height: 68, objectFit: 'cover', borderRadius: 4 }}
          />
        ) : (
          <div style={{ width: 68, height: 68, background: 'var(--surface-muted)', borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-subtle)', fontSize: 11 }}>无图</div>
        );
      case 'product_name':
        return (
          <span className="product-title-cell">
            <span style={{ maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'block' }}>
              {p.takealot_url ? (
                <a
                  href={p.takealot_url}
                  target="_blank" rel="noreferrer"
                  onClick={e => { if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) { e.preventDefault(); void openUrl(p.takealot_url!); } }}
                  title={p.product_name || ''}
                  style={{ textDecoration: 'none', color: 'var(--color-primary)', cursor: 'pointer' }}
                >
                  {p.product_name || '(无标题)'}
                </a>
              ) : (
                <span title={p.product_name || ''}>{p.product_name || '(无标题)'}</span>
              )}
            </span>
            {/* 一行 = 一个 PLID，标题本来就是所有变体共享的。把「有几个 SKU」标出来，
                并给一个直接展开分支的入口，才不会让人以为多个 SKU 对应多个标题。 */}
            {skuVariants(p.sku).length > 1 && (
              <button
                type="button"
                className="variant-count-badge"
                title={`该产品有 ${skuVariants(p.sku).length} 个 SKU 变体；点击展开/收起各分支的规格与标题`}
                onClick={() => setExpandedVariantRows(prev => {
                  const next = new Set(prev);
                  if (next.has(p.id)) next.delete(p.id); else next.add(p.id);
                  return next;
                })}
              >
                {skuVariants(p.sku).length} 个变体
              </button>
            )}
          </span>
        );
      case 'chinese_product_name':
        return editingCnameId === p.id ? (
          <span className="product-inline-editor">
          <input
            ref={inlineInput} disabled={inlineBusy} aria-busy={inlineBusy} aria-invalid={!!inlineError} aria-describedby={inlineError ? 'inline-save-error' : undefined}
            type="text" value={editingCnameValue}
            aria-label={`中文品名：${p.sku}`} name="chinese_product_name" autoComplete="off"
            maxLength={skuVariants(p.sku).length > 1 ? 200 : 30}
            onChange={(e) => setEditingCnameValue(e.target.value)}
            onBlur={() => commitEditCname(p.id)}
            onKeyDown={(e) => { if (e.key === 'Enter') commitEditCname(p.id); if (e.key === 'Escape') cancelInline(() => setEditingCnameId(null)); }}
            autoFocus
            className="cell-control"
          />
          {inlineFeedback}</span>
        ) : (
          <button type="button" disabled={inlineBusy} className="product-cell-edit" aria-label={`编辑中文品名：${p.sku}`} onClick={() => startEditCname(p)} title={p.chinese_product_name || '编辑中文品名'} style={{ minWidth: 30, maxWidth: 120 }}>
            {p.chinese_product_name || '-'}
          </button>
        );
      case 'actual_sale_price_zar':
        return (
          <div className="price-refresh-cell">
            {editingPriceId === p.id ? (
              <span className="product-inline-editor">
              <input
                ref={inlineInput} disabled={inlineBusy} aria-busy={inlineBusy} aria-invalid={!!inlineError} aria-describedby={inlineError ? 'inline-save-error' : undefined}
                type="number" step="0.01"
                aria-label={`售价：${p.sku}`} name="actual_sale_price_zar" autoComplete="off"
                value={editingPriceValue}
                onChange={(e) => setEditingPriceValue(e.target.value)}
                onBlur={() => commitEditPrice(p.id)}
                onKeyDown={(e) => { if (e.key === 'Enter') commitEditPrice(p.id); if (e.key === 'Escape') cancelInline(() => setEditingPriceId(null)); }}
                autoFocus
                className="cell-control"
                style={{ width: 70 }}
              />
              {inlineFeedback}</span>
            ) : (
              <button type="button" disabled={inlineBusy} className="product-cell-edit" aria-label={`编辑售价：${p.sku}`} onClick={() => startEditPrice(p)} title="编辑售价" style={{ minWidth: 50 }}>
                {formatPrice(p.actual_sale_price_zar, 'ZAR')}
              </button>
            )}
            <button
              onClick={() => handleRefreshPrice(p.id)}
              disabled={isRefreshing || !p.takealot_url}
              className="price-refresh-button"
              aria-busy={isRefreshing}
              aria-label={isRefreshing ? '正在读取售价' : '刷新售价'}
              title={dataSource === 'remote' ? (getActiveStoreId() === 'default-store' ? '刷新本店报价；官网读取在更多菜单中' : '刷新官网售价') : '刷新官网售价'}
            >
              <span aria-hidden="true">↻</span>
            </button>
            {refreshMessages[p.id] && <button type="button" className="price-refresh-status" data-result={refreshMessages[p.id].includes('已更新') ? 'success' : 'error'} aria-label={refreshMessages[p.id].includes('已更新') ? '售价已更新，查看说明' : '读取失败，查看原因'} title={refreshMessages[p.id].includes('已更新') ? '已更新，点击查看说明' : '读取失败，点击查看原因'} onClick={() => setRefreshDetail({ id: p.id, message: refreshMessages[p.id] })}>{refreshMessages[p.id].includes('已更新') ? '✓' : '!'}</button>}
          </div>
        );
      case 'market_prices': {
        const prices = parseMarketPrices(p.market_prices);
        // 一个方框，只装采到的市场（见 visibleMarkets）：新加坡官网价是唯一由服务端
        // 自动重读的权威值，放前面加粗；国内原价 / 到手价是人工录入的参考值，
        // 跟在后面用次要色。采不到的市场不占位。
        const available = visibleMarkets(prices);
        if (!available.length) return <span style={{ color: 'var(--color-text-secondary)' }}>—</span>;
        const [lead, ...rest] = available;
        const leadEntry = prices[lead]!;
        const tag = (code: MarketCode) => (code === 'CN' ? '原' : code === 'TB' ? '到手' : '');
        // 统一折成兰特：三地本币跟 Takealot 售价不同币种，不折算就没法直接比。
        // 汇率缺失时退回原币而不是留空——原币也是真数据，空着等于说「没采到」。
        const money = (code: MarketCode) =>
          formatZarPrice(code, prices[code]!, fx) || formatMarketPrice(code, prices[code]!);
        return (
          <span
            onMouseEnter={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              setMarketTip({ product: p, x: rect.left, y: rect.bottom + 6 });
            }}
            onMouseLeave={() => setMarketTip(null)}
            style={{
              display: 'inline-flex', gap: 6, alignItems: 'center', whiteSpace: 'nowrap',
              padding: '1px 7px', borderRadius: 4,
              border: '0.5px solid var(--color-border)', background: 'var(--surface-muted)',
            }}
          >
            {/* 过期按**单个市场**判，不按整格：原来只有打头的那个市场过期时整格才变淡，
                于是「新加坡价是新的、国内到手价是两周前且已过期」这行看起来完全正常。
                标记用 `staleNote()` 的文字而不是降 opacity：0.6 透明度把 12.5px 的
                #1f2937 混成 3.65:1（低于 4.5 门槛），既难读、又只有看得见的人能收到信号；
                文字标记与批量面板、悬停卡同一口径。 */}
            <span style={{ fontSize: 12.5, fontWeight: 500, fontVariantNumeric: 'tabular-nums' }}>
              {money(lead)}
              {staleNote(leadEntry) ? <span style={{ color: 'var(--color-text-secondary)', fontSize: 11 }}>{staleNote(leadEntry)}</span> : null}
            </span>
            {rest.length > 0 && (
              <span aria-hidden="true" style={{ width: 1, height: 11, background: 'var(--color-border)' }} />
            )}
            {rest.map((code) => (
              <span
                key={code}
                style={{ fontSize: 11.5, color: 'var(--color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}
              >
                {tag(code)}
                {money(code)}
                {staleNote(prices[code])}
              </span>
            ))}
          </span>
        );
      }
      case 'fee_category':
        return (
          <select
            aria-label={`Fee品类：${p.sku}`}
            value={p.fee_category || ''}
            onChange={(e) => handleFieldUpdate(p.id, 'fee_category', e.target.value || null)}
            className="cell-control"
          >
            <option value="">-</option>
            {feeCategories.map((fc) => <option key={fc} value={fc}>{fc}</option>)}
          </select>
        );
      case 'competing_sellers_count':
        return p.competing_sellers_count != null ? p.competing_sellers_count : '-';
      case 'wishlist_count':
        // 0 是真实数量（没人加心愿单），只有 null 才是「还没同步过」。
        // 空格里直接给一个可点入口：页头那一排按钮很容易被忽略，而这里就一定
        // 在用户正在看的那一列上，点一次全表都补齐。
        return p.wishlist_count != null
          ? <span title={p.wishlist_updated_at ? `My Offers 回传于 ${p.wishlist_updated_at}` : '来自卖家后台 My Offers'}>{p.wishlist_count}</span>
          : (
            <button
              type="button"
              className="btn btn-outline btn-sm wishlist-cell-sync"
              disabled={wishlistBusy || dataSource !== 'remote'}
              title="点这里从 My Offers 回传心愿单数，并顺手补齐历史产品的变体标题"
              onClick={() => void syncWishlistNow()}
            >{wishlistBusy ? '回传中…' : '同步'}</button>
          );
      case 'profit_margin':
        return (
          <span className={p.profit_margin != null && p.profit_margin >= 0.25 ? 'high-margin' : p.profit_margin !== null ? 'low-margin' : ''}>
            {formatPercent(p.profit_margin)}
          </span>
        );

      case 'profit_zar':
        return formatPrice(p.profit_zar, 'ZAR');
      case 'sku': {
        // SKU 是平台侧的唯一标识：改了它，采集、调价、装箱单就都对不上号，
        // 所以这里只读 + 复制，不给改。多规格时「展开」只是摊开看，不是编辑。
        if (!p.sku) return <span className="sku-cell"><span className="sku-value is-empty">无SKU</span></span>;
        const sku = p.sku;
        const skuOptions = skuVariants(sku);
        const expanded = expandedVariantRows.has(p.id);
        const multi = skuOptions.length > 1;
        // 仅按形态提示核对，不据此认定编号无效或改变原值。
        const suspicious = skuOptions.some(isSuspiciousSkuToken);
        return (
          <span className="sku-cell">
            <span className="sku-main">
              <span className="sku-line">
                <span className="sku-value" translate="no" title={sku}>{skuOptions[0]}</span>
                {suspicious ? (
                  <span className="sku-flag" title="仅按文字形态提示，请对照卖家后台核对；未确认无效，原值与复制保持不变">需核对</span>
                ) : null}
              </span>
              {multi ? (
                <button
                  type="button" className="sku-toggle" aria-expanded={expanded}
                  onClick={() => setExpandedVariantRows(prev => { const next = new Set(prev); if (next.has(p.id)) next.delete(p.id); else next.add(p.id); return next; })}
                >{expanded ? '收起规格' : `展开 ${skuOptions.length} 个规格`}</button>
              ) : null}
            </span>
            <button
              type="button"
              className={`sku-copy${copiedSku === sku ? ' is-done' : ''}${copyFailedSku === sku ? ' is-failed' : ''}`}
              aria-label={`复制SKU：${sku}`}
              aria-live="polite"
              title={multi ? `复制 ${skuOptions.length} 个规格的 SKU（空格分隔）` : '复制 SKU'}
              onClick={() => { void copySku(sku); }}
            >{copyFailedSku === sku ? '复制失败' : copiedSku === sku ? '已复制' : '复制'}</button>
          </span>
        );
      }
      case 'minimum_price_at_20_margin':
        return formatPrice(p.minimum_price_at_20_margin, 'ZAR');
      case 'minimum_price_at_15_margin':
        return formatPrice(p.minimum_price_at_15_margin, 'ZAR');
      case 'shipping_method':
        return (
          <select
            aria-label={`运输方式：${p.sku}`}
            value={p.shipping_method || ''}
            onChange={(e) => handleFieldUpdate(p.id, 'shipping_method', e.target.value || null)}
            className="cell-control"
            style={{ whiteSpace: 'nowrap' }}
          >
            <option value="">-</option>
            {SHIPPING_METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        );
      case 'link_status':
        return (
          <select
            aria-label={`链接状态：${p.sku}`}
            value={p.link_status || '未购买'}
            onChange={(e) => handleFieldUpdate(p.id, 'link_status', e.target.value)}
            className="cell-control cell-control--tinted"
            style={{
              background: LINK_STATUS_MAP[p.link_status || '未购买']?.color || 'var(--surface-muted)',
              color: LINK_STATUS_MAP[p.link_status || '未购买']?.text || 'var(--text-neutral-strong)',
              border: 'none', borderRadius: 8,
            }}
          >
            {LINK_STATUS_OPTIONS.map((s) => (
              <option key={s} value={s} style={{ background: 'var(--color-card)', color: 'var(--text-body)' }}>{LINK_STATUS_MAP[s].label}</option>
            ))}
          </select>
        );
      case 'selection_status': {
        const status = SELECTION_STATUS_MAP[p.selection_status];
        const cls = p.selection_status === '合格选品' ? 'qualified' : p.selection_status === '不建议选品' ? 'not-recommended' : p.selection_status === '待确认品类' ? 'pending' : 'incomplete';
        return <span className={`status-badge status-${cls}`}>{status?.label || p.selection_status}</span>;
      }
      case 'actions':
        if (archivedMode) {
          return <button className="btn btn-primary btn-sm" onClick={() => handleRestore(p.id)}>恢复产品</button>;
        }
        return (
          <>
            <Link to={`/products/${p.id}${taskMode ? '?edit=1&from=task' : ''}`} className={`btn btn-sm ${taskMode ? 'btn-primary' : 'btn-outline'}`}>{taskMode ? '修改资料' : '详情'}</Link>
            {!operationsOnly && <button
              type="button"
              className="btn btn-outline btn-sm"
              style={{ marginLeft: 4 }}
              title={`登记 #${p.product_no ?? ''} 的采购：填数量与总价写一条采购记录，产品状态自动变「已购买」`}
              onClick={e => { e.stopPropagation(); openBuy(p); }}
            >
              采购登记
            </button>}
            {/* 单条上架：点一下就用产品现有售价 + RRP 1.5 倍提交，不再中转详情页。 */}
            <button
              type="button"
              className="btn btn-outline btn-sm"
              style={{ marginLeft: 4 }}
              disabled={listingIds.has(p.id) || listBatchProgress !== '' || dataSource !== 'remote'}
              title={dataSource !== 'remote'
                ? '上架要走卖家 API（令牌在服务端），只在远程数据源可用'
                : `按售价 R${p.actual_sale_price_zar ?? '—'} 上架，RRP = 售价 ×${RRP_MULTIPLIER}；不预售，SKU 由平台生成`}
              onClick={e => { e.stopPropagation(); if (operationsOnly) setListBatchPlan([p]); else void handleListOffer(p); }}
            >
              {listingIds.has(p.id) ? '上架中…' : '上架'}
            </button>
            <button className="btn btn-outline btn-sm" style={{ marginLeft: 4 }} aria-label="更多产品操作" onClick={e => { e.stopPropagation(); setContextProduct({ id: p.id, x: Math.max(8, Math.min(e.clientX, window.innerWidth - 210)), y: Math.max(8, Math.min(e.clientY, window.innerHeight - 210)) }); }}>⋯</button>
          </>
        );
      default:
        return null;
    }
  };

  const renderTh = (colKey: string, idx: number) => {
    const def = colDefMap.get(colKey);
    if (!def) return null;
    if (colKey === 'select') {
      // 全选按「产品」判断，与行内勾选同一口径：没 SKU 的行也在其中。
      const pageIds = pagedProducts.map(p => p.id);
      const allChecked = pageIds.length > 0 && pageIds.every(id => selectedProductIds.has(id));
      return (
        <th
          key={colKey}
          style={{ width: 40, whiteSpace: 'nowrap', userSelect: 'none', textAlign: 'center' }}
        >
          <input
            type="checkbox"
            checked={allChecked}
            onChange={(e) => {
              const pageProducts = pagedProducts;
              setSelectedProductIds(prev => {
                const next = new Set(prev);
                pageProducts.forEach(p => { if (e.target.checked) next.add(p.id); else next.delete(p.id); });
                return next;
              });
              // SKU 集合跟着走，标签/装箱单的口径不能被全选漏掉。
              setSelectedSkus(prev => {
                const next = new Set(prev);
                pageProducts.forEach(p => {
                  skuVariants(p.sku || '').forEach(sku => { if (e.target.checked) next.add(sku); else next.delete(sku); });
                });
                return next;
              });
            }}
            title="全选当前页"
            style={{ width: 'auto', accentColor: 'var(--color-primary, #1677ff)', cursor: 'pointer' }}
          />
        </th>
      );
    }
    const w = getColWidth(colKey, def.defaultWidth);
    const isDragTarget = dragTargetIdx === idx;
    return (
      <th
        key={colKey}
        onMouseDown={(e) => handleColDragStart(e, colKey, idx)}
        style={{
          width: w,
          // 不要在这里写 position:'relative'：表头靠 CSS 的 position:sticky 吸顶，
          // 内联 relative 会把它盖掉，这两列就变成「别人吸顶、它跟着滚」。
          // 拖拽手柄是 absolute 定位，sticky 本身就是定位元素，照样有包含块。
          whiteSpace: 'nowrap',
          cursor: 'grab',
          borderLeft: isDragTarget ? '2px solid var(--color-primary)' : undefined,
          transition: 'border-left 0.1s',
          userSelect: 'none',
        }}
      >
        {def.label}
        <div
          onMouseDown={(e) => { e.stopPropagation(); handleMouseDown(e, colKey); }}
          className="col-resize-handle"
        />
      </th>
    );
  };

  return (
    <div className="product-list-page">
      {operationsOnly && <div className="operations-note"><strong>The Palace · 代运营</strong><p>同步卖家商品，在列表核对 SKU、变体和售价，再勾选商品确认上架。此工作台无需采购登记或入库。</p></div>}
      <div className="product-list-header">
        <h2>{archivedMode ? '废品库' : maintenanceMode ? '资料维护' : operationsOnly ? 'The Palace · 上架工作台' : '产品列表'} ({products.length})</h2>
        {maintenanceMode && <div style={{ display: 'flex', gap: 8 }}><button className="btn btn-outline" disabled={assistBusy || loading} onClick={previewAssist}>{assistBusy ? '读取中…' : '同步卖家后台'}</button><Link to="/products" className="btn btn-outline">返回产品列表</Link></div>}
        {!archivedMode && !maintenanceMode && dataSource === 'remote' && <button className="btn btn-outline seller-assist-shortcut" disabled={assistBusy || loading} title="预览卖家资料，或按指定 PLID 仅新增商品" onClick={previewAssist}>{assistBusy ? '读取中…' : '同步卖家后台'}</button>}
        {/* 不再用 dataSource / maintenance 把按钮藏起来：本地数据源或资料维护页下
            也要看得见（只是禁用并说明原因），否则用户根本不知道有这个功能。 */}
        {!archivedMode && (
          <button
            className="btn btn-outline backend-sync-btn"
            disabled={wishlistBusy || loading || dataSource !== 'remote'}
            title={dataSource !== 'remote'
              ? '需要连接线上后端：请在设置里把数据源切到「线上」'
              : '从卖家后台 My Offers 回传心愿单数，并按 SKU 补齐历史产品的变体标题（不用重新上架）；一键上架成功后也会自动跑一次'}
            onClick={() => void syncWishlistNow()}
          >
            {wishlistBusy ? '回传中…' : '同步 Wishlist'}
          </button>
        )}
        {!archivedMode && !maintenanceMode && dataSource === 'remote' && showMarketPrice && <button className="btn btn-outline" onClick={openMarketPanel} title="批量录入国内原价 / 到手价（照天猫、京东商品页抄）；新加坡官网价由后端每天自动重读">参考价</button>}
        {/* 新建产品的全局入口在顶栏（App.tsx header-create-button），页头这里不再重复放一个。
            废品库要「返回产品列表」是独立动作，保留。 */}
        {archivedMode && <Link to="/products" className="btn btn-outline">返回产品列表</Link>}
      </div>

      {refreshDetail && <div className="refresh-detail-panel" role="status">
        <div style={{ flex: 1, minWidth: 0 }}><strong>#{products.find(p => p.id === refreshDetail.id)?.product_no ?? ''} 售价刷新结果</strong><p>{refreshDetail.message}</p></div>
        <button className="btn btn-outline btn-sm" onClick={() => setRefreshDetail(null)}>关闭</button>
      </div>}
      {assistNotice && <div role="status" className="product-task-banner">{assistNotice}</div>}
      {assistError && !syncPlan && <div role="alert" className="product-task-banner">{assistError}</div>}
      {/* 上架回执：成功也停在这条 banner 里，因为「平台给了什么 SKU / 什么状态」是要核对的，
          一闪而过的 toast 会让人再去后台查一遍。 */}
      {listResult && (
        <div role={listResult.ok ? 'status' : 'alert'} className="product-task-banner">
          <div style={{ flex: 1, minWidth: 0 }}>{listResult.message}</div>
          <button className="btn btn-outline btn-sm" onClick={() => setListResult(null)}>关闭</button>
        </div>
      )}
      {listBatchPlan && (
        <div
          className="seller-assist-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="批量上架确认"
          onClick={e => { if (e.target === e.currentTarget) setListBatchPlan(null); }}
        >
          <div className="seller-assist-dialog">
            <div className="seller-assist-header"><strong>批量上架到 Takealot</strong><button className="btn btn-outline btn-sm" onClick={() => setListBatchPlan(null)}>关闭 ×</button></div>
            <div className="seller-assist-body">
              <h3>将上架 {listBatchPlan.length} 个产品</h3>
              <ul style={{ margin: '0 0 10px', paddingLeft: 20, lineHeight: 1.9 }}>
                <li>售价：取产品已有售价（没有有效售价的会失败并记在结果里，不影响其余）</li>
                <li>RRP：售价 ×{RRP_MULTIPLIER}</li>
                <li>不填 SKU，由平台生成数字串；不填交期，即<strong>不预售</strong>，库存等入仓</li>
                <li>本店已在某变体有报价的，该变体跳过并报原因，不会重复建</li>
              </ul>
              <p style={{ margin: 0, color: 'var(--color-text-secondary)' }}>
                逐个提交，前 5 个：{listBatchPlan.slice(0, 5).map(p => `#${p.product_no ?? ''}`).join('、')}
                {listBatchPlan.length > 5 ? ` 等 ${listBatchPlan.length} 个` : ''}
              </p>
            </div>
            <div className="seller-assist-footer">
              <button className="btn btn-primary" onClick={() => void runListBatch(listBatchPlan)}>确认上架</button>
              <button className="btn btn-outline" onClick={() => setListBatchPlan(null)}>取消</button>
            </div>
          </div>
        </div>
      )}
      {syncPlan && <div className="seller-assist-backdrop" role="dialog" aria-modal="true" aria-label="同步卖家后台预览" onClick={e => { if (e.target === e.currentTarget) setSyncPlan(null); }}>
        <div className="seller-assist-dialog">
          <div className="seller-assist-header"><strong>同步卖家后台（只读预览）</strong><button className="btn btn-outline btn-sm" onClick={() => setSyncPlan(null)}>关闭 ×</button></div>
          <div className="seller-assist-body">
          <p role="status">普通同步写入已暂停：先核对并回退上一批同步。可按指定 PLID 仅新增商品。</p>
          <label htmlFor="seller-sync-plids">仅新增：商品 PLID（最多 200 个）</label>
          <input id="seller-sync-plids" className="form-input" value={syncPlidInput} disabled={assistBusy} onChange={e => setSyncPlidInput(e.target.value)} placeholder="用逗号或空格分隔" />
          <button className="btn btn-outline" disabled={assistBusy} onClick={() => void readSellerPlan(true)}>预览指定 PLID</button>
          <button className="btn btn-outline" disabled={assistBusy} onClick={() => void readSellerPlan(true, true)}>预览在售商品（仅新增）</button>
          {assistError && <p role="alert">{assistError}</p>}
          {syncScope && <p>店铺：{syncScope.storeId}；本次{syncScope.buyableOnly ? '仅新增在售商品' : '仅新增指定 PLID'}，已存在或身份冲突的商品会跳过。若指定商品未出现在预览中，请核对它是否属于本店卖家后台。</p>}
          <p>卖家后台 {syncPlan.stats.source_offer_count ?? syncPlan.stats.seller_offer_count} 条报价；本次范围 {syncPlan.stats.seller_offer_count} 条报价，归并为 {syncPlan.stats.seller_group_count} 个商品。</p>
          <h3>拟更新 {syncPlan.stats.update_count} 个、新增 {syncPlan.stats.create_count} 个，跳过 {syncPlan.stats.skip_count} 个</h3>
          <p>{syncScope ? (syncScope.buyableOnly ? '范围：只导入卖家接口标为可购买、本地缺失的商品与在售变体。' : '范围：只新增指定 PLID 中本地缺失的商品。') : '范围：仅2026年10月1日起在程序登记的已有产品，不新增商品。'}来源：本店卖家 API（可能来自最多 30 分钟的缓存）。只写卖家资料里确实有的字段：SKU、标题、图片、TSIN、尺寸重量、本店售价、链接。<strong>采购成本、库存、利润不会被写入</strong>，同步完仍需人工补。同步只改商品主档，不改展示方式——商品还是原来那张表里的行。</p>
          {syncPlan.stats.rename_count > 0 && <p>{syncPlan.stats.rename_count} 个 SKU 会按卖家后台更正；旧值留档，库存流水与发运记录一并迁移。多规格对不上的一律跳过，不猜。</p>}
          <div className="seller-assist-table-scroll" role="region" aria-label="同步明细" tabIndex={0}><table style={{ width: '100%' }}><thead><tr><th>商品</th><th>将写入</th><th>说明</th></tr></thead><tbody>
            {syncPlan.updates.map(item => <tr key={`u-${item.plid}`}>
              <td style={{ overflowWrap: 'anywhere' }}>#{item.product_no} {item.name}<br/><Link to={`/products/${item.product_id}`} onClick={() => setSyncPlan(null)}>修改资料</Link></td>
              <td style={{ overflowWrap: 'anywhere' }}>{item.changes.map(c => <div key={c.field} style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'baseline', minWidth: 0 }}><span>{c.label}：</span>{c.field === 'product_image_url' ? <a href={String(c.value)} target="_blank" rel="noreferrer">查看图片</a> : c.current === undefined || c.current === '' ? <span style={{ overflowWrap: 'anywhere', minWidth: 0 }}>{String(c.value)}</span> : <><span style={{ color: 'var(--text-muted)', textDecoration: 'line-through', overflowWrap: 'anywhere', minWidth: 0 }}>{String(c.current)}</span><span aria-hidden="true">→</span><strong style={{ overflowWrap: 'anywhere', minWidth: 0 }}>{String(c.value)}</strong></>}</div>)}</td>
              <td style={{ overflowWrap: 'anywhere' }}>{item.warnings.length ? item.warnings.map((message, i) => <div key={i}>{message}</div>) : '按卖家后台更正'}</td>
            </tr>)}
            {syncPlan.creates.map(item => <tr key={`c-${item.plid}`}>
              <td style={{ overflowWrap: 'anywhere' }}>新增：{item.product_name || '（无标题）'}<br/>PLID {item.plid}</td>
              <td style={{ overflowWrap: 'anywhere' }}><div>SKU：{item.sku || '—'}</div><div>TSIN：{item.tsin || '—'}</div>{item.actual_sale_price_zar != null && <div>售价：{formatZar(item.actual_sale_price_zar)}</div>}</td>
              <td style={{ overflowWrap: 'anywhere' }}>本地没有这条商品，导入成正式产品；采购成本、库存留空</td>
            </tr>)}
            {syncPlan.skipped.map(item => <tr key={`s-${item.plid}`}>
              <td style={{ overflowWrap: 'anywhere' }}>跳过：PLID {item.plid}</td>
              <td style={{ overflowWrap: 'anywhere' }}>{item.skus.join(' / ') || '—'}</td>
              <td style={{ overflowWrap: 'anywhere' }}>{item.reason}</td>
            </tr>)}
          </tbody></table></div>
          {syncPlan.truncated && <p>明细超过 200 条，上面只列前 200 条；同步会按完整计划执行。</p>}
          </div>
          <div className="seller-assist-footer">
            {syncScope
              ? <button className="btn btn-primary" disabled={assistBusy || syncScope.input !== syncPlidInput || syncPlan.stats.create_count === 0} onClick={() => void applyAssist()}>确认仅新增</button>
              : <button className="btn btn-primary" disabled>同步写入已暂停</button>}
            <button className="btn btn-outline" disabled={assistBusy} onClick={previewAssist}>重新读取</button>
            <button className="btn btn-outline" onClick={() => setSyncPlan(null)}>关闭</button>
          </div>
        </div>
      </div>}

      {mpPanel && showMarketPrice && <div className="seller-assist-backdrop" role="dialog" aria-modal="true" aria-label="多市场参考价" onClick={e => { if (e.target === e.currentTarget) setMpPanel(null); }}>
        <div className="seller-assist-dialog">
          <div className="seller-assist-header"><strong>多市场参考价</strong><button className="btn btn-outline btn-sm" onClick={() => setMpPanel(null)}>关闭 ×</button></div>
          <div className="seller-assist-body">
            <p style={{ marginTop: 0 }}>
              新加坡官网价由服务端每天自动重读一次（改价、下架都会跟着变）。国内原价和到手价只能人工录入——
              中国官网（charleskeith.cn）已停摆，淘宝/天猫要登录态，京东搜索也会 302，都不做自动抓取；
              数值可以照天猫、京东的商品页抄，<strong>来源和日期会一并显示</strong>，不会被当成实时价。
            </p>
            {mpStatus && (
              <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10, fontSize: 12.5, color: 'var(--color-text-secondary)' }}>
                <span>已录价产品 {mpStatus.products_with_price}/{mpStatus.products}</span>
                {MARKET_ORDER.map((code) => (
                  <span key={code}>{MARKET_META[code].label} {mpStatus.coverage[code]?.filled ?? 0}{mpStatus.coverage[code]?.stale ? `（${mpStatus.coverage[code].stale} 条过期）` : ''}</span>
                ))}
                <span>上次同步 {formatSyncTime(mpStatus.last_sync?.at)}（北京时间）</span>
                <span>汇率 {fxCaption(fx)}</span>
                <button className="btn btn-outline btn-sm" disabled={mpBusy} onClick={runMarketSync}>立即重读官网价</button>
              </div>
            )}
            {mpMessage && <div role="status" className="product-task-banner">{mpMessage}</div>}
            <div className="seller-assist-table-scroll" role="region" aria-label="参考价明细" tabIndex={0}>
              <table style={{ width: '100%' }}>
                <thead><tr><th>产品</th><th>国内原价 ¥</th><th>国内到手价 ¥</th><th>新加坡官网 S$（自动）</th></tr></thead>
                <tbody>
                  {products.map((p) => {
                    const prices = parseMarketPrices(p.market_prices);
                    const draft = mpPanel.draft[p.id] || { CN: '', TB: '' };
                    return (
                      <tr key={p.id}>
                        <td>#{p.product_no ?? ''} {p.product_name || p.sku || '(无标题)'}<br /><span style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>{p.sku}</span></td>
                        {(['CN', 'TB'] as const).map((market) => {
                          // 边输边给兰特，省得每次都要自己按汇率算一遍。
                          const typed = Number((draft[market] || '').trim());
                          const hint = Number.isFinite(typed) && typed > 0 ? toZar(typed, 'CNY', fx) : null;
                          return (
                            <td key={market}>
                              <input
                                aria-label={`${MARKET_META[market].label}价格：${p.sku || p.product_name}`}
                                inputMode="decimal"
                                value={draft[market]}
                                placeholder="未录入"
                                onChange={(e) => {
                                  const value = e.target.value;
                                  setMpPanel((prev) => prev ? { draft: { ...prev.draft, [p.id]: { ...(prev.draft[p.id] || { CN: '', TB: '' }), [market]: value } } } : prev);
                                }}
                                style={{ width: 96 }}
                              />
                              {hint !== null && (
                                <div style={{ fontSize: 11.5, color: 'var(--color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                                  ≈ {formatZar(hint)}
                                </div>
                              )}
                            </td>
                          );
                        })}
                        <td style={{ fontVariantNumeric: 'tabular-nums', color: prices.SG ? 'var(--color-text)' : 'var(--color-text-secondary)' }}>
                          {prices.SG ? formatMarketPrice('SG', prices.SG) : '未采集'}
                          {prices.SG?.at ? <span style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}> · {prices.SG.at}</span> : null}
                          {/* 这一列只读，但用户是照着它决定国内价填多少的：旧价不标出来，
                              就会拿一个两周前的 S$ 去算加价率。 */}
                          {staleNote(prices.SG) ? <span style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>{staleNote(prices.SG)}</span> : null}
                          {prices.SG && formatZarPrice('SG', prices.SG, fx) ? (
                            <div style={{ color: 'var(--color-text-secondary)', fontSize: 11.5 }}>≈ {formatZarPrice('SG', prices.SG, fx)}</div>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
          <div className="seller-assist-footer">
            <button className="btn btn-primary" disabled={mpBusy} onClick={saveMarketPanel}>{mpBusy ? '保存中…' : '保存参考价'}</button>
            <button className="btn btn-outline" onClick={() => setMpPanel(null)}>关闭</button>
          </div>
        </div>
      </div>}

      {archivedMode && <div className="product-task-banner"><div><strong>这里保存已删除产品</strong><span>原序号永久保留；恢复后仍使用原序号，新建产品继续按历史最大序号往后增加。</span></div></div>}

      {taskMode && (
        <div className="product-task-banner">
          <div>
            <strong>智能任务模式：{taskMode}</strong>
            <span>当前只显示需要处理的产品。点击每行右侧“修改资料”进入完整编辑界面；SKU 和售价也可直接点击表格字段修改。</span>
          </div>
          <Link to="/products" className="btn btn-outline btn-sm">退出任务模式</Link>
        </div>
      )}

      {missingField === 'image' && (
        <div className="image-recovery-bar">
          <div><strong>图片与资料补充</strong><span>优先读取本店卖家资料，未匹配时读取官网；不修改售价和采购成本。</span></div>
          <button className="btn btn-primary btn-sm" disabled={!!imageBatchProgress} onClick={handleRefetchMissingImages}>
            {imageBatchProgress || `补充缺图 (${imageRefetchPending(products).length})`}
          </button>
          {imageBatchProgress && <button className="btn btn-outline btn-sm" onClick={() => { batchStop.current = true; setImageBatchProgress('正在结束当前产品，随后停止…'); }}>停止后续处理</button>}
        </div>
      )}

      <div className="filters-bar">
        <select value={statusFilter} onChange={(e) => setFilter('selection_status', e.target.value)}>
          <option value="">全部状态</option>
          {Object.entries(SELECTION_STATUS_MAP).map(([val, { label }]) => (
            <option key={val} value={val}>{label}</option>
          ))}
        </select>

        <select value={feeFilter} onChange={(e) => setFilter('fee_category', e.target.value)}>
          <option value="">全部品类</option>
          {feeCategories.map((fc) => (
            <option key={fc} value={fc}>{fc}</option>
          ))}
        </select>

        <div className="multi-select-wrapper">
          <div
            className={`multi-select-trigger ${multiOpen === 'shipping' ? 'open' : ''}`}
            onClick={() => setMultiOpen(multiOpen === 'shipping' ? null : 'shipping')}
          >
            {shippingFilter.length === 0 ? '全部运输方式' : shippingFilter.map(v => (
              <span key={v} className="multi-chip">{v}<span className="chip-x" onClick={(e) => { e.stopPropagation(); toggleMultiFilter('shipping_method', v); }}>×</span></span>
            ))}
          </div>
          {multiOpen === 'shipping' && (
            <div className="multi-select-dropdown">
              {SHIPPING_METHODS.map((m) => (
                <label key={m} className="multi-option">
                  <input type="checkbox" checked={shippingFilter.includes(m)} onChange={() => toggleMultiFilter('shipping_method', m)} />
                  {m}
                </label>
              ))}
            </div>
          )}
        </div>

        <div className="multi-select-wrapper">
          <div
            className={`multi-select-trigger ${multiOpen === 'link' ? 'open' : ''}`}
            onClick={() => setMultiOpen(multiOpen === 'link' ? null : 'link')}
          >
            {linkStatusFilter.length === 0 ? '全部链接状态' : linkStatusFilter.map(v => (
              <span key={v} className="multi-chip">{LINK_STATUS_MAP[v]?.label || v}<span className="chip-x" onClick={(e) => { e.stopPropagation(); toggleMultiFilter('link_status', v); }}>×</span></span>
            ))}
          </div>
          {multiOpen === 'link' && (
            <div className="multi-select-dropdown">
              {LINK_STATUS_OPTIONS.map((s) => (
                <label key={s} className="multi-option">
                  <input type="checkbox" checked={linkStatusFilter.includes(s)} onChange={() => toggleMultiFilter('link_status', s)} />
                  {LINK_STATUS_MAP[s].label}
                </label>
              ))}
            </div>
          )}
        </div>

        <input
          type="text"
          className="product-search-input"
          placeholder="搜索中文品名/英文品名/SKU/TSIN/链接..."
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          aria-label="搜索中文品名、英文品名、SKU、TSIN或链接"
        />

        <button
          type="button"
          className={`btn btn-sm ${customSkuOnly ? 'btn-primary' : 'btn-outline'}`}
          aria-pressed={customSkuOnly}
          title="只显示 SKU 不是纯数字的商品：官网抓来的都是 13 位数字，带字母或符号的就是运营自建的命名"
          onClick={() => setFilter('custom_sku', customSkuOnly ? '' : '1')}
        >
          只看自建 SKU
        </button>

        {/* 列设置按钮 */}
        {!operationsOnly && <div className="col-settings-wrapper" ref={colPanelRef}>
          <button
            className="btn btn-outline btn-sm"
            onClick={() => setColPanelOpen(!colPanelOpen)}
          >
            列设置
          </button>
          {colPanelOpen && (
            <div className="col-settings-panel">
              <div className="col-settings-presets">
                <button type="button" onClick={() => applyColumnPreset(LEAN_COLUMNS)}>精简视图</button>
                <button type="button" onClick={() => applyColumnPreset(allColumns.map(c => c.key))}>显示全部</button>
              </div>
              {allColumns.filter(c => showMarketPrice || c.key !== 'market_prices').map(c => (
                <label key={c.key} className="col-settings-item">
                  <input
                    type="checkbox"
                    checked={visibleColumns.has(c.key) || c.key === 'select'}
                    disabled={c.key === 'select'}
                    title={c.key === 'select' ? '勾选列固定在最左侧，不参与显隐与排序' : undefined}
                    onChange={() => toggleColumn(c.key)}
                  />
                  <span>{c.label}{c.key === 'select' ? '（固定）' : ''}</span>
                </label>
              ))}
            </div>
          )}
        </div>}

        {!operationsOnly && <button
          className="btn btn-outline btn-sm"
          disabled={labelCount === 0 || labelLoading}
          title={
            selectedSkus.size === 0
              ? '请先勾选产品（需要 13 位条码才能生成 EAN-13 标签）'
              : labelCount === 0
                ? `勾选的 ${selectedSkus.size} 个 SKU 都不是合法 EAN-13 条码，生成不了标签`
                : `为选中的 ${labelCount} 个 SKU 各生成一个 40×30mm 的标签 PDF（多选会打包成 zip），标签打印机直接打`
          }
          onClick={downloadLabels}
        >
          {labelLoading ? '生成中…' : `下载标签${labelCount > 0 ? ` (${labelCount})` : ''}`}
        </button>}

        {/* 批量上架：勾选的 SKU 先归到产品，再逐个提交；一次建多条 offer 是不可逆的
            写操作，所以先弹确认，把口径（售价/RRP 倍数/不预售）写清楚再动手。 */}
        {!archivedMode && !maintenanceMode && (
          <button
            className="btn btn-outline btn-sm"
            disabled={dataSource !== 'remote' || listBusy || listingTargets.length === 0}
            title={dataSource !== 'remote'
              ? '上架要走卖家 API（令牌在服务端），只在远程数据源可用'
              : listingTargets.length === 0
                ? '请在表格最左侧「勾选」列勾中要上架的产品（未上架、无 SKU 的也能勾），可点表头复选框全选当前页'
                : `把选中的 ${listingTargets.length} 个产品挂到 Takealot：售价取产品已有售价，RRP = 售价 ×${RRP_MULTIPLIER}，不预售，SKU 由平台生成；本店已有报价的会被平台拒绝并在结果里列出`}
            onClick={() => setListBatchPlan(listingTargets)}
          >
            {listBatchProgress ? `${listBatchProgress}…` : `批量上架${listingTargets.length > 0 ? ` (${listingTargets.length})` : ''}`}
          </button>
        )}

        {!operationsOnly && <button
          className="btn btn-primary btn-sm"
          disabled={selectedSkus.size === 0}
          title={selectedProductIds.size === 0
            ? '请先勾选产品'
            : selectedSkus.size === 0
              ? '勾选的产品都还没有 SKU，加入装箱单需要 SKU'
              : `将选中的 ${selectedSkus.size} 个 SKU 加入装箱单${selectedWithoutSku ? `（另有 ${selectedWithoutSku} 个产品无 SKU，会跳过）` : ''}`}
          onClick={() => {
            const skus = Array.from(selectedSkus);
            navigate(`/packing?import=${encodeURIComponent(skus.join(','))}`);
          }}
        >
          加入装箱单{selectedSkus.size > 0 ? ` (${selectedSkus.size})` : ''}
        </button>}
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      {labelNote && <div className="alert alert-info" role="status">{labelNote}</div>}

      {loading ? (
        <div className="loading">加载中...</div>
      ) : products.length === 0 ? (
        <div className="card" style={{ textAlign: 'center', padding: 48 }}>
          {error ? (
            <div role="status">
              <p>商品列表读取失败，暂不能判断自建 SKU 的筛选结果。</p>
              <button className="btn btn-outline" onClick={fetchProducts}>重新读取列表</button>
            </div>
          ) : customSkuOnly ? (
            <>
              <p style={{ color: 'var(--color-text-secondary)' }}>当前没有匹配的自建 SKU。</p>
              <p style={{ color: 'var(--color-text-secondary)', maxWidth: 560, margin: '8px auto 0' }}>
                如果卖家后台已经改成了自建命名（例如 W-S-12-02），说明本地主档还没同步过来。
                点右上角「同步卖家后台」，仅更新2026年10月1日起在程序登记的已有产品，不导入未登记商品；
                同步完回到这里，用搜索框就能搜到。
              </p>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'center', marginTop: 12 }}>
                {dataSource === 'remote' && <button className="btn btn-primary" disabled={assistBusy} onClick={previewAssist}>{assistBusy ? '读取中…' : '同步卖家后台'}</button>}
                <button className="btn btn-outline" onClick={() => setFilter('custom_sku', '')}>显示全部产品</button>
              </div>
            </>
          ) : (
            <>
              <p style={{ color: 'var(--color-text-secondary)' }}>暂无产品记录</p>
              <Link to="/create" className="btn btn-primary" style={{ marginTop: 12 }}>新建产品</Link>
            </>
          )}
        </div>
      ) : (
        <div className="table-wrapper product-list-table-wrapper">
          <div className="product-table-scroll" ref={tableScrollRef}>
            <table className="product-table" style={{ whiteSpace: 'nowrap' }}>
            <thead>
              <tr>
                {renderColumns.map((colKey, idx) => renderTh(colKey, idx))}
              </tr>
            </thead>
            <tbody>
              {pagedProducts.map((p) => {
                // 行底色和下拉框底色必须来自同一张表。原来这里另写了一套 #e3f2fd/#e8f5e9/#fff3e0，
                // 与 types.ts 里按对比度调过的 LINK_STATUS_MAP 不一致：同一个状态两种深浅。
                const linkBgColor = p.link_status && p.link_status !== '未购买' ? LINK_STATUS_MAP[p.link_status]?.color : undefined;
                const branches = skuVariants(p.sku);
                const labels = variantLabels(p);
                const titles = variantTitles(p);
                return (
                  <Fragment key={p.id}>
                    <tr onContextMenu={e => { e.preventDefault(); setContextProduct({ id: p.id, x: e.clientX, y: e.clientY }); }} className={branches.length > 1 ? 'product-parent-row' : ''} style={linkBgColor ? { background: linkBgColor } : undefined}>
                      {renderColumns.map(colKey => (
                        <td key={colKey}>{renderCell(p, colKey)}</td>
                      ))}
                    </tr>
                    {branches.length > 1 && expandedVariantRows.has(p.id) && (
                      <tr className="product-branch-row">
                        <td colSpan={renderColumns.length}>
                          <div className="product-branch-rail">
                            {branches.map((sku, index) => (
                              <div key={sku} className={`product-branch-item ${index === 0 ? 'primary' : ''}`}>
                                <input type="checkbox" checked={selectedSkus.has(sku)} onChange={() => {
                                  const willCheck = !selectedSkus.has(sku);
                                  setSelectedSkus(prev => {
                                    const next = new Set(prev);
                                    if (willCheck) next.add(sku); else next.delete(sku);
                                    return next;
                                  });
                                  // 分支勾选联动行首的产品级勾选：只要还有一个分支在选，
                                  // 产品就算被选中，批量上架才不会漏掉它。
                                  setSelectedProductIds(prev => {
                                    const ids = new Set(prev);
                                    const anySelected = skuVariants(p.sku || '').some(s => (s === sku ? willCheck : selectedSkus.has(s)));
                                    if (anySelected) ids.add(p.id); else ids.delete(p.id);
                                    return ids;
                                  });
                                }} />
                                <span className="branch-image" title={picture(p, sku) || '无图片URL'}>
                                  {picture(p, sku) ? (
                                    <ProductImage src={api.getImageUrl(picture(p, sku) || '', 160)} referrerPolicy="no-referrer" />
                                  ) : (
                                    <i>待补图</i>
                                  )}
                                </span>
                                <span className={`branch-role ${index === 0 ? 'primary' : ''}`}>{index === 0 ? '主' : variantKind(labels[index])}</span>
                                <code>{sku}</code>
                                <span className="branch-names"><strong>{labels[index]}</strong><small title={titles[index] || branchFallbackTitle(labels[index] || '', p.product_name || '')}>{titles[index] || branchFallbackTitle(labels[index] || '', p.product_name || '')}</small></span>
                                <span className="branch-spec">{variantSpec(labels[index], labels)}</span>
                                <button type="button" className="btn btn-outline btn-sm branch-edit-btn" onClick={() => setVariantEditor({ productId: p.id, index, sku, label: labels[index], makePrimary: index === 0 })}>修改分支</button>
                              </div>
                            ))}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
            </table>
          </div>
          <div className="pagination-bar">
            <span>共 {products.length} 条，第 {safeCurrentPage}/{totalPages} 页</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <select value={pageSize} onChange={(e) => handlePageSizeChange(Number(e.target.value))}>
                <option value={20}>20条/页</option>
                <option value={50}>50条/页</option>
                <option value={100}>100条/页</option>
              </select>
              {/* 首页/尾页已去掉：上一页/下一页能覆盖，且 630 条 32 页时真正有用的是
                  直接跳到第 N 页（下面这一组保留），不是多两个首尾按钮。 */}
              <button
                className="btn btn-outline btn-sm"
                disabled={safeCurrentPage <= 1}
                onClick={() => goToPage(safeCurrentPage - 1)}
              >
                上一页
              </button>
              <span className="pagination-jump" style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 13 }}>
                到第
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={jumpPage}
                  onChange={(e) => setJumpPage(e.target.value.replace(/\D/g, ''))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      const n = parseInt(jumpPage, 10);
                      if (n >= 1 && n <= totalPages) { goToPage(n); setJumpPage(''); }
                    }
                  }}
                  className="cell-control"
                  style={{ width: 42, textAlign: 'center' }}
                />
                页
                <button
                  className="btn btn-outline btn-sm"
                  style={{ padding: '2px 8px', fontSize: 12 }}
                  onClick={() => {
                    const n = parseInt(jumpPage, 10);
                    if (n >= 1 && n <= totalPages) { goToPage(n); setJumpPage(''); }
                  }}
                >
                  跳转
                </button>
              </span>
              <button
                className="btn btn-outline btn-sm"
                disabled={safeCurrentPage >= totalPages}
                onClick={() => goToPage(safeCurrentPage + 1)}
              >
                下一页
              </button>
            </div>
          </div>
        </div>
      )}
      {variantEditor && <div className="packing-modal-mask" onClick={() => !savingVariant && setVariantEditor(null)}>
        <div ref={variantDialogRef} role="dialog" aria-modal="true" aria-labelledby="variant-editor-title" aria-busy={savingVariant} tabIndex={-1} className="packing-modal variant-editor-modal" onClick={e => e.stopPropagation()}>
          <h3 id="variant-editor-title">修改 SKU 分支</h3>
          <div className="form-group"><label htmlFor="variant-sku">分支 SKU</label><input id="variant-sku" name="variant_sku" autoComplete="off" spellCheck={false} disabled={savingVariant} value={variantEditor.sku} onChange={e => setVariantEditor({ ...variantEditor, sku: e.target.value })} /></div>
          <div className="form-group"><label htmlFor="variant-label">真实规格名称</label><input id="variant-label" name="variant_label" autoComplete="off" disabled={savingVariant} aria-describedby="variant-label-hint" value={variantEditor.label} onChange={e => setVariantEditor({ ...variantEditor, label: e.target.value })} placeholder="例如：军绿色、XL、128GB…" /><small id="variant-label-hint">填写用户能直接辨认的颜色、尺码、容量或型号。</small></div>
          <label className="variant-primary-toggle"><input type="checkbox" disabled={savingVariant} checked={variantEditor.makePrimary} onChange={e => setVariantEditor({ ...variantEditor, makePrimary: e.target.checked })} />设为主款（保存后移动到第一位）</label>
          <div className="modal-actions"><button className="btn btn-outline" disabled={savingVariant} onClick={() => setVariantEditor(null)}>取消</button><button className="btn btn-primary" disabled={savingVariant} onClick={saveVariant}>{savingVariant ? '保存中…' : '保存分支'}</button></div>
        </div>
      </div>}
      {marketTip && (() => {
        const prices = parseMarketPrices(marketTip.product.market_prices);
        // 与列表单元格同一口径：只列采到的市场，采不到的不占行。
        const codes = visibleMarkets(prices);
        const insights = marketInsights(prices);
        // 四列（市场 / 原币 / 兰特 / 来源·日期）比原来宽，窄屏上不能硬撑，
        // 否则会顶出视口；窗口装不下时按窗口宽度收，靠省略号兜住最长的来源列。
        const tipWidth = Math.max(280, Math.min(440, window.innerWidth - 16));
        return (
          <div
            role="tooltip"
            style={{
              position: 'fixed',
              left: Math.max(8, Math.min(marketTip.x, window.innerWidth - tipWidth - 8)),
              top: marketTip.y,
              zIndex: 60,
              width: tipWidth,
              padding: '10px 12px',
              background: 'var(--color-card)',
              border: '0.5px solid var(--color-border)',
              borderRadius: 8,
              boxShadow: 'var(--shadow-lg)',
              fontSize: 12.5,
              color: 'var(--color-text)',
            }}
          >
            <div style={{ fontWeight: 500, marginBottom: 8, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {marketTip.product.product_name || '(无标题)'}
            </div>
            {codes.length === 0 ? (
              <div style={{ color: 'var(--color-text-secondary)' }}>
                还没有采集到价格。新加坡官网价由服务端每天自动重读；国内原价 / 到手价在「参考价」里人工录入。
              </div>
            ) : (
              <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}>
                <thead>
                  <tr style={{ color: 'var(--color-text-secondary)', fontSize: 11.5 }}>
                    <th style={{ textAlign: 'left', padding: '2px 8px 2px 0', fontWeight: 400, width: 74 }}>市场</th>
                    <th style={{ textAlign: 'left', padding: '2px 8px 2px 0', fontWeight: 400, width: 68 }}>原币</th>
                    <th style={{ textAlign: 'left', padding: '2px 8px 2px 0', fontWeight: 400, width: 62 }}>兰特</th>
                    <th style={{ textAlign: 'left', padding: '2px 0', fontWeight: 400 }}>来源 · 日期</th>
                  </tr>
                </thead>
                <tbody>
                  {codes.map((code) => {
                    const entry = prices[code]!;
                    const zar = formatZarPrice(code, entry, fx);
                    return (
                      <tr key={code}>
                        <td style={{ padding: '4px 8px 4px 0', borderTop: '0.5px solid var(--color-border)', whiteSpace: 'nowrap' }}>
                          {MARKET_META[code].label}
                        </td>
                        <td style={{ padding: '4px 8px 4px 0', borderTop: '0.5px solid var(--color-border)', fontVariantNumeric: 'tabular-nums', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>
                          {formatMarketPrice(code, entry)}
                        </td>
                        <td style={{ padding: '4px 8px 4px 0', borderTop: '0.5px solid var(--color-border)', fontVariantNumeric: 'tabular-nums', fontWeight: 500, whiteSpace: 'nowrap' }}>
                          {zar || <span style={{ color: 'var(--color-text-secondary)', fontWeight: 400 }}>无汇率</span>}
                        </td>
                        <td style={{ padding: '4px 0', borderTop: '0.5px solid var(--color-border)', color: 'var(--color-text-secondary)', fontSize: 11.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {entry.src || '手工'}
                          {entry.n ? ` · ${entry.n} 条` : ''}
                          {entry.at ? ` · ${entry.at}` : ''}
                          {staleNote(entry)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            {insights.length > 0 && (
              <div style={{ marginTop: 8, paddingTop: 7, borderTop: '0.5px solid var(--color-border)', color: 'var(--color-text-secondary)' }}>
                {insights.map((it) => (
                  <span key={it.label} style={{ marginRight: 12 }}>
                    {it.label} <span style={{ color: 'var(--color-text)', fontWeight: 500 }}>{it.value}</span>
                  </span>
                ))}
              </div>
            )}
            {/* 折算依据要写出来：兰特是算出来的，不写汇率就没法核对。 */}
            <div style={{ marginTop: 6, fontSize: 11.5, color: 'var(--color-text-secondary)' }}>
              {fxCaption(fx)}
            </div>
          </div>
        );
      })()}
      {contextProduct && <div className="product-context-menu" style={{ left: contextProduct.x, top: contextProduct.y }} onClick={e => e.stopPropagation()}>
        {/* 「上架到 Takealot」已删：它和行内「上架」调的是同一个 handleListOffer，
            纯重复。行内按钮保留，单条上架仍是 1 次点击，步数不增加。
            「修改资料」要留：它带 ?edit=1&from=list，是唯一一步进编辑态、保存后
            自动返回列表的入口；行内「详情」进去是查看态，删了反而要多点一次编辑。 */}
        <button onClick={() => navigate(`/products/${contextProduct.id}?edit=1&from=list`)}>修改资料</button>
        <button disabled={refreshingIds.has(contextProduct.id)} onClick={() => { const id = contextProduct.id; setContextProduct(null); handleRefreshPrice(id, 'official'); }}>读取官网售价</button>
        <button onClick={() => { const product = products.find(p => p.id === contextProduct.id); setContextProduct(null); if (product) handleDelete(product.id, product.product_name || ''); }}>移入废品库</button>
      </div>}
      {/* --- 采购登记弹窗 ---
          与补货计划页复用同一套弹窗样式和字段，避免两个入口问的东西不一样。 */}
      {buy && (() => {
        const p = buy.product;
        const qty = Number(buy.qty);
        const amount = Number(buy.amount);
        const unit = Number.isFinite(qty) && qty > 0 && Number.isFinite(amount) ? amount / qty : null;
        const setField = (patch: Partial<NonNullable<typeof buy>>) => setBuy(prev => prev ? { ...prev, ...patch } : prev);
        return (
          <div className="app-modal-backdrop" onClick={() => { if (!buySaving) closeBuy(); }}>
            <div className="app-modal procurement-quick-modal" role="dialog" aria-modal="true" aria-label="采购登记" onClick={e => e.stopPropagation()}>
              <h3 className="dialog-title">采购登记 · #{p.product_no ?? '—'} {p.chinese_product_name || p.product_name || ''}</h3>
              <p className="procurement-quick-meta">
                {p.sku || p.product_no || ''}
                {p.link_status ? ` · 当前状态「${p.link_status}」` : ''}
                {p.link_status && p.link_status !== '未购买' ? '（保存后不回退已有进度）' : '（保存后自动变「已购买」）'}
              </p>
              <div className="procurement-quick-grid">
                <label>采购数量（件）<input type="number" min="1" step="1" inputMode="numeric" value={buy.qty} autoFocus disabled={buySaving} onChange={e => setField({ qty: e.target.value })} placeholder="实际采购件数" /></label>
                <label>采购总价（¥）<input type="number" min="0" step="0.01" inputMode="decimal" value={buy.amount} disabled={buySaving} onChange={e => setField({ amount: e.target.value })} placeholder="这一批实际总花费" /></label>
                <label>采购日期<input type="date" value={buy.date} disabled={buySaving} onChange={e => setField({ date: e.target.value })} /></label>
                <label>到货状态<select value={buy.status} disabled={buySaving} onChange={e => setField({ status: e.target.value as 'in_transit' | 'received' })}><option value="in_transit">在途（已下单未到货）</option><option value="received">已到仓（已收到货）</option></select></label>
              </div>
              <label className="procurement-quick-note">备注（选填）<input type="text" value={buy.notes} disabled={buySaving} onChange={e => setField({ notes: e.target.value })} placeholder="供应商 / 单号 / 到货说明…" /></label>
              <p className="procurement-quick-unit">单价自动核算：{unit === null ? '—' : `¥${unit.toFixed(2)} / 件`}</p>
              {buyHistory.length > 0 && <div className="procurement-quick-history"><strong>该产品已有采购</strong>{buyHistory.map(h => <div key={h.id}><span>{String(h.recorded_at || '').slice(0, 10)}</span><span>{h.quantity} 件</span><span>¥{Number(h.total_amount || 0).toFixed(2)}</span><span className={`status-pill ${h.status === 'received' ? 'active' : ''}`}>{h.status === 'received' ? '已入库' : h.status === 'cancelled' ? '已取消' : '在途'}</span></div>)}</div>}
              {buyError && <div className="alert alert-error">{buyError}</div>}
              <div className="dialog-actions"><button className="btn" onClick={closeBuy} disabled={buySaving}>取消</button><button className="btn btn-primary" onClick={() => { void submitBuy(); }} disabled={buySaving}>{buySaving ? '保存中…' : '保存采购记录'}</button></div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}

