// core.js — การตั้งค่า, การตัดสินเซท และการใส่ธีม/BG ให้ SillyTavern
import {
    normalizeBound, normalizeRule, normalizeDayNight, dayNightReady, periodAt, forPeriod,
    resolveLevels, resolveIds, migrateGlobal, defaultRule, classifyOpen, newId, TAGS, minutesOf,
} from './engine.js';

export const MODULE = 'kaleidoscope';
export const META_KEY = 'kaleidoscope';
export const EXT_URL = new URL('.', import.meta.url).pathname.replace(/\/$/, '');

const ST_BG_LOCK_KEY = 'custom_background';
const FITTINGS = ['classic', 'cover', 'contain', 'stretch', 'center'];
const CHAT_STATE_LIMIT = 300;

export const ctx = () => SillyTavern.getContext();

// ---------------------------------------------------------------- log (ใช้ในหน้าตรวจสอบ)
export const log = [];
export function note(kind, msg) {
    log.push(`${new Date().toLocaleTimeString()} ${kind} ${msg}`);
    if (log.length > 40) log.shift();
    if (kind === 'error') console.error('[Kaleidoscope]', msg);
    else console.debug('[Kaleidoscope]', kind, msg);
}

// ---------------------------------------------------------------- settings
const DEFAULTS = {
    version: 4,
    enabled: true,
    respectChatBgLock: true,
    liveTime: true,     // เปลี่ยนทันทีเมื่อถึงรอบเวลา/ข้ามกลางวัน-กลางคืน ขณะแชทเปิดค้าง
    notify: false,
    blurRepaint: true,  // วาดพื้นเบลอใหม่หลังเปลี่ยนเซท (แก้ blur ค้างบน Safari/iPhone) · ปิดได้ถ้าทำให้ blur หาย
    sets: [],
    characters: {},     // 'char:<avatar>' | 'group:<id>' → bound { enabled, entries: [{ setId }] }
    rule: null,         // กฎการเปลี่ยนเซท (ระดับล่างสุด + ความถี่ของทุกระดับ)
    dayNight: { day: '', night: '' },
    botState: {},       // botKey → state
    globalState: null,  // state ของกฎสุ่ม
    lastChat: '',       // แชทที่เปิดล่าสุด (กันการสุ่มใหม่ตอนโหลดหน้าแล้ว ST เปิดแชทเดิม)
    chatState: {},      // `${botKey}|${chatId}` → state
    baseTheme: '',      // ธีมปกติของผู้ใช้ (ใช้คืนเมื่อไม่มีเซทกำหนดธีม)
    appliedTheme: '',   // ธีมที่เราใส่ไว้ล่าสุด ('' = ไม่ได้ใส่)
};

export function settings() {
    const all = ctx().extensionSettings;
    if (!all[MODULE] || typeof all[MODULE] !== 'object') all[MODULE] = {};
    const s = all[MODULE];
    for (const [k, v] of Object.entries(DEFAULTS)) {
        if (s[k] === undefined) s[k] = structuredClone(v);
    }
    if (!Array.isArray(s.sets)) s.sets = [];
    if (!s.characters || typeof s.characters !== 'object') s.characters = {};
    if (!s.botState || typeof s.botState !== 'object') s.botState = {};
    if (!s.chatState || typeof s.chatState !== 'object') s.chatState = {};
    return s;
}

export const save = () => ctx().saveSettingsDebounced();

