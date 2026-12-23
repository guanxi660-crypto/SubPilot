import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { b64decode, b64encode, looksLikeBase64 } from './util.js';
import { uriToClashObj, normalizeMieruTransport } from './uri2clash.js';

const KNOWN_SCHEMES = [
    'ss', 'ssr', 'ssd', 'vmess', 'vless', 'trojan', 'trojan-go',
    'hysteria', 'hysteria2', 'hy2', 'tuic', 'anytls', 'snell',
    'socks', 'socks5', 'http', 'https', 'wireguard', 'ssh', 'mieru', 'mierus',
];

export function detectFormat(text) {
    const t = String(text ?? '').trim();
    if (!t) return 'empty';
    
    
    if (/(^|\n)[ \t]*proxies[ \t]*:/m.test(t)) return 'clash';
    // 无 `proxies:` 头的裸节点列表也是 Clash YAML：直接粘贴单个节点时不该逼用户补一行头。
    // 行首 `- name:` / `- type:` / `- {name: ...}`（flow）都算节点块开头；
    // 再要求文档里出现 `name:` 键，避免把普通文本误判成 YAML。
    // 合法性最终交给 parseYaml：真不是 YAML 就报错，而不是静默 0 节点。
    const bareNodeStart = /(^|\n)[ \t]*-[ \t]*(?:\{|\[)?[ \t]*['"]?(?:name|type)['"]?[ \t]*:/m.test(t);
    // `name:` 必须出现在节点块里：列表项（`- name:` / `- {name:`）或缩进行（`    name:`）。
    // 单独一行的顶层 `name: foo` 不算，避免把普通文本误判成 YAML。
    const hasNameKey = /(^|\n)[ \t]*-[ \t]*\{?[ \t]*['"]?name['"]?[ \t]*:/m.test(t)
        || /(^|\n)[ \t]+\{?[ \t]*['"]?name['"]?[ \t]*:/m.test(t)
        || /(^|\n)[ \t]*\{[ \t]*['"]?name['"]?[ \t]*:/m.test(t);
    if (bareNodeStart && hasNameKey) return 'clash';
    if (t.startsWith('{') && /"proxies"\s*:/.test(t)) return 'clash';
    if (t.includes('://')) return 'uri';
    if (looksLikeBase64(t)) {
        const dec = b64decode(t);
        if (dec && dec.includes('://')) return 'uri-base64';
    }
    return 'unknown';
}

function splitUri(line) {
    const idx = line.indexOf('://');
    if (idx < 0) return null;
    const scheme = line.slice(0, idx).toLowerCase();
    let rest = line.slice(idx + 3);

    let fragment = '';
    const h = rest.indexOf('#');
    if (h >= 0) {
        fragment = safeDecode(rest.slice(h + 1));
        rest = rest.slice(0, h);
    }
    let query = '';
    const q = rest.indexOf('?');
    if (q >= 0) {
        query = rest.slice(q + 1);
        rest = rest.slice(0, q);
    }
    return { scheme, rest, query, fragment };
}

function safeDecode(s) {
    try {
        return decodeURIComponent(s);
    } catch {
        return s;
    }
}

function hostPort(s) {
    const at = s.lastIndexOf('@');
    const hp = at >= 0 ? s.slice(at + 1) : s;
    if (hp.startsWith('[')) {
        const end = hp.indexOf(']');
        if (end > 0) {
            return { host: hp.slice(1, end), port: parseInt(hp.slice(end + 2), 10) || 0 };
        }
    }
    const c = hp.lastIndexOf(':');
    if (c < 0) return { host: hp, port: 0 };
    return { host: hp.slice(0, c), port: parseInt(hp.slice(c + 1), 10) || 0 };
}

export function parseUri(line, index = 0) {
    const raw = String(line || '').trim();
    const parts = splitUri(raw);
    if (!parts) return null;
    const { scheme, rest, query, fragment } = parts;

    let type = scheme;
    let name = fragment;
    let server = '';
    let port = 0;
    let extra = {};

    if (scheme === 'vmess') {
        
        const obj = safeJson(b64decode(rest));
        if (!obj) return null;
        type = 'vmess';
        name = fragment || obj.ps || obj.remark || '';
        server = obj.add || '';
        port = parseInt(obj.port, 10) || 0;
        extra = obj;
    } else if (scheme === 'mierus') {
        // mieru 官方客户端 / mieru-lite 的分享链接:scheme 为 mierus://,端口与
        // 协议在 query 里(port=41443&protocol=TCP&port=41443&protocol=UDP 表示
        // 同端口双协议绑定)。mihomo 的 mieru 只支持单 transport —— 拆成
        // TCP / UDP 两个节点,哪个通用哪个。userinfo = username:password。
        const qs = new URLSearchParams(query);
        const { host } = hostPort(rest);
        const userinfo = (rest.split('@')[0] || '');
        const cut = userinfo.indexOf(':');
        const username = safeDecode(cut >= 0 ? userinfo.slice(0, cut) : userinfo);
        const pwd = safeDecode(cut >= 0 ? userinfo.slice(cut + 1) : '');
        const pairs = [];
        let curPort = null;
        for (const [k, v] of qs) {
            if (k === 'port') curPort = parseInt(v, 10) || 0;
            else if (k === 'protocol' && curPort) {
                pairs.push({ port: curPort, proto: String(v).toUpperCase() });
                curPort = null;
            }
        }
        if (!pairs.length) {
            const p0 = parseInt(qs.get('port'), 10) || 0;
            if (p0) pairs.push({ port: p0, proto: 'TCP' });
        }
        if (!host || !pairs.length) return null;
        const mux = qs.get('multiplexing') || '';
        const hsm = qs.get('handshake-mode') || '';
        const baseName = fragment || `mieru-${host}`;
        return pairs.map((pr, i) => {
            const name = baseName + (pairs.length > 1 ? `-${pr.proto}` : '');
            const obj = {
                name,
                type: 'mieru',
                server: host,
                port: pr.port,
                username,
                password: pwd,
                transport: pr.proto,
            };
            if (mux) obj.multiplexing = mux;
            if (hsm) obj['handshake-mode'] = hsm;
            return {
                id: `u${index}-${hash8(raw)}-${i}`,
                format: 'uri',
                type: 'mieru',
                name,
                server: host,
                port: pr.port,
                raw,
                extra: {},
                obj,
            };
        });
    } else if (scheme === 'ssr') {
        
        const dec = b64decode(rest);
        if (!dec) return null;
        const [main, paramStr = ''] = dec.split('/?');
        const seg = main.split(':');
        if (seg.length < 6) return null;
        const params = new URLSearchParams(paramStr);
        type = 'ssr';
        server = seg[0];
        port = parseInt(seg[1], 10) || 0;
        name = fragment || b64decode(params.get('remarks') || '') || '';
    } else if (scheme === 'ss') {
        let s = rest;
        const at = s.lastIndexOf('@');
        if (at < 0) {
            
            const dec = b64decode(s);
            if (dec.includes('@')) s = dec;
            else return null;
        } else {
            const ui = s.slice(0, at);
            
            if (!ui.includes(':')) {
                const dec = b64decode(ui);
                if (dec.includes(':')) s = dec + s.slice(at);
            }
        }
        const { host, port: p } = hostPort(s);
        type = 'ss';
        server = host;
        port = p;
        name = fragment;
    } else {
        const { host, port: p } = hostPort(rest);
        type = scheme === 'hy2' ? 'hysteria2' : scheme;
        server = host;
        port = p;
        name = fragment;
        if (query) {
            const qs = new URLSearchParams(query);
            if (qs.get('sni')) extra.sni = qs.get('sni');
        }
    }

    return {
        id: `u${index}-${hash8(raw)}`,
        format: 'uri',
        type,
        name: name || `${type}-${index + 1}`,
        server,
        port,
        raw,
        extra,
    };
}

function hash8(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
}

function safeJson(s) {
    try {
        return JSON.parse(s);
    } catch {
        return null;
    }
}

// Clash YAML 的 proxies 数组 → 节点对象(obj 原样保留,输出时零损耗)
function clashProxiesToNodes(doc) {
    const list = Array.isArray(doc?.proxies) ? doc.proxies : [];
    return list
        .filter((p) => p && typeof p === 'object' && p.name)
        .map((p, i) => ({
            id: `c${i}-${hash8(JSON.stringify(p).slice(0, 200))}`,
            format: 'clash',
            type: String(p.type || 'unknown').toLowerCase(),
            name: String(p.name),
            server: String(p.server ?? ''),
            port: parseInt(p.port, 10) || 0,
            obj: p,
        }));
}

export function parseNodes(text) {
    const fmt = detectFormat(text);
    if (fmt === 'empty') return { format: 'unknown', nodes: [], error: '内容为空' };

    if (fmt === 'clash') {
        // 混贴(URI 行 + Clash YAML 块,社区分享常见「vless://... 多行 + proxies:」):
        // 整体 parseYaml 会丢掉 URI 行 —— 按**输入顺序**分成连续段(URI 段 / YAML 段)
        // 分别解析后按段序拼接,保证节点顺序与粘贴顺序一致(mieru 等 YAML 节点
        // 不会因为解析分类而被垫到最后)。
        const lines = text.split(/\r?\n/);
        const isUriLine = (l) => /^[a-z][a-z0-9+.-]*:\/\//i.test(l.trim());
        if (lines.some(isUriLine)) {
            const nodes = [];
            const errors = [];
            let seg = [];
            let segIsUri = isUriLine(lines.find((l) => l.trim()) || '');
            const flush = () => {
                if (!seg.length) return;
                if (segIsUri) {
                    nodes.push(...parseNodes(seg.join('\n')).nodes);
                } else if (seg.some((l) => l.trim())) {
                    // 审计 SX2 修复:`---` 分隔的多份文档合并成单文档会产生重复
                    // proxies: 键,parseYaml 抛 "Map keys must be unique" 整段丢失 ——
                    // 逐文档解析,每份按需补 proxies: 头(SX1),一份失败只记 warning
                    const docs = seg.join('\n').split(/^[ \t]*---[ \t]*$/m);
                    for (const docText of docs) {
                        if (!docText.trim()) continue;
                        try {
                            const t = /^[ \t]*proxies[ \t]*:/m.test(docText)
                                ? docText
                                : 'proxies:\n' + docText;
                            nodes.push(...clashProxiesToNodes(parseYaml(t)));
                        } catch (e) {
                            // 不再静默吞掉:记录原因,调用方(含前端)可见
                            errors.push(`YAML 段解析失败：${e?.message || e}`);
                        }
                    }
                }
                seg = [];
            };
            let error = '';
            for (const l of lines) {
                const u = isUriLine(l);
                if (seg.length && u !== segIsUri) {
                    flush();
                    segIsUri = u;
                }
                seg.push(l);
            }
            flush();
            if (!nodes.length && errors.length) {
                return { format: 'clash', nodes, error: errors.join('; ') };
            }
            if (!nodes.length) error = '混贴内容未能解析出任何节点';
            return { format: 'clash', nodes, ...(error ? { error } : {}), ...(errors.length ? { warnings: errors } : {}) };
        }
        // 允许裸节点列表（无 `proxies:` 头）：detectFormat 已确认是 YAML，
        // 这里按需补头再解析，输出仍是标准 Clash YAML。
        // 与混贴分支一致：`---` 分隔的多份文档逐份解析，避免拼出
        // `proxies:\n---\n...` 这种多文档输入被 parseYaml 直接抛错。
        const nodes = [];
        const errors = [];
        const docs = text.split(/^[ \t]*---[ \t]*$/m);
        for (const docText of docs) {
            if (!docText.trim()) continue;
            try {
                const t = /^[ \t]*proxies[ \t]*:/m.test(docText) ? docText : 'proxies:\n' + docText;
                nodes.push(...clashProxiesToNodes(parseYaml(t)));
            } catch (e) {
                errors.push(`Clash YAML 解析失败：${e.message}`);
            }
        }
        if (!nodes.length && errors.length) {
            return { format: 'clash', nodes, error: errors.join('; ') };
        }
        return { format: 'clash', nodes, ...(errors.length ? { warnings: errors } : {}) };
    }

    
    const body = fmt === 'uri-base64' ? b64decode(text) : text;
    const nodes = [];
    for (const rawLine of body.split(/[\r\n]+/)) {
        const line = rawLine.trim();
        if (!line || !line.includes('://')) continue;
        const scheme = line.slice(0, line.indexOf('://')).toLowerCase();
        if (!KNOWN_SCHEMES.includes(scheme)) continue;
        // mierus 分享链接可能拆成多个节点(同端口 TCP/UDP 双绑定)
        for (const n of [].concat(parseUri(line, nodes.length) || [])) nodes.push(n);
    }
    return { format: 'uri', nodes };
}

export function renameNode(node, newName) {
    node.name = newName;
    if (node.format === 'clash') {
        node.obj.name = newName;
        return;
    }
    node.raw = rewriteUriName(node.raw, node.type, newName);
}

function rewriteUriName(line, type, name) {
    if (type === 'vmess') {
        const idx = line.indexOf('://');
        const obj = safeJson(b64decode(line.slice(idx + 3)));
        if (obj) {
            obj.ps = name;
            return `vmess://${b64encode(JSON.stringify(obj))}`;
        }
    }
    if (type === 'ssr') {
        const idx = line.indexOf('://');
        const dec = b64decode(line.slice(idx + 3));
        if (dec) {
            const [main, paramStr = ''] = dec.split('/?');
            const params = new URLSearchParams(paramStr);
            params.set('remarks', b64urlRaw(name));
            return `ssr://${b64urlRaw(`${main}/?${params.toString()}`)}`;
        }
    }
    
    const h = line.indexOf('#');
    const base = h >= 0 ? line.slice(0, h) : line;
    return `${base}#${encodeURIComponent(name)}`;
}

function b64urlRaw(str) {
    return b64encode(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function serializeNodes(nodes, format) {
    if (format === 'clash') {
        return stringifyYaml({ proxies: serializeClashResult(nodes).proxies });
    }
    // 有些机场/工具把 userinfo 整体 encodeURIComponent,连 uuid:password 的分隔冒号
    // 也写成了 %3A。mihomo 的 Go URL 解析器不把 %3A 当分隔符(只有裸冒号才分割),
    // 于是整串被当成 username、password 为空 —— TUIC 等认证直接失败(节点还在但连不上)。
    // 输出前把 userinfo 里的 %3A 还原成冒号;其余字节一律不动,保持「原样透传」性质。
    return b64encode(nodes.map((n) => n.raw).filter(Boolean).map(normalizeUriUserInfo).join('\n'));
}

/**
 * 只修一种坏编码:userinfo 段(用户名:密码)里没有裸冒号、但含 %3A ——
 * 即分隔冒号被整体编码了。此时把 %3A 还原成 ':',让 mihomo 等按标准语义
 * 把 username/password 拆开。userinfo 已有裸冒号(分隔正常)或没有 %3A 的
 * 一律原样返回;query / fragment 里的 %3A 完全不碰。
 *
 * 只对 userinfo **恒为 user:password 语义**的协议生效(tuic / ss / socks / http),
 * 由 URI_PROTOCOL_USERPASS 白名单限定。vless(vmess) 的 userinfo 是单个 uuid、
 * trojan / anytls 是单个密码、hysteria2 可能是单 token —— 这些协议里 %3A 属于
 * 值本身的一部分,还原反而会改坏语义,所以明确排除。
 */
const URI_PROTOCOL_USERPASS = new Set(['tuic', 'ss', 'socks', 'socks5', 'http', 'https']);

function normalizeUriUserInfo(line) {
    const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^@/?#]*)@/.exec(line);
    if (!m) return line;
    const scheme = m[1].slice(0, -3).toLowerCase(); // 去掉 '://'
    if (!URI_PROTOCOL_USERPASS.has(scheme)) return line;
    const userinfo = m[2];
    if (!/%3A/i.test(userinfo) || userinfo.includes(':')) return line;
    return `${m[1]}${userinfo.replace(/%3A/gi, ':')}@${line.slice(m[0].length)}`;
}

/**
 * Clash 输出主逻辑:Clash 源节点用原样 obj;URI 源节点经 uriToClashObj
 * 转换(字段映射经真实 mihomo 逐节点验证,见 uri2clash.js 头注)。
 * 转换失败的节点**丢弃并计数**(宁可少一个,也不给 mihomo 塞半截对象拒载全局)。
 * 另做两件归一化:mieru transport 大写(mihomo 硬校验)、名称去重
 * (mihomo 遇 duplicate proxy name 会拒载整个配置)。
 */
export function serializeClashResult(nodes) {
    const proxies = [];
    let converted = 0;
    let dropped = 0;
    for (const n of nodes) {
        if (n.obj) {
            proxies.push(normalizeMieruTransport(n.obj));
            continue;
        }
        const o = n.raw ? uriToClashObj(n.raw, n.name) : null;
        if (o) {
            proxies.push(normalizeMieruTransport(o));
            converted += 1;
        } else {
            dropped += 1;
        }
    }
    // 名称去重:重复时追加 -2/-3(与参考实现一致,避免 mihomo duplicate proxy name)。
    // 审计 S4 修复:改名结果也要写回 seen —— 否则原始名 A,A,A-2 会生成重复的 A-2。
    const seen = new Map();
    for (const p of proxies) {
        const base = String(p.name || '');
        const c = seen.get(base) || 0;
        seen.set(base, c + 1);
        if (c > 0) {
            let n = 2;
            while (seen.has(`${base}-${n}`)) n += 1;
            p.name = `${base}-${n}`;
            seen.set(p.name, (seen.get(p.name) || 0) + 1);
        }
    }
    return { proxies, converted, dropped };
}

export function summarize(nodes) {
    return nodes.map((n) => ({
        id: n.id,
        type: n.type,
        name: n.name,
        server: n.server,
        port: n.port,
    }));
}

export const REGIONS = [
    { code: 'HK', flag: '🇭🇰', kw: ['香港', 'hongkong', 'hong kong', 'hk', 'hkg', '深港', '沪港', '京港', '🇭🇰'] },
    { code: 'TW', flag: '🇹🇼', kw: ['台湾', '台灣', 'taiwan', 'tw', 'twn', 'tpe', '🇹🇼', '新北', '彰化'] },
    { code: 'JP', flag: '🇯🇵', kw: ['日本', 'japan', 'jp', 'jpn', '东京', '東京', '大阪', '埼玉', '🇯🇵'] },
    { code: 'SG', flag: '🇸🇬', kw: ['新加坡', 'singapore', 'sg', 'sgp', '狮城', '🇸🇬'] },
    { code: 'US', flag: '🇺🇸', kw: ['美国', '美國', 'united states', 'usa', 'us', '🇺🇸', '洛杉矶', '圣何塞', '西雅图', '硅谷', '达拉斯'] },
    { code: 'KR', flag: '🇰🇷', kw: ['韩国', '韓國', 'korea', 'kr', 'kor', '首尔', '首爾', '🇰🇷'] },
    { code: 'MO', flag: '🇲🇴', kw: ['澳门', '澳門', 'macau', 'macao', 'mo', '🇲🇴'] },
    { code: 'GB', flag: '🇬🇧', kw: ['英国', '英國', 'united kingdom', 'uk', 'gb', 'gbr', '伦敦', '🇬🇧'] },
    { code: 'DE', flag: '🇩🇪', kw: ['德国', '德國', 'germany', 'de', 'deu', '法兰克福', '🇩🇪'] },
    { code: 'FR', flag: '🇫🇷', kw: ['法国', '法國', 'france', 'fr', 'fra', '巴黎', '🇫🇷'] },
    { code: 'NL', flag: '🇳🇱', kw: ['荷兰', '荷蘭', 'netherlands', 'nl', 'nld', '阿姆斯特丹', '🇳🇱'] },
    { code: 'FI', flag: '🇫🇮', kw: ['芬兰', '芬蘭', 'finland', 'fi', 'fin', '赫尔辛基', '🇫🇮'] },
    { code: 'SE', flag: '🇸🇪', kw: ['瑞典', 'sweden', 'se', 'swe', '斯德哥尔摩', '🇸🇪'] },
    { code: 'NO', flag: '🇳🇴', kw: ['挪威', 'norway', 'no', 'nor', '奥斯陆', '🇳🇴'] },
    { code: 'DK', flag: '🇩🇰', kw: ['丹麦', '丹麥', 'denmark', 'dk', 'dnk', '🇩🇰'] },
    { code: 'IS', flag: '🇮🇸', kw: ['冰岛', '冰島', 'iceland', 'is', '🇮🇸'] },
    { code: 'IE', flag: '🇮🇪', kw: ['爱尔兰', '愛爾蘭', 'ireland', 'ie', 'irl', '都柏林', '🇮🇪'] },
    { code: 'AT', flag: '🇦🇹', kw: ['奥地利', '奧地利', 'austria', 'at', 'aut', '维也纳', '🇦🇹'] },
    { code: 'CH', flag: '🇨🇭', kw: ['瑞士', 'switzerland', 'ch', 'che', '苏黎世', '🇨🇭'] },
    { code: 'PT', flag: '🇵🇹', kw: ['葡萄牙', 'portugal', 'pt', 'prt', '里斯本', '🇵🇹'] },
    { code: 'PL', flag: '🇵🇱', kw: ['波兰', '波蘭', 'poland', 'pl', 'pol', '华沙', '🇵🇱'] },
    { code: 'CZ', flag: '🇨🇿', kw: ['捷克', 'czech', 'cz', 'cze', '布拉格', '🇨🇿'] },
    { code: 'GR', flag: '🇬🇷', kw: ['希腊', '希臘', 'greece', 'gr', 'grc', '🇬🇷'] },
    { code: 'RO', flag: '🇷🇴', kw: ['罗马尼亚', '羅馬尼亞', 'romania', 'ro', 'rou', '🇷🇴'] },
    { code: 'HU', flag: '🇭🇺', kw: ['匈牙利', 'hungary', 'hu', 'hun', '布达佩斯', '🇭🇺'] },
    { code: 'RU', flag: '🇷🇺', kw: ['俄罗斯', '俄羅斯', 'russia', 'ru', 'rus', '莫斯科', '🇷🇺'] },
    { code: 'UA', flag: '🇺🇦', kw: ['乌克兰', '烏克蘭', 'ukraine', 'ua', 'ukr', '基辅', '🇺🇦'] },
    { code: 'KZ', flag: '🇰🇿', kw: ['哈萨克', '哈薩克', 'kazakhstan', 'kz', 'kaz', '🇰🇿'] },
    { code: 'CA', flag: '🇨🇦', kw: ['加拿大', 'canada', 'ca', 'can', '🇨🇦'] },
    { code: 'AU', flag: '🇦🇺', kw: ['澳大利亚', '澳洲', 'australia', 'au', 'aus', '悉尼', '🇦🇺'] },
    { code: 'NZ', flag: '🇳🇿', kw: ['新西兰', '新西蘭', 'new zealand', 'nz', '🇳🇿'] },
    { code: 'IN', flag: '🇮🇳', kw: ['印度', 'india', 'in', 'ind', '孟买', '🇮🇳'] },
    { code: 'TR', flag: '🇹🇷', kw: ['土耳其', 'turkey', 'tr', 'tur', '伊斯坦布尔', '🇹🇷'] },
    { code: 'BR', flag: '🇧🇷', kw: ['巴西', 'brazil', 'br', 'bra', '圣保罗', '🇧🇷'] },
    { code: 'AR', flag: '🇦🇷', kw: ['阿根廷', 'argentina', 'ar', 'arg', '🇦🇷'] },
    { code: 'CL', flag: '🇨🇱', kw: ['智利', 'chile', 'cl', '圣地亚哥', '圣地亚哥', '🇨🇱'] },
    { code: 'MX', flag: '🇲🇽', kw: ['墨西哥', 'mexico', 'mx', '🇲🇽'] },
    { code: 'IL', flag: '🇮🇱', kw: ['以色列', 'israel', 'il', '🇮🇱'] },
    { code: 'AE', flag: '🇦🇪', kw: ['阿联酋', '阿聯酋', 'united arab emirates', 'uae', 'ae', '迪拜', '🇦🇪'] },
    { code: 'ZA', flag: '🇿🇦', kw: ['南非', 'south africa', 'za', '🇿🇦'] },
    { code: 'EG', flag: '🇪🇬', kw: ['埃及', 'egypt', 'eg', '🇪🇬'] },
    { code: 'IT', flag: '🇮🇹', kw: ['意大利', '義大利', 'italy', 'it', 'ita', '米兰', '🇮🇹'] },
    { code: 'ES', flag: '🇪🇸', kw: ['西班牙', 'spain', 'es', 'esp', '马德里', '🇪🇸'] },
    { code: 'MY', flag: '🇲🇾', kw: ['马来西亚', '馬來西亞', 'malaysia', 'my', 'mys', '🇲🇾'] },
    { code: 'TH', flag: '🇹🇭', kw: ['泰国', '泰國', 'thailand', 'th', 'tha', '曼谷', '🇹🇭'] },
    { code: 'VN', flag: '🇻🇳', kw: ['越南', 'vietnam', 'vn', 'vnm', '🇻🇳'] },
    { code: 'PH', flag: '🇵🇭', kw: ['菲律宾', '菲律賓', 'philippines', 'ph', 'phl', '🇵🇭'] },
    { code: 'ID', flag: '🇮🇩', kw: ['印尼', '印度尼西亚', 'indonesia', 'id', 'idn', '雅加达', '🇮🇩'] },
    { code: 'KH', flag: '🇰🇭', kw: ['柬埔寨', 'cambodia', 'kh', '🇰🇭'] },
    { code: 'MM', flag: '🇲🇲', kw: ['缅甸', '緬甸', 'myanmar', 'mm', '🇲🇲'] },
    { code: 'BD', flag: '🇧🇩', kw: ['孟加拉', 'bangladesh', 'bd', '🇧🇩'] },
    { code: 'PK', flag: '🇵🇰', kw: ['巴基斯坦', 'pakistan', 'pk', '🇵🇰'] },
    { code: 'LK', flag: '🇱🇰', kw: ['斯里兰卡', '斯里蘭卡', 'sri lanka', 'lk', '🇱🇰'] },
    { code: 'MN', flag: '🇲🇳', kw: ['蒙古', 'mongolia', 'mn', '🇲🇳'] },
    { code: 'CN', flag: '🇨🇳', kw: ['中国', '中國', 'china', 'cn', 'chn', '回国', '國內', '国内', '🇨🇳'] },
];

const MATCHERS = REGIONS.map((r) => ({
    code: r.code,
    flag: r.flag,
    
    loose: r.kw.filter((k) => !/^[a-z]{1,3}$/.test(k)).map((k) => k.toLowerCase()),
    strict: r.kw
        .filter((k) => /^[a-z]{1,3}$/.test(k))
        .map((k) => ({ kw: k.toLowerCase(), re: new RegExp(`(^|[^a-z])${k}([^a-z]|$)`, 'i') })),
}));

export function regionOf(name) {
    const s = String(name || '').toLowerCase();
    if (!s) return '';
    let best = null;
    const consider = (code, len) => {
        if (!best || len > best.len) best = { code, len };
    };
    for (const m of MATCHERS) {
        for (const k of m.loose) {
            if (s.includes(k)) consider(m.code, k.length);
        }
        for (const { kw, re } of m.strict) {
            if (re.test(s)) consider(m.code, kw.length);
        }
    }
    return best ? best.code : '';
}

export function flagOf(code) {
    return REGIONS.find((r) => r.code === code)?.flag || '';
}
