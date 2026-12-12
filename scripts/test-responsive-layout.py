"""Real Chromium layout smoke; isolated fixture API, never touches production."""
import argparse
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _audit_server import vite_server  # noqa: E402  （必须先插 sys.path）

# 约翰内斯堡全年 UTC+2、无夏令时，所以这里不用 zoneinfo（Windows 上要额外装 tzdata）。
# 调价页的「今日改价 N/M」按平台所在时区切天，fixture 必须给出当天日期才会渲染这个计数。
JNB_TODAY = (datetime.now(timezone.utc) + timedelta(hours=2)).date().isoformat()

BASE = 'http://127.0.0.1:5173'  # 默认值；__main__ 会换成现挑的空闲端口（见 _audit_server.py）
PRODUCT = dict(id='fixture-product', product_no=1, product_name='多用途收纳包 / Travel storage bag with a long product title', chinese_product_name='收纳包', sku='TEST-001', selection_status='数据待补充', product_image_url=None, product_image_path=None, takealot_url='https://catalog.example.invalid/product/this-is-a-deliberately-long-product-link-for-layout-validation', recorded_at='2026-10-15', purchase_quantity=1, fee_category='Home', fee_category_confirmed=False, is_archived=False,
               # 补货侧栏「采购货源」块的已存链接。必须是真实长度的 1688 地址：这个块
               # 第一版就是因为一串不换行的长 URL 把 grid 列宽顶开，整张卡横向溢出到
               # 侧栏外面。给空值只会渲染空态，那一半布局等于没量过。
               purchase_url='https://detail.1688.com/offer/757518228893.html?spm=a360q.7751291.0.0.596129a8n4FSNJ&sk=common')
# Optional numeric values used by the existing detail view; fixtures are never saved.
for key in ['actual_sale_price_zar','purchase_cost_cny','purchase_shipping_cny','length_mm','width_mm','height_mm','actual_weight_kg','packaging_cost_per_unit_cny','inbound_listing_fee_cny','outbound_operation_fee_cny','last_mile_delivery_fee_cny','other_fee_cny','fulfillment_fee_zar','success_fee_rate','total_cost_zar','profit_zar','profit_margin']:
    PRODUCT[key] = 0
# 多市场参考价：列表里是一格并列三个价格（210px），详情页是一张表。
# 不给数据时这一列永远只渲染一个「—」，等于从没被量过；这里按四位数价格 + 带小数的
# 新加坡价给最宽的一档（价格越高标签越宽，四位数是代运营包袋的真实量级）。
# 价格在列表里会折成兰特（R），四位数人民币折完是五位数（¥1289 → R31,500），
# 所以这一格比原来的本币写法更宽——列宽就是按这个最坏情况给的。
PRODUCT['market_prices'] = json.dumps({
    'CN': dict(price=1289, cur='CNY', src='官网', at='2026-10-21'),
    # SG 带 stale：它是唯一由服务端每天重读的市场，也只有它会过期。
    # 不给这一条时「已过期」那段文案在任何宽度、任何页面上都没被渲染过。
    'SG': dict(price=245.9, cur='SGD', src='官网自动', at='2026-10-21', miss=3, stale=True),
    'TB': dict(price=899, cur='CNY', src='淘宝均价', n=128, at='2026-10-21'),
}, ensure_ascii=False)
# 店名写「代理」：多市场参考价这套只对代理店显示（自营店没有官方售价，整块会收起来）
STORE = dict(id='default-store', name='代理CK店铺', platform='Takealot', status='active', owner_name='', sync_method='manual', sync_interval_minutes=60, external_store_ref='', allow_negative_inventory_shipments=False, last_synced_at=None)
PROCUREMENT = dict(id='fixture-record', product_id=PRODUCT['id'], product_no='1', product_name=PRODUCT['product_name'], recorded_at='2026-10-15', quantity=2, unit_price_cny=10, total_price_cny=20, status='in_transit', notes='', shipping_cost_cny=0)
PACK = dict(sku='TEST-001', name='收纳包', name_zh='收纳包', name_en='Travel storage bag', image_file='', default_count=1, material='织物', electric='否', magnetic='否', unit='个', weight='0.2', brand='', battery='')
# 工作台顶部的「补货提醒」面板只在这一条接口有数据时才渲染（空数组直接 return null），
# 而 fixture 一直给的是 []——于是这个面板在 99 个组合里从来没出现过，审计照样报
# 「0 处问题」。后端按「产品 × 运输方式」逐行返回，这里照这个形状给：一个产品两条
# （空运 + 海运）、另一个产品一条，顺带带上 stale / overdue 两个数据质量标记。
ALERTS = [
    dict(product_id=PRODUCT['id'], name='收纳包', mode='air', quantity=24, stale=False, pre_air_shortage=40, overdue=False),
    dict(product_id=PRODUCT['id'], name='收纳包', mode='sea', quantity=180, stale=True, pre_air_shortage=40, overdue=True),
    dict(product_id='fixture-second', name='折叠收纳箱', mode='sea', quantity=60, stale=False, pre_air_shortage=0, overdue=False),
]
RULE = dict(enabled=False, use_system_min=True, strategy='takealot_buybox', last_result='未启动',
            max_daily_changes=10, today_changes=4, change_day=JNB_TODAY,
            # 决策卡片和「今日改价」都只从 rule.plan 渲染。没有 plan 时这一整块不出现，
            # 审计照样报「0 处问题」——等于这一屏从没被量过。这里给一份真实形状的
            # 决策（最长的原因文案 + 紧张档 + 剔除异常报价 + 配额计数），把卡片撑开。
            # 三个后加的字段（领先差额 / 对手时效 / 熔断标记）也必须在：它们在卡片上
            # 各是一个 span，缺了就少三个节点，而审计只会报「0 处问题」——
            # 上一轮加这两条文案时 fixture 没跟上，等于从没量过。
            plan=dict(regime='compete', current=269, floor=200, ceiling=320, cheapest=255, gap_pct=5.2,
                      live_count=3, dark_count=1, sole_seller=False, pressure='tight', cover_days=12.4,
                      outliers=2, confidence='high', risk='high',
                      lead_amount=5, leader_leadtime=2, war='open',
                      
                      reason='3 个竞品有现货，最低 R 255；本店不在持位，按一次最多降 15% 走一步：269 → 255，够不着就分几轮走。库存紧张（约 12 天）时不跟降。'))
