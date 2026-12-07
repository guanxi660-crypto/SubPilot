<template>
    <div class="p-6 md:p-10 max-w-4xl mx-auto">
        <div>
            <h1 class="text-2xl font-bold">设置</h1>
            <p class="text-slate-500 text-sm mt-1">外观、分发与 AI 接口</p>
        </div>

        <!-- 外观 -->
        <div class="card p-5 mt-6 fade-up">
            <div class="text-sm font-semibold">外观</div>
            <div class="flex flex-wrap gap-2 mt-3">
                <button
                    v-for="k in THEME_ORDER"
                    :key="k"
                    class="btn-ghost !py-1.5 text-xs"
                    :class="themeMode === k ? '!border-accent/60 !text-accent2' : ''"
                    @click="setTheme(k)"
                >{{ THEME_META[k].icon }} {{ THEME_META[k].name }}</button>
            </div>
        </div>

        <!-- 分发密钥 -->
        <!-- 访问令牌卡片已移除：令牌由部署时的 SUBPILOT_TOKEN secret 固定，页面改不了它，
             输入/校验由登录页全权负责。在这里放一个「随机生成」只会造出永远 401 的假令牌。 -->
        <div class="card p-5 mt-4 fade-up" style="--d:50ms">
            <div class="text-sm font-semibold">分发密钥</div>
            <div class="text-[11px] text-slate-600 mt-1.5 leading-relaxed">
                「复制订阅」生成的链接里带的是<strong>按订阅派生的只读密钥</strong>（<code>?ft=</code>），
                而不是管理令牌 —— 拿到链接的人只能读这一个订阅，改不了任何东西。
                客户端配置里存的也是这个地址，所以这一点很重要。
            </div>
            <div class="mt-4">
                <label class="text-xs text-slate-500">对外基地址（可选）</label>
                <input
                    v-model="cfg.publicBaseUrl"
                    v-bind="NO_AUTOFILL"
                    name="sp-public-base-url"
                    class="input mt-1.5 font-mono !text-xs"
                    :placeholder="pageOrigin"
                />
                <div class="text-[11px] text-slate-600 mt-1 leading-relaxed">
                    生成 feed 链接时用。留空自动取请求来源；绑了自定义域名但后端仍走 workers.dev 时，填自定义域名。
                </div>
            </div>

            <button class="btn-ghost text-xs mt-4" :disabled="saving" @click="save">保存</button>

            <div class="flex flex-wrap gap-2 mt-4 pt-4 border-t border-line">
                <button class="btn-ghost text-xs" :disabled="busy" @click="rotateFeedKey">
                    ♻ 轮换分发密钥
                </button>
                <span v-if="rotatedAt" class="text-[11px] text-slate-500 self-center">
                    上次轮换：{{ new Date(rotatedAt).toLocaleString() }}
                </span>
            </div>
            <div class="text-[11px] text-amber-300/90 mt-3 leading-relaxed">
                ⚠ 轮换后，所有已发出的 /feed、/download 链接会立即失效，
                所有客户端都需要重新导入新的订阅地址。
            </div>
        </div>

        <!-- 关于 -->
        <div class="card p-5 mt-4 fade-up" style="--d:200ms">
            <div class="text-sm font-semibold">关于</div>
            <div class="text-[11px] text-slate-500 mt-3 space-y-1.5 leading-relaxed">
                <div>SubPilot <span class="font-mono">{{ backend.appVersion || '0.1.0' }}</span> · AGPL-3.0</div>
                <div>
                    本项目不实现格式转换，转换层为
                    <a href="https://github.com/Aethersailor/SubConverter-Extended" target="_blank" rel="noreferrer" class="text-accent2 hover:underline">SubConverter-Extended</a>
                    （GPL-3.0）；本项目未包含其源码，仅通过 HTTP 调用其 <code>/sub</code> 接口。
                </div>
                <div>
                    当前默认转换后端为本项目自建（基于 SubConverter-Extended），
                    <strong class="text-slate-400">公益免费提供</strong>，不承诺可用性、稳定性与实时性，请勿滥用。
                    长期使用或对稳定性有要求，建议在「转换」页换成自建后端。
                </div>
                <div>前端与交互参考 SubPilot-Archive 的设计体系。</div>
                <div>转换后端地址等已移至「转换」页配置。</div>
            </div>
            <div class="flex items-center gap-3 mt-4 pt-4 border-t border-line">
                <div class="text-[11px] text-slate-600 font-mono">
                    {{ auth.token ? `已登录 · ${auth.token.slice(0, 4)}…${auth.token.slice(-4)}` : '未登录' }}
                </div>
                <button class="btn-ghost text-xs ml-auto" @click="logout">退出登录</button>
            </div>
        </div>
    </div>
</template>

<script setup>
import { computed, onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useMessage } from 'naive-ui';
import { api, setToken, auth } from '../stores/auth.js';
import { backend, loadEnv } from '../stores/env.js';
import { THEME_META, THEME_ORDER, themeMode, setTheme } from '../stores/theme.js';
import { NO_AUTOFILL, secretFieldProps } from '../utils/inputs.js';

// API Key 输入框（点击「点击修改」后才渲染）走 v3 密钥框方案：
// text + 圆点伪装，密码管理器根本不认它是凭据字段 —— 见 utils/inputs.js。
const SECRET_FIELD = secretFieldProps();

const router = useRouter();
const message = useMessage();

// 模板表达式有全局白名单，location / window 不在其中 —— 在模板里直接写
// `location.origin` 拿到的是 undefined，渲染时会抛
// "Cannot read properties of undefined (reading 'origin')"。
// 这里先在 setup 作用域取好再给模板用。
const pageOrigin = location.origin;

const settings = ref({});
const saving = ref(false);
const busy = ref(false);
const rotatedAt = ref('');

const cfg = reactive({
    publicBaseUrl: '',
});

function logout() {
    setToken('');
    router.push('/login');
}

async function loadSettings() {
    try {
        const res = await api('/api/settings');
        settings.value = res.data || {};
        cfg.publicBaseUrl = res.data?.publicBaseUrl || '';
    } catch (e) {
        if (/令牌|401/.test(e.message)) router.push('/login');
    }
}

async function save() {
    saving.value = true;
    try {
        const res = await api('/api/settings', {
            method: 'POST',
            // 只提交本页负责的字段。后端是**部分更新**：未提供的字段保持原值，
            // 所以这里不能带上 subBackend —— 它已移到「转换」页，
            // 若跟着提交空值会把那边的设置清掉。
            body: JSON.stringify({
                publicBaseUrl: cfg.publicBaseUrl,
            }),
        });
        settings.value = res.data || {};
        message.success('已保存');
        await loadEnv(true);
    } catch (e) {
        message.error(e.message);
    } finally {
        saving.value = false;
    }
}

onMounted(async () => {
    document.addEventListener('click', onDocClick);
    await loadSettings();
    loadEnv(true);
});
</script>
