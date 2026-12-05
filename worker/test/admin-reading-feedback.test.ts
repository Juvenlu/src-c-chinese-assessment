/**
 * READING-FEEDBACK-V2 — Admin 阅读反馈只读端点本地集成测试
 *
 * 覆盖：
 *  - GET /v1/admin/reading-feedback：仅返回已完成（completed=1）绘本
 *  - 历史已反馈 / 历史未反馈 / 部分反馈（仅一个维度）正确区分
 *  - 反馈与 child_id + custom_book_id 关联正确
 *  - 未持久化完成事件（pages_read=末页但 completed=0）不误判为已完成
 *  - 多孩子、多绘本、多渠道（home/class）场景
 *  - 鉴权：未授权/错误口令 → 401；无业务敏感字段外泄
 *
 * 设施：node:sqlite 内存库 + d1-shim，直接打 Worker fetch 入口（真实路由）。
 * 不写 Production，不发网络请求。
 */

import "./setup-webcrypto";
import "./setup-wasm-ext";
import { DatabaseSync } from "node:sqlite";
import { createD1Like } from "./d1-shim.js";
import worker from "../src/index.js";
import type { Env } from "../src/types.js";

// ————————————————————————————————————
// 极简测试框架
// ————————————————————————————————————

let passCount = 0;
let failCount = 0;
const failures: string[] = [];

function check(name: string, cond: boolean, detail?: string): void {
	if (cond) {
		passCount++;
		console.log(`  PASS  ${name}`);
	} else {
		failCount++;
		failures.push(name + (detail ? ` — ${detail}` : ""));
		console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
	}
}

// ————————————————————————————————————
// Schema（fixtures/schema.sql：复刻 Production D1 reading 相关表）
// ————————————————————————————————————

import { createMemoryDb } from "./sqlite-adapter.js";

const TEST_SERVICE_KEY = "test-service-key-fb-v2";
const TEST_ADMIN_PASSWORD = "test-admin-pwd-fb-v2";

function makeEnv(db: DatabaseSync): Env {
	return {
		DB: createD1Like(db) as unknown as Env["DB"],
		SRC_WORKER_SERVICE_KEY: TEST_SERVICE_KEY,
		SESSION_SECRET: "test-session-secret-fb-v2",
		ADMIN_PASSWORD: TEST_ADMIN_PASSWORD,
		JOIN_RATE_LIMITER: { limit: async () => ({ success: true }) },
	};
}

/** 请求助手：支持附加 header（x-admin-password 等） */
function makeRequest(
	path: string,
	init: { method?: string; headers?: Record<string, string> } = {},
): Request {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"X-SRC-Service-Key": TEST_SERVICE_KEY,
		...(init.headers ?? {}),
	};
	return new Request(`http://local${path}`, {
		method: init.method ?? "GET",
		headers,
	});
}

// ————————————————————————————————————
// 种子：2 家长（Ted/依依）· 2 绘本集 · 多本 custom_book · 多条阅读记录
// ————————————————————————————————————

const T0 = 1_700_000_000;

function makePagesJson(n: number): string {
	return JSON.stringify(
		Array.from({ length: n }, (_, i) => ({
			page: i + 1,
			text: `第${i + 1}页`,
			frontier: [],
			image_url: `https://r2/p${i + 1}.png`,
			original_text: `原${i + 1}`,
		})),
	);
}

