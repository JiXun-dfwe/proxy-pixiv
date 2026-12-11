import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const execFileAsync = promisify(execFile);

export const info = {
    id: 'pixiv-proxy',
    name: 'Pixiv Proxy',
    description: 'Pixiv artwork search, ranking, illust detail/pages, account status, and anti-hotlink image stream proxy.',
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_FILE = path.join(__dirname, '.pixiv-auth.json');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const REFERER = 'https://www.pixiv.net/';
const ALLOWED_IMG_HOSTS = new Set(['i.pximg.net', 's.pximg.net']);

let userPhpSessId = '';
let cachedUserId = '';
let cachedCsrfToken = '';

// 内存缓存
const searchCache = new Map();
const illustCache = new Map();
const pagesCache = new Map();
const ugoiraCache = new Map();
const rankingCache = new Map();
const artistAllCache = new Map();
const artistHasIllustCache = new Map(); // userId -> boolean (true: 有插画/漫画, false: 无图作者)
const SEARCH_TTL_MS = 10 * 60 * 1000;
const ILLUST_TTL_MS = 30 * 60 * 1000;
const RANKING_TTL_MS = 15 * 60 * 1000;
const imgCache = new Map();
let imgCacheBytes = 0;
const IMG_CACHE_TTL_MS = 30 * 60 * 1000;
const IMG_CACHE_MAX_BYTES = 48 * 1024 * 1024;
const IMG_CACHE_MAX_ITEM_BYTES = 2 * 1024 * 1024;

function getImgCache(key) {
    const entry = imgCache.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
        imgCache.delete(key);
        imgCacheBytes = Math.max(0, imgCacheBytes - entry.buffer.length);
        return null;
    }
    // LRU: move to most-recently-used position
    imgCache.delete(key);
    imgCache.set(key, entry);
    return entry;
}

function setImgCache(key, buffer, contentType) {
    if (!buffer || buffer.length === 0 || buffer.length > IMG_CACHE_MAX_ITEM_BYTES) return;
    const prev = imgCache.get(key);
    if (prev) {
        imgCache.delete(key);
        imgCacheBytes = Math.max(0, imgCacheBytes - prev.buffer.length);
    }
    imgCache.set(key, {
        buffer,
        contentType,
        expiresAt: Date.now() + IMG_CACHE_TTL_MS,
    });
    imgCacheBytes += buffer.length;
    while (imgCacheBytes > IMG_CACHE_MAX_BYTES && imgCache.size > 0) {
        const oldestKey = imgCache.keys().next().value;
        const oldest = imgCache.get(oldestKey);
        imgCache.delete(oldestKey);
        if (oldest) imgCacheBytes = Math.max(0, imgCacheBytes - oldest.buffer.length);
    }
}

