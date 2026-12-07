// MCP（Model Context Protocol）服务端 —— Streamable HTTP，POST /mcp。
//
// 形态对齐哪吒监控 V2：JSON-RPC 2.0，`Authorization: Bearer` + PAT，
// 只接受 API Token（不接受网页登录令牌），支持 initialize / ping /
// tools/list / tools/call，GET 与 DELETE 返回 405。
//
// 工具分两档 scope：
//   read  —— 读订阅 / 组合 / 文件 / 设置 / 统计、解析节点、生成转换链接
//   write —— 创建、修改、删除订阅；改设置
// Token 明文只在创建时返回一次，库里存 SHA-256。

import { createHash, randomBytes } from 'node:crypto';
import { defaultSettings, loadSnapshot, loadStats, mutate } from './storage.js';
import { previewText } from './pipeline.js';
import { fail, json, nowIso, randId, safeEqual } from './util.js';
import { convertedBackendLink, publicBase } from './convert.js';

const MCP_PROTOCOL = '2025-06-18';
const MAX_BODY = 8 * 1024 * 1024;

class McpError extends Error {
    constructor(message, code = -32602) {
        super(message);
        this.code = code;
    }
}

function sha256(s) {
    return createHash('sha256').update(String(s)).digest('hex');
}

export function newPat() {
    return 'spp_' + randomBytes(24).toString('base64url');
}

/** 工具清单（同时供 tools/list 和前端展示） */
export const MCP_TOOLS = [
    {
        name: 'meta.whoami',
        scope: 'read',
        description: '返回当前 Token 的名称、scope 与站点信息。',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'subs.list',
        scope: 'read',
        description: '列出全部订阅（名称、来源、节点数等摘要，不含正文）。',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'subs.get',
        scope: 'read',
        description: '读取一条订阅的完整内容。',
        inputSchema: {
            type: 'object',
            properties: { name: { type: 'string', description: '订阅名称' } },
            required: ['name'],
            additionalProperties: false,
        },
    },
    {
        name: 'subs.preview',
        scope: 'read',
        description: '解析订阅内容（URI 列表或 Clash YAML），返回节点摘要与兼容性提示。',
        inputSchema: {
            type: 'object',
            properties: {
                content: { type: 'string', description: 'URI 列表 / Clash YAML 正文' },
                process: { type: 'array', description: '可选算子链', items: { type: 'object' } },
            },
            required: ['content'],
            additionalProperties: false,
        },
    },
    {
        name: 'subs.create',
        scope: 'write',
        description: '新建订阅。name 即分发路径，source=local 时 content 为节点内容。',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string' },
                source: { type: 'string', enum: ['local', 'remote'] },
                content: { type: 'string' },
                url: { type: 'string' },
                displayName: { type: 'string' },
                remark: { type: 'string' },
                process: { type: 'array', items: { type: 'object' } },
            },
            required: ['name'],
            additionalProperties: false,
        },
    },
    {
        name: 'subs.update',
        scope: 'write',
        description: '修改订阅字段；只传要改的键。',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string', description: '现有订阅名称（定位用）' },
                patch: { type: 'object', description: '要修改的字段：content/url/displayName/remark/process' },
            },
            required: ['name', 'patch'],
            additionalProperties: false,
        },
    },
    {
        name: 'subs.delete',
        scope: 'write',
        description: '删除订阅。',
        inputSchema: {
            type: 'object',
            properties: { name: { type: 'string' } },
            required: ['name'],
            additionalProperties: false,
        },
    },
    {
        name: 'collections.list',
        scope: 'read',
        description: '列出组合（多订阅拼接）。',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'files.list',
        scope: 'read',
        description: '列出文档（规则集 / 模板 / 片段）。',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'convert.link',
        scope: 'read',
        description: '生成订阅的分发 / 转换链接。',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string' },
                kind: { type: 'string', enum: ['sub', 'collection', 'converted', 'file'] },
            },
            required: ['name'],
            additionalProperties: false,
        },
    },
    {
        name: 'settings.get',
        scope: 'read',
        description: '读取站点设置（密钥已脱敏）。',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'stats.get',
        scope: 'read',
        description: '读取访问统计。',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
];

