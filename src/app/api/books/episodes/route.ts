import { NextRequest, NextResponse } from "next/server";
import { getSupabaseClient } from "@/storage/database/supabase-client";

// GET: list all episodes
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const series = searchParams.get("series");
    const status = searchParams.get("status");

    const client = getSupabaseClient();
    let query = client.from("book_episodes").select("*").order("created_at", { ascending: false });
    if (series) query = query.eq("series_name", series);
    if (status) query = query.eq("status", status);

    const { data, error } = await query;
    if (error) throw error;
    return NextResponse.json({ data });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}

// POST: create new episode
// 安全封口：无鉴权写入风险，整体禁用（与 /api/books/episodes/[id]/pages、import、import-from-r2 子路由一致）。
// Production 绘本集管理已迁移至 Worker /v1/admin/episodes。
export async function POST() {
  return NextResponse.json(
    { error: "内容管理权限体系尚未建立，此接口暂不开放" },
    { status: 403 }
  );
}