export function normalizeAll() {
    const s = settings();
    // v1 → v2: กติกา "ตามเวลา" กลายเป็นกฎการเปลี่ยนเซท · เซทที่ไม่ได้อยู่ในกติกาเดิมจะไม่ถูกสุ่ม
    let inRandom = null;
    if (!s.rule || (Number(s.version) || 1) < 2) {
        const m = migrateGlobal(s.global);
        // ติดตั้งใหม่ (ยังไม่มีเซท) → เปิดกฎสุ่มไว้ · ผู้ใช้เดิมที่ไม่เคยตั้งกติกาตามเวลา → ปิดไว้เหมือนเดิม
        if (!s.rule) s.rule = !s.global && !s.sets.length ? defaultRule() : m.rule;
        inRandom = m.inRandom;
        if (s.global) note('ok', `ย้ายกติกาตามเวลาเดิมเป็นกฎ: ${s.rule.minutes} นาที enabled=${s.rule.enabled}`);
        delete s.global;
        s.globalState = null;
        s.version = 2;
    }
    s.sets = s.sets.filter(x => x && typeof x === 'object').map(x => ({
        id: x.id || newId(),
        name: String(x.name ?? 'เซท'),
        theme: String(x.theme ?? ''),
        bg: String(x.bg ?? ''),
        bgCustom: String(x.bgCustom ?? ''),
        fitting: FITTINGS.includes(x.fitting) ? x.fitting : '',
        tag: TAGS.includes(x.tag) ? x.tag : '',
        noRandom: inRandom ? !inRandom.has(x.id) : x.noRandom === true,
    }));
    for (const k of Object.keys(s.characters)) s.characters[k] = normalizeBound(s.characters[k]);
    s.rule = normalizeRule(s.rule);
    s.dayNight = normalizeDayNight(s.dayNight);
    // v2 → v3: ตั้งเวลากลางวัน/กลางคืนไว้แล้วแต่กฎสุ่มยังเป็น "ทุกเซท" (ค่าเริ่มต้นเดิม) → เปิดตามกลางวัน/กลางคืนให้
    if ((Number(s.version) || 1) < 3) {
        if (dayNightReady(s.dayNight) && !s.rule.byDayNight) {
            s.rule.byDayNight = true;
            note('ok', 'เปิดกฎสุ่มตามกลางวัน/กลางคืนให้ (ตั้งเวลาไว้แล้ว)');
        }
        s.version = 3;
    }
    // v3 → v4: เลิกโหมด "สุ่มทุกครั้งที่เปิดแชท" (normalizeRule แปลงเป็นทุก 30 นาทีแล้ว)
    // เหลือแต่รอบเวลา → เปลี่ยนตามรอบขณะแชทเปิดค้างด้วย ไม่งั้นอยู่แชทเดียวนาน ๆ จะไม่เคยเปลี่ยน
    if ((Number(s.version) || 1) < 4) {
        s.liveTime = true;
        s.version = 4;
    }
}

export const tagOf = (id) => getSet(id)?.tag || '';
export const timeReady = () => dayNightReady(settings().dayNight);
export const currentPeriod = (now = new Date()) => periodAt(settings().dayNight, now);

/** เซทที่ผูกไว้ขาดช่วงไหน ('' = ครบ/ไม่ได้แยก) — ใช้เตือนว่าจะชนะกฎเวลาเสมอ */
export function boundMissing(level) {
    const pool = getPool(level);
    if (!pool) return '';
    return forPeriod(boundIds(pool), tagOf, null).missing;
}

function boundIds(pool) {
    const valid = new Set(settings().sets.map(x => x.id));
    return pool && pool.enabled !== false ? pool.entries.map(e => e.setId).filter(id => valid.has(id)) : [];
}

/** เซทที่เข้ากฎสุ่ม */
export function randomIds() {
    const s = settings();
    return s.rule?.enabled ? s.sets.filter(x => !x.noRandom).map(x => x.id) : [];
}

export function getSet(id) {
    return settings().sets.find(x => x.id === id) || null;
}

// ---------------------------------------------------------------- scope (แชท / บอท ที่เปิดอยู่)
export function scope() {
    const c = ctx();
    const chatId = c.getCurrentChatId?.() || '';
    let botKey = '';
    let botName = '';
    if (c.groupId) {
        botKey = `group:${c.groupId}`;
        botName = c.groups?.find(g => String(g.id) === String(c.groupId))?.name || 'กลุ่ม';
    } else if (c.characterId !== undefined && c.characterId !== null && c.characters?.[c.characterId]) {
        const ch = c.characters[c.characterId];
        botKey = `char:${ch.avatar}`;
        botName = ch.name;
    }
    return { chatId, botKey, botName, chatKey: chatId ? `${botKey}|${chatId}` : '' };
}

/** pool ของระดับนั้นสำหรับแชท/บอทปัจจุบัน (null = ยังไม่กำหนด) */
export function getPool(level) {
    const s = settings();
    const sc = scope();
    if (level === 'chat') {
        if (!sc.chatId) return null;
        const meta = ctx().chatMetadata?.[META_KEY];
        return meta?.pool ? normalizeBound(meta.pool) : null;
    }
    if (level === 'bot') return sc.botKey && s.characters[sc.botKey] ? s.characters[sc.botKey] : null;
    return null;
}