PRICING = dict(product_id=PRODUCT['id'], offer_id='test-offer', sku='TEST-001', name=PRODUCT['product_name'], group='未分类', stock=10, price=269, suggested_min=200, rule=RULE, monitor=dict(status='error', enabled=False, interval_minutes=5, error_code='site_challenge', error='网站要求本人验证', last_success_at=None))
PRICING['monitor'].update(buybox_price=269,last_success_at='2026-10-15T14:00:00Z',price_ownership=dict(state='matched',own_price=269,own_price_source='official_live',own_price_asof='2026-10-15T14:00:01Z',identity_verified=False))
DATA = {
    '/api/selection/diag/catalogue': dict(ok=False,tried=[],winner=None,
        reason='尚未接入已确认的目录接口，已停用端点及鉴权组合探测',saved=False),
    '/api/stores':[STORE], '/api/inventory/stores-overview':[],
    '/api/products/seller-images':{}, '/api/products':[PRODUCT], '/api/products/'+PRODUCT['id']:PRODUCT,
    # 详情页底部的「同类商品 / 配套周边」。漏声明时这个请求 404、整块静默降级成
    # 一句错误提示，四个审计照样报「0 处问题」——等于新加的这块版式从没被量过。
    # 这里给两条同类 + 两条配套（含一条长标题、一条无图），把卡片撑开到换行。
    '/api/products/'+PRODUCT['id']+'/recommendations':dict(
        similar=[
            dict(product_id='fixture-similar-1', product_no=7, name='Travel storage bag with a deliberately long English product title for overlap check',
                 chinese_name='旅行收纳包 加大号 可折叠 防水 多隔层（长标题占位）', sku='TEST-007', plid='104410843',
                 image_url='',
                 price_zar=299.0, profit_margin=0.31, fee_category='Bags', takealot_url='https://www.takealot.com/x/PLID104410843',
                 score=0.72, reasons=['同一费率类别：Bags', '标题重合 3 个品类词', '价格带接近']),
            dict(product_id='fixture-similar-2', product_no=9, name='Travel storage bag small', chinese_name='旅行收纳包 小号',
                 sku='TEST-009', plid='', image_url='', price_zar=149.0, profit_margin=0.22, fee_category='Bags',
                 takealot_url='', score=0.41, reasons=['标题重合 2 个品类词']),
        ],
        complement=[
            dict(product_id='fixture-complement-1', product_no=11, name='Storage bag shoulder strap', chinese_name='收纳包肩带',
                 sku='TEST-011', plid='', image_url='', price_zar=59.0, profit_margin=0.45, fee_category='Bags',
                 takealot_url='', score=0.55, reasons=['常见配套：bag → strap']),
            dict(product_id='fixture-complement-2', product_no=12, name='Storage bag rain cover', chinese_name='收纳包防雨罩',
                 sku='TEST-012', plid='', image_url='', price_zar=79.0, profit_margin=None, fee_category='Bags',
                 takealot_url='', score=0.33, reasons=['同类目配件（bag）']),
        ],
        meta=dict(strategy='品类关联 + 属性相似 + 搭配互补 + 行为共现，加权求和后去重截断',
                  weights=dict(category=0.35, attribute=0.30, complement=0.25, behavior=0.10),
                  dedup='自身/归档/同 PLID/同 SKU/同标题/同图，任一相同只留最高分；同类与配件之间也不重复',
                  min_score=0.18, limits=dict(similar=6, complement=4), candidate_count=42, scored_count=7,
                  anchor=dict(product_id=PRODUCT['id'], product_no=PRODUCT.get('product_no'), name=PRODUCT['product_name'], fee_category=PRODUCT.get('fee_category'))),
    ),
    # 站外货源（1688 / Takealot）。和上面同一个坑：漏声明时请求 404、整块降级，
    # 这块版式就从来没被量过。给两条 1688（一条带起订量、一条无价）+
    # 两条 Takealot（一条长标题），把两栏都撑开。
    '/api/external-offers/for-product/'+PRODUCT['id']:dict(
        sourcing=[
            dict(id='fixture-ext-1', platform='1688', url='https://detail.1688.com/offer/1.html',
                 title='Travel storage bag foldable waterproof wholesale',
                 title_cn='旅行收纳包 折叠 防水 批发', price=12.5, currency='CNY', moq=50,
                 image_url='', keywords=['travel bag', '收纳包'], usage='装衣物分装', scenario='出差旅行',
                 reason='单价低、复购高，同款在 Takealot 卖 R299', matched=['收纳包']),
            dict(id='fixture-ext-2', platform='1688', url='https://detail.1688.com/offer/2.html',
                 title='Storage bag shoulder strap', title_cn='收纳包肩带', price=None, currency='CNY', moq=None,
                 image_url='', keywords=['strap'], usage='替换肩带', scenario='原肩带断裂',
                 reason='价格待议，需问客服', matched=['收纳包']),
        ],
        market=[
            dict(id='fixture-ext-3', platform='takealot', url='https://www.takealot.com/x/PLID999',
                 title='Travel Storage Bag Extra Large Capacity Foldable Waterproof Multi Compartment Organizer',
                 title_cn='', price=349.0, currency='ZAR', moq=None, image_url='',
                 keywords=['travel bag'], usage='', scenario='', reason='同类售价对比', matched=['travel bag']),
            dict(id='fixture-ext-4', platform='takealot', url='https://www.takealot.com/x/PLID998',
                 title='Storage Bag', title_cn='收纳包', price=189.0, currency='ZAR', moq=None, image_url='',
                 keywords=['storage bag'], usage='', scenario='', reason='低价竞品', matched=['收纳包']),
        ],
        meta=dict(total=6, matched=4, unmatched=2, limit_per_platform=8,
                  match_rule='关键词命中（英文整词、中文子串），不看品牌词',
                  sort='命中关键词数 → 有价格优先 → 价格低优先 → 录入时间'),
    ),
    '/api/products/stats/dashboard':dict(total=1, qualified=0, not_recommended=0, pending=0, data_incomplete=1, avg_profit_margin=0),
    '/api/inventory':[dict(product_id=PRODUCT['id'], name='收纳包', name_en=PRODUCT['product_name'], sku='TEST-001', available=10, in_transit=2, purchased=10, adjusted=0, shipped=0)],
    '/api/inventory/shipments':[], '/api/inventory/adjustments':[], '/api/activity':[],
    '/api/procurement':[PROCUREMENT], '/api/fee-categories':[], '/api/fee-mapping-rules':[],
    '/api/settings':{'cny_per_zar':'0.41'}, '/api/integrations/takealot-seller/status':{'configured':False},
    # 参考价列表要把本币折成兰特，页面一挂载就会读这个接口。漏声明会让整个布局测试
    # 因为「未声明的接口」直接失败，而不是悄悄少测一列。
    '/api/market-prices/fx':{'base':'ZAR','rates':{'SGD':12.8345,'CNY':2.4453},'at':'2026-10-21','src':'open.er-api.com','fetched_at':'2026-10-21T00:02:32+00:00','stale':False,'fallback':False},
    # 「参考价」批量录入面板一打开就读同步状态。漏声明时它 404、面板里只挂一句
    # 「读取同步状态失败」，覆盖率与上次同步时间在审计里等于从没出现过。
    '/api/market-prices/status':dict(store_id='default-store', products=1, products_with_price=1,
        coverage={'CN':{'filled':1,'stale':0},'SG':{'filled':1,'stale':1},'TB':{'filled':1,'stale':0}},
        last_sync={'at':'2026-10-21T05:12:33+00:00','updated':1}, interval_hours=24, auto_disabled=False,
        due=False, auto_markets=['SG'],
        manual_only={'TB':'淘宝/天猫需登录，不做自动抓取','CN':'中国官网已停摆，需人工录入'}),
    # 设置页会读本店卖家名（调价判断 Buybox 持位的依据），漏声明就会 404 后静默降级。
    '/api/integrations/takealot-seller/identity':{'name':'','source':'','candidates':[]},
    '/api/packing/products':[PACK], '/api/packing/sync-from-products':{'ok':True,'total_products':1,'skipped_no_sku':0,'duplicate_sku':0},
    '/api/operations/alerts':ALERTS, '/api/operations/overview':{'rows':[dict(id=PRODUCT['id'], name='收纳包', english_name='Travel storage bag with a deliberately long English product title', sku='TEST-001', plan={'level':'healthy','velocity':1,'stock':10,'schedule':[]})]}, '/api/operations/'+PRODUCT['id']:{'profile':None,'purchases':[],'plan':None},
    '/api/automatic-pricing':{'configured':False,'rows':[PRICING]},
    '/api/buybox/page-open':{'queued':0,'skipped':0,'price_changed':False},
    # 「同步卖家后台」的预览。原来这里是 seller-assist 的预览，页面改成走同步之后
    # 那个接口不再被调用，弹窗就打不开——审计会卡在 wait_for 而不是「0 处问题」。
    '/api/products/seller-sync/preview':dict(
        stats=dict(seller_offer_count=2,seller_group_count=2,local_product_count=1,update_count=1,
                   create_count=1,unchanged_count=0,skip_count=1,rename_count=1),
        updates=[dict(plid='104036518',product_id=PRODUCT['id'],product_no=1,name=PRODUCT['product_name'],
                      matched_by='plid',warnings=['请核对实际规格与商品身份'],
                      changes=[dict(field='sku',label='SKU',value='W-S-12-04',current='9902357746192')])],
        creates=[dict(plid='104410843',sku='W-S-12-02',tsin='104410843',product_name=PRODUCT['product_name'],
                      product_image_url='',takealot_url='https://www.takealot.com/x/PLID104410843',
                      actual_sale_price_zar=299)],
        skipped=[dict(plid='96097290',skus=['9901','9902'],reason='本地 SKU 与卖家后台不一致，多规格无法自动对应，请人工核对')],
        token='fixture-only',truncated=False),
}