function sanitizePhpSessId(raw) {
    let val = String(raw || '').trim();
    val = val.replace(/^['"]|['"]$/g, '');
    val = val.replace(/^PHPSESSID=/i, '');
    if (val.includes(';')) {
        val = val.split(';')[0].trim();
    }
    if (/%[0-9A-Fa-f]{2}/.test(val)) {
        try {
            val = decodeURIComponent(val);
        } catch {
            // keep raw if decode fails
        }
    }
    return val.trim();
}

function loadPersistedAuth() {
    try {
        if (!fs.existsSync(AUTH_FILE)) return;
        const raw = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
        if (typeof raw?.phpsessid === 'string' && raw.phpsessid.trim()) {
            userPhpSessId = sanitizePhpSessId(raw.phpsessid);
        }
    } catch {
        // ignore corrupted auth file
    }
}

function savePersistedAuth(phpsessid) {
    try {
        if (!phpsessid) {
            if (fs.existsSync(AUTH_FILE)) fs.unlinkSync(AUTH_FILE);
            return;
        }
        fs.writeFileSync(AUTH_FILE, JSON.stringify({ phpsessid }, null, 2), 'utf8');
    } catch (err) {
        console.warn('[pixiv-proxy] Failed to persist auth:', err?.message);
    }
}

loadPersistedAuth();

function isAllowedImageHost(hostname) {
    return ALLOWED_IMG_HOSTS.has(String(hostname || '').toLowerCase());
}

function buildPixivHeaders(accept = 'application/json, text/plain, */*') {
    const headers = {
        'User-Agent': USER_AGENT,
        Referer: REFERER,
        Accept: accept,
        'Accept-Language': 'zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7',
    };
    if (userPhpSessId) {
        headers.Cookie = `PHPSESSID=${userPhpSessId}`;
    }
    return headers;
}

function formatPixivNetworkError(err) {
    const code = String(err?.cause?.code || err?.code || '').trim();
    const name = String(err?.name || '').trim();
    const msg = String(err?.message || '').trim();
    const isTimeout = name === 'TimeoutError'
        || name === 'AbortError'
        || code === 'UND_ERR_CONNECT_TIMEOUT'
        || code === 'ETIMEDOUT'
        || /timed out|timeout/i.test(msg);
    if (isTimeout) {
        return `连接 Pixiv 超时（代理无法直连 Pixiv，墙内请开启代理软件 TUN 模式或检查节点${code ? ` [${code}]` : ''}）`;
    }
    const isNetwork = msg === 'fetch failed'
        || /^(ECONNRESET|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|UND_ERR_)/i.test(code);
    if (isNetwork) {
        return `无法连接到 Pixiv（网络中断或未走代理，墙内请开启 TUN 模式${code ? ` [${code}]` : ''}）`;
    }
    return msg || 'Pixiv 请求失败';
}

async function pixivFetchJson(url, timeoutMs = 12000) {
    let resp;
    try {
        resp = await fetch(url, {
            headers: buildPixivHeaders(),
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (err) {
        throw Object.assign(new Error(formatPixivNetworkError(err)), { isNetworkError: true, cause: err });
    }
    const text = await resp.text();
    let json;
    try {
        json = JSON.parse(text);
    } catch {
        const isCf = resp.headers.get('cf-mitigated') === 'challenge'
            || /Just a moment|cf-browser-verification|challenge-platform/i.test(text);
        if (isCf) {
            throw new Error(`Pixiv 请求被 Cloudflare 人机验证拦截 (HTTP ${resp.status})，请开启 TUN 模式或更换节点`);
        }
        throw new Error(`Pixiv returned non-JSON (HTTP ${resp.status})`);
    }
    if (!resp.ok || json?.error) {
        const err = new Error(json?.message || `Pixiv HTTP ${resp.status}`);
        err.httpStatus = resp.status;
        err.isPixivAuthError = resp.status === 401 || resp.status === 403 || resp.status === 400;
        throw err;
    }
    return json;
}

function extractZipEntries(buf) {
    const entries = new Map();
    let eocd = -1;
    const minOffset = Math.max(0, buf.length - 65557);
    for (let i = buf.length - 22; i >= minOffset; i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) {
            eocd = i;
            break;
        }
    }
    if (eocd < 0) throw new Error('Invalid ZIP archive');

    const cdCount = buf.readUInt16LE(eocd + 10);
    let pos = buf.readUInt32LE(eocd + 16);

    for (let i = 0; i < cdCount; i++) {
        if (buf.readUInt32LE(pos) !== 0x02014b50) break;
        const method = buf.readUInt16LE(pos + 10);
        const compSize = buf.readUInt32LE(pos + 20);
        const nameLen = buf.readUInt16LE(pos + 28);
        const extraLen = buf.readUInt16LE(pos + 30);
        const commentLen = buf.readUInt16LE(pos + 32);
        const lhOffset = buf.readUInt32LE(pos + 42);
        const fileName = buf.toString('utf8', pos + 46, pos + 46 + nameLen);

        const lhNameLen = buf.readUInt16LE(lhOffset + 26);
        const lhExtraLen = buf.readUInt16LE(lhOffset + 28);
        const dataStart = lhOffset + 30 + lhNameLen + lhExtraLen;
        const compressed = buf.subarray(dataStart, dataStart + compSize);
        const raw = method === 0 ? compressed : zlib.inflateRawSync(compressed);

        entries.set(fileName, raw);
        pos += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
}

function cleanupCache(map) {
    const now = Date.now();
    if (map.size <= 200) return;
    for (const [k, v] of map.entries()) {
        if (now >= v.expiresAt) map.delete(k);
    }
}

function parseMetaGlobalData(html) {
    const match = html.match(/<meta[^>]*id=["']meta-global-data["'][^>]*content=(['"])([\s\S]*?)\1/i)
        || html.match(/<meta[^>]*content=(['"])([\s\S]*?)\1[^>]*id=["']meta-global-data["']/i);
    if (!match) return null;
    try {
        const decoded = match[2]
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>');
        return JSON.parse(decoded);
    } catch {
        return null;
    }
}

export async function init(router) {
    router.get('/health', (_req, res) => {
        res.json({
            ok: true,
            hasCookie: Boolean(userPhpSessId),
        });
    });

    router.post('/config', (req, res) => {
        userPhpSessId = sanitizePhpSessId(req.body?.phpsessid || '');
        cachedUserId = '';
        cachedCsrfToken = '';
        savePersistedAuth(userPhpSessId);
        searchCache.clear();
        rankingCache.clear();
        artistAllCache.clear();
        res.json({ ok: true, hasCookie: Boolean(userPhpSessId) });
    });

    async function ensureCsrfToken(forceRefresh = false, illustId = '', userId = '') {
        if (!userPhpSessId) return '';
        if (cachedCsrfToken && !forceRefresh) return cachedCsrfToken;

        const extractTokenFromHtml = (html) => {
            const meta = parseMetaGlobalData(html);
            if (meta?.token) return String(meta.token);
            if (meta?.csrfToken) return String(meta.csrfToken);
            const m3 = html.match(/<input[^>]*name=["']tt["'][^>]*value=["']([a-z0-9]{16,64})["']/i)
                || html.match(/<input[^>]*value=["']([a-z0-9]{16,64})["'][^>]*name=["']tt["']/i);
            if (m3) return m3[1];
            const m2 = html.match(/pixiv\.context\.token\s*=\s*["']([a-z0-9]{16,64})["']/i);
            if (m2) return m2[1];
            const m1 = html.match(/"(?:csrfToken|token)"\s*:\s*"([a-z0-9]{32})"/i)
                || html.match(/\\"csrfToken\\"\s*:\s*\\"([a-z0-9]{32})\\"/i);
            if (m1) return m1[1];
            return '';
        };

        const fetchTokenFromPage = async (pageUrl) => {
            try {
                const r = await fetch(pageUrl, {
                    headers: buildPixivHeaders('text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'),
                });
                const html = await r.text();
                const tok = extractTokenFromHtml(html);
                if (!tok) {
                    console.warn(`[pixiv-proxy] No CSRF token in ${pageUrl} (HTTP ${r.status}, len=${html.length})`);
                } else {
                    console.log(`[pixiv-proxy] Got CSRF token from ${pageUrl} (len=${tok.length})`);
                }
                return tok;
            } catch (err) {
                console.warn(`[pixiv-proxy] Failed to fetch ${pageUrl}:`, err?.message);
                return '';
            }
        };

        let token = await fetchTokenFromPage('https://www.pixiv.net/');
        if (!token && userId) {
            token = await fetchTokenFromPage(`https://www.pixiv.net/users/${encodeURIComponent(userId)}`);
        }
        if (!token && userId) {
            token = await fetchTokenFromPage(`https://www.pixiv.net/bookmark_add.php?type=user&user_id=${encodeURIComponent(userId)}`);
        }
        if (!token) {
            token = await fetchTokenFromPage(`https://www.pixiv.net/bookmark_add.php?type=illust&illust_id=${encodeURIComponent(illustId || '1')}`);
        }
        if (!token) {
            token = await fetchTokenFromPage('https://www.pixiv.net/setting_user.php');
        }

        if (token) {
            cachedCsrfToken = token;
            return cachedCsrfToken;
        }
        return '';
    }

    // 真实 Pixiv 点赞接口 (いいね！)
    router.post('/illust/:id/like', async (req, res) => {
        if (!userPhpSessId) {
            return res.status(401).json({ ok: false, error: '请先配置并保存 Pixiv Cookie 后再点赞' });
        }
        const id = String(req.params.id || '').replace(/\D/g, '');
        if (!id) {
            return res.status(400).json({ ok: false, error: 'Invalid illust id' });
        }

        const sendLike = async (token) => {
            const resp = await fetch('https://www.pixiv.net/ajax/illusts/like', {
                method: 'POST',
                headers: {
                    ...buildPixivHeaders(),
                    'Content-Type': 'application/json; charset=utf-8',
                    'x-csrf-token': token,
                },
                body: JSON.stringify({ illust_id: id }),
            });
            const json = await resp.json().catch(() => null);
            return { resp, json };
        };

        try {
            let token = await ensureCsrfToken(false, id);
            if (!token) {
                return res.status(401).json({ ok: false, error: '无法获取 Pixiv CSRF Token，请检查 Cookie 是否有效' });
            }

            let { resp, json } = await sendLike(token);
            if (resp.status === 403 || json?.error) {
                token = await ensureCsrfToken(true, id);
                if (token) {
                    ({ resp, json } = await sendLike(token));
                }
            }

            if (!resp.ok || json?.error) {
                return res.status(502).json({ ok: false, error: json?.message || `Pixiv HTTP ${resp.status}` });
            }

            res.json({
                ok: true,
                alreadyLiked: Boolean(json?.body?.is_liked),
            });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || 'Pixiv 点赞失败' });
        }
    });

    // 真实 Pixiv 红心收藏 / 取消收藏接口 (Bookmarks)
    router.post('/illust/:id/bookmark', async (req, res) => {
        if (!userPhpSessId) {
            return res.status(401).json({ ok: false, error: '请先配置并保存 Pixiv Cookie' });
        }
        const id = String(req.params.id || '').replace(/\D/g, '');
        if (!id) {
            return res.status(400).json({ ok: false, error: 'Invalid illust id' });
        }
        const action = req.body?.action === 'remove' ? 'remove' : 'add';

        const callBookmarkApi = async (token, endpoint, payload, isForm = false) => {
            const headers = {
                ...buildPixivHeaders(),
                'x-csrf-token': token,
            };
            let body;
            if (isForm) {
                headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=utf-8';
                body = new URLSearchParams(payload).toString();
            } else {
                headers['Content-Type'] = 'application/json; charset=utf-8';
                body = JSON.stringify(payload);
            }
            const resp = await fetch(endpoint, { method: 'POST', headers, body });
            const json = await resp.json().catch(() => null);
            return { resp, json };
        };

        try {
            let token = await ensureCsrfToken(false, id);
            if (!token) {
                return res.status(401).json({ ok: false, error: '无法获取 Pixiv CSRF Token，请检查 Cookie' });
            }

            if (action === 'add') {
                let { resp, json } = await callBookmarkApi(
                    token,
                    'https://www.pixiv.net/ajax/illusts/bookmarks/add',
                    { illust_id: id, restrict: 0, comment: '', tags: [] },
                    false,
                );
                if (resp.status === 403 || json?.error) {
                    token = await ensureCsrfToken(true, id);
                    if (token) {
                        ({ resp, json } = await callBookmarkApi(
                            token,
                            'https://www.pixiv.net/ajax/illusts/bookmarks/add',
                            { illust_id: id, restrict: 0, comment: '', tags: [] },
                            false,
                        ));
                    }
                }
                if (!resp.ok || json?.error) {
                    return res.status(502).json({ ok: false, error: json?.message || `Pixiv HTTP ${resp.status}` });
                }
                illustCache.delete(id);
                return res.json({
                    ok: true,
                    bookmarked: true,
                    bookmarkId: String(json?.body?.last_bookmark_id || ''),
                });
            }

            // 取消收藏：先获取 bookmark_id
            let bookmarkId = String(req.body?.bookmarkId || '').trim();
            if (!bookmarkId) {
                const detailJson = await pixivFetchJson(`https://www.pixiv.net/ajax/illust/${id}?lang=zh`);
                bookmarkId = detailJson?.body?.bookmarkData?.id ? String(detailJson.body.bookmarkData.id) : '';
            }
            if (!bookmarkId) {
                illustCache.delete(id);
                return res.json({ ok: true, bookmarked: false });
            }

            let { resp, json } = await callBookmarkApi(
                token,
                'https://www.pixiv.net/ajax/illusts/bookmarks/delete',
                { bookmark_id: bookmarkId },
                true,
            );
            if (resp.status === 403 || json?.error) {
                token = await ensureCsrfToken(true, id);
                if (token) {
                    ({ resp, json } = await callBookmarkApi(
                        token,
                        'https://www.pixiv.net/ajax/illusts/bookmarks/delete',
                        { bookmark_id: bookmarkId },
                        true,
                    ));
                }
            }
            if (!resp.ok || json?.error) {
                return res.status(502).json({ ok: false, error: json?.message || `Pixiv HTTP ${resp.status}` });
            }
            illustCache.delete(id);
            return res.json({ ok: true, bookmarked: false });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || 'Pixiv 收藏操作失败' });
        }
    });

    async function resolveCurrentUser() {
        if (!userPhpSessId) return null;

        let ajaxErr = null;
        // 优先从 PHPSESSID 前缀 (uid_token) 直接调 JSON 接口校验，避开首页 HTML 波动
        const uidMatch = userPhpSessId.match(/^(\d+)_/);
        if (uidMatch) {
            const uid = uidMatch[1];
            try {
                // 请求私人关注接口以确认 Cookie 真正有效且已登录
                const authCheck = await pixivFetchJson(
                    `https://www.pixiv.net/ajax/user/${uid}/following?offset=0&limit=1&rest=hide&lang=zh`,
                );
                if (authCheck && !authCheck.error) {
                    const userJson = await pixivFetchJson(`https://www.pixiv.net/ajax/user/${uid}?full=1&lang=zh`);
                    const b = userJson?.body;
                    cachedUserId = uid;
                    return {
                        id: uid,
                        name: String(b?.name || `User ${uid}`),
                        profileImg: String(b?.imageBig || b?.image || ''),
                        premium: Boolean(b?.premium),
                        xRestrict: 0,
                    };
                }
            } catch (err) {
                if (err?.isNetworkError) {
                    throw err;
                }
                // Pixiv JSON 接口明确返回了鉴权失败或用户不存在，说明网络通畅但 Cookie 无效/已过期，不再回退易触发 Cloudflare 的 HTML 首页
                if (err?.isPixivAuthError || err?.httpStatus === 404) {
                    return null;
                }
                ajaxErr = err;
                console.warn('[pixiv-proxy] resolveCurrentUser ajax check failed:', err?.message || err);
            }
        }

        let resp;
        try {
            resp = await fetch('https://www.pixiv.net/', {
                headers: buildPixivHeaders('text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'),
                signal: AbortSignal.timeout(12000),
            });
        } catch (err) {
            throw new Error(formatPixivNetworkError(err));
        }
        const html = await resp.text();
        const isCfChallenge = resp.headers.get('cf-mitigated') === 'challenge'
            || /Just a moment|cf-browser-verification|challenge-platform/i.test(html);
        if (isCfChallenge || resp.status === 403) {
            throw new Error(`Pixiv 请求被 Cloudflare/风控拦截 (HTTP ${resp.status})，请开启代理 TUN 模式或更换节点`);
        }
        if (!resp.ok) {
            throw new Error(`Pixiv 首页请求失败 (HTTP ${resp.status})`);
        }
        const meta = parseMetaGlobalData(html);
        if (!meta && ajaxErr) {
            throw new Error(`无法解析 Pixiv 登录信息（${ajaxErr?.message || '网络或风控异常'}）`);
        }
        const u = meta?.userData;
        if (!u || !u.id) return null;
        cachedUserId = String(u.id);
        return {
            id: String(u.id),
            name: String(u.name || ''),
            profileImg: String(u.profileImg || ''),
            premium: Boolean(u.premium),
            xRestrict: Number(u.xRestrict || 0),
        };
    }

    // 拉取当前 Pixiv 登录账号信息（昵称、头像、会员状态）
    router.get('/account', async (_req, res) => {
        if (!userPhpSessId) {
            return res.json({ ok: true, isLogin: false });
        }
        try {
            const user = await resolveCurrentUser();
            if (!user) {
                const formatBad = !/^\d+_.+/.test(userPhpSessId);
                const reason = formatBad
                    ? 'Cookie 格式异常（请填写 PHPSESSID 的值，形如 数字_字符串）或已失效'
                    : 'Cookie 已失效或未登录';
                return res.json({ ok: true, isLogin: false, reason });
            }
            if (!cachedCsrfToken) {
                ensureCsrfToken(false).catch(() => {});
            }
            res.json({ ok: true, isLogin: true, user });
        } catch (err) {
            console.warn('[pixiv-proxy] /account failed:', err?.message || err);
            res.status(502).json({ ok: false, error: err?.message || 'Failed to fetch account info' });
        }
    });

    // 获取当前账号关注的画师列表
    router.get('/following', async (req, res) => {
        if (!userPhpSessId) {
            return res.status(401).json({ ok: false, error: '请先配置并保存 Pixiv Cookie' });
        }
        try {
            if (!cachedUserId) {
                const user = await resolveCurrentUser();
                if (!user) {
                    return res.status(401).json({ ok: false, error: 'Cookie 已失效或未登录' });
                }
            }
            const offset = Math.max(0, Number(req.query.offset) || 0);
            const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 48));
            const rest = req.query.rest === 'hide' ? 'hide' : 'show';

            const qs = new URLSearchParams({
                offset: String(offset),
                limit: String(limit),
                rest,
                tag: '',
                acceptingRequests: '0',
                lang: 'zh',
            });
            const json = await pixivFetchJson(
                `https://www.pixiv.net/ajax/user/${encodeURIComponent(cachedUserId)}/following?${qs.toString()}`,
            );
            const users = (Array.isArray(json?.body?.users) ? json.body.users : []).map((u) => {
                const uid = String(u.userId || '');
                const cachedHas = artistHasIllustCache.get(uid);
                return {
                    userId: uid,
                    userName: String(u.userName || ''),
                    profileImageUrl: String(u.profileImageUrl || ''),
                    hasIllusts: typeof cachedHas === 'boolean' ? cachedHas : true,
                };
            }).filter((u) => u.userId);

            res.json({
                ok: true,
                total: Number(json?.body?.total || users.length),
                users,
            });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || 'Failed to fetch following list' });
        }
    });

    // 获取已关注画师的最新作品列表
    router.get('/following/latest', async (req, res) => {
        if (!userPhpSessId) {
            return res.status(401).json({ ok: false, error: '请先配置并保存 Pixiv Cookie' });
        }
        try {
            const p = Math.max(1, Number(req.query.p) || 1);
            const mode = ['safe', 'r18', 'all'].includes(req.query.mode) ? req.query.mode : 'all';
            const json = await pixivFetchJson(
                `https://www.pixiv.net/ajax/follow_latest/illust?p=${p}&mode=${encodeURIComponent(mode)}&lang=zh`,
            );
            const rawList = Array.isArray(json?.body?.thumbnails?.illust) ? json.body.thumbnails.illust : [];
            const items = rawList
                .filter((item) => item && !item.isAdContainer && item.id)
                .filter((item) => {
                    const x = Number(item.xRestrict || 0);
                    if (mode === 'safe') return x === 0;
                    if (mode === 'r18') return x >= 1;
                    return true;
                })
                .map((item) => ({
                    id: String(item.id),
                    title: String(item.title || ''),
                    userId: String(item.userId || ''),
                    userName: String(item.userName || ''),
                    thumb: String(item.url || ''),
                    tags: Array.isArray(item.tags) ? item.tags : [],
                    xRestrict: Number(item.xRestrict || 0),
                    aiType: Number(item.aiType || 0),
                    illustType: Number(item.illustType || 0),
                    width: Number(item.width || 0),
                    height: Number(item.height || 0),
                    pageCount: Number(item.pageCount || 1),
                    isBookmarked: Boolean(item.bookmarkData?.id),
                    bookmarkId: item.bookmarkData?.id ? String(item.bookmarkData.id) : '',
                }));
            res.json({ ok: true, items });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || 'Failed to fetch following latest illusts' });
        }
    });

    // 批量检测指定用户 ID 列表中哪些是无插画/漫画作品的作者（如纯写小说作者）
    router.post('/following/check-illusts', async (req, res) => {
        try {
            const rawIds = Array.isArray(req.body?.userIds) ? req.body.userIds : [];
            const ids = [...new Set(rawIds.map((id) => String(id || '').replace(/\D/g, '')).filter(Boolean))].slice(0, 120);
            const result = {};
            const toCheck = [];
            for (const uid of ids) {
                if (artistHasIllustCache.has(uid)) {
                    result[uid] = artistHasIllustCache.get(uid);
                } else {
                    toCheck.push(uid);
                }
            }

            const CONCURRENCY = 6;
            for (let i = 0; i < toCheck.length; i += CONCURRENCY) {
                const batch = toCheck.slice(i, i + CONCURRENCY);
                await Promise.all(batch.map(async (uid) => {
                    try {
                        const profJson = await pixivFetchJson(
                            `https://www.pixiv.net/ajax/user/${encodeURIComponent(uid)}/profile/all?lang=zh`,
                        );
                        const b = profJson?.body || {};
                        const illustCount = b.illusts && typeof b.illusts === 'object' ? Object.keys(b.illusts).length : 0;
                        const mangaCount = b.manga && typeof b.manga === 'object' ? Object.keys(b.manga).length : 0;
                        const has = (illustCount + mangaCount) > 0;
                        artistHasIllustCache.set(uid, has);
                        result[uid] = has;
                    } catch {
                        result[uid] = true;
                    }
                }));
            }

            res.json({ ok: true, hasIllustsMap: result });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || 'Failed to check artist illusts' });
        }
    });

    // 获取指定画师的作品列表
    router.get('/artist/:id/illusts', async (req, res) => {
        try {
            const artistId = String(req.params.id || '').replace(/\D/g, '');
            if (!artistId) {
                return res.status(400).json({ ok: false, error: 'Invalid artist id' });
            }
            const page = Math.max(1, Number(req.query.p) || 1);
            const pageSize = 24;
            const mode = ['safe', 'r18', 'all'].includes(req.query.mode) ? req.query.mode : 'safe';

            let allIds = artistAllCache.get(artistId)?.ids;
            if (!allIds || Date.now() >= artistAllCache.get(artistId).expiresAt) {
                const profileJson = await pixivFetchJson(`https://www.pixiv.net/ajax/user/${artistId}/profile/all?lang=zh`);
                const illustObj = profileJson?.body?.illusts || {};
                const mangaObj = profileJson?.body?.manga || {};
                allIds = [...Object.keys(illustObj), ...Object.keys(mangaObj)]
                    .map((id) => Number(id))
                    .filter((id) => Number.isFinite(id) && id > 0)
                    .sort((a, b) => b - a)
                    .map(String);

                cleanupCache(artistAllCache);
                artistAllCache.set(artistId, { ids: allIds, expiresAt: Date.now() + ILLUST_TTL_MS });
            }

            const start = (page - 1) * pageSize;
            const slice = allIds.slice(start, start + pageSize);
            if (!slice.length) {
                return res.json({ ok: true, items: [], total: allIds.length });
            }

            const qs = new URLSearchParams({
                work_category: 'illustManga',
                is_first_page: page === 1 ? '1' : '0',
                lang: 'zh',
            });
            for (const id of slice) {
                qs.append('ids[]', id);
            }

            const worksJson = await pixivFetchJson(
                `https://www.pixiv.net/ajax/user/${artistId}/profile/illusts?${qs.toString()}`,
            );
            const worksMap = worksJson?.body?.works || {};
            const items = slice
                .map((id) => worksMap[id])
                .filter((item) => item && item.id)
                .filter((item) => {
                    const x = Number(item.xRestrict || 0);
                    if (mode === 'safe') return x === 0;
                    if (mode === 'r18') return x >= 1;
                    return true;
                })
                .map((item) => ({
                    id: String(item.id),
                    title: String(item.title || ''),
                    userId: String(item.userId || artistId),
                    userName: String(item.userName || ''),
                    thumb: String(item.url || ''),
                    tags: Array.isArray(item.tags) ? item.tags : [],
                    xRestrict: Number(item.xRestrict || 0),
                    aiType: Number(item.aiType || 0),
                    illustType: Number(item.illustType || 0),
                    width: Number(item.width || 0),
                    height: Number(item.height || 0),
                    pageCount: Number(item.pageCount || 1),
                    isBookmarked: Boolean(item.bookmarkData?.id),
                    bookmarkId: item.bookmarkData?.id ? String(item.bookmarkData.id) : '',
                }));

            res.json({ ok: true, items, total: allIds.length });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || 'Failed to fetch artist illusts' });
        }
    });

    // 搜索画师接口（支持昵称关键词、UID 或画师主页链接）
    router.get('/search/users', async (req, res) => {
        try {
            const raw = String(req.query.nick || req.query.q || '').trim();
            if (!raw) {
                return res.status(400).json({ ok: false, error: 'Missing nick' });
            }
            const page = Math.max(1, Number(req.query.p) || 1);

            const uidMatch = raw.match(/^(\d{2,12})$/) || raw.match(/pixiv\.net\/(?:[a-z]{2}\/)?users\/(\d+)/i);
            if (uidMatch) {
                const uid = uidMatch[1];
                const uJson = await pixivFetchJson(`https://www.pixiv.net/ajax/user/${encodeURIComponent(uid)}?full=1&lang=zh`);
                const b = uJson?.body;
                if (!b?.userId) {
                    return res.json({ ok: true, users: [], total: 0 });
                }
                return res.json({
                    ok: true,
                    total: 1,
                    users: [{
                        userId: String(b.userId),
                        userName: String(b.name || `User ${uid}`),
                        profileImageUrl: String(b.imageBig || b.image || ''),
                        userComment: String(b.comment || ''),
                        isFollowed: Boolean(b.isFollowed),
                        illusts: [],
                    }],
                });
            }

            const qs = new URLSearchParams({
                nick: raw,
                s_mode: 's_usr',
                i: '1',
                p: String(page),
                lang: 'zh',
            });
            const json = await pixivFetchJson(`https://www.pixiv.net/ajax/search/users?${qs.toString()}`);
            const rawUsers = Array.isArray(json?.body?.users) ? json.body.users : [];
            const users = rawUsers
                .filter((u) => u && (u.userId || u.id))
                .map((u) => ({
                    userId: String(u.userId || u.id),
                    userName: String(u.userName || u.name || ''),
                    profileImageUrl: String(u.profileImageUrl || u.imageBig || u.image || ''),
                    userComment: String(u.userComment || u.comment || ''),
                    isFollowed: Boolean(u.isFollowed || u.following),
                    illusts: Array.isArray(u.illusts)
                        ? u.illusts.slice(0, 3).map((it) => ({
                            id: String(it?.id || ''),
                            thumb: String(it?.url || ''),
                            title: String(it?.title || ''),
                        })).filter((it) => it.id && it.thumb)
                        : [],
                }));

            res.json({
                ok: true,
                total: Number(json?.body?.total || users.length),
                users,
            });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || 'Failed to search users' });
        }
    });

    // 搜图接口：支持缓存、安全分级、以及非会员精品降级策略
    router.get('/search', async (req, res) => {
        try {
            const word = String(req.query.word || '').trim();
            if (!word) {
                return res.status(400).json({ ok: false, error: 'Missing word' });
            }

            const mode = ['safe', 'r18', 'all'].includes(req.query.mode) ? req.query.mode : 'safe';
            const order = req.query.order === 'popular_d' ? 'popular_d' : 'date_d';
            const sMode = ['s_tag', 's_tag_full', 's_tc'].includes(req.query.s_mode) ? req.query.s_mode : 's_tag';
            const page = Math.max(1, Number(req.query.p) || 1);
            const qualityBoost = req.query.quality === '1';
            const qualityTag = String(req.query.quality_tag || '1000users入り').trim() || '1000users入り';

            const runSearch = async (searchWord) => {
                const cacheKey = `${searchWord}|${mode}|${order}|${sMode}|${page}`;
                const cached = searchCache.get(cacheKey);
                if (cached && Date.now() < cached.expiresAt) {
                    return { items: cached.items, cached: true };
                }

                const qs = new URLSearchParams({
                    word: searchWord,
                    order,
                    mode,
                    p: String(page),
                    s_mode: sMode,
                    type: 'illust_and_ugoira',
                    lang: 'zh',
                });

                const apiUrl = `https://www.pixiv.net/ajax/search/artworks/${encodeURIComponent(searchWord)}?${qs.toString()}`;
                const json = await pixivFetchJson(apiUrl);
                const rawList = json?.body?.illustManga?.data || [];

                const items = rawList
                    .filter((item) => item && !item.isAdContainer && item.id)
                    .filter((item) => {
                        const x = Number(item.xRestrict || 0);
                        if (mode === 'safe') return x === 0;
                        if (mode === 'r18') return x >= 1;
                        return true;
                    })
                    .map((item) => ({
                        id: String(item.id),
                        title: String(item.title || ''),
                        userId: String(item.userId || ''),
                        userName: String(item.userName || ''),
                        thumb: String(item.url || ''),
                        tags: Array.isArray(item.tags) ? item.tags : [],
                        xRestrict: Number(item.xRestrict || 0),
                        aiType: Number(item.aiType || 0),
                        illustType: Number(item.illustType || 0),
                        width: Number(item.width || 0),
                        height: Number(item.height || 0),
                        pageCount: Number(item.pageCount || 1),
                        isBookmarked: Boolean(item.bookmarkData?.id),
                        bookmarkId: item.bookmarkData?.id ? String(item.bookmarkData.id) : '',
                    }));

                cleanupCache(searchCache);
                searchCache.set(cacheKey, { items, expiresAt: Date.now() + SEARCH_TTL_MS });
                return { items, cached: false };
            };

            // 开启精品优先且未显式带 users入り 时，并发请求高赞词与原词，避免串行降级翻倍耗时
            let result = null;
            let usedWord = word;
            if (qualityBoost && !/users入り/i.test(word)) {
                const boostedWord = `${word} ${qualityTag}`;
                const [boostedSettled, rawSettled] = await Promise.allSettled([
                    runSearch(boostedWord),
                    runSearch(word),
                ]);
                if (boostedSettled.status === 'fulfilled' && boostedSettled.value.items.length >= 3) {
                    const boosted = boostedSettled.value;
                    return res.json({ ok: true, boosted: true, cached: boosted.cached, usedWord: boostedWord, items: boosted.items });
                }
                if (rawSettled.status === 'fulfilled') {
                    result = rawSettled.value;
                } else if (boostedSettled.status === 'fulfilled') {
                    result = boostedSettled.value;
                    usedWord = boostedWord;
                } else {
                    throw rawSettled.reason || boostedSettled.reason;
                }
            } else {
                result = await runSearch(word);
            }

            // 多标签精准匹配不足时，自动逐步放宽词数避免返回 0 结果
            if (result.items.length < 2) {
                const tokens = word.split(/\s+/).filter(Boolean);
                if (tokens.length > 3) {
                    const relaxed3 = tokens.slice(0, 3).join(' ');
                    const relaxed2 = tokens.slice(0, 2).join(' ');
                    const [r3Settled, r2Settled] = await Promise.allSettled([
                        runSearch(relaxed3),
                        runSearch(relaxed2),
                    ]);
                    if (r3Settled.status === 'fulfilled' && r3Settled.value.items.length > result.items.length) {
                        result = r3Settled.value;
                        usedWord = relaxed3;
                    }
                    if (result.items.length < 2 && r2Settled.status === 'fulfilled' && r2Settled.value.items.length > result.items.length) {
                        result = r2Settled.value;
                        usedWord = relaxed2;
                    }
                } else if (tokens.length > 2) {
                    const relaxed2 = tokens.slice(0, 2).join(' ');
                    const r2 = await runSearch(relaxed2);
                    if (r2.items.length > result.items.length) {
                        result = r2;
                        usedWord = relaxed2;
                    }
                }
            }

            res.json({ ok: true, boosted: false, cached: result.cached, usedWord, items: result.items });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || 'Pixiv search failed' });
        }
    });

    // 获取网站上已收藏的标签列表
    router.get('/bookmark/tags', async (_req, res) => {
        if (!userPhpSessId) {
            return res.status(401).json({ ok: false, error: '请先配置并保存 Pixiv Cookie' });
        }
        try {
            if (!cachedUserId) {
                const user = await resolveCurrentUser();
                if (!user) {
                    return res.status(401).json({ ok: false, error: 'Cookie 已失效或未登录' });
                }
            }
            const json = await pixivFetchJson(
                `https://www.pixiv.net/ajax/user/${encodeURIComponent(cachedUserId)}/illusts/bookmark/tags?lang=zh`,
            );
            const pub = Array.isArray(json?.body?.public) ? json.body.public : [];
            const priv = Array.isArray(json?.body?.private) ? json.body.private : [];
            const map = new Map();
            for (const entry of [...pub, ...priv]) {
                const tag = String(entry?.tag || '').trim();
                if (!tag || tag === '未分類' || tag === '未分类') continue;
                map.set(tag, (map.get(tag) || 0) + Number(entry?.cnt || 0));
            }
            const tags = [...map.entries()]
                .map(([tag, count]) => ({ tag, count, isWorkTag: false }))
                .sort((a, b) => b.count - a.count);

            // 若用户未在 Pixiv 网页端手动分类收藏标签，自动从最近喜欢/收藏作品中聚合高频标签
            if (tags.length === 0) {
                const bmJson = await pixivFetchJson(
                    `https://www.pixiv.net/ajax/user/${encodeURIComponent(cachedUserId)}/illusts/bookmarks?tag=&offset=0&limit=48&rest=show&lang=zh`,
                );
                let works = Array.isArray(bmJson?.body?.works) ? bmJson.body.works : [];
                if (works.length === 0) {
                    const bmHideJson = await pixivFetchJson(
                        `https://www.pixiv.net/ajax/user/${encodeURIComponent(cachedUserId)}/illusts/bookmarks?tag=&offset=0&limit=48&rest=hide&lang=zh`,
                    ).catch(() => null);
                    works = Array.isArray(bmHideJson?.body?.works) ? bmHideJson.body.works : [];
                }
                const workTagMap = new Map();
                for (const w of works) {
                    const wTags = Array.isArray(w?.tags) ? w.tags : [];
                    for (const t of wTags) {
                        const clean = String(t || '').trim();
                        if (!clean || /^R-18/i.test(clean)) continue;
                        workTagMap.set(clean, (workTagMap.get(clean) || 0) + 1);
                    }
                }
                const fallbackTags = [...workTagMap.entries()]
                    .map(([tag, count]) => ({ tag, count, isWorkTag: true }))
                    .sort((a, b) => b.count - a.count)
                    .slice(0, 40);
                return res.json({ ok: true, source: 'works', tags: fallbackTags });
            }

            res.json({ ok: true, source: 'bookmark_tags', tags });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || 'Failed to fetch bookmark tags' });
        }
    });

    // 按标签获取网站收藏夹作品
    router.get('/bookmarks', async (req, res) => {
        if (!userPhpSessId) {
            return res.status(401).json({ ok: false, error: '请先配置并保存 Pixiv Cookie' });
        }
        try {
            if (!cachedUserId) {
                const user = await resolveCurrentUser();
                if (!user) {
                    return res.status(401).json({ ok: false, error: 'Cookie 已失效或未登录' });
                }
            }
            const tag = String(req.query.tag || '').trim();
            const isWorkTag = req.query.work_tag === '1';
            const page = Math.max(1, Number(req.query.p) || 1);
            const limit = 24;
            const offset = (page - 1) * limit;
            const mode = ['safe', 'r18', 'all'].includes(req.query.mode) ? req.query.mode : 'all';

            let works = [];
            let total = 0;

            if (!tag || !isWorkTag) {
                const qs = new URLSearchParams({
                    tag,
                    offset: String(offset),
                    limit: String(limit),
                    rest: 'show',
                    lang: 'zh',
                });
                const json = await pixivFetchJson(
                    `https://www.pixiv.net/ajax/user/${encodeURIComponent(cachedUserId)}/illusts/bookmarks?${qs.toString()}`,
                );
                works = Array.isArray(json?.body?.works) ? json.body.works : [];
                total = Number(json?.body?.total || works.length);
            }

            // 若按收藏夹分类未命中（用户未手动分类，标签来自作品自身 Tag），回退拉取全部收藏并在本地按作品 Tag 过滤
            if (tag && works.length === 0) {
                const qsAll = new URLSearchParams({
                    tag: '',
                    offset: String((page - 1) * 100),
                    limit: '100',
                    rest: 'show',
                    lang: 'zh',
                });
                const jsonAll = await pixivFetchJson(
                    `https://www.pixiv.net/ajax/user/${encodeURIComponent(cachedUserId)}/illusts/bookmarks?${qsAll.toString()}`,
                );
                const allWorks = Array.isArray(jsonAll?.body?.works) ? jsonAll.body.works : [];
                const targetLower = tag.toLowerCase();
                works = allWorks.filter((w) =>
                    Array.isArray(w?.tags) && w.tags.some((t) => String(t || '').trim().toLowerCase() === targetLower),
                );
                total = works.length;
            }

            const items = works
                .filter((item) => item && item.id)
                .filter((item) => {
                    const x = Number(item.xRestrict || 0);
                    if (mode === 'safe') return x === 0;
                    if (mode === 'r18') return x >= 1;
                    return true;
                })
                .map((item) => ({
                    id: String(item.id),
                    title: String(item.title || ''),
                    userId: String(item.userId || ''),
                    userName: String(item.userName || ''),
                    thumb: String(item.url || ''),
                    tags: Array.isArray(item.tags) ? item.tags : [],
                    xRestrict: Number(item.xRestrict || 0),
                    aiType: Number(item.aiType || 0),
                    illustType: Number(item.illustType || 0),
                    width: Number(item.width || 0),
                    height: Number(item.height || 0),
                    pageCount: Number(item.pageCount || 1),
                    isBookmarked: true,
                    bookmarkId: item.bookmarkData?.id ? String(item.bookmarkData.id) : '',
                }));

            res.json({ ok: true, total, items });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || 'Failed to fetch bookmarks' });
        }
    });

    // 发现页个性化推荐接口（复刻 Pixiv /discovery）
    router.get('/discovery', async (req, res) => {
        try {
            const mode = ['safe', 'r18', 'all'].includes(req.query.mode) ? req.query.mode : 'safe';
            const limit = Math.min(100, Math.max(12, Number(req.query.limit) || 48));
            const qs = new URLSearchParams({
                mode,
                limit: String(limit),
                lang: 'zh',
            });
            const json = await pixivFetchJson(`https://www.pixiv.net/ajax/illust/discovery?${qs.toString()}`);
            const rawList = Array.isArray(json?.body?.illusts) ? json.body.illusts : [];
            const items = rawList
                .filter((item) => item && !item.isAdContainer && item.id)
                .filter((item) => {
                    const x = Number(item.xRestrict || 0);
                    if (mode === 'safe') return x === 0;
                    if (mode === 'r18') return x >= 1;
                    return true;
                })
                .map((item) => ({
                    id: String(item.id),
                    title: String(item.title || ''),
                    userId: String(item.userId || ''),
                    userName: String(item.userName || ''),
                    thumb: String(item.url || ''),
                    tags: Array.isArray(item.tags) ? item.tags : [],
                    xRestrict: Number(item.xRestrict || 0),
                    aiType: Number(item.aiType || 0),
                    illustType: Number(item.illustType || 0),
                    width: Number(item.width || 0),
                    height: Number(item.height || 0),
                    pageCount: Number(item.pageCount || 1),
                    isBookmarked: Boolean(item.bookmarkData?.id),
                    bookmarkId: item.bookmarkData?.id ? String(item.bookmarkData.id) : '',
                }));

            res.json({ ok: true, items });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || 'Failed to fetch discovery' });
        }
    });

    // 排行榜接口（用于刷图抽屉）
    router.get('/ranking', async (req, res) => {
        try {
            const allowedModes = new Set(['daily', 'weekly', 'monthly', 'rookie', 'daily_r18', 'weekly_r18']);
            const mode = allowedModes.has(req.query.mode) ? req.query.mode : 'daily';
            const page = Math.max(1, Number(req.query.p) || 1);

            const cacheKey = `${mode}|${page}`;
            const cached = rankingCache.get(cacheKey);
            if (cached && Date.now() < cached.expiresAt) {
                return res.json({ ok: true, cached: true, items: cached.items });
            }

            const qs = new URLSearchParams({
                mode,
                content: 'illust',
                p: String(page),
                format: 'json',
            });
            const json = await pixivFetchJson(`https://www.pixiv.net/ranking.php?${qs.toString()}`);
            const contents = Array.isArray(json?.contents) ? json.contents : [];

            const items = contents.map((item) => ({
                id: String(item.illust_id),
                title: String(item.title || ''),
                userId: String(item.user_id || ''),
                userName: String(item.user_name || ''),
                thumb: String(item.url || ''),
                tags: Array.isArray(item.tags) ? item.tags : [],
                rank: Number(item.rank || 0),
                aiType: Number(item.ai_type || (item.illust_content_type?.ai ? 2 : 0)),
                illustType: Number(item.illust_type ?? 0),
                width: Number(item.width || 0),
                height: Number(item.height || 0),
                pageCount: Number(item.illust_page_count || 1),
            }));

            cleanupCache(rankingCache);
            rankingCache.set(cacheKey, { items, expiresAt: Date.now() + RANKING_TTL_MS });
            res.json({ ok: true, cached: false, items });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || 'Pixiv ranking failed' });
        }
    });

    // 获取单张作品的高清图地址
    router.get('/illust/:id', async (req, res) => {
        try {
            const id = String(req.params.id || '').replace(/\D/g, '');
            if (!id) {
                return res.status(400).json({ ok: false, error: 'Invalid illust id' });
            }

            const cached = illustCache.get(id);
            if (cached && Date.now() < cached.expiresAt) {
                return res.json({ ok: true, cached: true, illust: cached.data });
            }

            const json = await pixivFetchJson(`https://www.pixiv.net/ajax/illust/${id}?lang=zh`);
            const body = json?.body;
            if (!body) {
                throw new Error('Illust not found');
            }

            const tags = (body.tags?.tags || []).map((t) => t.tag).filter(Boolean);
            const data = {
                id: String(body.illustId || id),
                title: String(body.illustTitle || ''),
                userName: String(body.userName || ''),
                userId: String(body.userId || ''),
                xRestrict: Number(body.xRestrict || 0),
                aiType: Number(body.aiType || 0),
                illustType: Number(body.illustType || 0),
                pageCount: Number(body.pageCount || 1),
                tags,
                urls: {
                    thumb: body.urls?.thumb || '',
                    small: body.urls?.small || '',
                    regular: body.urls?.regular || '',
                    original: body.urls?.original || '',
                },
                bookmarkCount: Number(body.bookmarkCount || 0),
                likeCount: Number(body.likeCount || 0),
                isBookmarked: Boolean(body.bookmarkData?.id),
                bookmarkId: body.bookmarkData?.id ? String(body.bookmarkData.id) : '',
            };

            cleanupCache(illustCache);
            illustCache.set(id, { data, expiresAt: Date.now() + ILLUST_TTL_MS });

            res.json({ ok: true, cached: false, illust: data });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || 'Failed to fetch illust detail' });
        }
    });

    // 批量获取作品点赞/收藏统计（用于最低点赞数过滤，复用 illustCache）
    router.post('/illusts/stats', async (req, res) => {
        try {
            const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
            const ids = [...new Set(rawIds.map((v) => String(v || '').replace(/\D/g, '')).filter(Boolean))].slice(0, 40);
            const statsMap = {};
            const toFetch = [];

            for (const id of ids) {
                const cached = illustCache.get(id);
                if (cached && Date.now() < cached.expiresAt && cached.data) {
                    statsMap[id] = {
                        likeCount: Number(cached.data.likeCount || 0),
                        bookmarkCount: Number(cached.data.bookmarkCount || 0),
                    };
                } else {
                    toFetch.push(id);
                }
            }

            const concurrency = 6;
            for (let i = 0; i < toFetch.length; i += concurrency) {
                const batch = toFetch.slice(i, i + concurrency);
                await Promise.all(batch.map(async (id) => {
                    try {
                        const json = await pixivFetchJson(`https://www.pixiv.net/ajax/illust/${id}?lang=zh`);
                        const body = json?.body;
                        if (!body) return;
                        const tags = (body.tags?.tags || []).map((t) => t.tag).filter(Boolean);
                        const data = {
                            id: String(body.illustId || id),
                            title: String(body.illustTitle || ''),
                            userName: String(body.userName || ''),
                            userId: String(body.userId || ''),
                            xRestrict: Number(body.xRestrict || 0),
                            aiType: Number(body.aiType || 0),
                            illustType: Number(body.illustType || 0),
                            pageCount: Number(body.pageCount || 1),
                            tags,
                            urls: {
                                thumb: body.urls?.thumb || '',
                                small: body.urls?.small || '',
                                regular: body.urls?.regular || '',
                                original: body.urls?.original || '',
                            },
                            bookmarkCount: Number(body.bookmarkCount || 0),
                            likeCount: Number(body.likeCount || 0),
                            isBookmarked: Boolean(body.bookmarkData?.id),
                            bookmarkId: body.bookmarkData?.id ? String(body.bookmarkData.id) : '',
                        };
                        cleanupCache(illustCache);
                        illustCache.set(id, { data, expiresAt: Date.now() + ILLUST_TTL_MS });
                        statsMap[id] = {
                            likeCount: data.likeCount,
                            bookmarkCount: data.bookmarkCount,
                        };
                    } catch {
                        // ignore single illust failure
                    }
                }));
            }

            res.json({ ok: true, statsMap });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || 'Failed to fetch illust stats' });
        }
    });

    // 获取多页作品的全部页面 URL
    router.get('/illust/:id/pages', async (req, res) => {
        try {
            const id = String(req.params.id || '').replace(/\D/g, '');
            if (!id) {
                return res.status(400).json({ ok: false, error: 'Invalid illust id' });
            }

            const cached = pagesCache.get(id);
            if (cached && Date.now() < cached.expiresAt) {
                return res.json({ ok: true, cached: true, pages: cached.pages });
            }

            const json = await pixivFetchJson(`https://www.pixiv.net/ajax/illust/${id}/pages?lang=zh`);
            const pages = (Array.isArray(json?.body) ? json.body : []).map((p) => ({
                regular: p?.urls?.regular || '',
                small: p?.urls?.small || '',
                original: p?.urls?.original || '',
            }));

            cleanupCache(pagesCache);
            pagesCache.set(id, { pages, expiresAt: Date.now() + ILLUST_TTL_MS });
            res.json({ ok: true, cached: false, pages });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || 'Failed to fetch illust pages' });
        }
    });

    // 获取动图 (Ugoira) 帧序列与延迟
    router.get('/illust/:id/ugoira', async (req, res) => {
        try {
            const id = String(req.params.id || '').replace(/\D/g, '');
            if (!id) {
                return res.status(400).json({ ok: false, error: 'Invalid illust id' });
            }

            const cached = ugoiraCache.get(id);
            if (cached && Date.now() < cached.expiresAt) {
                return res.json({ ok: true, cached: true, frames: cached.frames });
            }

            const metaJson = await pixivFetchJson(`https://www.pixiv.net/ajax/illust/${id}/ugoira_meta?lang=zh`);
            const body = metaJson?.body;
            const zipUrl = body?.src || body?.originalSrc;
            const metaFrames = Array.isArray(body?.frames) ? body.frames : [];
            if (!zipUrl || !metaFrames.length) {
                throw new Error('Not a valid ugoira artwork');
            }

            const zipResp = await fetch(zipUrl, {
                headers: {
                    'User-Agent': USER_AGENT,
                    Referer: REFERER,
                },
            });
            if (!zipResp.ok) {
                throw new Error(`Ugoira ZIP HTTP ${zipResp.status}`);
            }
            const zipBuf = Buffer.from(await zipResp.arrayBuffer());
            const entries = extractZipEntries(zipBuf);

            const frames = metaFrames
                .map((f) => {
                    const raw = entries.get(f.file);
                    if (!raw) return null;
                    const mime = f.file.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
                    return {
                        dataUrl: `data:${mime};base64,${raw.toString('base64')}`,
                        delay: Math.max(20, Number(f.delay) || 100),
                    };
                })
                .filter(Boolean);

            cleanupCache(ugoiraCache);
            ugoiraCache.set(id, { frames, expiresAt: Date.now() + ILLUST_TTL_MS });
            res.json({ ok: true, cached: false, frames });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || 'Failed to fetch ugoira' });
        }
    });

    // 相似作品推荐接口
    router.get('/illust/:id/recommend', async (req, res) => {
        try {
            const id = String(req.params.id || '').replace(/\D/g, '');
            if (!id) {
                return res.status(400).json({ ok: false, error: 'Invalid illust id' });
            }
            const mode = ['safe', 'r18', 'all'].includes(req.query.mode) ? req.query.mode : 'safe';
            const limit = Math.min(48, Math.max(6, Number(req.query.limit) || 24));
            const json = await pixivFetchJson(
                `https://www.pixiv.net/ajax/illust/${id}/recommend/init?limit=${limit}&lang=zh`,
            );
            const rawList = Array.isArray(json?.body?.illusts) ? json.body.illusts : [];
            const items = rawList
                .filter((item) => item && !item.isAdContainer && item.id)
                .filter((item) => {
                    const x = Number(item.xRestrict || 0);
                    if (mode === 'safe') return x === 0;
                    if (mode === 'r18') return x >= 1;
                    return true;
                })
                .map((item) => ({
                    id: String(item.id),
                    title: String(item.title || ''),
                    userId: String(item.userId || ''),
                    userName: String(item.userName || ''),
                    thumb: String(item.url || ''),
                    tags: Array.isArray(item.tags) ? item.tags : [],
                    xRestrict: Number(item.xRestrict || 0),
                    aiType: Number(item.aiType || 0),
                    illustType: Number(item.illustType || 0),
                    width: Number(item.width || 0),
                    height: Number(item.height || 0),
                    pageCount: Number(item.pageCount || 1),
                    isBookmarked: Boolean(item.bookmarkData?.id),
                    bookmarkId: item.bookmarkData?.id ? String(item.bookmarkData.id) : '',
                }));

            res.json({ ok: true, items });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || 'Failed to fetch recommendations' });
        }
    });

    // 关注 / 取消关注画师接口
    router.post('/user/:id/follow', async (req, res) => {
        if (!userPhpSessId) {
            return res.status(401).json({ ok: false, error: '请先配置并保存 Pixiv Cookie' });
        }
        const targetId = String(req.params.id || '').replace(/\D/g, '');
        if (!targetId) {
            return res.status(400).json({ ok: false, error: 'Invalid user id' });
        }
        const action = req.body?.action === 'remove' ? 'remove' : 'add';

        const extractHtmlErrorText = (html) => {
            if (!html) return '';
            const bodyMatch = String(html).match(/<body[^>]*>([\s\S]*?)<\/body>/i);
            const target = bodyMatch ? bodyMatch[1] : String(html);
            const cleaned = target
                .replace(/<script[\s\S]*?<\/script>/gi, ' ')
                .replace(/<style[\s\S]*?<\/style>/gi, ' ')
                .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
                .replace(/<[^>]+>/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();
            return cleaned.slice(0, 140);
        };

        const checkIsFollowed = async () => {
            try {
                const infoJson = await pixivFetchJson(`https://www.pixiv.net/ajax/user/${encodeURIComponent(targetId)}?lang=zh`);
                return Boolean(infoJson?.body?.isFollowed);
            } catch {
                return null;
            }
        };

        const sendTouchFollow = async (token) => {
            const form = new FormData();
            form.append('mode', 'add_bookmark_user');
            form.append('restrict', '0');
            form.append('user_id', targetId);
            const resp = await fetch('https://www.pixiv.net/touch/ajax_api/ajax_api.php', {
                method: 'POST',
                headers: {
                    ...buildPixivHeaders('*/*'),
                    Origin: 'https://www.pixiv.net',
                    Referer: `https://www.pixiv.net/users/${targetId}`,
                    'x-csrf-token': token,
                },
                body: form,
            });
            const text = await resp.text();
            let json = null;
            try {
                json = JSON.parse(text);
            } catch {
                // non-json response
            }
            return { resp, json, text };
        };

        const sendFollow = async (token, { includeTt = false, formatJson = true, referer = '', extraCookie = '', overrideParams = null } = {}) => {
            const endpoint = action === 'add'
                ? 'https://www.pixiv.net/bookmark_add.php'
                : 'https://www.pixiv.net/rpc_group_setting.php';
            const rawParams = overrideParams
                ? { ...overrideParams }
                : (action === 'add'
                    ? {
                        mode: 'add',
                        type: 'user',
                        user_id: targetId,
                        tag: '',
                        restrict: '0',
                    }
                    : {
                        mode: 'del',
                        type: 'bookuser',
                        id: targetId,
                    });
            if (action === 'add' && formatJson && !overrideParams) {
                rawParams.format = 'json';
            }
            if (includeTt && token && !rawParams.tt) {
                rawParams.tt = token;
            }
            const params = new URLSearchParams(rawParams);
            const reqHeaders = {
                ...buildPixivHeaders(formatJson ? 'application/json, text/plain, */*' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'),
                'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
                'x-csrf-token': token,
            };
            if (referer) {
                reqHeaders.Referer = referer;
            }
            if (extraCookie && reqHeaders.Cookie) {
                reqHeaders.Cookie = `${reqHeaders.Cookie}; ${extraCookie}`;
            }
            const resp = await fetch(endpoint, {
                method: 'POST',
                headers: reqHeaders,
                body: params.toString(),
                redirect: formatJson ? 'follow' : 'manual',
            });
            const text = await resp.text();
            let json = null;
            try {
                json = JSON.parse(text);
            } catch {
                // some endpoints return empty/ok text or HTML
            }
            return { resp, json, text };
        };

        try {
            if (!cachedUserId) {
                await resolveCurrentUser().catch(() => null);
            }
            if (action === 'add') {
                const already = await checkIsFollowed();
                if (already === true) {
                    return res.json({ ok: true, following: true });
                }
            }

            let token = await ensureCsrfToken(false, '', targetId);
            if (!token) {
                return res.status(401).json({ ok: false, error: '无法获取 Pixiv CSRF Token，请检查 Cookie' });
            }

            if (action === 'add') {
                let { resp, json, text } = await sendTouchFollow(token);
                if (!resp.ok || json?.error) {
                    const freshToken = await ensureCsrfToken(true, '', targetId);
                    if (freshToken) {
                        token = freshToken;
                        ({ resp, json, text } = await sendTouchFollow(token));
                    }
                }
                if (resp.ok && !json?.error) {
                    return res.json({ ok: true, following: true });
                }
                console.warn(`[pixiv-proxy] touch/ajax_api follow failed HTTP ${resp.status}:`, text.slice(0, 400));
            }

            let { resp, json, text } = await sendFollow(token, { includeTt: false, formatJson: true });
            if (!resp.ok || json?.error || (text && text.trim().startsWith('<'))) {
                const freshToken = await ensureCsrfToken(true, '', targetId);
                if (freshToken) {
                    token = freshToken;
                    ({ resp, json, text } = await sendFollow(token, { includeTt: false, formatJson: true }));
                }
            }

            if (!resp.ok || json?.error || (text && text.trim().startsWith('<'))) {
                // 从传统 bookmark_add.php 页面抓取表单 tt 与临时 Cookie，再分别尝试 JSON 与传统表单提交
                try {
                    const pageUrl = `https://www.pixiv.net/bookmark_add.php?type=user&user_id=${encodeURIComponent(targetId)}`;
                    const pageResp = await fetch(pageUrl, {
                        headers: buildPixivHeaders('text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'),
                    });
                    const setCookies = typeof pageResp.headers.getSetCookie === 'function'
                        ? pageResp.headers.getSetCookie().map((c) => c.split(';')[0]).filter(Boolean).join('; ')
                        : '';
                    const pageHtml = await pageResp.text();
                    const m = pageHtml.match(/<input[^>]*name=["']tt["'][^>]*value=["']([a-z0-9]{16,64})["']/i)
                        || pageHtml.match(/<input[^>]*value=["']([a-z0-9]{16,64})["'][^>]*name=["']tt["']/i)
                        || pageHtml.match(/pixiv\.context\.token\s*=\s*["']([a-z0-9]{16,64})["']/i)
                        || pageHtml.match(/"(?:token|csrfToken)"\s*:\s*"([a-z0-9]{16,64})"/i);
                    const formToken = m?.[1] || token;
                    // 解析页面真实表单隐藏字段（兼容 id / user_id 等参数变化）
                    const parsedFormParams = {};
                    const formMatch = pageHtml.match(/<form[^>]*bookmark_add\.php[^>]*>([\s\S]*?)<\/form>/i);
                    if (formMatch) {
                        const inputMatches = formMatch[1].matchAll(/<input[^>]*>/gi);
                        for (const im of inputMatches) {
                            const tagStr = im[0];
                            const nameM = tagStr.match(/name=["']([^"']+)["']/i);
                            if (!nameM) continue;
                            const valM = tagStr.match(/value=["']([^"']*)["']/i);
                            parsedFormParams[nameM[1]] = valM ? valM[1] : '';
                        }
                    }
                    if (Object.keys(parsedFormParams).length > 0) {
                        console.log('[pixiv-proxy] bookmark_add.php form fields:', Object.keys(parsedFormParams));
                        if (!parsedFormParams.tt && formToken) parsedFormParams.tt = formToken;
                        const formRes = await sendFollow(formToken, {
                            includeTt: true,
                            formatJson: false,
                            referer: pageUrl,
                            extraCookie: setCookies,
                            overrideParams: parsedFormParams,
                        });
                        const loc = formRes.resp.headers.get('location') || '';
                        if ((formRes.resp.status >= 300 && formRes.resp.status < 400 && !loc.includes('login')) || formRes.resp.ok) {
                            const verified = await checkIsFollowed();
                            if (verified === true) {
                                return res.json({ ok: true, following: true });
                            }
                        }
                    }
                    if (formToken) {
                        ({ resp, json, text } = await sendFollow(formToken, {
                            includeTt: true,
                            formatJson: true,
                            referer: pageUrl,
                            extraCookie: setCookies,
                        }));
                    }
                    if ((!resp.ok || json?.error || (text && text.trim().startsWith('<'))) && action === 'add' && formToken) {
                        // 兼容部分版本使用 id 替代 user_id
                        const altRes = await sendFollow(formToken, {
                            includeTt: true,
                            formatJson: true,
                            referer: pageUrl,
                            extraCookie: setCookies,
                            overrideParams: {
                                mode: 'add',
                                type: 'user',
                                id: targetId,
                                tag: '',
                                restrict: '0',
                                format: 'json',
                                tt: formToken,
                            },
                        });
                        if (altRes.resp.ok && !altRes.json?.error) {
                            return res.json({ ok: true, following: true });
                        }
                    }
                } catch {
                    // keep previous response
                }
            }

            if (resp.url && resp.url.includes('accounts.pixiv.net/login')) {
                return res.status(401).json({ ok: false, error: 'Pixiv 登录态已失效，请重新配置 PHPSESSID Cookie' });
            }
            if (!resp.ok || json?.error) {
                const bodyOnly = text.match(/<body[\s\S]*$/i)?.[0] || text;
                console.warn(`[pixiv-proxy] Follow failed HTTP ${resp.status} (${resp.url || ''}):`, bodyOnly.slice(0, 800));
                const detail = json?.message || extractHtmlErrorText(text);
                return res.status(502).json({
                    ok: false,
                    error: detail ? `HTTP ${resp.status}: ${detail}` : `Pixiv HTTP ${resp.status}（服务端控制台已记录响应正文）`,
                });
            }
            res.json({ ok: true, following: action === 'add' });
        } catch (err) {
            res.status(502).json({ ok: false, error: err?.message || '关注操作失败' });
        }
    });

    // 图片防盗链流式代理
    router.get('/img', async (req, res) => {
        try {
            const rawUrl = String(req.query.url || '').trim();
            if (!rawUrl) return res.status(400).send('Missing url');

            const parsed = new URL(rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl);
            if (!['http:', 'https:'].includes(parsed.protocol) || !isAllowedImageHost(parsed.hostname)) {
                return res.status(403).send('Forbidden image host');
            }

            const targetUrl = parsed.toString();
            const isDownload = req.query.download === '1';

            if (!isDownload) {
                const cachedImg = getImgCache(targetUrl);
                if (cachedImg) {
                    res.setHeader('Content-Type', cachedImg.contentType);
                    res.setHeader('Content-Length', String(cachedImg.buffer.length));
                    res.setHeader('Cache-Control', 'public, max-age=86400');
                    res.setHeader('X-Pixiv-Proxy-Cache', 'HIT');
                    return res.end(cachedImg.buffer);
                }
            }

            const upstream = await fetch(targetUrl, {
                headers: {
                    'User-Agent': USER_AGENT,
                    Referer: REFERER,
                },
                signal: AbortSignal.timeout(15000),
            });

            if (!upstream.ok) {
                return res.status(upstream.status).end();
            }

            const contentType = upstream.headers.get('content-type') || 'image/jpeg';
            const contentLength = upstream.headers.get('content-length');
            res.setHeader('Content-Type', contentType);
            if (contentLength) res.setHeader('Content-Length', contentLength);
            res.setHeader('Cache-Control', 'public, max-age=86400');

            if (isDownload) {
                const rawName = String(req.query.filename || '').trim()
                    || path.basename(parsed.pathname)
                    || 'pixiv_image.jpg';
                const safeName = rawName.replace(/["\\/\r\n]/g, '_');
                res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
            }

            if (upstream.body) {
                const declaredLen = contentLength ? Number(contentLength) : 0;
                const shouldCache = !isDownload && (!declaredLen || declaredLen <= IMG_CACHE_MAX_ITEM_BYTES);
                const chunks = shouldCache ? [] : null;
                let bufferedLen = 0;
                let overflowed = false;
                let clientAborted = false;

                const nodeStream = Readable.fromWeb(upstream.body);
                if (shouldCache) {
                    nodeStream.on('data', (chunk) => {
                        if (overflowed || clientAborted) return;
                        bufferedLen += chunk.length;
                        if (bufferedLen > IMG_CACHE_MAX_ITEM_BYTES) {
                            overflowed = true;
                            chunks.length = 0;
                        } else {
                            chunks.push(chunk);
                        }
                    });
                    nodeStream.on('end', () => {
                        if (!clientAborted && !overflowed && chunks.length > 0) {
                            setImgCache(targetUrl, Buffer.concat(chunks), contentType);
                        }
                    });
                }
                nodeStream.on('error', () => {
                    clientAborted = true;
                    if (!res.headersSent) res.status(502).end();
                    else if (!res.writableEnded) res.end();
                });
                res.on('close', () => {
                    if (!res.writableEnded) clientAborted = true;
                    if (!nodeStream.destroyed) nodeStream.destroy();
                });
                nodeStream.pipe(res);
            } else {
                res.end();
            }
        } catch {
            res.status(502).end();
        }
    });
}

function compileRoutePattern(pattern) {
    const paramNames = [];
    const escaped = String(pattern || '/')
        .replace(/\/+$/, '')
        .split('/')
        .map((seg) => {
            if (seg.startsWith(':')) {
                paramNames.push(seg.slice(1));
                return '([^/]+)';
            }
            return seg.replace(/[.*+?^${}()|[\]\\]/g, (m) => '\\' + m);
        })
        .join('/');
    return { regex: new RegExp('^' + (escaped || '') + '/?' + String.fromCharCode(36)), paramNames };
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
                reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (chunks.length === 0) return resolve({});
            const raw = Buffer.concat(chunks).toString('utf8').trim();
            if (!raw) return resolve({});
            const ct = String(req.headers['content-type'] || '').toLowerCase();
            if (!ct || ct.includes('application/json') || raw.startsWith('{') || raw.startsWith('[')) {
                try {
                    return resolve(JSON.parse(raw));
                } catch {
                    return reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
                }
            }
            return resolve({});
        });
        req.on('error', reject);
    });
}

function parseCliArgs(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if ((arg === '--port' || arg === '-p') && argv[i + 1]) {
            out.port = argv[++i];
        } else if (arg.startsWith('--port=')) {
            out.port = arg.slice(7);
        } else if ((arg === '--host' || arg === '-H') && argv[i + 1]) {
            out.host = argv[++i];
        } else if (arg.startsWith('--host=')) {
            out.host = arg.slice(7);
        }
    }
    return out;
}

export async function startStandaloneServer(options = {}) {
    const cli = parseCliArgs(process.argv.slice(2));
    const portRaw = options.port ?? cli.port ?? process.env.PORT ?? 8787;
    const port = Math.max(1, Math.min(65535, Number(portRaw) || 8787));
    const host = String(options.host ?? cli.host ?? process.env.HOST ?? '127.0.0.1').trim() || '127.0.0.1';

    const routes = [];
    const addRoute = (method, pattern, handler) => {
        const { regex, paramNames } = compileRoutePattern(pattern);
        routes.push({ method, regex, paramNames, handler });
    };
    const router = {
        get: (pattern, handler) => addRoute('GET', pattern, handler),
        post: (pattern, handler) => addRoute('POST', pattern, handler),
    };

    await init(router);

    const server = http.createServer(async (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        const reqHeaders = req.headers['access-control-request-headers'];
        res.setHeader(
            'Access-Control-Allow-Headers',
            reqHeaders ? String(reqHeaders) : 'Content-Type, Authorization, X-Requested-With, X-CSRF-Token',
        );
        res.setHeader('Access-Control-Allow-Private-Network', 'true');

        if (req.method === 'OPTIONS') {
            res.statusCode = 204;
            return res.end();
        }

        res.status = (code) => {
            res.statusCode = code;
            return res;
        };
        res.json = (payload) => {
            if (!res.headersSent) {
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
            }
            if (!res.writableEnded) {
                res.end(JSON.stringify(payload));
            }
        };
        res.send = (body) => {
            if (body === undefined || body === null) {
                if (!res.writableEnded) res.end();
                return;
            }
            if (Buffer.isBuffer(body)) {
                if (!res.writableEnded) res.end(body);
                return;
            }
            if (typeof body === 'object') {
                return res.json(body);
            }
            if (!res.headersSent) {
                res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            }
            if (!res.writableEnded) {
                res.end(String(body));
            }
        };

        try {
            const parsedUrl = new URL(req.url || '/', `http://${host}:${port}`);
            let pathname = parsedUrl.pathname || '/';
            if (pathname === '/api/plugins/pixiv-proxy' || pathname.startsWith('/api/plugins/pixiv-proxy/')) {
                pathname = pathname.slice('/api/plugins/pixiv-proxy'.length) || '/';
            }

            const query = {};
            for (const [k, v] of parsedUrl.searchParams.entries()) {
                query[k] = v;
            }
            req.query = query;
            req.params = {};

            const method = String(req.method || 'GET').toUpperCase();
            let matched = null;
            let matchedExec = null;
            for (const r of routes) {
                if (r.method !== method) continue;
                const exec = r.regex.exec(pathname);
                if (exec) {
                    matched = r;
                    matchedExec = exec;
                    break;
                }
            }

            if (!matched) {
                return res.status(404).json({ ok: false, error: `Not found: ${method} ${pathname}` });
            }

            matched.paramNames.forEach((name, idx) => {
                try {
                    req.params[name] = decodeURIComponent(matchedExec[idx + 1] || '');
                } catch {
                    req.params[name] = matchedExec[idx + 1] || '';
                }
            });

            if (method === 'POST') {
                req.body = await readJsonBody(req);
            } else {
                req.body = {};
            }

            await matched.handler(req, res);
        } catch (err) {
            const code = Number(err?.statusCode) || 500;
            if (!res.headersSent) {
                res.status(code).json({ ok: false, error: err?.message || 'Internal server error' });
            } else if (!res.writableEnded) {
                res.end();
            }
        }
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
            server.removeListener('error', reject);
            resolve();
        });
    });

    const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
    console.log(`[pixiv-proxy] Standalone server listening on http://${host}:${port}`);
    console.log(`[pixiv-proxy] Fill in Pixiv-Companion proxy URL: http://${displayHost}:${port}`);
    return server;
}

async function autoUpdateStandaloneRepo() {
    if (process.env.PIXIV_PROXY_NO_AUTO_UPDATE === '1' || process.argv.includes('--no-update')) {
        return false;
    }
    if (!fs.existsSync(path.join(__dirname, '.git'))) {
        return false;
    }
    const runGit = async (args, timeout = 10000) => {
        const { stdout } = await execFileAsync('git', args, {
            cwd: __dirname,
            timeout,
            windowsHide: true,
        });
        return String(stdout || '').trim();
    };
    try {
        const status = await runGit(['status', '--porcelain'], 5000);
        if (status) {
            console.log('[pixiv-proxy] 检测到本地未提交改动，跳过启动自动更新');
            return false;
        }
        const beforeHead = await runGit(['rev-parse', 'HEAD'], 5000);
        await runGit(['pull', '--ff-only'], 10000);
        const afterHead = await runGit(['rev-parse', 'HEAD'], 5000);
        if (beforeHead && afterHead && beforeHead !== afterHead) {
            console.log(`[pixiv-proxy] 已拉取最新更新 (${beforeHead.slice(0, 7)} -> ${afterHead.slice(0, 7)})，正在重启加载新版本...`);
            return true;
        }
    } catch (err) {
        console.warn('[pixiv-proxy] 自动更新跳过:', err?.message || err);
    }
    return false;
}

const __entryFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__entryFile)) {
    (async () => {
        const updated = await autoUpdateStandaloneRepo();
        if (updated) {
            const child = spawn(process.execPath, process.argv.slice(1), {
                stdio: 'inherit',
                env: {
                    ...process.env,
                    PIXIV_PROXY_NO_AUTO_UPDATE: '1',
                },
            });
            child.on('exit', (code, signal) => {
                if (signal) process.kill(process.pid, signal);
                process.exit(code ?? 0);
            });
            child.on('error', (err) => {
                console.error('[pixiv-proxy] 重启新版本失败，继续使用当前进程:', err?.message || err);
                startStandaloneServer().catch((e) => {
                    console.error('[pixiv-proxy] Failed to start standalone server:', e?.message || e);
                    process.exit(1);
                });
            });
            return;
        }
        await startStandaloneServer();
    })().catch((err) => {
        console.error('[pixiv-proxy] Failed to start standalone server:', err?.message || err);
        process.exit(1);
    });
}
