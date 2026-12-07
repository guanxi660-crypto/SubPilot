<template>
    <div class="p-6 md:p-10 max-w-5xl mx-auto pb-28 md:pb-20">
        <div class="flex items-center gap-3 flex-wrap">
            <h1 class="text-2xl font-bold">MCP 接入</h1>
            <span class="type-badge type-default">Model Context Protocol</span>
        </div>
        <p class="text-slate-500 text-sm mt-1">
            把 SubPilot 接到支持 MCP 的客户端（Claude Code / Codex / OpenClaw …），
            让模型直接读订阅、查节点、建订阅。鉴权用下面的 API Token，不是网页登录令牌。
        </p>

        <!-- 连接信息 -->
        <div class="card p-6 mt-6 fade-up">
            <div class="text-sm font-semibold">连接地址</div>
            <div class="mt-3 flex items-center gap-2 flex-wrap">
                <code class="flex-1 min-w-[240px] bg-panel2 rounded-lg px-3 py-2 text-xs font-mono break-all">{{ endpoint }}</code>
                <button class="btn-ghost text-xs" @click="copy(endpoint)">复制</button>
            </div>
            <div class="text-[11px] text-slate-600 mt-2">
                只接受 <code>POST</code>；鉴权头 <code>Authorization: Bearer &lt;Token&gt;</code>。
                GET / DELETE 返回 405（与哪吒面板的 MCP 行为一致）。
            </div>

            <div class="text-sm font-semibold mt-6">客户端配置</div>
            <pre class="mt-3 bg-panel2 rounded-xl p-4 text-[11px] font-mono overflow-auto whitespace-pre">{{ snippet }}</pre>
            <div class="flex gap-2 mt-3 flex-wrap">
                <button class="btn-ghost text-xs" @click="copy(snippet)">复制配置</button>
                <span class="text-[11px] text-slate-600 self-center">
                    Token 只显示一次，丢了就删掉重建。
                </span>
            </div>
        </div>

        <!-- Token 管理 -->
        <div class="card p-6 mt-4 fade-up" style="--d:80ms">
            <div class="flex items-center gap-2 flex-wrap">
                <div class="text-sm font-semibold">API Token</div>
                <span class="text-[11px] text-slate-600">read 只能读；write 可增删改订阅</span>
            </div>

            <div class="grid md:grid-cols-[1fr_140px_auto] gap-2 mt-4 items-end">
                <div>
                    <label class="text-xs text-slate-500">名称</label>
                    <input v-model="newName" class="input mt-1" placeholder="例如 claude-code" @keyup.enter="createToken" />
                </div>
                <div>
                    <label class="text-xs text-slate-500">Scope</label>
                    <select v-model="newScope" class="input mt-1">
                        <option value="read">read（只读）</option>
                        <option value="write">write（读写）</option>
                    </select>
                </div>
                <button class="btn-primary text-xs" :disabled="creating" @click="createToken">
                    {{ creating ? '创建中…' : '创建 Token' }}
                </button>
            </div>

            <div v-if="freshToken" class="mt-4 rounded-xl border border-amber-400/40 bg-amber-400/5 p-4">
                <div class="text-xs text-amber-300/90 font-semibold">新 Token（只显示这一次，复制好再关）</div>
                <div class="mt-2 flex items-center gap-2 flex-wrap">
                    <code class="flex-1 min-w-[240px] bg-panel2 rounded-lg px-3 py-2 text-xs font-mono break-all">{{ freshToken }}</code>
                    <button class="btn-ghost text-xs" @click="copy(freshToken)">复制</button>
                    <button class="btn-ghost text-xs" @click="freshToken = ''">知道了</button>
                </div>
            </div>

            <div v-if="!tokens.length" class="text-xs text-slate-600 mt-5">还没有 Token。</div>
            <div v-else class="mt-5 divide-y divide-line/60">
                <div v-for="t in tokens" :key="t.id" class="py-3 flex items-center gap-3 flex-wrap">
                    <div class="min-w-0">
                        <div class="text-sm truncate">{{ t.name }}</div>
                        <div class="text-[11px] text-slate-600 mt-0.5">
                            <span class="type-badge" :class="t.scope === 'write' ? 'type-tuic' : 'type-default'">{{ t.scope }}</span>
                            <span class="ml-2">创建于 {{ fmt(t.createdAt) }}</span>
                            <span v-if="t.expiresAt" class="ml-2 text-amber-300/80">到期 {{ fmt(t.expiresAt) }}</span>
                        </div>
                    </div>
                    <button class="btn-ghost text-xs ml-auto !text-rose-300/90" @click="removeToken(t)">吊销</button>
                </div>
            </div>
        </div>

        <!-- 工具清单 -->
        <div class="card p-6 mt-4 fade-up" style="--d:160ms">
            <div class="text-sm font-semibold">可用工具（{{ tools.length }}）</div>
            <div class="mt-3 overflow-auto">
                <table class="w-full text-xs">
                    <thead class="text-slate-500 text-left">
                        <tr>
                            <th class="py-2 pr-4 font-medium">工具</th>
                            <th class="py-2 pr-4 font-medium">Scope</th>
                            <th class="py-2 font-medium">说明</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="t in tools" :key="t.name" class="border-t border-line/50">
                            <td class="py-2 pr-4 font-mono whitespace-nowrap">{{ t.name }}</td>
                            <td class="py-2 pr-4">
                                <span class="type-badge" :class="t.scope === 'write' ? 'type-tuic' : 'type-default'">{{ t.scope }}</span>
                            </td>
                            <td class="py-2 text-slate-400">{{ t.description }}</td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </div>

        <div class="text-[11px] text-slate-600 mt-4">
            也可以在「设置」里改默认 MCP 行为；Token 存在服务端快照里，只有哈希，明文不落库。
        </div>
    </div>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue';