/** สร้าง pool ใหม่ถ้ายังไม่มี แล้วคืนตัวที่แก้ได้ */
export function ensurePool(level) {
    const s = settings();
    const sc = scope();
    if (level === 'chat') {
        if (!sc.chatId) return null;
        const md = ctx().chatMetadata;
        if (!md[META_KEY] || typeof md[META_KEY] !== 'object') md[META_KEY] = {};
        md[META_KEY].pool = normalizeBound(md[META_KEY].pool);
        return md[META_KEY].pool;
    }
    if (level === 'bot') {
        if (!sc.botKey) return null;
        s.characters[sc.botKey] = normalizeBound(s.characters[sc.botKey]);
        return s.characters[sc.botKey];
    }
    return null;
}

export function savePool(level) {
    if (level === 'chat') ctx().saveMetadataDebounced();
    else save();
}

export function clearPool(level) {
    const s = settings();
    const sc = scope();
    if (level === 'chat') {
        const md = ctx().chatMetadata;
        if (md?.[META_KEY]) {
            delete md[META_KEY];
            ctx().saveMetadataDebounced();
        }
        if (sc.chatKey) delete s.chatState[sc.chatKey];
    } else if (level === 'bot') {
        delete s.characters[sc.botKey];
        delete s.botState[sc.botKey];
    }
    save();
}

function getState(level, sc) {
    const s = settings();
    if (level === 'chat') return s.chatState[sc.chatKey] || null;
    if (level === 'bot') return s.botState[sc.botKey] || null;
    return s.globalState || null;
}

function setState(level, sc, st) {
    const s = settings();
    if (level === 'chat') {
        s.chatState[sc.chatKey] = st;
        const keys = Object.keys(s.chatState);
        if (keys.length > CHAT_STATE_LIMIT) {
            keys.sort((a, b) => (s.chatState[a]?.at || 0) - (s.chatState[b]?.at || 0));
            for (const k of keys.slice(0, keys.length - CHAT_STATE_LIMIT)) delete s.chatState[k];
        }
    } else if (level === 'bot') {
        s.botState[sc.botKey] = st;
    } else {
        s.globalState = st;
    }
}

/** ระดับไหนใช้เซทนี้อยู่บ้าง (เท่าที่มองเห็นได้: แชทที่เปิดอยู่ + ทุกบอท + เวลา) */
export function usageOf(setId) {
    const s = settings();
    const out = [];
    const chatPool = getPool('chat');
    if (chatPool?.entries.some(e => e.setId === setId)) out.push('แชทนี้');
    const bots = Object.values(s.characters).filter(p => p?.entries?.some(e => e.setId === setId)).length;
    if (bots) out.push(`บอท ${bots} ตัว`);
    if (s.rule?.enabled && !getSet(setId)?.noRandom) out.push('กฎสุ่ม');
    return out;
}

export function removeSetEverywhere(setId) {
    const s = settings();
    s.sets = s.sets.filter(x => x.id !== setId);
    const strip = (p) => { if (p?.entries) p.entries = p.entries.filter(e => e.setId !== setId); };
    Object.values(s.characters).forEach(strip);
    const md = ctx().chatMetadata;
    if (md?.[META_KEY]?.pool) {
        strip(md[META_KEY].pool);
        ctx().saveMetadataDebounced();
    }
    save();
}

// ---------------------------------------------------------------- themes & backgrounds lists
export function listThemes() {
    return Array.from(document.querySelectorAll('#themes option'))
        .map(o => o.value)
        .filter(Boolean);
}

let bgCache = null;
export async function listBackgrounds(force = false) {
    if (bgCache && !force) return bgCache;
    const c = ctx();
    const res = await fetch('/api/backgrounds/all', {
        method: 'POST',
        headers: c.getRequestHeaders(),
        body: JSON.stringify({}),
    });
    if (!res.ok) throw new Error(`โหลดรายการ BG ไม่ได้ (HTTP ${res.status})`);
    const data = await res.json();
    // ST ใหม่: { images: [{ filename }] } · ST เก่า: [ 'a.jpg', ... ]
    const raw = Array.isArray(data) ? data : (data?.images || []);
    const files = raw.map(x => (typeof x === 'string' ? x : x?.filename)).filter(Boolean);

    let folders = [];
    let folderMap = {};
    try {
        const fr = await fetch('/api/backgrounds/folders', {
            method: 'POST',
            headers: c.getRequestHeaders(),
            body: JSON.stringify({}),
        });
        if (fr.ok) {
            const fd = await fr.json();
            folders = Array.isArray(fd?.folders) ? fd.folders : [];
            folderMap = fd?.imageFolderMap || {};
        }
    } catch { /* ST รุ่นที่ยังไม่มีโฟลเดอร์ */ }

    bgCache = { files, folders, folderMap };
    return bgCache;
}