function seed(db: DatabaseSync): void {
	// fixtures schema 不包含 parents 表（admin 端点不查 session，但外键依赖），手动补最小结构
	db.exec(`CREATE TABLE parents (
	  id TEXT PRIMARY KEY,
	  email TEXT UNIQUE NOT NULL,
	  password_hash TEXT,
	  email_verified INTEGER NOT NULL DEFAULT 0,
	  status TEXT NOT NULL DEFAULT 'active',
	  created_at INTEGER NOT NULL,
	  roles TEXT NOT NULL DEFAULT 'parent',
	  session_version INTEGER NOT NULL DEFAULT 0
	);`);
	db.exec(`INSERT INTO parents (id, email, password_hash, email_verified, status, created_at, roles, session_version) VALUES
		 ('p1', 'parent.a@example.com', 'HASH-1', 1, 'active', 100, 'parent', 0),
		 ('p2', 'parent.b@example.com', 'HASH-2', 1, 'active', 110, 'parent', 0)`);
	db.exec(`INSERT INTO children (id, parent_id, nickname, status) VALUES
		 ('c_ted',  'p1', 'Ted',   'active'),
		 ('c_yiyi', 'p2', '依依',   'active')`);

	// 绘本集 2 本：《西游记·大家都叫他孙悟空》(ep2) / 《翻个跟头上京城》(ep3)
	db.exec(`INSERT INTO book_episodes (id, series_name, episode_number, episode_title, status) VALUES
		 (2, '西游记', 1, '大家都叫他孙悟空', 'published'),
		 (3, '西游记', 2, '翻个跟头上京城',   'published')`);

	// 4 个 rewrite 版本（每 child×episode 一个，pages=8~10）
	db.exec(`INSERT INTO book_rewrite_versions
		(episode_id, child_id, target_level, pages_json, frontier_targets_json, status, version,
		 total_chars, unique_chars, max_page_chars, created_at)
		VALUES
		(2, 'c_ted',  'SRC300', '${makePagesJson(10)}', '[]', 'final', 1, 700, 200, 150, ${T0}),
		(3, 'c_ted',  'SRC300', '${makePagesJson(8)}',  '[]', 'final', 1, 600, 180, 150, ${T0}),
		(2, 'c_yiyi', 'SRC500', '${makePagesJson(10)}', '[]', 'final', 1, 800, 220, 170, ${T0}),
		(3, 'c_yiyi', 'SRC500', '${makePagesJson(8)}',  '[]', 'final', 1, 650, 190, 160, ${T0})`);

	// custom_books（含渠道：Ted 家庭 home；依依 一家庭一课堂）
	// cb1=Ted·ep2·home active  → 已完成 + 完整反馈
	// cb2=Ted·ep3·home active  → 已完成 + 未反馈
	// cb3=依依·ep2·home active → 已完成 + 部分反馈（只有 difficulty）
	// cb4=依依·ep3·class active→ 未完成（completed=0，但 pages_read 已到末页）
	db.exec(`INSERT INTO custom_books (id, child_id, rewrite_id, episode_id, level_tier, is_free, status, channel, created_at) VALUES
		 (1, 'c_ted',  1, 2, 'SRC300', 0, 'active', 'home',  ${T0}),
		 (2, 'c_ted',  2, 3, 'SRC300', 0, 'active', 'home',  ${T0}),
		 (3, 'c_yiyi', 3, 2, 'SRC500', 0, 'active', 'home',  ${T0}),
		 (4, 'c_yiyi', 4, 3, 'SRC500', 0, 'active', 'class', ${T0})`);

	// reading_records：
	// r1: cb1 completed=1（end_time）
	// r2: cb2 completed=1（end_time）
	// r3: cb3 completed=1（end_time）
	// r4: cb4 completed=0（pages_read=total=8，未持久化完成事件 → 不得视为完成）
	db.exec(`INSERT INTO reading_records
		(child_id, custom_book_id, start_time, end_time, duration_seconds, pages_read, total_pages, completed, created_at) VALUES
		('c_ted',  1, ${T0 + 100}, ${T0 + 500},  400, 10, 10, 1, ${T0 + 100}),
		('c_ted',  2, ${T0 + 200}, ${T0 + 800},  600, 8,  8,  1, ${T0 + 200}),
		('c_yiyi', 3, ${T0 + 300}, ${T0 + 900},  600, 10, 10, 1, ${T0 + 300}),
		('c_yiyi', 4, ${T0 + 400}, NULL,          0, 8,  8,  0, ${T0 + 400})`);

	// reading_feedback：
	// cb1：完整反馈（like + just_right）
	// cb3：部分反馈（只有 difficulty=hard，interest 未填 → 显示「未填写」，不得填默认值）
	db.exec(`INSERT INTO reading_feedback (child_id, custom_book_id, interest, difficulty, created_at, updated_at) VALUES
		('c_ted',  1, 'like', 'just_right', ${T0 + 501}, ${T0 + 501}),
		('c_yiyi', 3, NULL,   'hard',       ${T0 + 901}, ${T0 + 901})`);
}

// ————————————————————————————————————
// 测试主体
// ————————————————————————————————————