import { useMessage } from 'naive-ui';
import { api } from '../stores/auth.js';

const message = useMessage();
const tokens = ref([]);
const tools = ref([]);
const newName = ref('');
const newScope = ref('read');
const creating = ref(false);
const freshToken = ref('');

// 站点配置了 publicBaseUrl（反代/自定义域）时优先用它：客户端拿到的地址
// 必须是外部可达的，不能是浏览器当前命中的内网地址。
const publicBase = ref('');
const endpoint = computed(() => `${(publicBase.value || location.origin).replace(/\/+$/, '')}/mcp`);
const snippet = computed(() => {
    const t = freshToken.value || '<你的 Token>';
    return JSON.stringify(
        {
            mcpServers: {
                subpilot: {
                    type: 'http',
                    url: endpoint.value,
                    headers: { Authorization: `Bearer ${t}` },
                },
            },
        },
        null,
        2,
    );
});

function fmt(s) {
    if (!s) return '';
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return s;
    return d.toLocaleString();
}

async function copy(text) {
    try {
        await navigator.clipboard.writeText(text);
        message.success('已复制');
    } catch {
        message.error('复制失败，请手动选中');
    }
}

async function load() {
    try {
        const s = await api('/api/settings');
        publicBase.value = s.data?.publicBaseUrl || '';
    } catch {
        // 设置读不到就退回当前 origin
    }
    try {
        const r = await api('/api/mcp/tokens');
        tokens.value = r.data || [];
    } catch (e) {
        message.error(e.message);
    }
    try {
        const r = await api('/api/utils/mcp-tools');
        tools.value = r.data?.tools || [];
    } catch {
        // 工具清单拿不到不影响 Token 管理
    }
}

async function createToken() {
    const name = newName.value.trim();
    if (!name) return message.error('先填个名称');
    creating.value = true;
    try {
        const r = await api('/api/mcp/tokens', {
            method: 'POST',
            body: JSON.stringify({ name, scope: newScope.value }),
        });
        freshToken.value = r.data.token;
        newName.value = '';
        await load();
        message.success('Token 已创建');
    } catch (e) {
        message.error(e.message);
    } finally {
        creating.value = false;
    }
}

async function removeToken(t) {
    if (!confirm(`吊销 Token「${t.name}」？正在用的客户端会立刻失效。`)) return;
    try {
        await api(`/api/mcp/tokens/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
        await load();
        message.success('已吊销');
    } catch (e) {
        message.error(e.message);
    }
}

onMounted(load);
</script>
