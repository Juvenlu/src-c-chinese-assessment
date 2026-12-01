import { NextResponse } from "next/server";

// 安全封口：Supabase 题库已随架构迁移废弃（生产数据源为 Worker / D1）。
// POST /api/seed 存在无鉴权写入与 force=true 清库风险，整体禁用，固定返回 403。
// 正式测评（Quick / Formal / 抽测闯关）题目均来自前端内置题库（src/lib/questions.ts），不受此封口影响。
// 题库读取走 /api/questions（GET 保留）。

export async function POST() {
  return NextResponse.json(
    { error: "题库管理功能暂未开放" },
    { status: 403 }
  );
}