function toolByName(name) {
    return MCP_TOOLS.find((t) => t.name === name) || null;
}

function rpcResult(id, result) {
    return json({ jsonrpc: '2.0', id, result }, 200);
}

function rpcError(id, code, message) {
    return json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }, 200);
}

function toolOk(id, data) {
    return rpcResult(id, {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        structuredContent: data,
        isError: false,
    });
}

function toolFail(id, message) {
    return rpcResult(id, { content: [{ type: 'text', text: message }], isError: true });
}

/** 校验 PAT，返回 { token, scope } 或 null */
async function authPat(env, request) {
    const auth = request.headers.get('Authorization') || '';
    if (!auth.toLowerCase().startsWith('bearer ')) return null;
    const raw = auth.slice(7).trim();
    if (!raw) return null;

    // 兼容直接用SUB_PILOT 主令牌调试：仅当显式配置 MCP_ALLOW_MAIN_TOKEN=1
    const main = String(env.SUBPILOT_TOKEN || '');
    if (env.MCP_ALLOW_MAIN_TOKEN === '1' && main && safeEqual(raw, main)) {
        return { id: 'main', name: '主访问令牌', scope: 'write' };
    }

    if (!raw.startsWith('spp_')) return null;
    const snap = await loadSnapshot(env);
    const list = snap?.settings?.mcp?.tokens;
    if (!Array.isArray(list)) return null;
    const h = sha256(raw);
    const hit = list.find((t) => t.hash && safeEqual(t.hash, h));
    if (!hit) return null;
    if (hit.expiresAt && Date.parse(hit.expiresAt) < Date.now()) return null;
    return { id: hit.id, name: hit.name, scope: hit.scope === 'write' ? 'write' : 'read' };
}

function requireScope(auth, tool) {
    if (tool.scope === 'write' && auth.scope !== 'write') {
        throw new McpError(`工具 ${tool.name} 需要 write scope，当前 Token 只有 read`, -32003);
    }
}