def _selection_item(**over):
    """选品池卡片把每个字段都摊开渲染，缺一个就是 undefined。这里给一份完整默认值，
    用例只覆盖需要变化的几项，免得后端加字段就要回来补夹具。

    2026-11 补的是「售价口径」那批：卡片上多了一个口径胶囊（现货最低价 / 目录价 /
    人工填写…）、结果区从 4 项变 5 项（多一行利润率）、页脚多一个「更新到产品列表」
    按钮、卡片头多「已建产品 / 待更新」两个标记。夹具不给这些字段时它们全都不渲染，
    审计照样报「0 处问题」——等于这一版新增的版式从没被量过。
    """
    base = dict(
        id='', batch_id='fixture-batch', batch_name='竞品样本 2026-10', plid='', tsin='',
        takealot_url='', product_name='', chinese_product_name='', brand='',
        product_image_url='', image_urls=[], takealot_category_path='',
        fee_category='', fee_category_confidence='', fee_category_reason='',
        actual_sale_price_zar=None, rating_value=None, review_count=None,
        listed_price_zar=None, lowest_in_stock_price_zar=None, lowest_offer_price_zar=None,
        price_source='', seller_offer_count=None,
        sales_qty=None, net_sales_zar=None, gross_sales_zar=None, net_sales_cny=None, tier='',
        already_in_products=False, promoted_product_id=None,
        pool_dirty=False, promoted_synced_at=None,
        length_mm=None, width_mm=None, height_mm=None, actual_weight_kg=None, dimensions_source='',
        purchase_url='', purchase_cost_cny=None, purchase_shipping_cny=None, purchase_quantity=1,
        unit_price_cny=None, packaging_cost_per_unit_cny=None, shipping_method=None,
        battery_status='', battery_reason='',
        fulfillment_fee_zar=None, success_fee_zar=None, chargeable_weight_kg=None,
        unit_product_cost_cny=None, international_shipping_per_unit_cny=None,
        cost_to_sa_warehouse_zar=None, total_cost_zar=None, profit_zar=None, profit_margin=None,
        status='待核算', selected=False, enrich_status='', enrich_message='', note='')
    base.update(over)
    return base


# 选品池（/selection）。声明成空列表也能跑通，但那样卡片区、汇总条、分页全是空态，
# 「0 处问题」并不代表版式真的被量过。给两条真实形状的草稿：一条已算出利润率、带
# 长英文名（撑开单行省略号），一条缺 PLID、重尺待填（撑开待补字段的提示）。
DATA.update({
    '/api/selection/batches': [dict(batch_id='fixture-batch', batch_name='竞品样本 2026-10',
                                    count=2, created_at='2026-10-29T10:00:00')],
    '/api/selection/summary': dict(total=3, pending=1, qualified=2, rejected=0, promoted=1,
                                   selected=2, duplicates=0, with_image=2, with_dimensions=1,
                                   no_plid=1, pending_sync=1, price_in_stock=1, price_manual=0,
                                   measured=2, unmeasured=1),
    '/api/selection/items': dict(total=3, items=[
        _selection_item(id='fixture-sel-1', plid='104410843', tsin='104410843',
            takealot_url='https://www.takealot.com/x/PLID104410843',
            product_name='Travel storage bag with a deliberately long English product title for truncation check',
            chinese_product_name='旅行收纳包 加大号 可折叠 防水 多隔层',
            brand='Fixture', product_image_url='',
            takealot_category_path='Luggage & Travel / Travel Accessories',
            fee_category='Bags', fee_category_confidence='high',
            fee_category_reason='类目关键词命中 Bags',
            # 现货最低价那一档：卡片上要同时出现口径胶囊、前台展示价与现货最低价的
            # 对比 tooltip、以及 5 列结果区里多出来的「利润率」。
            actual_sale_price_zar=299.0, price_source='in_stock',
            listed_price_zar=389.0, lowest_in_stock_price_zar=299.0,
            lowest_offer_price_zar=289.0, seller_offer_count=3,
            rating_value=4.6, review_count=128,
            length_mm=310, width_mm=210, height_mm=110, actual_weight_kg=1.35,
            dimensions_source='product_list', profit_margin=0.31, status='合格', selected=True,
            shipping_method='海运带电', battery_status='yes', battery_reason='可充电',
            enrich_status='ok', enrich_message='资料取自产品列表'),
        _selection_item(id='fixture-sel-2', chinese_product_name='待补 PLID 的竞品',
            actual_sale_price_zar=189.0, price_source='portal', seller_offer_count=1,
            status='待核算', enrich_status='partial',
            shipping_method='海运普货', battery_status='maybe', battery_reason='LED',
            enrich_message='缺少 PLID，无法查重尺'),
        # 已建产品 + 有改动没推：这条撑开卡片头的「已建产品 / 待更新」两个标记和页脚
        # 的「更新到产品列表」按钮。夹具里没有这种行时，那一整条分支从没被渲染过。
        _selection_item(id='fixture-sel-3', plid='104410844', tsin='104410844',
            takealot_url='https://www.takealot.com/x/PLID104410844',
            product_name='Already promoted item with a long title for the sync footer',
            chinese_product_name='已建产品的竞品（待更新）',
            product_image_url='',
            takealot_category_path='Home & Kitchen / Kitchen Storage',
            fee_category='Homeware', fee_category_confidence='high',
            actual_sale_price_zar=245.0, price_source='manual',
            listed_price_zar=245.0, seller_offer_count=2,
            rating_value=4.1, review_count=12,
            length_mm=260, width_mm=180, height_mm=95, actual_weight_kg=0.72,
            dimensions_source='manual', profit_margin=0.08, status='已建产品', selected=True,
            already_in_products=True, promoted_product_id='fixture-product',
            pool_dirty=True, promoted_synced_at='2026-10-28T09:12:00',
            shipping_method='海运普货', battery_status='no', battery_reason='无电池',
            enrich_status='ok', enrich_message='资料取自产品列表'),
    ]),
    # 卖家门户令牌状态。选品池进页面就读它，缺了这一条会被 404 掉、面板静默降级成
    # 「未配置」——那样「令牌面板版式没问题」这句结论就是空的。
    # 给一个未来的到期时间，让「到期时间：…」那行也真的渲染出来被量到。
    '/api/selection/portal/token': dict(configured=True, expires_at=1796162000,
                                        expired=False, days_left=30.0),
})