export function bgThumb(file) {
    const c = ctx();
    return c.getThumbnailUrl ? c.getThumbnailUrl('bg', file) : `/thumbnail?type=bg&file=${encodeURIComponent(file)}`;
}

/** ค่า background-image ของเซท ('' = ไม่กำหนด) */
export function setBgCss(set) {
    if (!set) return '';
    if (set.bgCustom) return `url("${encodeURI(set.bgCustom)}")`;
    if (set.bg) return `url("backgrounds/${encodeURIComponent(set.bg)}")`;
    return '';
}

// background_settings ของ ST ไม่อยู่ใน getContext → import โมดูลตรง (ถ้าไม่ได้ จะใช้ภาพที่จำไว้ก่อนเราเปลี่ยน)
let bgModule = null;
let bgModuleTried = false;
async function stBackgrounds() {
    if (bgModuleTried) return bgModule;
    bgModuleTried = true;
    try {
        bgModule = await import('../../../backgrounds.js');
    } catch (err) {
        note('warn', `import backgrounds.js ไม่ได้: ${err?.message || err}`);
    }
    return bgModule;
}
export const bgModuleLoaded = () => !!bgModule?.background_settings;

// Tauri Tavern บนมือถือวาด BG ซ้ำอีกชั้นที่ฝั่ง native ใต้ WebView และอัปเดตชั้นนั้นเฉพาะตอนที่
// เรียก applyWindowBackdrop() ของมันเอง — เราเขียน #bg1 ตรง ๆ ชั้น native จึงค้างภาพเดิม
// แล้วโผล่ให้เห็นเมื่อ BG ใหม่โปร่งใส (__transparent.png) → แจ้งให้มันอ่าน #bg1 ใหม่ทุกครั้งที่เราเปลี่ยน
// (มีเฉพาะใน Tauri Tavern · ST ปกติไม่มีไฟล์นี้ จึงไม่ import)
let ttBackdrop = null;
let ttBackdropTried = false;
async function ttWindowBackdrop() {
    if (ttBackdropTried) return ttBackdrop;
    ttBackdropTried = true;
    if (!window.__TAURITAVERN__) return null;
    try {
        ttBackdrop = await import('../../../window-backdrop.js');
    } catch (err) {
        note('warn', `import window-backdrop.js ไม่ได้: ${err?.message || err}`);
    }
    return ttBackdrop;
}
export const ttBackdropLoaded = () => typeof ttBackdrop?.applyWindowBackdrop === 'function';

function publishTtBackdrop() {
    try { ttBackdrop?.applyWindowBackdrop?.(); } catch (err) { note('warn', `applyWindowBackdrop: ${err?.message || err}`); }
}

let bgSnapshot = null;

function stBaseBg() {
    const lock = ctx().chatMetadata?.[ST_BG_LOCK_KEY];
    if (lock) return { url: lock, locked: true };
    const url = bgModule?.background_settings?.url;
    if (url) return { url, locked: false };
    return { url: bgSnapshot, locked: false };
}

function setFitting(fitting) {
    const el = document.getElementById('bg1');
    if (!el) return;
    const base = bgModule?.background_settings?.fitting || 'classic';
    const f = FITTINGS.includes(fitting) ? fitting : base;
    for (const o of ['cover', 'contain', 'stretch', 'center']) el.classList.toggle(o, o === f);
}

// ---------------------------------------------------------------- apply
let applyingTheme = false;
export const isApplyingTheme = () => applyingTheme;

function switchTheme(name) {
    const sel = document.getElementById('themes');
    if (!sel || !Array.from(sel.options).some(o => o.value === name)) {
        note('warn', `ไม่พบธีม "${name}"`);
        return false;
    }
    applyingTheme = true;
    try {
        $(sel).val(name).trigger('change');
    } finally {
        applyingTheme = false;
    }
    // ST เปลี่ยน power_user.theme ในตัวจัดการ change ของ #themes · ไม่เปลี่ยน = ST ไม่ได้ใส่ธีมนี้
    const now = ctx().powerUserSettings?.theme;
    if (now !== undefined && now !== name) {
        note('warn', `สลับธีมไม่สำเร็จ: ต้องการ "${name}" แต่ ST ยังใช้ "${now}"`);
        return false;
    }
    return true;
}

