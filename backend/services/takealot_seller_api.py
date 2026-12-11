"""Seller-owned offers only. Fixed GET endpoint; no write operations or secret logging."""
import base64
import hashlib
import math
import os
import re
import threading
import time
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout
from urllib.parse import urlparse

import httpx
from cryptography.fernet import Fernet, InvalidToken

SECRET_SETTING = '_takealot_seller_api_secret'
_lock = threading.Lock()
_cache = {}
OFFERS_LOCK_WAIT_SECONDS = 20.0
OFFERS_READ_WAIT_SECONDS = 45.0
_offer_dispatch_lock = threading.Lock()
_offer_pool = ThreadPoolExecutor(max_workers=1)
_active_offer_read = None

# /v1/offers 用 `fields` 白名单指定返回列。平时只取这些，响应小、也稳定。
# 新增指标（如后台 My Offers 的 Wishlist 数）必须先确认字段名再加进来：
# 白名单里塞一个接口不认识的字段，可能让整批卖家资料读取 400。
OFFER_FIELDS = ("title", "image_url", "sku", "tsin_id", "productline_id",
                "selling_price", "status", "length_cm", "width_cm",
                "height_cm", "weight_grams")


def _offer_time_left(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise ValueError('卖家资料读取已到时，未取得完整分页，请稍后重试')
    return remaining



@contextmanager
def _offers_read_lock():
    # 只有拿到本次占用才允许释放；忙时不碰缓存、不发额外请求。
    if not _lock.acquire(timeout=OFFERS_LOCK_WAIT_SECONDS):
        raise ValueError('卖家资料读取正忙，请稍后重试')
    try:
        yield
    finally:
        _lock.release()


def _cipher():
    master = os.environ.get('API_KEY', '').strip()
    if len(master) < 24:
        raise ValueError('服务端访问密钥不足以保护卖家密钥')
    return Fernet(base64.urlsafe_b64encode(hashlib.sha256(('takealot-seller-secret-v1:' + master).encode()).digest()))


def encrypt_key(key):
    if not re.fullmatch(r'[a-fA-F0-9]{128}', key):
        raise ValueError('请提供完整的 Takealot Seller API 密钥')
    return _cipher().encrypt(key.encode()).decode()


def configured_key(db, store_id=None):
    """当前店铺的卖家 API 密钥（解密后）。没配过返回空串。

    多店铺（STORE-CRED-01）：store_id 为空时按请求作用域解析
    （见 services/store_credentials.py）。默认店铺回落旧的全局键，
    存量部署零回归，旧键不删不改写。
    """
    from services import store_credentials
    return store_credentials.seller_api_key(db, store_id)


def seller_api_reason(status):
    """把卖家接口的失败归到一个用户能行动的原因上（DIAG-OFFER-01）。

    401/403 是密钥，429 是限流，5xx 是上游故障——原来三者都是一句
    「卖家报价读取失败」，用户只能反复点重试，也不知道该去改密钥还是等。
    这里只带状态码和类别：不透出响应正文（正文里可能有账号信息）。
    """
    if status in (401, 403): return f'HTTP {status}，卖家接口密钥无效或无权限'
    if status == 429: return 'HTTP 429，上游限流，稍后自动重试'
    if 500 <= status < 600: return f'HTTP {status}，上游服务异常'
    return f'HTTP {status}'


def _unavailable_reason(status):
    """`_load_offers` 失败与冷却期共用的一句文案（SELLER-REASON-01）。

    401/403 是密钥问题，收尾说「请稍后再试」等于劝用户白等——密钥坏了等多久
    都不会好；429/5xx 是上游问题，收尾说「检查密钥」又让人去改一个没坏的配置。
    所以状态码归因之后，下一步动作必须按类别分开写。
    """
    reason = seller_api_reason(status)
    if status in (401, 403):
        return f'卖家接口暂时不可用（{reason}），已暂停请求，请先检查卖家 API 密钥'
    return f'卖家接口暂时不可用（{reason}），已暂停请求，请稍后再试'


def _offer_digest(key, extra_fields=()):
    """常规读取沿用 `sha256(key)` 这个既有缓存键，不能改。

    卖家资料读取的缓存/冷却/在途去重都按这个摘要索引，连测试都钉住了它；
    随便换个摘要会让既有缓存全失效、并且让「密钥 401 冷却」等状态丢掉。
    只有真带额外探测字段时，才另开一个 `sha256(key|fields)` 的独立分区。
    """
    extra = tuple(dict.fromkeys(str(f) for f in extra_fields if f))
    raw = key if not extra else key + '|' + ','.join(extra)
    return hashlib.sha256(raw.encode()).hexdigest()


def _load_offers(key, extra_fields=(), *, fresh=False):
    """调用方最多等45秒；单个在途读取完成前，同一配置复用它，其他配置报忙。

    在途线程只读平台并更新真实缓存，不触碰调用方DB；超时不伪造完整/空列表。
    `extra_fields` 是探测确认过存在的新指标字段（如 Wishlist），与主字段集合
    分开缓存，避免同步一次冷门指标就把常规卖家资料缓存冲掉。
    """
    global _active_offer_read
    extra = tuple(dict.fromkeys(str(f) for f in extra_fields if f))
    digest = _offer_digest(key, extra)
    dispatch_key = (digest, bool(fresh))
    with _offer_dispatch_lock:
        active = _active_offer_read
        if active is not None and not active[1].done():
            if active[0] != dispatch_key:
                raise ValueError('卖家资料读取正忙，请稍后重试')
            future = active[1]
        else:
            deadline = time.monotonic() + OFFERS_READ_WAIT_SECONDS
            future = (_offer_pool.submit(_load_offers_serialized, key, deadline, extra, True)
                      if fresh else _offer_pool.submit(_load_offers_serialized, key, deadline, extra))
            _active_offer_read = (dispatch_key, future)
    try:
        return future.result(timeout=OFFERS_READ_WAIT_SECONDS)
    except FutureTimeout:
        if future.done():
            return future.result()  # 保留任务自身的TimeoutError类别，不当作等待超时。
        raise ValueError('卖家资料读取已到时，尚有请求未退出，请稍后重试') from None


def _load_offers_serialized(key, deadline, extra_fields=(), fresh=False):
    """At most five pages per refresh; serialized and cached for 30 minutes."""
    extra = tuple(dict.fromkeys(str(f) for f in extra_fields if f))
    digest = _offer_digest(key, extra)
    fields = tuple(dict.fromkeys(OFFER_FIELDS + extra))
    with _offers_read_lock():
        state = _cache.setdefault(digest, {'rows': [], 'expires': 0, 'retry': 0})
        now = time.monotonic()
        if not fresh and now < state['expires']:
            return state['rows']
        if now < state['retry']:
            # 冷却期内要沿用上一次的真实原因：否则 401（密钥坏了）在 5 分钟冷却里
            # 又被改写成「暂时不可用，请稍后再试」，用户永远看不到该改密钥。
            raise ValueError(state.get('last_error') or '卖家接口暂时不可用，已暂停请求，请稍后再试')
        # Failure cooldown starts before network access: no automatic repeated retries.
        state['retry'] = now + 300
        rows = []
        token = None
        with httpx.Client(timeout=20, follow_redirects=False) as client:
            for page in range(5):
                remaining = _offer_time_left(deadline)
                if page:
                    time.sleep(min(10, remaining))
                    remaining = _offer_time_left(deadline)
                params = [('limit', '1000')] if token is None else [('continuation_token', token)]
                if token is None:
                    params += [('fields', field) for field in fields]
                response = client.get('https://marketplace-api.takealot.com/v1/offers', params=params, headers={'X-API-Key': key}, timeout=min(20.0, remaining))
                if response.status_code != 200:
                    cooldown = 1800 if response.status_code == 429 else 300
                    state['retry'] = max(state['retry'], time.monotonic() + cooldown)
                    state['last_error'] = _unavailable_reason(response.status_code)
                    raise ValueError(state['last_error'])
                payload = response.json()
                if not isinstance(payload.get('items'), list):
                    raise ValueError('卖家接口资料格式异常')
                rows.extend(payload['items'])
                token = payload.get('continuation_token')
                if not token:
                    break
            if token:
                raise ValueError('卖家商品数量超出本次读取上限，请联系管理员')
        state.update(rows=rows, expires=time.monotonic() + 1800, retry=0)
        state.pop('last_error', None)   # 成功一次就清掉，别让旧原因留在下次冷却里
        return rows


def discover_wishlist_field(key):
    """探测 My Offers 接口里「心愿单数量」的真实字段名。

    后台 My Offers 页面上的 Wishlist 是一个运营想看、但 `/v1/offers` 日常
    `fields` 白名单里没有的指标。不能猜一个字段名塞进白名单：接口不认识就
    会让整个卖家资料读取 400。这里单独发一次 **不带 fields** 的多条请求，
    把所有含 `wish` 的键名和它的**样例值**都列出来，数值型优先选作主字段。

    返回 `(字段名或 None, 全部键名, {wish字段: 样例值})`：样例值让前端能把
    「接口到底给了哪些心愿单字段、各自大概是多少」展示出来，便于判断是不是抓错
    了字段、以及有没有 30 天专属字段可用（例如 `wishlist_count_30d`）。
    不走主缓存、不占 `_active_offer_read`：探测失败也不影响既有读取链路。
    """
    with httpx.Client(timeout=10, follow_redirects=False) as client:
        response = client.get('https://marketplace-api.takealot.com/v1/offers',
                              params=[('limit', '5')],
                              headers={'X-API-Key': key}, timeout=10)
    if response.status_code != 200:
        raise ValueError(_unavailable_reason(response.status_code))
    payload = response.json()
    items = payload.get('items') if isinstance(payload, dict) else None
    if not isinstance(items, list):
        raise ValueError('卖家接口资料格式异常')
    keys = sorted({str(k) for item in items if isinstance(item, dict) for k in item})

    def numeric(k):
        # Use the writeback parser, including numeric strings and later non-null
        # samples. Window metadata (dates, booleans, negatives) is not a count.
        # Numeric timestamps/flags also parse as numbers, so reject metadata names.
        if re.search(r'updated|modified|created|timestamp|enabled|disabled|label|status|flag'
                     r'|(?:^|_)(?:date|time|start|end)(?:_|$)', k.lower()):
            return False
        return any(wishlist_value(item, k) is not None for item in items)

    wish_keys = sorted((k for k in keys if 'wish' in k.lower()),
                      key=lambda k: (not numeric(k), len(k)))
    # 每个 wish 字段取第一个出现的非 None 值作样例，肉眼即可判断语义。
    samples = {}
    for k in wish_keys:
        for item in items:
            if isinstance(item, dict) and k in item and item[k] is not None:
                samples[k] = item[k]
                break
    count_keys = [k for k in wish_keys if numeric(k)]
    chosen = count_keys[0] if count_keys else None
    # 优先选名字里带时间窗口含义的字段（30d / recent / period 等），它更贴近
    # 后台「Last 30 Days」口径；没有再退回数值优先的最短字段。
    for k in count_keys:
        if any(t in k.lower() for t in ('30', 'recent', 'period', 'last', 'window')):
            chosen = k
            break
    return chosen, keys, samples


def wishlist_value(row, field=None):
    """从一条 offer 取心愿单数。字段名已知就精确取，未知就模糊扫含 wish 的键。

    数字字符串（后台有时给 "23"）也算；布尔、负数、非数值一律忽略，
    免得把 `wishlist_enabled: true` 这种开关当成数量写进产品列表。
    """
    if not isinstance(row, dict):
        return None
    names = [field] if field else [k for k in row if 'wish' in str(k).lower()]
    for name in names:
        if not name or name not in row:
            continue
        value = row[name]
        if isinstance(value, bool):
            continue
        if isinstance(value, (int, float)) and math.isfinite(value) and value >= 0:
            return int(value)
        if isinstance(value, str) and re.fullmatch(r'\d+', value.strip()):
            return int(value.strip())
    return None


def seller_product(url, key):
    if not key:
        return None
    parsed = urlparse(url)
    match = re.search(r'PLID(\d+)', parsed.path, re.I)
    if parsed.scheme != 'https' or parsed.hostname not in ('takealot.com', 'www.takealot.com') or parsed.username or parsed.password or not match:
        return None
    rows = [r for r in _load_offers(key) if str(r.get('productline_id')) == match[1]]
    if not rows:
        return None
    first = next((r for r in rows if r.get('title')), None)
    if not first:
        return None
    prices = []
    for row in rows:
        p = row.get('selling_price')
        if isinstance(p, (int, float)) and not isinstance(p, bool) and math.isfinite(p) and p > 0:
            prices.append(float(p))
    image = next((r.get('image_url') for r in rows if r.get('image_url')), None)
    if image:
        img = urlparse(image)
        if img.hostname in ('takealot.s3.amazonaws.com', 'media.takealot.com') and img.scheme in ('http', 'https') and img.path.startswith('/covers_images/'):
            image = image.replace('http://', 'https://', 1)
        else:
            image = None
    warnings = ['来自本店卖家 API；售价为本店报价，请核对，非官网实时最低价。']
    if not image:
        warnings.append('卖家接口未提供商品图片，请补充。')
    if not prices:
        warnings.append('卖家接口未提供有效售价，请补充。')
    if len(set(prices)) > 1:
        warnings.append('不同规格报价不同，展示最低规格报价，请核对所选规格。')
    if not any(r.get('status') == 'buyable' for r in rows):
        warnings.append('本店该商品当前不可购买；报价不代表当前可成交价格。')
    return {'normalized_url': parsed.scheme + '://' + parsed.netloc + parsed.path,
            'tsin': str(first.get('tsin_id') or '') or None, 'product_name': first['title'],
            'product_image_url': image, 'actual_sale_price_zar': min(prices) if prices else None,
            'in_stock_price': None, 'takealot_category_path': None,
            'variants': [{'sku': r.get('sku'), 'label': r.get('title'), 'image_url': image or ''} for r in rows if r.get('sku')],
            'warnings': warnings, 'success': bool(image and prices), 'data_source': 'seller_api',
            'diagnostics': [{'stage': 'seller_api', 'reason': 'exact_productline_match'}]}


ASSIST_FIELDS = {'sku': 'SKU', 'product_name': '英文标题', 'product_image_url': '图片', 'tsin': 'TSIN',
                 'length_mm': '长度(mm)', 'width_mm': '宽度(mm)', 'height_mm': '高度(mm)', 'actual_weight_kg': '重量(kg)'}


MARKETPLACE_BASE = 'https://marketplace-api.takealot.com'
# Offer 写入的官方 host 是 seller-api（swagger 的 host 字段）；读 v1/offers 走
# marketplace-api。两个 host 都吃同一把 X-API-Key，但只有 seller-api 提供 v2 写入，
# 所以按顺序试：405/404 视为「这个 host 没有该方法」，换下一个；其它状态码立即返回。
OFFER_WRITE_BASES = ('https://seller-api.takealot.com', MARKETPLACE_BASE)


def _positive_int(value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(number) or number <= 0:
        return None
    return int(round(number))


def create_offer(key, identifier, selling_price, rrp=None, sku=None, leadtime_days=None,
                 leadtime_stock=None, timeout=30.0):
    """对一个变体 Barcode 创建本店 offer，等同后台 Add My Offer。

    POST /v2/offers/offer?identifier={Barcode}。`identifier` 必须是变体 Barcode
    （mpv 里的 `gtin`），PLID 不认。`sku` 不传时由平台自动分配一串数字 SKU；
    leadtime 不传就是不预售，库存等入仓后由发货带来。
    """
    if not key:
        return {'ok': False, 'status': 0, 'reason': '卖家资料尚未接入'}
    barcode = str(identifier or '').strip()
    if not barcode:
        return {'ok': False, 'status': 0, 'reason': '没有变体 Barcode，无法创建 offer'}
    price = _positive_int(selling_price)
    if price is None:
        return {'ok': False, 'status': 0, 'reason': '售价必须是正整数'}
    body = {'selling_price': price}
    original = _positive_int(rrp)
    if original is not None:
        body['rrp'] = original
    if sku:
        body['sku'] = str(sku)
    days = None if leadtime_days is None else int(leadtime_days)
    if days is not None:
        body['leadtime_days'] = days
    if leadtime_stock and days is not None:
        body['leadtime_stock'] = leadtime_stock
    # 读 v1/offers 用 X-API-Key；官方 v2 文档的写法是 Authorization: Key <API_KEY>。
    # 两个头一起发，同一把 key，省得为鉴权差异再猜一轮。
    write_headers = {'X-API-Key': key, 'Authorization': f'Key {key}',
                     'Accept': 'application/json'}
    try:
        with httpx.Client(timeout=timeout, follow_redirects=False) as client:
            response = None
            for base in OFFER_WRITE_BASES:
                response = client.post(f'{base}/v2/offers/offer',
                                       params={'identifier': barcode}, json=body,
                                       headers=write_headers, timeout=timeout)
                if response.status_code not in (404, 405):
                    break
    except Exception as error:
        return {'ok': False, 'status': 0, 'reason': f'创建 offer 请求失败：{type(error).__name__}'}
    if response is None:
        return {'ok': False, 'status': 0, 'reason': '创建 offer 请求未发出'}
    payload = None
    try:
        payload = response.json()
    except Exception:
        payload = None
    if response.status_code not in (200, 201):
        message = ''
        if isinstance(payload, dict):
            message = str(payload.get('message') or '')
        if not message and isinstance(payload, list) and payload:
            message = str(payload[0])[:200]
        host = getattr(getattr(response, 'request', None), 'url', None)
        return {'ok': False, 'status': response.status_code,
                'host': getattr(host, 'host', ''),
                'reason': message or f'平台返回 {response.status_code}',
                'payload': payload}
    return {'ok': True, 'status': response.status_code, 'reason': '',
            'payload': payload, 'barcode': barcode, 'selling_price': price,
            'rrp': body.get('rrp')}


def plid_from_url(url):
    match = re.search(r'PLID(\d+)', url or '', re.I)
    return match.group(1) if match else ''


def offer_plan(product, offers, plid=None):
    """Exact identity only; never infer seller identity from a title.

    归属一律靠 PLID 判定（比 SKU 可靠：SKU 会被运营改名）。SKU 只用来判断
    「本地记录的是哪几个规格」，以及决定要不要按卖家后台更正。

    `plid` 由调用方传入时优先用它：链接为空但库里已经存了 PLID 的商品
    （卖家后台导入的行就是这样）不能因为抠不到链接就判成「无匹配」。
    """
    skus = re.split(r'[\s,，;；]+', (product.sku or '').strip()) if product.sku else []
    plid = plid or plid_from_url(getattr(product, 'takealot_url', '')) or (getattr(product, 'plid', '') or '')
    plid_rows = [r for r in offers if str(r.get('productline_id')) == str(plid)] if plid else []
    candidates = plid_rows
    if skus:
        exact = [r for r in offers if str(r.get('sku')) in skus]
        # All existing SKUs must map; decorated historical SKUs require manual review.
        if set(str(r.get('sku')) for r in exact) == set(skus):
            if candidates and any(r not in candidates for r in exact):
                candidates = []
            else:
                candidates = exact
        else:
            candidates = []
    proposed = {}; warnings = []
    official_skus = sorted({str(r.get('sku') or '').strip() for r in plid_rows if r.get('sku')})
    replace_sku = None
    if skus and not candidates and official_skus:
        # 本地 SKU 与卖家后台对不上。以卖家后台为准更正，但只在能确定一一对应时做：
        # 单规格（本地 1 个、该 PLID 下也只有 1 个）映射唯一；多规格没有可靠对应
        # 关系，猜错会把库存和发运挂到别的规格上，宁可交给人工。
        if len(skus) == 1 and len(official_skus) == 1:
            replace_sku = (skus[0], official_skus[0])
            candidates = plid_rows
        else:
            warnings.append('本地 SKU 与卖家后台不一致（本地：%s；卖家后台：%s），'
                            '多规格无法自动对应，请人工核对。'
                            % ('、'.join(skus), '、'.join(official_skus)))
    if candidates:
        if not skus:
            proposed['sku'] = '\n'.join(sorted(set(str(r['sku']) for r in candidates if r.get('sku'))))
        elif replace_sku:
            proposed['sku'] = replace_sku[1]
        for field, source in [('product_name', 'title'), ('tsin', 'tsin_id'), ('product_image_url', 'image_url')]:
            vals = {str(r[source]) for r in candidates if r.get(source)}
            if len(vals) == 1:
                value = vals.pop()
                if field == 'product_image_url':
                    parsed = urlparse(value)
                    if parsed.hostname not in ('takealot.s3.amazonaws.com', 'media.takealot.com') or parsed.scheme not in ('https', 'http') or not parsed.path.startswith('/covers_images/'):
                        continue
                    value = value.replace('http://', 'https://', 1)
                proposed[field] = value
        for field, source, factor in [('length_mm', 'length_cm', 10), ('width_mm', 'width_cm', 10), ('height_mm', 'height_cm', 10), ('actual_weight_kg', 'weight_grams', .001)]:
            vals = [r.get(source) for r in candidates]
            if all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) and v > 0 for v in vals) and len(set(vals)) == 1:
                proposed[field] = round(vals[0] * factor, 6)
        if len(candidates) > 1:
            warnings.append('多规格商品仅补齐所有匹配规格一致的资料；尺寸有差异时请人工核对。')
    else:
        if not warnings:
            warnings.append('本店卖家资料无精确匹配，请人工补充；不会猜测 SKU。')
    changes = []; differences = []
    for field, value in proposed.items():
        current = getattr(product, field)
        empty = current is None or current == ''
        if field == 'product_image_url' and product.product_image_path:
            continue
        if value and empty:
            changes.append({'field': field, 'label': ASSIST_FIELDS[field], 'value': value})
        elif current != value:
            if field == 'sku' and replace_sku:
                # 这是替换而不是补齐，必须把旧值一起交给界面确认。
                changes.append({'field': field, 'label': ASSIST_FIELDS[field],
                                'value': value, 'current': current})
            else:
                differences.append(ASSIST_FIELDS[field] + '与卖家资料不同，保留现有值')
    manual = [label for field, label in [('purchase_cost_cny', '采购成本'), ('fee_category', 'Fee品类'), ('shipping_method', '运输方式')] if not getattr(product, field)]
    fingerprint = hashlib.sha256(repr((product.id, product.store_id, product.updated_at, changes)).encode()).hexdigest()
    return {'id': product.id, 'product_no': product.product_no, 'name': product.product_name or '未命名',
            'changes': changes, 'differences': differences, 'warnings': warnings, 'manual': manual, 'token': fingerprint}