async function runTool(env, auth, name, args, request) {
    const snap = await loadSnapshot(env);
    const s = snap.settings || defaultSettings();

    switch (name) {
        case 'meta.whoami':
            return {
                token: auth.name,
                scope: auth.scope,
                site: s.publicBaseUrl || '',
                mcpProtocol: MCP_PROTOCOL,
                tools: MCP_TOOLS.length,
            };

        case 'subs.list':
            return (snap.subs || []).map((x) => ({
                name: x.name,
                displayName: x.displayName || '',
                source: x.source,
                remark: x.remark || '',
                process: Array.isArray(x.process) ? x.process.length : 0,
                updatedAt: x.updatedAt || x.createdAt || '',
            }));

        case 'subs.get': {
            const sub = (snap.subs || []).find((x) => x.name === args.name);
            if (!sub) throw new McpError(`订阅不存在：${args.name}`, -32004);
            return sub;
        }

        case 'subs.preview': {
            if (typeof args.content !== 'string') throw new McpError('content 必须是字符串');
            const chain = Array.isArray(args.process) ? args.process : [];
            const preview = await previewText(args.content, chain);
            return {
                format: preview.format,
                total: (preview.nodes || []).length,
                log: preview.log || [],
                nodes: (preview.nodes || []).map((n) => ({
                    name: n.name,
                    type: n.type,
                    server: n.server,
                    port: n.port,
                    region: n.region || '',
                })),
            };
        }

        case 'subs.create': {
            const nameErr = validateName(args.name);
            if (nameErr) throw new McpError(nameErr);
            let created = null;
            await mutate(env, (s2) => {
                if ((s2.subs || []).some((x) => x.name === args.name)) {
                    throw new McpError(`名称已被占用：${args.name}`, -32004);
                }
                const sub = {
                    name: String(args.name),
                    displayName: String(args.displayName || ''),
                    source: args.source === 'remote' ? 'remote' : 'local',
                    content: String(args.content || ''),
                    url: String(args.url || ''),
                    ua: '',
                    remark: String(args.remark || ''),
                    process: Array.isArray(args.process) ? args.process : [],
                    createdAt: nowIso(),
                    updatedAt: nowIso(),
                };
                s2.subs.push(sub);
                created = sub;
            });
            return created;
        }

        case 'subs.update': {
            const patch = args.patch;
            if (!patch || typeof patch !== 'object') throw new McpError('patch 必须是对象');
            let updated = null;
            await mutate(env, (s2) => {
                const sub = (s2.subs || []).find((x) => x.name === args.name);
                if (!sub) throw new McpError(`订阅不存在：${args.name}`, -32004);
                for (const key of ['content', 'url', 'displayName', 'remark']) {
                    if (typeof patch[key] === 'string') sub[key] = patch[key];
                }
                if (Array.isArray(patch.process)) sub.process = patch.process;
                if (patch.source === 'local' || patch.source === 'remote') sub.source = patch.source;
                sub.updatedAt = nowIso();
                updated = sub;
            });
            return updated;
        }

        case 'subs.delete': {
            let removed = false;
            await mutate(env, (s2) => {
                const before = (s2.subs || []).length;
                s2.subs = (s2.subs || []).filter((x) => x.name !== args.name);
                removed = s2.subs.length !== before;
            });
            if (!removed) throw new McpError(`订阅不存在：${args.name}`, -32004);
            return { deleted: args.name };
        }

        case 'collections.list':
            return (snap.collections || []).map((c) => ({
                name: c.name,
                remark: c.remark || '',
                subs: Array.isArray(c.subs) ? c.subs : [],
                updatedAt: c.updatedAt || c.createdAt || '',
            }));

        case 'files.list':
            return (snap.files || []).map((f) => ({
                name: f.name,
                kind: f.kind || '',
                remark: f.remark || '',
                size: String(f.content || '').length,
                updatedAt: f.updatedAt || f.createdAt || '',
            }));

        case 'convert.link': {
            const kind = args.kind || 'sub';
            const base = publicBase(request, s);
            if (kind === 'sub') {
                if (!(snap.subs || []).some((x) => x.name === args.name)) {
                    throw new McpError(`订阅不存在：${args.name}`, -32004);
                }
                return { kind, name: args.name, link: `${base}/download/${encodeURIComponent(args.name)}` };
            }
            if (kind === 'collection') {
                if (!(snap.collections || []).some((x) => x.name === args.name)) {
                    throw new McpError(`组合不存在：${args.name}`, -32004);
                }
                return { kind, name: args.name, link: `${base}/download/collection/${encodeURIComponent(args.name)}` };
            }
            if (kind === 'converted') {
                const item = (snap.converted || []).find((x) => x.name === args.name);
                if (!item) throw new McpError(`成品不存在：${args.name}`, -32004);
                return {
                    kind,
                    name: args.name,
                    link: convertedBackendLink({
                        env,
                        snap,
                        item,
                        base,
                        code: (snap.shares || []).find((x) => x.type === 'converted' && x.name === args.name)?.code || '',
                    }),
                };
            }
            if (kind === 'file') {
                if (!(snap.files || []).some((x) => x.name === args.name)) {
                    throw new McpError(`文档不存在：${args.name}`, -32004);
                }
                return { kind, name: args.name, link: `${base}/file/${encodeURIComponent(args.name)}` };
            }
            throw new McpError(`不支持的 kind：${kind}`);
        }

        case 'settings.get': {
            const copy = JSON.parse(JSON.stringify(s));
            if (copy.ai?.apiKey) copy.ai.apiKey = '***';
            if (copy.sync?.gist?.token) copy.sync.gist.token = '***';
            if (copy.sync?.webdav?.pass) copy.sync.webdav.pass = '***';
            if (copy.telegram?.botToken) copy.telegram.botToken = '***';
            if (copy.mcp?.tokens) copy.mcp.tokens = copy.mcp.tokens.map((t) => ({ ...t, hash: undefined }));
            return copy;
        }

        case 'stats.get':
            return await loadStats(env);

        default:
            throw new McpError(`未知工具：${name}`, -32601);
    }
}