function applyTheme(set) {
    const s = settings();
    const power = ctx().powerUserSettings;
    const cur = power?.theme || '';
    // ผู้ใช้เปลี่ยนธีมเองหลังจากที่เราใส่ไว้ (หรือเรายังไม่เคยใส่) → ธีมปัจจุบันคือธีมปกติของเขา
    if (cur && (!s.appliedTheme || cur !== s.appliedTheme)) s.baseTheme = cur;

    const themes = listThemes();
    const wanted = set?.theme && themes.includes(set.theme) ? set.theme : '';
    if (set?.theme && !wanted) note('warn', `เซท "${set.name}" ใช้ธีม "${set.theme}" ที่ไม่มีแล้ว`);
    const target = wanted || s.baseTheme;
    s.appliedTheme = wanted;
    applyInfo.themeMissing = !!set?.theme && !wanted;
    applyInfo.themeFailed = false;
    if (!target || target === cur) return false;
    const ok = switchTheme(target);
    applyInfo.themeFailed = !ok;
    applyInfo.target = target;
    return ok;
}

async function applyBg(set, level) {
    await Promise.all([stBackgrounds(), ttWindowBackdrop()]);
    const el = document.getElementById('bg1');
    if (!el) return false;
    if (bgSnapshot === null) bgSnapshot = el.style.backgroundImage || '';

    const s = settings();
    const base = stBaseBg();
    const own = setBgCss(set);
    // BG ที่ล็อกกับแชทด้วยปุ่มของ ST เอง ถือเป็นการกำหนดระดับแชท → ชนะเซทจากระดับบอท/เวลา
    const blockedByLock = !!own && base.locked && s.respectChatBgLock && level !== 'chat' && level !== 'preview';
    const useOwn = !!own && !blockedByLock;
    bgInfo.blockedByLock = blockedByLock;
    // เขียนแบบเดียวกับที่ ST เขียนเอง (ไม่มี !important) — ธีมที่ฝัง BG ไว้ใน custom CSS
    // ด้วย #bg1 { background-image: … !important } จึงชนะทั้ง BG ของ ST และ BG ของเซท เหมือนตอนเลือกธีมเองใน ST
    // (ล้างค่าเก่าก่อน เผื่อเหลือ !important จากเวอร์ชันก่อน)
    const before = el.style.backgroundImage;
    el.style.removeProperty('background-image');
    const url = useOwn ? own : base.url;
    if (url) el.style.backgroundImage = url;
    const changed = el.style.backgroundImage !== before;
    bgInfo.themeBg = themeOwnsBg(el);
    setFitting(useOwn && !bgInfo.themeBg ? set.fitting : '');
    // เรียกทุกครั้ง แม้ภาพไม่เปลี่ยน: ธีมใหม่อาจมี/เลิกมี BG ในตัว หรือการวางภาพเปลี่ยน (มันกันส่งซ้ำเอง)
    publishTtBackdrop();
    return changed;
}

/**
 * custom CSS ของธีมที่ใช้อยู่ตั้ง BG ของ #bg1 แบบ !important ไหม (= ธีมมี BG ในตัว ทับ BG ของ ST/เซท)
 * อ่านจากกฎ CSS ตรง ๆ ไม่ใช้ getComputedStyle เพราะ #bg1 มี transition ของ background-image
 */
export function themeOwnsBg(el = document.getElementById('bg1')) {
    const sheet = document.getElementById('custom-style')?.sheet;
    if (!el || !sheet) return false;
    const hit = (rules) => {
        for (const r of Array.from(rules || [])) {
            try {
                if (r.media && !matchMedia(r.media.mediaText || 'all').matches) continue;
                if (typeof CSSSupportsRule !== 'undefined' && r instanceof CSSSupportsRule && !CSS.supports(r.conditionText)) continue;
                if (r.selectorText && r.style && el.matches(r.selectorText)
                    && r.style.getPropertyPriority('background-image') === 'important'
                    && r.style.getPropertyValue('background-image').trim() !== 'none') return true;
                if (r.cssRules && hit(r.cssRules)) return true;
            } catch { /* selector ที่เบราว์เซอร์ไม่รู้จัก */ }
        }
        return false;
    };
    try { return hit(sheet.cssRules); } catch { return false; }
}

/** ผลการใส่ BG ล่าสุด (ใช้แสดงสถานะ/ตรวจสอบ) · themeBg = ธีมใช้ BG ที่ฝังมาในตัว */
export const bgInfo = { blockedByLock: false, themeBg: false };