async function main(): Promise<void> {
	console.log("[admin-reading-feedback.test.ts] READING-FEEDBACK-V2 管理端只读接口测试");

	// —— 鉴权 ——
	{
		console.log("\n— 鉴权 —");
		const db = createMemoryDb();
		seed(db);

		const noAuth = await worker.fetch(makeRequest("/v1/admin/reading-feedback"), makeEnv(db));
		check("无口令 → 401", noAuth.status === 401);

		const wrongAuth = await worker.fetch(
			makeRequest("/v1/admin/reading-feedback", { headers: { "x-admin-password": "WRONG" } }),
			makeEnv(db),
		);
		check("错误口令 → 401", wrongAuth.status === 401);
	}

	// —— 正常数据 ——
	{
		console.log("\n— 数据 —");
		const db = createMemoryDb();
		seed(db);
		const res = await worker.fetch(
			makeRequest("/v1/admin/reading-feedback", { headers: { "x-admin-password": TEST_ADMIN_PASSWORD } }),
			makeEnv(db),
		);
		const body = (await res.json()) as {
			success?: boolean;
			data?: Array<Record<string, unknown>>;
		};

		check("200 + success:true", res.status === 200 && body.success === true);
		// 仅 completed=1 → 3 条（cb1/cb2/cb3），未完成的 cb4 不得出现
		check("仅返回已完成绘本（3 条）", body.data?.length === 3, `got ${body.data?.length}`);

		const cb1 = body.data?.find((r) => r.custom_book_id === 1);
		const cb2 = body.data?.find((r) => r.custom_book_id === 2);
		const cb3 = body.data?.find((r) => r.custom_book_id === 3);

		check("已完成且完整反馈 → feedback_submitted=true", cb1?.feedback_submitted === true);
		check("完整反馈 interest=like", cb1?.interest === "like");
		check("完整反馈 difficulty=just_right", cb1?.difficulty === "just_right");
		check("完整反馈提交时间存在", typeof cb1?.feedback_created_at === "string");

		check("已完成但未反馈 → feedback_submitted=false", cb2?.feedback_submitted === false);
		check("未反馈 interest 为 null（不填默认）", cb2?.interest === null);
		check("未反馈 difficulty 为 null（不填默认）", cb2?.difficulty === null);
		check("未反馈提交时间为 null", cb2?.feedback_created_at === null);

		// 部分反馈：only difficulty=hard，interest 未填必须保留 null（不得误判为喜欢）
		check("部分反馈 feedback_submitted=true", cb3?.feedback_submitted === true);
		check("部分反馈 interest 未填 → null", cb3?.interest === null);
		check("部分反馈 difficulty=hard", cb3?.difficulty === "hard");

		// 关联正确：孩子昵称 + 绘本名称
		check("孩子昵称正确（Ted）", cb1?.child_nickname === "Ted");
		check("绘本名称正确（大家都叫他孙悟空）", cb1?.episode_title === "大家都叫他孙悟空");
		check("系列名称正确（西游记）", cb1?.series_name === "西游记");
		check("SRC 等级正确", cb1?.level_tier === "SRC300");
		check("来源渠道正确（home）", cb1?.channel === "home");
		check("完成时间存在", typeof cb1?.completed_at === "string");
		check("class 渠道保留（cb3 为 home；cb4 未出现，依依 class 未完成）",
			body.data?.some((r) => r.channel === "class") === false);

		// 排序：end_time DESC → cb3(最新) 在前
		check("排序 end_time DESC（最新在前）", body.data?.[0]?.custom_book_id === 3);

		// 无敏感字段
		const raw = JSON.stringify(body);
		check("不返回家长邮箱/Token/密码", !/parent_email|password|token|HASH/i.test(raw));
	}

	// —— 空库兜底 ——
	{
		console.log("\n— 空库 —");
		const db = createMemoryDb();
		const res = await worker.fetch(
			makeRequest("/v1/admin/reading-feedback", { headers: { "x-admin-password": TEST_ADMIN_PASSWORD } }),
			makeEnv(db),
		);
		const body = (await res.json()) as { data?: unknown[] };
		check("空库 → {success:true, data:[]}", res.status === 200 && Array.isArray(body.data) && body.data.length === 0);
	}

	// —— 汇总 ——
	console.log(`\n结果：${passCount} PASS / ${failCount} FAIL`);
	if (failCount > 0) {
		console.log("失败项：");
		for (const f of failures) console.log(`  - ${f}`);
		process.exit(1);
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
