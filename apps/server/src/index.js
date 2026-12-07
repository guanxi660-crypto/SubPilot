// Cloudflare Worker 入口。
//
// 路由逻辑全部在 router.js（运行时无关），Node / Docker 入口
// apps/server/node/server.js 共用同一份。这里只做平台适配：
// 接住 fetch，补统一安全响应头。
import { handleRequest, withSecurityHeaders } from './router.js';

export default {
    async fetch(request, env, ctx) {
        return withSecurityHeaders(await handleRequest(request, env, ctx));
    },
};