/**
 * ผลการใส่เซทล่าสุด — ใช้บอกผู้ใช้ตอนกดสุ่มว่าหน้าตาเปลี่ยนจริงไหม
 * themeChanged/bgChanged = เปลี่ยนจริง · themeMissing = ธีมของเซทไม่มีใน ST แล้ว · themeFailed = ST ไม่ยอมสลับเป็นธีม target
 */
export const applyInfo = { themeChanged: false, bgChanged: false, themeMissing: false, themeFailed: false, target: '' };

export const status = { level: '', setId: '', setName: '', mode: '', period: '', at: 0, trigger: '', note: '' };

function modeOf() {
    const r = settings().rule;
    return r ? (r.manual ? 'manual' : String(minutesOf(r))) : '';
}

// ---------------------------------------------------------------- วาด blur ใหม่หลังเปลี่ยนธีม
// Safari/WebKit (ทุกเบราว์เซอร์บน iPhone) วาดพื้นเบลอของ backdrop-filter ไว้ครั้งเดียว แล้วไม่วาดใหม่
// เมื่อรูปที่อยู่ข้างหลัง (BG / รูปที่ธีมโหลดจากเน็ต) โหลดเสร็จทีหลัง → ข้อความเบลอผิด/ไม่เบลอ
// จนกว่าจะมีอะไรมากระตุ้น เช่น กดเลือก BG → ปิด backdrop-filter สั้น ๆ 2 เฟรม ให้เบราว์เซอร์วาดใหม่
// ทันทีหนึ่งรอบ และอีกรอบหลังรูปใน custom CSS ของธีมโหลดเสร็จ
let nudged = false;
let repaintSeq = 0;

// ถอดคลาสด้วย setTimeout ด้วย: WKWebView (Tauri Tavern / แอปบน iPhone) หยุด requestAnimationFrame
// ระหว่างที่หน้าไม่แสดง ถ้ารอแต่ rAF คลาสอาจค้าง แล้ว backdrop-filter ถูกปิดทั้งหน้าจนกว่าจะกลับมาแสดง
let repaintTimer = 0;
function repaintBlur() {
    const b = document.body;
    if (!b || settings().blurRepaint === false) return;
    const done = () => { clearTimeout(repaintTimer); b.classList.remove('kls-repaint'); };
    b.classList.add('kls-repaint');
    void b.offsetHeight;
    clearTimeout(repaintTimer);
    repaintTimer = setTimeout(done, 120);
    requestAnimationFrame(() => requestAnimationFrame(done));
}
export const repaintPending = () => !!document.body?.classList.contains('kls-repaint');

