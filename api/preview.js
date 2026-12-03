/*
 * Vercel Serverless Function: pratinjau link Shopee (gambar, nama, harga, status stok).
 *
 * Browser tidak boleh membaca halaman Shopee langsung (CORS), jadi pengambilan
 * dilakukan di sini. Hanya admin (password sama dengan api/github.js) yang boleh
 * memakainya, dan hanya untuk domain Shopee.
 *
 * Environment Variable yang dipakai: ADMIN_PASSWORD (sama seperti api/github.js).
 *
 * GET /api/preview?url=<link shopee>
 *   -> { ok, title, image, price, status: 'ready' | 'habis' | 'unknown', source, reason }
 *
 * Catatan: Shopee kadang memblokir permintaan dari server. Bila diblokir, status
 * dikembalikan 'unknown' (BUKAN 'habis') dan admin bisa mengisi manual.
 */
const crypto = require('crypto');

const ALLOWED_HOST = /^(?:[a-z0-9-]+\.)*(?:shopee\.(?:co\.id|com)|shp\.ee|shope\.ee)$/i;
const UA_CRAWLER = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const UA_BROWSER = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';
const MAX_HOPS = 5;
const MAX_HTML = 1500000;
const BUDGET_MS = 8500;                      // batas aman fungsi Vercel Hobby (10 dtk)

function safeEqual(a, b) {
    const ha = crypto.createHash('sha256').update(String(a)).digest();
    const hb = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(ha, hb);
}

function send(res, status, body) {
    res.status(status).setHeader('Cache-Control', 'no-store').json(body);
}

function parseShopeeUrl(raw) {
    let u;
    try { u = new URL(String(raw || '').trim()); } catch (_) { return null; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.username || u.password) return null;
    if (!ALLOWED_HOST.test(u.hostname)) return null;
    u.protocol = 'https:';
    return u;
}

/* ---------- Mengambil id toko & produk dari bentuk-bentuk link Shopee ---------- */
function extractIds(urlStr, depth) {
    depth = depth || 0;
    const s = String(urlStr || '');
    const m = /-i\.(\d+)\.(\d+)/.exec(s) || /\/product\/(\d+)\/(\d+)/.exec(s) || /\/opaanlp\/(\d+)\/(\d+)/.exec(s);
    if (m) return { shop_id: m[1], item_id: m[2] };
    if (depth < 2) {
        try {
            const u = new URL(s);
            for (const key of ['redirect', 'url', 'link', 'deep_and_deferred']) {
                const v = u.searchParams.get(key);
                if (v) { const r = extractIds(v, depth + 1); if (r) return r; }
            }
        } catch (_) { /* bukan URL penuh */ }
    }
    return null;
}

/* ---------- Mem-parse HTML ---------- */
function decodeEntities(s) {
    return String(s || '')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&apos;/g, "'")
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function metaContent(html, key) {
    const tagRe = new RegExp('<meta\\b[^>]*?(?:property|name)=["\']' + key.replace(/[.:]/g, '\\$&') + '["\'][^>]*>', 'i');
    const tag = tagRe.exec(html);
    if (!tag) return '';
    const c = /content=(?:"([^"]*)"|'([^']*)')/i.exec(tag[0]);
    return c ? decodeEntities(c[1] !== undefined ? c[1] : c[2]).trim() : '';
}

function jsonLdProducts(html) {
    const out = [];
    const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    const walk = node => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) return node.forEach(walk);
        const t = node['@type'];
        if (t === 'Product' || (Array.isArray(t) && t.includes('Product'))) out.push(node);
        if (node['@graph']) walk(node['@graph']);
    };
    while ((m = re.exec(html))) {
        try { walk(JSON.parse(m[1])); } catch (_) { /* abaikan blok rusak */ }
    }
    return out;
}

function firstOffer(offers) {
    if (!offers) return null;
    return Array.isArray(offers) ? offers[0] : offers;
}

function stockFromAvailability(a) {
    const s = String(a || '');
    if (/OutOfStock|SoldOut|Discontinued/i.test(s)) return 'habis';
    if (/InStock|LimitedAvailability|PreOrder|OnlineOnly/i.test(s)) return 'ready';
    return 'unknown';
}

function cleanTitle(t) {
    return decodeEntities(t).replace(/\s*[|\-–]\s*Shopee( Indonesia)?\s*$/i, '').replace(/\s+/g, ' ').trim();
}

// Judul umum Shopee / halaman login = tanda diblokir, bukan data produk.
function looksBlocked(title, finalUrl) {
    if (/\/(verify|buyer\/login|login)\b/i.test(finalUrl || '')) return true;
    const t = String(title || '').trim();
    if (!t) return false;
    return /^shopee( indonesia)?\b/i.test(t) || /^(login|log in|masuk|verifikasi)\b/i.test(t) || /captcha|traffic/i.test(t);
}

