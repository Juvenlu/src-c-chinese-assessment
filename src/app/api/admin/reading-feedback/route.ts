import { NextRequest, NextResponse } from "next/server";
import { resolveWorkerUrl, WORKER_FETCH_INIT } from '../../lib/worker-target';

/**
 * Admin 阅读反馈 — Worker Proxy（READING-FEEDBACK-V2）
 *
 * GET /api/admin/reading-feedback →  GET /v1/admin/reading-feedback
 * （D1 权威：全部已完成绘本阅读记录 + 阅读反馈，只读）
 *
 * 鉴权：
 *   1. x-admin-password（Vercel 层不验证，直接转发给 Worker）
 *   2. X-SRC-Service-Key（Vercel → Worker 服务间鉴权）
 *
 * 安全：仅转发，不暴露家长邮箱、Token、密码等无关敏感信息；
 * 不修改任何阅读/反馈数据，仅做只读聚合查询代理。
 */

const WORKER_BASE_URL = resolveWorkerUrl(process.env.WORKER_BASE_URL, process.env);
const SERVICE_KEY = process.env.SRC_WORKER_SERVICE_KEY;

const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const WORKER_ENABLED =
  process.env.WORKER_GUEST_API_ENABLED === 'true' ||
  process.env.WORKER_CHILDREN_ENABLED === 'true' ||
  IS_PRODUCTION;

if (IS_PRODUCTION && (!WORKER_BASE_URL || !SERVICE_KEY)) {
  console.error('[admin/reading-feedback] Production 缺少 WORKER_BASE_URL 或 SRC_WORKER_SERVICE_KEY 配置');
}

export const runtime = 'nodejs';

/**
 * GET /api/admin/reading-feedback
 */
export async function GET(req: NextRequest) {
  if (!WORKER_ENABLED || !WORKER_BASE_URL || !SERVICE_KEY) {
    if (IS_PRODUCTION) {
      return NextResponse.json({ data: [], error: '服务配置错误' }, { status: 500 });
    }
    return NextResponse.json({ data: [], error: 'Worker 未启用' }, { status: 503 });
  }

  try {
    const adminPwd = req.headers.get('x-admin-password') || '';

    const res = await fetch(`${WORKER_BASE_URL}/v1/admin/reading-feedback`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-password': adminPwd,
        'X-SRC-Service-Key': SERVICE_KEY,
      },
      cache: 'no-store',
      ...WORKER_FETCH_INIT,
    });

    const data = await res.json();
    return NextResponse.json(data, { status: res.status });
  } catch (e: any) {
    console.error('[admin/reading-feedback] proxy error:', e);
    return NextResponse.json({ data: [], error: '网络错误' }, { status: 502 });
  }
}