function validateName(name) {
    const s = String(name || '').trim();
    if (!s) return 'name 不能为空';
    if (/[/\\?#%]/.test(s)) return 'name 不能包含 / \\ ? # %';
    if (s.length > 80) return 'name 过长（最多 80 字符）';
    return '';
}

export async function handleMcp(request, env) {
    const method = request.method.toUpperCase();
    if (method !== 'POST') {
        return json({ error: 'Method Not Allowed' }, 405, { Allow: 'POST' });
    }

    const len = Number(request.headers.get('Content-Length') || 0);
    if (len && len > MAX_BODY) return fail('请求体过大（上限 8 MiB）', 413);

    const auth = await authPat(env, request);
    if (!auth) {
        return json(
            { jsonrpc: '2.0', id: null, error: { code: -32001, message: '需要有效的 MCP API Token（Authorization: Bearer <PAT>）' } },
            401,
            { 'WWW-Authenticate': 'Bearer' },
        );
    }

    let body;
    try {
        body = await request.json();
    } catch {
        return rpcError(null, -32700, 'JSON 解析失败');
    }

    // 批量请求
    if (Array.isArray(body)) {
        const out = [];
        for (const item of body) out.push(await dispatch(env, auth, item, request));
        return json(out.filter(Boolean), 200);
    }
    const res = await dispatch(env, auth, body, request);
    if (!res) return new Response(null, { status: 202 });
    return res;
}

async function dispatch(env, auth, msg, request) {
    if (!msg || typeof msg !== 'object') return rpcError(null, -32600, '无效请求');
    const { id, method, params } = msg;

    if (method === 'notifications/initialized' || (method && method.startsWith('notifications/'))) {
        return null; // 202 Accepted
    }

    switch (method) {
        case 'initialize':
            return rpcResult(id, {
                protocolVersion: MCP_PROTOCOL,
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: 'subpilot', version: '1.0.0' },
            });

        case 'ping':
            return id === undefined ? null : rpcResult(id, {});

        case 'tools/list':
            return rpcResult(id, {
                tools: MCP_TOOLS.map((t) => ({
                    name: t.name,
                    description: t.description,
                    inputSchema: t.inputSchema,
                })),
            });

        case 'tools/call': {
            const name = params?.name;
            const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
            const tool = toolByName(name);
            if (!tool) return rpcError(id, -32601, `未知工具：${name}`);
            try {
                requireScope(auth, tool);
                const data = await runTool(env, auth, name, args, request);
                return toolOk(id, data);
            } catch (e) {
                if (e instanceof McpError) return toolFail(id, e.message);
                return toolFail(id, `工具执行失败：${e?.message || e}`);
            }
        }

        default:
            return rpcError(id, -32601, `未知方法：${method}`);
    }
}

/** 创建 PAT：返回明文（仅此一次） */
export async function createPat(env, { name, scope = 'read', expiresAt = null }) {
    const plain = newPat();
    const rec = {
        id: randId(12),
        name: String(name || '未命名').slice(0, 60),
        scope: scope === 'write' ? 'write' : 'read',
        hash: sha256(plain),
        createdAt: nowIso(),
        expiresAt: expiresAt || null,
    };
    await mutate(env, (s) => {
        s.settings = s.settings || {};
        s.settings.mcp = s.settings.mcp || { tokens: [] };
        s.settings.mcp.tokens = Array.isArray(s.settings.mcp.tokens) ? s.settings.mcp.tokens : [];
        s.settings.mcp.tokens.push(rec);
    });
    return { ...rec, hash: undefined, token: plain };
}