function toPrice(v) {
    const n = Number(String(v == null ? '' : v).replace(/[^\d.]/g, ''));
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function parsePage(html, finalUrl) {
    html = String(html || '');
    const ld = jsonLdProducts(html)[0] || null;
    const offer = ld ? firstOffer(ld.offers) : null;

    let title = cleanTitle((ld && ld.name) || metaContent(html, 'og:title') || (/<title[^>]*>([^<]*)<\/title>/i.exec(html) || [])[1] || '');
    let image = (ld && (Array.isArray(ld.image) ? ld.image[0] : ld.image)) || metaContent(html, 'og:image') || '';
    if (image && typeof image === 'object') image = image.url || '';
    let price = toPrice(offer && (offer.price || offer.lowPrice)) || toPrice(metaContent(html, 'product:price:amount')) || toPrice(metaContent(html, 'og:price:amount'));
    let status = offer ? stockFromAvailability(offer.availability) : 'unknown';
    if (status === 'unknown') status = stockFromAvailability(metaContent(html, 'product:availability') || metaContent(html, 'og:availability'));

    if (looksBlocked(title, finalUrl)) return { blocked: true, title: '', image: '', price: null, status: 'unknown' };
    if (image.startsWith('//')) image = 'https:' + image;
    if (image && !/^https:\/\//i.test(image)) image = '';
    return { blocked: false, title, image, price, status };
}

/* ---------- Mem-parse jawaban API Shopee (bila bisa diakses) ---------- */
function parseApi(json) {
    if (!json || typeof json !== 'object') return null;
    const root = json.data && typeof json.data === 'object' ? json.data : json;
    const it = root.item && typeof root.item === 'object' ? root.item : root;
    const title = it.name || it.title;
    if (!title) return null;
    const hasStock = it.stock !== undefined && it.stock !== null;
    const stock = hasStock ? Number(it.stock) : null;
    const itemStatus = it.item_status || it.status;
    let status = 'unknown';
    if (stock !== null && Number.isFinite(stock)) status = stock > 0 ? 'ready' : 'habis';
    if (itemStatus && !/^(normal|1)$/i.test(String(itemStatus)) && /^(deleted|banned|unlist|reviewing|0|2|3|4)$/i.test(String(itemStatus))) status = 'habis';
    const rawPrice = Number(it.price_min || it.price || 0);
    return {
        title: String(title),
        image: it.image ? 'https://down-id.img.susercontent.com/file/' + String(it.image).replace(/^.*\//, '') : '',
        price: rawPrice > 0 ? Math.round(rawPrice / 100000) : null,
        status
    };
}

/* ---------- Jaringan ---------- */
async function fetchFollow(startUrl, ua, deadline) {
    let url = startUrl;
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
        const left = deadline - Date.now();
        if (left < 500) throw new Error('waktu habis');
        const res = await fetch(url.toString(), {
            redirect: 'manual',
            headers: { 'User-Agent': ua, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'id-ID,id;q=0.9' },
            signal: AbortSignal.timeout(Math.min(4500, left))
        });
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
            const next = parseShopeeUrl(new URL(res.headers.get('location'), url).toString());
            if (!next) throw new Error('dialihkan ke luar Shopee');
            url = next;
            continue;
        }
        const text = (await res.text()).slice(0, MAX_HTML);
        return { status: res.status, url, text };
    }
    throw new Error('terlalu banyak pengalihan');
}

async function fetchApi(ids, deadline, trace) {
    const left = deadline - Date.now();
    if (left < 500) return null;
    const endpoints = [
        `https://shopee.co.id/api/v4/item/get?itemid=${ids.item_id}&shopid=${ids.shop_id}`,
        `https://shopee.co.id/api/v4/pdp/get_pc?item_id=${ids.item_id}&shop_id=${ids.shop_id}&tz_offset_minutes=420&detail_level=0`
    ];
    for (const ep of endpoints) {
        const budget = deadline - Date.now();
        if (budget < 500) break;
        try {
            const res = await fetch(ep, {
                headers: {
                    'User-Agent': UA_BROWSER,
                    'Accept': 'application/json',
                    'x-api-source': 'pc',
                    'x-shopee-language': 'id',
                    'Referer': `https://shopee.co.id/product/${ids.shop_id}/${ids.item_id}`
                },
                signal: AbortSignal.timeout(Math.min(3000, budget))
            });
            trace.push('api ' + res.status);
            if (!res.ok) continue;
            const parsed = parseApi(await res.json());
            if (parsed) return parsed;
        } catch (e) { trace.push('api gagal: ' + e.message); }
    }
    return null;
}

const MAIN_HOST = /(^|\.)shopee\.(co\.id|com)$/i;

// Ikuti pengalihan link pendek (shp.ee / shope.ee) sampai tiba di shopee.co.id, TANPA mengambil halamannya.
// Alamat tiap pengalihan dicatat karena id toko/produk ada di sana, bukan di halaman akhir (yang sering halaman login).
async function resolveShort(start, deadline, trace) {
    const chain = [start.toString()];
    let url = start;
    for (let hop = 0; hop < MAX_HOPS && !MAIN_HOST.test(url.hostname); hop++) {
        const left = deadline - Date.now();
        if (left < 500) break;
        const res = await fetch(url.toString(), {
            redirect: 'manual',
            headers: { 'User-Agent': UA_BROWSER, 'Accept': 'text/html', 'Accept-Language': 'id-ID,id;q=0.9' },
            signal: AbortSignal.timeout(Math.min(3500, left))
        });
        const loc = res.headers.get('location');
        trace.push(`link pendek ${res.status}`);
        if (!(res.status >= 300 && res.status < 400 && loc)) break;
        const next = parseShopeeUrl(new URL(loc, url).toString());
        if (!next) throw new Error('dialihkan ke luar Shopee');
        chain.push(next.toString());
        url = next;
    }
    return { url, chain };
}

async function inspect(rawUrl) {
    const start = parseShopeeUrl(rawUrl);
    if (!start) return { error: 'Link harus dari Shopee (shopee.co.id, shp.ee, atau shope.ee).', code: 400 };
    const deadline = Date.now() + BUDGET_MS;
    const trace = [];

    // 1. Selesaikan link pendek dan ambil id toko/produk dari rantai pengalihan.
    let resolved = { url: start, chain: [start.toString()] }, reason = '';
    try { resolved = await resolveShort(start, deadline, trace); }
    catch (e) { reason = 'Link pendek tidak dapat dibuka (' + e.message + ').'; trace.push('link pendek gagal: ' + e.message); }
    let ids = null;
    for (const u of resolved.chain.slice().reverse()) { ids = ids || extractIds(u); }
    trace.push(ids ? `id toko=${ids.shop_id} produk=${ids.item_id}` : 'id tidak ditemukan');

    // 2. Periksa halaman produk langsung (alamat kanonik bila id diketahui).
    const target = ids ? parseShopeeUrl(`https://shopee.co.id/product/${ids.shop_id}/${ids.item_id}`) : resolved.url;
    let page = null, html = null;
    if (MAIN_HOST.test(target.hostname)) {
        try {
            html = await fetchFollow(target, UA_CRAWLER, deadline);
            page = parsePage(html.text, html.url.toString());
            trace.push(`halaman ${html.status} judul=${page.blocked ? 'DIBLOKIR' : (page.title ? 'ada' : 'kosong')}`);
            if (page.blocked || !page.title) {
                const second = await fetchFollow(target, UA_BROWSER, deadline).catch(() => null);
                if (second) {
                    const p2 = parsePage(second.text, second.url.toString());
                    trace.push(`browser ${second.status} judul=${p2.blocked ? 'DIBLOKIR' : (p2.title ? 'ada' : 'kosong')}`);
                    if (!p2.blocked && p2.title) { html = second; page = p2; }
                }
            }
            if (page.blocked) reason = 'Shopee memblokir pengambilan otomatis.';
        } catch (e) {
            reason = reason || ('Halaman Shopee tidak dapat dibuka (' + e.message + ').');
            trace.push('halaman gagal: ' + e.message);
        }
    } else if (!reason) {
        reason = 'Link pendek tidak mengarah ke halaman produk Shopee.';
    }

    const finalUrl = ids ? target.toString() : (html ? html.url.toString() : resolved.url.toString());
    const api = ids ? await fetchApi(ids, deadline, trace) : null;

    const out = { ok: true, title: '', image: '', price: null, status: 'unknown', source: 'none', reason: '', url: finalUrl, debug: trace.join(' | ') };
    if (page && !page.blocked) {
        out.title = page.title; out.image = page.image; out.price = page.price; out.status = page.status;
        if (page.title) out.source = 'page';
    }
    if (api) {                                    // API lebih tepercaya untuk stok
        out.title = out.title || api.title;
        out.image = out.image || api.image;
        out.price = api.price || out.price;
        if (api.status !== 'unknown') out.status = api.status;
        out.source = 'api';
    }
    if (out.source === 'none') out.reason = reason || 'Tidak ada data produk yang terbaca.';
    else if (out.status === 'unknown') out.reason = 'Produk terbaca, tetapi status stok tidak tersedia. Atur manual.';
    return out;
}

async function handler(req, res) {
    const { ADMIN_PASSWORD } = process.env;
    if (!ADMIN_PASSWORD) return send(res, 500, { message: 'Server belum dikonfigurasi: isi ADMIN_PASSWORD di Vercel.' });
    if (!safeEqual(req.headers['x-admin-password'] || '', ADMIN_PASSWORD)) {
        await new Promise(r => setTimeout(r, 600));
        return send(res, 401, { message: 'Password salah.' });
    }
    if (req.method !== 'GET') return send(res, 405, { message: 'Metode tidak diizinkan.' });
    try {
        const r = await inspect(req.query && req.query.url);
        if (r.error) return send(res, r.code || 400, { message: r.error });
        return send(res, 200, r);
    } catch (e) {
        return send(res, 502, { message: 'Gagal memeriksa link: ' + (e && e.message ? e.message : 'tidak diketahui') });
    }
}

module.exports = handler;
module.exports.parsePage = parsePage;
module.exports.parseApi = parseApi;
module.exports.extractIds = extractIds;
module.exports.parseShopeeUrl = parseShopeeUrl;