LEDGER_SNAPSHOT = dict(source='https://marketplace-api.takealot.com/v1', seller_id='123', synced_at='2026-11-06T12:00:00Z', period_from='2026-11-01', period_to='2026-11-02', complete=True, version=1)
DATA.update({
    '/api/seller-ledger/sales': dict(items=[dict(order_item_id='9000001', order_id='8000001', business_date='2026-11-01', sku='9902416416929', quantity=2, sale_status='Preparing for Customer', selling_price=199, total_fees=None)], total=1, page=1, page_size=20, snapshot=LEDGER_SNAPSHOT),
    '/api/seller-ledger/shipments': dict(items=[dict(shipment_id='7000001', reference='Fixture shipment reference with a deliberately long description', shipped=True, cancelled=False, destination_region='JHB', due_date='2026-11-10', date_unloaded=None, items=[dict(shipment_item_id='6000001', offer_id='5000001', quantity_sending=5, quantity_received=3, quantity_damaged=1)])], total=1, page=1, page_size=20, snapshot=LEDGER_SNAPSHOT),
})

DATA['/api/listing/drafts'] = dict(items=[dict(
    id='fixture-listing', internal_code='JB-005', revision=1, state='draft',
    source_file='fixture.xlsx', source_row=5, reviewed_at=None, updated_at='2026-11-10T10:00:00Z',
    payload=dict(supplier_code='FIXTURE-005', raw_name='测试电水壶',
                 english_name='Electric Kettle with a long English product name for layout checks',
                 major_colour='Black', other_colours=['Red']),
    issues=[dict(field='description', message='请补充英文描述')])], total=1, page=1, page_size=20)

PAGES = [('/orders', '订单与销量明细'), ('/shipments', '货件看板'), ('/', '运营工作台'),('/products','产品列表'),('/selection','选品池'),('/listing','上架工作台'),('/inventory','库存管理'),('/auto-pricing','Buybox与自动调价'),('/replenishment','补货计划'),('/packing','装箱单'),('/create','新建产品'),('/procurement','采购记录'),('/stores','店铺管理'),('/settings','系统设置'),('/products/fixture-product','多用途收纳包')]

# 主导航必须一字不差地渲染这几项。原来这里写的是 links.count()!=6：能挡住「某项
# 消失」，但挡住的方式太粗——真正漏了哪一项它不说，而且每次合法地加一项导航都会
# 撞上它（2026-10-29 加「选品池」就挂在这里）。改成比对标签本身：漏项、改名、
# 多出未登记的项，三种情况都能点名到具体那一项。
EXPECTED_NAV = ('主页','产品列表','选品池','上架工作台','库存','Buybox与调价','补货计划','装箱单')