/** รูปที่ custom CSS ของธีมใช้ (ไม่รวมฟอนต์และ @import) */
export function themeImageUrls(css = document.getElementById('custom-style')?.textContent || '') {
    const body = css.replace(/@import[^;]*;/gi, '').replace(/@font-face\s*\{[^}]*\}/gi, '');
    const urls = [...body.matchAll(/url\(\s*(['"]?)([^'")]+?)\1\s*\)/gi)].map(m => m[2].trim());
    return [...new Set(urls)].filter(u => !/^(data|blob):/i.test(u) && !u.startsWith('#')).slice(0, 40);
}

function loadImage(url) {
    return new Promise(res => {
        const img = new Image();
        img.onload = img.onerror = () => res();
        img.src = url;
    });
}

/**
 * เวลาที่ #bg1 ใช้เฟดภาพเก่าเป็นภาพใหม่ (ms) — ST ตั้ง transition ของ background-image ไว้ราว 0.375 วินาที
 * ธีมอาจตั้งเองให้ยาวกว่านี้ จึงอ่านจากค่าที่เบราว์เซอร์คำนวณแล้ว
 */
export function bgFadeMs(el = document.getElementById('bg1')) {
    if (!el) return 0;
    const cs = getComputedStyle(el);
    const list = (v) => String(v || '').split(',').map(x => x.trim());
    const time = (v) => (v.endsWith('ms') ? parseFloat(v) : parseFloat(v) * 1000) || 0;
    const durs = list(cs.transitionDuration).map(time);
    const dels = list(cs.transitionDelay).map(time);
    let ms = 0;
    list(cs.transitionProperty).forEach((p, i) => {
        if (p === 'all' || p.startsWith('background')) {
            ms = Math.max(ms, (durs[i % durs.length] || 0) + (dels[i % dels.length] || 0));
        }
    });
    return Math.min(ms, 5000);
}

async function repaintAfterImages() {
    if (settings().blurRepaint === false) return;
    const seq = ++repaintSeq;
    repaintBlur();
    const el = document.getElementById('bg1');
    const urls = [...themeImageUrls()];
    const bg = /url\(["']?(.*?)["']?\)/.exec(el?.style.backgroundImage || '')?.[1];
    if (bg) urls.push(bg);
    // วาดพื้นเบลอใหม่หลัง "ทั้งรูปโหลดเสร็จ และ #bg1 เฟดจบ" — ถ้าวาดตอนยังเฟดอยู่ WebKit จะจำเฟรมกลางทาง
    // (ซึ่งยังเป็นภาพเก่าเกือบทั้งภาพ) ไว้ใต้ข้อความ · เห็นชัดตอนเปลี่ยนเป็น BG โปร่งใส เพราะรูป 1 พิกเซลโหลดเสร็จทันที
    const fade = new Promise(r => setTimeout(r, bgFadeMs(el) + 60));
    const loads = urls.length
        ? Promise.race([Promise.allSettled(urls.map(loadImage)), new Promise(r => setTimeout(r, 8000))])
        : null;
    await Promise.all([fade, loads]);
    if (seq === repaintSeq) requestAnimationFrame(() => { if (seq === repaintSeq) repaintBlur(); });
}

async function apply(set, level, why = {}) {
    const themeChanged = applyTheme(set);
    const bgChanged = await applyBg(set, level);
    applyInfo.themeChanged = themeChanged;
    applyInfo.bgChanged = bgChanged;
    if (themeChanged || bgChanged || !nudged) { nudged = true; repaintAfterImages(); }
    Object.assign(status, {
        level, setId: set?.id || '', setName: set?.name || '', mode: why.mode || '', period: why.period || '',
        at: Date.now(), trigger: why.trigger || '', note: why.note || '',
    });
    save();
    for (const fn of listeners) { try { fn(status); } catch { /* ignore */ } }
}

const listeners = new Set();
export function onStatus(fn) { listeners.add(fn); return () => listeners.delete(fn); }

// แชทที่เปิดอยู่ล่าสุด — "เปิดแชท" นับเฉพาะตอนเข้าแชทที่ต่างจากแชทนี้
// null = เพิ่งโหลดหน้า (ใช้ค่าที่จำไว้ใน settings) · '' = อยู่หน้าแรก/ไม่มีแชทเปิดอยู่
let lastOpened = null;
// ตัดสินครั้งแรกหลังโหลดหน้าแล้วหรือยัง — ครั้งแรกตามรอบเวลาที่ผ่านไประหว่างปิด ST ได้ (start) ครั้งต่อไปเปิดแชทไม่สุ่ม
let started = false;

/**
 * ตัดสินแล้วใส่เซท
 * @param {'open'|'refresh'|'tick'|'force'} trigger · open ครั้งแรกหลังโหลดหน้ากลายเป็น start
 */
export async function evaluate(trigger = 'refresh') {
    const s = settings();
    if (!s.enabled) return null;
    try {
        const sc = scope();
        if (trigger === 'open') {
            trigger = openTrigger(sc.chatKey);
            if (!started) trigger = 'start';
        }
        started = true;
        // tick: เปลี่ยนได้เฉพาะตอนข้ามกลางวัน/กลางคืน → ไม่ได้ตั้งเวลาไว้ก็ไม่มีอะไรต้องตรวจ
        // ลองเซทอยู่ → ลองต่อจนกว่าจะเข้าแชทใหม่ ไม่ให้รอบเวลามาทับ
        if (trigger === 'tick' && status.level === 'preview') return null;

        const res = resolveLevels(levelList(sc), resolveOpts(trigger));
        if (res?.rolled || res?.stamped) setState(res.level, sc, res.state);

        const set = res ? getSet(res.setId) : null;
        const prevKey = `${status.level}|${status.setId}`;
        const nextKey = `${res?.level || ''}|${set?.id || ''}`;
        if (trigger === 'tick' && prevKey === nextKey) return res;

        await apply(set, res?.level || '', { trigger, mode: res ? modeOf() : '', period: res?.aware ? currentPeriod()?.period || '' : '' });
        if (set && s.notify && prevKey !== nextKey && trigger !== 'refresh') {
            toastr.info(set.name, 'Kaleidoscope', { timeOut: 2500 });
        }
        note('ok', `${trigger} → ${res ? `${res.level}:${set?.name}` : 'ค่าปกติ'}`);
        return res;
    } catch (err) {
        note('error', err?.stack || String(err));
        return null;
    }
}

/**
 * ST ส่ง CHAT_CHANGED หลายจังหวะที่ไม่ใช่การเปิดแชท: กลับหน้าแรก (ไม่มีแชท), โหลดหน้าใหม่แล้ว ST เปิดแชทเดิมให้,
 * เปลี่ยนชื่อแชท ฯลฯ → นับเป็นการเปิดแชท (สุ่มใหม่ได้) เฉพาะตอนเข้าแชทที่ต่างจากแชทที่เปิดอยู่ก่อนหน้า
 * @returns {'open'|'refresh'}
 */
function openTrigger(chatKey) {
    const s = settings();
    const r = classifyOpen(chatKey, lastOpened, s.lastChat || '');
    lastOpened = r.lastOpened;
    s.lastChat = r.remember;
    return r.trigger;
}

/** สุ่มใหม่เฉพาะระดับที่เลือก แล้วตัดสินทั้งหมดอีกรอบ */
export async function rerollLevel(level) {
    const sc = scope();
    const lv = levelList(sc).find(x => x.level === level);
    if (!lv) return null;
    const res = resolveIds(lv.ids, lv.state, { ...resolveOpts('force'), useTags: lv.useTags });
    if (res) setState(level, sc, res.state);
    return evaluate('refresh');
}

/** ระดับทั้งหมดตามลำดับความสำคัญ: แชท › บอท › กฎสุ่ม */
function levelList(sc) {
    const s = settings();
    return [
        { level: 'chat', ids: boundIds(getPool('chat')), state: getState('chat', sc), useTags: true },
        { level: 'bot', ids: boundIds(getPool('bot')), state: getState('bot', sc), useTags: true },
        { level: 'rule', ids: randomIds(), state: getState('rule', sc), useTags: !!s.rule?.byDayNight },
    ];
}

function resolveOpts(trigger) {
    const now = new Date();
    return { rule: settings().rule, period: currentPeriod(now), tagOf, now, trigger };
}

/** state ล่าสุดของระดับนั้น (ใช้แสดงในหน้าจัดการ) */
export function stateOf(level) {
    return getState(level, scope());
}

/** ลองใช้เซทชั่วคราว จนกว่าจะเปิดแชทใหม่ */
export async function preview(setId) {
    const set = getSet(setId);
    if (!set) return false;
    await apply(set, 'preview', { trigger: 'preview' });
    return true;
}

/** คืนค่าปกติของผู้ใช้ (ใช้ตอนปิด extension) */
export async function restoreBase() {
    await apply(null, '', { trigger: 'off' });
}

/** เซทใหม่จากธีม+BG ที่ใช้อยู่ตอนนี้ */
export function setFromCurrent() {
    const power = ctx().powerUserSettings;
    const el = document.getElementById('bg1');
    // ธีมมี BG ในตัว → BG ของ ST ที่ค้างอยู่ใน #bg1 มองไม่เห็นอยู่แล้ว เก็บเป็น "BG ปกติ" ให้ธีมใช้ภาพของตัวเอง
    const css = themeOwnsBg(el) ? '' : el?.style.backgroundImage || '';
    let bg = '';
    let bgCustom = '';
    const m = /url\(["']?(.*?)["']?\)/.exec(css);
    if (m) {
        const raw = m[1];
        const sys = /(?:^|\/)backgrounds\/([^?#]+)$/.exec(raw);
        if (sys) bg = decodeURIComponent(sys[1]);
        else bgCustom = decodeURI(raw);
    }
    const fitting = FITTINGS.find(f => el?.classList.contains(f)) || '';
    return {
        id: newId(),
        name: power?.theme || 'เซทใหม่',
        theme: power?.theme || '',
        bg, bgCustom, fitting, tag: '', noRandom: false,
    };
}

export function newSet() {
    return { id: newId(), name: `เซท ${settings().sets.length + 1}`, theme: '', bg: '', bgCustom: '', fitting: '', tag: '', noRandom: false };
}

export function onCharacterRenamed(oldAvatar, newAvatar) {
    const s = settings();
    const o = `char:${oldAvatar}`;
    const n = `char:${newAvatar}`;
    if (s.characters[o]) { s.characters[n] = s.characters[o]; delete s.characters[o]; }
    if (s.botState[o]) { s.botState[n] = s.botState[o]; delete s.botState[o]; }
    for (const k of Object.keys(s.chatState)) {
        if (k.startsWith(`${o}|`)) { s.chatState[n + k.slice(o.length)] = s.chatState[k]; delete s.chatState[k]; }
    }
    save();
}