def main():
    cli=argparse.ArgumentParser();cli.add_argument('--observe',action='store_true');cli.add_argument('--screenshots');args=cli.parse_args()
    if args.screenshots: Path(args.screenshots).mkdir(parents=True,exist_ok=True)
    from urllib.parse import urlsplit
    base_netloc=urlsplit(BASE).netloc
    failures=[];unknown=[];errors=[]
    with sync_playwright() as p:
        browser=p.chromium.launch(headless=True)
        context=browser.new_context()
        context.add_init_script(f"localStorage.setItem('api_base_url', '{BASE}')")
        # 选品池的「已测算」分区默认折叠，折叠的卡片根本不进 DOM——不在这儿展开，
        # 已测算那张（带「更新到产品列表」页脚、5 列结果区）就永远量不到，
        # 审计照样报「0 处问题」。
        context.add_init_script(
            "localStorage.setItem('selection.sections.collapsed.v1',"
            " JSON.stringify({unmeasured: false, measured: false}))")
        # 需要模拟「这个接口读失败」时把路径放进来（见文件末尾的降级界面检查）。
        failing=set()
        selection_responses=[]
        selection_calls=[]
        selection_http_status=200
        def intercept(route):
            from urllib.parse import urlsplit
            url=urlsplit(route.request.url)
            if url.path.startswith('/api/'):
                if url.path == '/api/selection/enrich' and route.request.method == 'POST':
                    selection_calls.append(route.request.post_data)
                    if not selection_responses:
                        unknown.append('unexpected POST /api/selection/enrich');route.abort();return
                    response=selection_responses.pop(0) if len(selection_responses)>1 else selection_responses[0]
                    route.fulfill(status=selection_http_status,json=response);return
                if url.path in failing:
                    route.fulfill(status=500,json={'detail':'Fixture failure'});return
                allowed_write = route.request.method == 'POST' and url.path in ('/api/packing/sync-from-products', '/api/buybox/page-open', '/api/products/seller-sync/preview')
                if route.request.method != 'GET' and not allowed_write:
                    unknown.append(route.request.method+' '+url.path);route.abort();return
                if url.path in DATA:
                    route.fulfill(json=DATA[url.path]);return
                unknown.append(route.request.method+' '+url.path);route.fulfill(status=404,json={'detail':'Fixture endpoint not declared'});return
            if url.netloc==base_netloc: route.continue_()
            else: route.abort()
        context.route('**/*',intercept)
        page=context.new_page();page.on('pageerror',lambda e:errors.append(str(e)))
        checked=0
        for width,height in [(1920,900),(1440,900),(1280,720),(1024,640),(768,700),(390,680),(1024,480),(390,480),(320,568)]:
            page.set_viewport_size({'width':width,'height':height})
            for path,title in PAGES:
                print(f'Checking {width} {path}',flush=True)
                page.goto(BASE+path)
                try: page.get_by_role('heading',name=title,exact=False).first.wait_for(timeout=8000)
                except Exception: failures.append(f'{width} {path}: missing heading');continue
                page.locator('.loading').wait_for(state='hidden')
                if path in ('/orders', '/shipments'):
                    page.locator('tbody tr').first.wait_for(timeout=8000)
                    if not page.get_by_text('卖家 123', exact=False).count(): failures.append(f'{width} {path}: source identity missing')
                details=page.evaluate('''() => ({width:document.documentElement.clientWidth, scroll:document.documentElement.scrollWidth,
                    header:document.querySelector('.app-header').getBoundingClientRect().right,
                    offenders:[...document.querySelectorAll('body *')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0 && r.right>innerWidth+2 && !e.closest('table') && !e.closest('.primary-nav')}).slice(0,5).map(e=>e.className||e.tagName)})''')
                checked+=1
                if page.get_by_role('main').count()!=1: failures.append(f'{width}: missing main landmark')
                nav=page.locator('.primary-nav')
                links=nav.locator('a')
                labels=tuple(t.strip() for t in links.all_inner_texts())
                if labels!=EXPECTED_NAV: failures.append(f'{width}: primary navigation changed, expected {EXPECTED_NAV}, got {labels}')
                for link in links.all():
                    if link.evaluate("e=>getComputedStyle(e).whiteSpace")!='nowrap':failures.append(f'{width}: navigation label wraps')
                    b=link.bounding_box()
                    if b['height']>44:failures.append(f'{width}: vertical navigation label')
                    if width<=700 and (b['x']<0 or b['x']+b['width']>width+1):failures.append(f'{width}: hidden primary navigation entry')
                if details['scroll']>width+2: failures.append(f'{width} {path}: overflow {details}')
                if path=='/replenishment':
                    # 补货表原来只有中文名，核对规格时分不清是哪个变体。英文标题必须
                    # 真的渲染出来；长标题要「单行 + 省略号」，不能换行成三行、也不能
                    # 溢出到右边的列（scrollWidth 会因为省略号仍然大于 clientWidth，
                    # 所以判据看的是溢出裁切和右边界，不是 scrollWidth）。
                    en=page.locator('.operations-product .product-link').first
                    if not en.count(): failures.append(f'{width}: replenishment product cell has no English title')
                    else:
                        box=en.evaluate("""e=>{const s=getComputedStyle(e),r=e.getBoundingClientRect(),
                            c=e.closest('td').getBoundingClientRect();
                            return {wrap:s.whiteSpace,overflow:s.overflowX,right:r.right,cellRight:c.right,height:r.height,line:parseFloat(s.lineHeight)||0}}""")
                        if box['wrap']!='nowrap' or box['overflow']!='hidden': failures.append(f'{width}: English title is not single-line truncated {box}')
                        if box['right']>box['cellRight']+1: failures.append(f'{width}: English title spills out of the product column {box}')
                if path=='/products' and (width,height) in ((1280,720),(390,480),(320,568)):
                    page.get_by_role('button',name='同步卖家后台',exact=True).click()
                    preview=page.locator('.seller-assist-dialog');preview.wait_for()
                    if preview.locator('.seller-assist-body').evaluate('e=>e.scrollWidth>e.clientWidth+1'):failures.append(f'{width}: preview body overflows')
                    if width<=480 and not preview.get_by_role('region',name='同步明细').evaluate('e=>e.scrollWidth>e.clientWidth'):failures.append(f'{width}: preview table lacks local scroll')
                    bounds=preview.bounding_box()
                    if bounds['x']<0 or bounds['y']<0 or bounds['x']+bounds['width']>width+1 or bounds['y']+bounds['height']>height+1:failures.append(f'{width}: seller preview outside viewport')
                    for control in preview.get_by_role('button').all():
                        b=control.bounding_box()
                        if b['x']<0 or b['y']<0 or b['x']+b['width']>width+1 or b['y']+b['height']>height+1:failures.append(f'{width}: preview action clipped')
                    if args.screenshots: page.screenshot(path=str(Path(args.screenshots)/f'seller-preview-{width}.png'))
                    page.keyboard.press('Escape')
                    if preview.count():failures.append('seller preview Escape failed')
                if path=='/':
                    # 补货提醒面板：fixture 给空数组时它整块 return null，99 个组合里
                    # 从没被渲染过。这里点名要求它真的在页面上，并把三档计数核对一遍
                    # （空 fixture 或者算错档位都会红，而不是「少一个检查点」）。
                    panel=page.get_by_role('region',name='补货提醒')
                    if panel.count()!=1: failures.append(f'{width}: dashboard replenishment panel missing')
                    else:
                        text=panel.inner_text()
                        # 2 个产品（按 product_id 去重，不是 3 行）、空运 24、海运 180+60。
                        # 后两条是数据质量标记：补货计划页每行都标，汇总原来一个字都不提。
                        for fragment in ('2 个产品待补货','空运缺口 24 件','海运缺口 240 件','1 个产品库存待更新','1 个产品到货延期'):
                            if fragment not in text: failures.append(f'{width}: replenishment summary lost {fragment!r}: {text!r}')
                        pb=panel.bounding_box()
                        if pb['x']<0 or pb['x']+pb['width']>width+1: failures.append(f'{width}: replenishment panel clipped {pb}')
                        link=panel.get_by_role('link',name='查看补货计划',exact=False)
                        lb=link.bounding_box()
                        if not lb or lb['x']<0 or lb['x']+lb['width']>width+1: failures.append(f'{width}: replenishment link clipped {lb}')
                if path=='/' and width in (1440,1024,390):
                    page.get_by_role('button',name='管理工具',exact=True).click()
                    menu=page.locator('.management-menu-panel').bounding_box()
                    if menu['x']<0 or menu['x']+menu['width']>width+1: failures.append(f'{width}: management menu clipped')
                    page.keyboard.press('Escape')
                    if page.locator('.management-menu-panel').count(): failures.append('management Escape failed')
                if path=='/procurement' and (width,height) in ((1280,720),(390,680),(390,480),(1024,480),(320,568)):
                    page.get_by_role('button',name='新建记录',exact=False).click()
                    if not page.locator('form').is_visible(): failures.append('procurement form missing')
                    page.get_by_role('button',name='取消',exact=True).click()
                    page.get_by_role('button',name='删除',exact=True).click()
                    box=page.get_by_role('heading',name='确认删除',exact=True).locator('..').bounding_box()
                    if box['x']<0 or box['x']+box['width']>width+1:failures.append(f'{width}: delete dialog outside viewport {box}')
                    page.get_by_role('button',name='取消',exact=True).click()
                if path=='/packing' and (width,height) in ((1280,720),(390,680),(390,480),(1024,480),(320,568)):
                    page.get_by_role('button',name='编辑',exact=True).first.click()
                    modal=page.get_by_role('dialog',name='编辑装箱产品',exact=True);bounds=modal.bounding_box()
                    columns=modal.locator('.dialog-form-grid').evaluate("e=>getComputedStyle(e).gridTemplateColumns.split(' ').length")
                    if columns!=(1 if width<=480 else 2):failures.append(f'{width}: packing form columns {columns}')
                    if bounds['x']<0 or bounds['y']<0 or bounds['x']+bounds['width']>width+1 or bounds['y']+bounds['height']>height+1:failures.append(f'{width}: packing dialog outside viewport')
                    modal.get_by_role('button',name='保存',exact=True).scroll_into_view_if_needed()
                    if modal.evaluate('e=>e.scrollWidth>e.clientWidth+1'):failures.append(f'{width}: packing form content overflows')
                    if args.screenshots and width in (390,1280):page.screenshot(path=str(Path(args.screenshots)/f'packing-edit-{width}.png'))
                    page.get_by_role('button',name='取消',exact=True).click()
                    # 从选品库导入：筛选行原来是写死两列的 grid（minmax 220 + minmax 160 +
                    # gap = 388px 下限），而 320px 屏上弹窗内容区只有 246px —— 筛选框和
                    # 「全部类目」被切掉 140px，弹窗只设了 overflow-y 也没法横向滚。
                    # 这个弹层从来没被任何宽度量过（审计只开编辑弹层），所以它一直「0 处问题」。
                    page.get_by_role('button',name='新增产品',exact=True).click()
                    imp=page.get_by_role('dialog',name='从选品库导入',exact=True)
                    imp.wait_for()
                    if imp.evaluate('e=>e.scrollWidth>e.clientWidth+1'):
                        failures.append(f'{width}: import dialog content overflows ({imp.evaluate("e=>e.scrollWidth")}>{imp.evaluate("e=>e.clientWidth")})')
                    ib=imp.bounding_box()
                    if ib['x']<0 or ib['y']<0 or ib['x']+ib['width']>width+1 or ib['y']+ib['height']>height+1:
                        failures.append(f'{width}: import dialog outside viewport {ib}')
                    for label in ('导入到装箱单','取消'):
                        b=imp.get_by_role('button',name=label,exact=True).bounding_box()
                        if b['x']<0 or b['y']<0 or b['x']+b['width']>width+1 or b['y']+b['height']>height+1:
                            failures.append(f'{width}: import dialog action {label} clipped')
                    if args.screenshots and width in (390,1280):page.screenshot(path=str(Path(args.screenshots)/f'packing-import-{width}.png'))
                    page.keyboard.press('Escape')
                    if imp.count():failures.append(f'{width}: import dialog Escape failed')
                    if (width,height)==(390,680):
                        page.locator('.packing-table-scroll input[type=checkbox]').first.check()
                        page.locator('.primary-nav').get_by_role('link',name='库存',exact=True).click()
                        page.get_by_role('heading',name='库存管理',exact=True).wait_for()
                        page.locator('.primary-nav').get_by_role('link',name='装箱单',exact=True).click()
                        page.get_by_role('heading',name='装箱单工作台',exact=True).wait_for()
                        if page.locator('.packing-selected-item').count()!=1:failures.append('packing selection lost on navigation')
                if path=='/replenishment' and (width,height) in ((1280,720),(768,700),(390,480),(320,568)):
                    page.get_by_role('button',name='设置',exact=True).first.click()
                    dialog=page.get_by_role('dialog',name='补货计划设置',exact=True)
                    dialog.wait_for()
                    # 「采购货源」块（侧栏第一屏）。加它的时候只在 1366 一档看过截图，
                    # 而它第一版就是因为一串不换行的长 1688 链接把 grid 列宽顶开、整张卡
                    # 横向溢出到侧栏外。所以这里按元素边界逐个核，**不用 scrollWidth**
                    # 判文字溢出（ellipsis 不改 scrollWidth，那种判法看不见被截断的文字，
                    # 见 docs/engineering/code-review-standard.md §5）。
                    card=dialog.locator('.sourcing-panel')
                    # 侧栏先渲染标题、再异步取商品，采购货源块要等 getProduct 回来才出现。
                    # 不等就会在「正在加载…」那一帧上量，报成「块不见了」。
                    try:
                        card.wait_for(timeout=10000)
                    except Exception:
                        pass
                    if card.count()!=1:
                        failures.append(f'{width}: sourcing panel missing')
                    else:
                        cb=card.bounding_box()
                        if cb['x']<0 or cb['x']+cb['width']>width+1:
                            failures.append(f'{width}: sourcing panel outside viewport {cb}')
                        # 子控件不能越过卡片右边界——这就是第一版的真实故障形态
                        for tag in ('.sourcing-saved a','.sourcing-keyword input','.sourcing-save input','.sourcing-save button'):
                            node=dialog.locator(tag)
                            if not node.count(): continue
                            b=node.bounding_box()
                            if b['x']<0 or b['x']+b['width']>width+1:
                                failures.append(f'{width}: sourcing {tag} outside viewport {b}')
                            elif b['x']+b['width']>cb['x']+cb['width']+1:
                                failures.append(f'{width}: sourcing {tag} overflows card {b} vs {cb}')
                        # 四个平台入口一个都不能少，且点击目标 ≥24px（WCAG 2.5.8）
                        links=dialog.locator('.sourcing-platforms a')
                        if links.count()!=4:
                            failures.append(f'{width}: sourcing platform links {links.count()} != 4')
                        for i in range(links.count()):
                            b=links.nth(i).bounding_box()
                            if b['height']<24:
                                failures.append(f'{width}: sourcing platform link only {b["height"]:.0f}px tall')
                            if b['x']<0 or b['x']+b['width']>width+1:
                                failures.append(f'{width}: sourcing platform link outside viewport {b}')
                        # 文字：读 computed style 确认换行方式，并核右边不越界；
                        # 靠 ellipsis 收掉的窄条要单独报（那才是"看起来正常、其实读不到"）
                        for tag in ('.sourcing-panel-head small','.sourcing-empty','.sourcing-hint'):
                            node=dialog.locator(tag)
                            if not node.count(): continue
                            style=node.first.evaluate("e=>{const s=getComputedStyle(e);return {ws:s.whiteSpace,ox:s.overflowX,tr:s.textOverflow}}")
                            b=node.first.bounding_box()
                            if b['x']+b['width']>cb['x']+cb['width']+1:
                                failures.append(f'{width}: sourcing text {tag} overflows card {b} vs {cb}')
                            if style['ox']=='hidden' and style['tr']=='ellipsis' and b['width']<40:
                                failures.append(f'{width}: sourcing text {tag} collapsed to {b["width"]:.0f}px')
                        # 顺序：采购货源必须排在「计划参数与采购到货」之前
                        plan=dialog.locator('details.card').first
                        if plan.count() and plan.bounding_box()['y']<cb['y']:
                            failures.append(f'{width}: sourcing panel must sit above plan details')
                    close=dialog.get_by_role('button',name='关闭',exact=True)
                    close.scroll_into_view_if_needed()
                    bounds=close.bounding_box()
                    if bounds['y']<0 or bounds['y']+bounds['height']>height: failures.append('replenishment close button unreachable')
                    page.keyboard.press('Escape')
                    if dialog.count():failures.append('replenishment Escape failed')
                if path=='/products' and (width,height) in ((1280,720),(390,480),(320,568)):
                    # 「多市场参考价」批量录入面板：一个 aria-modal 弹窗，四列表头 + 两列输入框 +
                    # 只读的新加坡价（带「已过期」标记）。它是唯一能一次填十几行的入口，
                    # 却从来没被任何宽度量过——320px 恰恰是它最容易挤爆的一档。
                    page.get_by_role('button',name='参考价',exact=True).click()
                    mp=page.get_by_role('dialog',name='多市场参考价',exact=True)
                    mp.wait_for()
                    if mp.locator('.seller-assist-body').evaluate('e=>e.scrollWidth>e.clientWidth+1'):failures.append(f'{width}: market price body overflows')
                    if width<=480 and not mp.get_by_role('region',name='参考价明细').evaluate('e=>e.scrollWidth>e.clientWidth'):failures.append(f'{width}: market price table lacks local scroll')
                    bounds=mp.bounding_box()
                    if bounds['x']<0 or bounds['y']<0 or bounds['x']+bounds['width']>width+1 or bounds['y']+bounds['height']>height+1:failures.append(f'{width}: market price dialog outside viewport')
                    for control in mp.get_by_role('button').all():
                        b=control.bounding_box()
                        if b['x']<0 or b['y']<0 or b['x']+b['width']>width+1 or b['y']+b['height']>height+1:failures.append(f'{width}: market price action clipped')
                    if page.evaluate('()=>document.documentElement.scrollWidth')>width+2: failures.append(f'{width}: market price dialog causes page overflow')
                    # 声明了 aria-modal 就得能用 Esc 关掉（和「同步卖家后台」同一个口径）。
                    page.keyboard.press('Escape')
                    if mp.count():failures.append(f'{width}: market price Escape failed')
                if path=='/auto-pricing' and (width,height) in ((1280,720),(390,680),(320,568)):
                    # 8 个次要动作收在默认收起的「更多」面板里：不点开就等于没审计过。
                    # 这条折叠的原始动因就是 320px 会溢出，所以必须在这个宽度上真开一次。
                    page.get_by_role('button',name='更多',exact=True).click()
                    panel=page.locator('.actions-more-panel');panel.wait_for()
                    bounds=panel.bounding_box()
                    if bounds['x']<0 or bounds['x']+bounds['width']>width+1: failures.append(f'{width}: more panel clipped {bounds}')
                    if panel.evaluate('e=>e.scrollWidth>e.clientWidth+1'): failures.append(f'{width}: more panel content overflows')
                    for control in panel.get_by_role('button').all()+panel.locator('input,select').all():
                        b=control.bounding_box()
                        if b['x']<0 or b['x']+b['width']>width+1: failures.append(f'{width}: more panel control clipped {b}')
                    if page.evaluate('()=>document.documentElement.scrollWidth')>width+2: failures.append(f'{width}: more panel causes page overflow')
                    page.get_by_role('button',name='收起',exact=True).click()
                    if page.locator('.actions-more-panel').count(): failures.append(f'{width}: more panel did not collapse')
                    # 每行的「详情」默认收起，里面装着决策卡片、诊断、持位依据。
                    # 不点开就等于这些内容在任何宽度下都没被量过；而它恰恰是最长的一块
                    # （长原因文案 + 8 个 chip），窄屏最容易挤爆的就是这里。
                    row=page.locator('.row-details').first
                    row.locator('summary').click()
                    card=row.locator('.decision-card')
                    if not card.is_visible(): failures.append(f'{width}: decision card not rendered after opening details')
                    else:
                        box=card.bounding_box()
                        if box['height']<40: failures.append(f'{width}: decision card collapsed {box}')
                        if card.evaluate('e=>e.scrollWidth>e.clientWidth+1'): failures.append(f'{width}: decision card content overflows')
                        if row.evaluate('e=>e.scrollWidth>e.clientWidth+1'): failures.append(f'{width}: row details content overflows')
                        for chip in card.locator('span').all():
                            b=chip.bounding_box()
                            if b and (b['x']<box['x']-1 or b['x']+b['width']>box['x']+box['width']+1): failures.append(f'{width}: decision chip outside card {b}')
                        # fixture 少一个 plan 字段，卡片上就少一个 chip，而审计照样报
                        # 「0 处问题」——2026-10-23 新增的领先差额/对手时效/熔断标记
                        # 就这样整整一轮没被量过。这里点名要求这三个 chip 真在页面上：
                        # 把「fixture 漏字段」变成红，而不是变成更少的检查点。
                        text=card.inner_text()
                        for label in ('领先差额','对手时效','价格战熔断'):
                            if label not in text: failures.append(f'{width}: decision card missing chip {label}')
                    if page.evaluate('()=>document.documentElement.scrollWidth')>width+2: failures.append(f'{width}: opened details causes page overflow')
                    row.locator('summary').click()
                    if card.is_visible(): failures.append(f'{width}: details did not collapse')
                if args.screenshots and (path in ('/','/auto-pricing','/packing') and width in (1440,390)):
                    page.screenshot(path=str(Path(args.screenshots)/((path.strip('/').replace('/','-') or 'home')+f'-{width}.png')))
        # ---- 费率品类读失败时的降级界面 -------------------------------------
        # /api/fee-categories 在正常 fixture 里返回空列表（= 读取成功但没品类），
        # 所以「读取失败」这条分支在任何宽度下都没被渲染过。而它恰恰是新建产品页
        # 和详情页选品类的唯一入口：读失败时下拉是空的，如果提示再挤爆窄屏或跑出
        # 卡片，用户就只剩「没有品类可选」这一种解释（原来的行为正是如此）。
        # 这里单独把该接口打成 500，只量这一条提示是否可见、在卡片内、不撑破页面。
        failing.add('/api/fee-categories')
        try:
            for width,height in ((390,680),(320,568)):
                page.set_viewport_size({'width':width,'height':height})
                path='/products/'+PRODUCT['id']
                print(f'Checking {width} {path} (fee categories failing)',flush=True)
                page.goto(BASE+path)
                try: page.get_by_role('heading',name='多用途收纳包',exact=False).first.wait_for(timeout=8000)
                except Exception: failures.append(f'{width} {path}: missing heading (degraded)');continue
                page.locator('.loading').wait_for(state='hidden')
                if path in ('/orders', '/shipments'):
                    page.locator('tbody tr').first.wait_for(timeout=8000)
                    if not page.get_by_text('卖家 123', exact=False).count(): failures.append(f'{width} {path}: source identity missing')
                alert=page.get_by_role('alert')
                if alert.count()!=1: failures.append(f'{width}: fee category failure shows no alert');continue
                if not alert.is_visible(): failures.append(f'{width}: fee category alert hidden')
                text=alert.inner_text()
                if '不是没有品类' not in text: failures.append(f'{width}: fee category alert text lost the point: {text!r}')
                box=alert.bounding_box(); card=page.locator('.card').filter(has=alert).first.bounding_box()
                if box['x']<0 or box['x']+box['width']>width+1: failures.append(f'{width}: fee category alert clipped {box}')
                if card and (box['x']<card['x']-1 or box['x']+box['width']>card['x']+card['width']+1): failures.append(f'{width}: fee category alert outside its card')
                retry=alert.get_by_role('button',name='重新读取')
                b=retry.bounding_box()
                if not b or b['x']<0 or b['x']+b['width']>width+1 or b['y']<0: failures.append(f'{width}: fee category retry unreachable {b}')
                if page.evaluate('()=>document.documentElement.scrollWidth')>width+2: failures.append(f'{width}: fee category alert causes page overflow')
                if args.screenshots: page.screenshot(path=str(Path(args.screenshots)/f'fee-error-{width}.png'))
                # 编辑态：品类表读不到时，下拉必须继续显示库里已有的品类。
                # 原来下拉只由品类表生成，读失败就只剩「-- 请选择 --」，
                # 屏幕上看起来像这件货没设过品类（实际有值，保存也不会丢）。
                page.goto(BASE+path+'?edit=1')
                try: page.get_by_role('heading',name='多用途收纳包',exact=False).first.wait_for(timeout=8000)
                except Exception: failures.append(f'{width} {path}: missing heading (degraded edit)');continue
                page.locator('.loading').wait_for(state='hidden')
                if path in ('/orders', '/shipments'):
                    page.locator('tbody tr').first.wait_for(timeout=8000)
                    if not page.get_by_text('卖家 123', exact=False).count(): failures.append(f'{width} {path}: source identity missing')
                select=page.locator('select').filter(has=page.locator('option',has_text='请选择')).first
                if select.count()!=1: failures.append(f'{width}: fee category select missing in edit mode');continue
                if select.input_value()!=PRODUCT['fee_category']:
                    failures.append(f"{width}: fee category select lost the stored value ({select.input_value()!r})")
                if '当前值' not in select.locator('option:checked').inner_text():
                    failures.append(f'{width}: stored fee category not labelled as current value')
                if page.evaluate('()=>document.documentElement.scrollWidth')>width+2: failures.append(f'{width}: fee category edit select causes page overflow')
        finally:
            failing.clear()
        # ---- 装箱单库读取失败时的降级界面 -------------------------------------
        # 正常 fixture 永远读得到装箱单库，所以「读失败」这条分支在任何宽度下都没被
        # 渲染过。而它恰恰是表格空着时屏幕上唯一的解释：原来既没有重试入口（重新读取
        # 只在窗口重新获得焦点时才发生），红条也不会在恢复后消失（PACK-READ-ERR-01）。
        # 这里只量这一条：横幅可见、在视口内、重试按钮点得到、不撑破页面。
        failing.add('/api/packing/products')
        try:
            for width,height in ((390,680),(320,568)):
                page.set_viewport_size({'width':width,'height':height})
                path='/packing'
                print(f'Checking {width} {path} (packing list failing)',flush=True)
                page.goto(BASE+path)
                try: page.get_by_role('heading',name='装箱单工作台',exact=True).first.wait_for(timeout=8000)
                except Exception: failures.append(f'{width} {path}: missing heading (packing read failing)');continue
                page.locator('.loading').wait_for(state='hidden')
                if path in ('/orders', '/shipments'):
                    page.locator('tbody tr').first.wait_for(timeout=8000)
                    if not page.get_by_text('卖家 123', exact=False).count(): failures.append(f'{width} {path}: source identity missing')
                alert=page.get_by_role('alert')
                if alert.count()!=1: failures.append(f'{width}: packing read failure shows {alert.count()} alerts');continue
                if not alert.is_visible(): failures.append(f'{width}: packing read failure alert hidden')
                text=alert.inner_text()
                if '加载装箱单库失败' not in text: failures.append(f'{width}: packing read failure text lost the point: {text!r}')
                box=alert.bounding_box()
                if box['x']<0 or box['x']+box['width']>width+1: failures.append(f'{width}: packing read alert clipped {box}')
                retry=alert.get_by_role('button',name='重新读取')
                if retry.count()!=1: failures.append(f'{width}: packing read failure has no retry');continue
                b=retry.bounding_box()
                if not b or b['x']<0 or b['x']+b['width']>width+1 or b['y']<0: failures.append(f'{width}: packing retry unreachable {b}')
                if page.evaluate('()=>document.documentElement.scrollWidth')>width+2: failures.append(f'{width}: packing read alert causes page overflow')
                if args.screenshots: page.screenshot(path=str(Path(args.screenshots)/f'packing-read-error-{width}.png'))
        finally:
            failing.clear()
        # 自建 SKU 现在是普通产品行。这里量的是「长 SKU 会不会把原表格撑破」，
        # 以及那个被用户否掉的独立核对卡片有没有偷偷长回来。
        original_products = DATA['/api/products']
        DATA['/api/products'] = [dict(PRODUCT, sku='W-' + 'S-12-02-' * 12, product_no=1)]
        try:
            for width in (320, 390, 1280):
                page.set_viewport_size({'width':width,'height':720})
                page.goto(BASE+'/products?custom_sku=1')
                row=page.locator('.product-table tbody tr').first
                row.wait_for(timeout=8000)
                if 'W-S-12-02-' not in row.inner_text():
                    failures.append(f'{width}: long custom SKU missing from the normal product table')
                if page.locator('.seller-coverage-empty').count():
                    failures.append(f'{width}: retired coverage card is back in the custom SKU empty state')
                if page.evaluate('()=>document.documentElement.scrollWidth')>width+2:
                    failures.append(f'{width}: long custom SKU overflows the page')
                if args.screenshots:
                    page.screenshot(path=str(Path(args.screenshots)/f'seller-custom-sku-row-{width}.png'))
        finally:
            DATA['/api/products'] = original_products
        # 访问受限必须停止前端后续轮次，即使服务端如实报告还有待处理商品。
        # 正常 remaining 路径仍须继续，不能靠无条件 break 让拒绝场景假绿。
        for blocked,expected_calls in ((True,1),(False,2)):
            selection_calls.clear()
            response=dict(processed=1,ok=0,failed=1,with_dimensions=0,from_product_list=0,
                          skipped_network=0,remaining=1,seller_api='',failures=[],
                          public_access_blocked=blocked)
            selection_responses[:]=[response] if blocked else [response,dict(response,remaining=0)]
            page.goto(BASE+'/selection')
            page.locator('.selection-card').first.wait_for(state='visible')
            page.get_by_role('button',name='重抓').first.click()
            page.locator('.selection-notice').filter(has_text='读取已停止' if blocked else '抓取完成').wait_for()
            if len(selection_calls)!=expected_calls:
                failures.append(f'selection access stop={blocked}: expected {expected_calls} requests, got {len(selection_calls)}')
            if blocked and '已停止后续批次' not in page.locator('.selection-notice').inner_text():
                failures.append('selection access restriction not explained')
            if f'成功 0 个，失败 {expected_calls} 个' not in page.locator('.selection-notice').inner_text():
                failures.append('selection processed failures reported as successes')
        # 目录权限拒绝为依赖失败，不得被当作网页登录失效或继续下一批。
        selection_calls.clear()
        selection_http_status=424
        selection_responses[:]=[dict(detail='目录接口认证未通过（HTTP 401），已停止本轮读取，本轮未提交资料未保存')]
        page.goto(BASE+'/selection')
        page.locator('.selection-card').first.wait_for(state='visible')
        page.get_by_role('button',name='重抓').first.click()
        page.locator('.selection-notice').filter(has_text='本轮未提交资料未保存').wait_for()
        if len(selection_calls)!=1: failures.append('catalogue denial continued frontend enrichment')
        # 比夹具条数而不是写死 2：写死的话每加一条夹具都要回来改这里，
        # 而真正要守的是「抓取失败不能把已经渲染出来的卡片清空」。
        if page.locator('.selection-card').count()!=len(DATA['/api/selection/items']['items']): failures.append('catalogue denial discarded loaded cards')
        page.get_by_role('button',name='检查目录接入',exact=True).click()
        page.locator('.selection-notice').filter(has_text='目录连接未就绪').wait_for()
        if '已停用端点及鉴权组合探测' not in page.locator('.selection-import-result').inner_text():
            failures.append('unconfigured catalogue check did not explain disabled discovery')
        browser.close()
    report=dict(checked=checked,failures=failures,page_errors=errors,undeclared_api=sorted(set(unknown)))
    print(json.dumps(report,ensure_ascii=False,indent=2))
    if not args.observe: assert not failures and not errors and not unknown,report
if __name__=='__main__':
    # 端口现挑：本机可能同时有另一份工作副本在跑 selfcheck，写死端口会互相探到/杀掉对方
    # 的服务（表现为随机 ERR_CONNECTION_REFUSED 或「按钮找不到」）。
    with vite_server(Path(__file__).resolve().parents[1]) as base:
        globals()['BASE']=base
        main()
