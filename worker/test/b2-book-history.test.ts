/**
 * SRC-P5-BUG-B2 — Admin Child Detail book_history 本地集成测试
 *
 * 覆盖（对齐 Bug-B2-EXECUTE 验证要求）：
 *  - 鉴权：无口令 / 错误口令 → 401
 *  - Bailee 历史：2 本、已完成 1、未完成 1（active + archived、home + class 区分）
 *  - 未推送孩子：total=0、books=[]
 *  - 缺表（无 custom_books）→ 500，绝不降级为「尚未推送」
 *  - reading_records.completed=1 才算完成；Draft/Finalize 不算推送
 *
 * 设施：node:sqlite 内存库 + d1-shim，走 Worker fetch 真实路由。
 */

import "./setup-webcrypto";
import "./setup-wasm-ext";
import { DatabaseSync } from "node:sqlite";
import { createD1Like } from "./d1-shim.js";
import worker from "../src/index.js";
import type { Env } from "../src/types.js";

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

const TEST_ADMIN_PASSWORD = "test-admin-pwd-b2";
const TEST_SERVICE_KEY = "test-service-key-b2";

function makeEnv(db: DatabaseSync): Env {
	return {
		DB: createD1Like(db),
		ADMIN_PASSWORD: TEST_ADMIN_PASSWORD,
		SRC_WORKER_SERVICE_KEY: TEST_SERVICE_KEY,
	} as unknown as Env;
}

function makeAdminHeaders(): Record<string, string> {
	return {
		"x-admin-password": TEST_ADMIN_PASSWORD,
		"X-SRC-Service-Key": TEST_SERVICE_KEY,
	};
}

function makeRequest(path: string, init?: RequestInit): Request {
	return new Request(`https://src-primary-api.test${path}`, init);
}

function createFreshDb(): DatabaseSync {
	const db = new DatabaseSync(":memory:");
	db.exec(`PRAGMA foreign_keys = ON;
CREATE TABLE children (
  id          TEXT PRIMARY KEY,
  parent_id   TEXT NOT NULL,
  nickname    TEXT NOT NULL,
  age         INTEGER NOT NULL DEFAULT 0,
  grade       TEXT NOT NULL DEFAULT '',
  country     TEXT NOT NULL DEFAULT '',
  home_language TEXT NOT NULL DEFAULT '',
  confirmed_level  TEXT,
  assessment_status TEXT,
  status      TEXT NOT NULL DEFAULT 'active'
);
CREATE TABLE book_episodes (
  id             INTEGER PRIMARY KEY,
  series_id      INTEGER,
  series_name    TEXT,
  episode_number INTEGER,
  episode_title  TEXT,
  status         TEXT NOT NULL DEFAULT 'published'
);
CREATE TABLE book_rewrite_versions (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id              INTEGER NOT NULL,
  child_id                TEXT,
  target_level            TEXT NOT NULL,
  pages_json              TEXT NOT NULL DEFAULT '[]',
  frontier_targets_json   TEXT NOT NULL DEFAULT '[]',
  status                  TEXT NOT NULL DEFAULT 'review',
  version                 INTEGER NOT NULL DEFAULT 1,
  total_chars             INTEGER NOT NULL DEFAULT 0,
  unique_chars            INTEGER NOT NULL DEFAULT 0,
  max_page_chars          INTEGER NOT NULL DEFAULT 0,
  validation_result_json  TEXT,
  generation_params_json  TEXT,
  retry_count             INTEGER NOT NULL DEFAULT 0,
  failure_reason          TEXT,
  created_at              INTEGER NOT NULL,
  finalized_at            INTEGER,
  finalized_by            TEXT
);
CREATE TABLE custom_books (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  child_id        TEXT NOT NULL,
  rewrite_id      INTEGER NOT NULL,
  episode_id      INTEGER NOT NULL,
  level_tier      TEXT NOT NULL,
  is_free         INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'active',
  channel         TEXT NOT NULL DEFAULT 'home',
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER,
  pushed_at       INTEGER,
  first_viewed_at INTEGER
);
CREATE TABLE reading_records (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  child_id       TEXT NOT NULL,
  custom_book_id INTEGER NOT NULL,
  start_time     INTEGER NOT NULL,
  end_time       INTEGER,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  pages_read     INTEGER NOT NULL DEFAULT 0,
  total_pages    INTEGER NOT NULL DEFAULT 0,
  completed      INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL
);
`);
	return db;
}

/**
 * 构造 Bailee 场景（对齐 Production 真实历史）：
 *  - ep2 SRC300 home active，有 completed=1 的 reading_record → 已完成（#11）
 *  - ep3 SRC500 home active，无 completed → 未完成（#12）
 *  - ep5 SRC300 class active，完成 → 课堂渠道已完成
 *  - ep7 SRC500 home archived（旧版归档），无 completed → 归档未完成
 * 总计 total=4 / 已完成 2 / 未完成 2（active 未完成 = ep3 + ep7=0? ep7 archived 不算 unfinished）
 *  → total=4, completed=2, unfinished=1（仅 active 未完成：ep3）
 */
function seedBailee(db: DatabaseSync): void {
	db.exec(`INSERT INTO children (id, parent_id, nickname, age, grade, country, home_language, status) VALUES
	 ('c_bailee', 'p1', 'Bailee', 8, 'Grade 2', 'USA', 'bilingual', 'active'),
	 ('c_other',  'p1', 'Other',  6, 'K', 'CA', 'english_primary', 'active')`);
	db.exec(`INSERT INTO book_episodes (id, series_id, series_name, episode_number, episode_title, status) VALUES
	 (2, 1, '西游记', 2, '大家都叫他孙悟空', 'published'),
	 (3, 1, '西游记', 3, '取经路上', 'published'),
	 (5, 2, '成语故事', 1, '守株待兔', 'published'),
	 (7, 2, '成语故事', 2, '亡羊补牢', 'published')`);
	// rewrite versions（占位，custom_books.rewrite_id 外键无约束，可省）
	db.exec(`INSERT INTO custom_books
	 (id, child_id, rewrite_id, episode_id, level_tier, is_free, status, channel, created_at, updated_at, pushed_at, first_viewed_at) VALUES
	 (11, 'c_bailee', 101, 2, 'SRC300', 1, 'active',   'home',  1000, 1000, 1000, 1000),
	 (12, 'c_bailee', 102, 3, 'SRC500', 1, 'active',   'home',  1100, 1100, 1100, NULL),
	 (13, 'c_bailee', 103, 5, 'SRC300', 1, 'active',   'class', 1200, 1200, 1200, 1200),
	 (14, 'c_bailee', 104, 7, 'SRC500', 0, 'archived', 'home',  1300, 1300, 1300, 1500)`);
	db.exec(`INSERT INTO reading_records (id, child_id, custom_book_id, start_time, end_time, duration_seconds, pages_read, total_pages, completed, created_at) VALUES
	 (1, 'c_bailee', 11, 1000, 1010, 600, 12, 12, 1, 1005),
	 (2, 'c_bailee', 13, 1200, 1210, 500, 10, 10, 1, 1205),
	 (3, 'c_bailee', 12, 1100, NULL, 0, 0, 12, 0, 1101)`);
}

interface BookHistoryItem {
	custom_book_id: number;
	episode_id: number;
	series_name: string;
	episode_number: number;
	episode_title: string;
	level_tier: string;
	channel: 'home' | 'class';
	status: 'active' | 'archived';
	is_free: boolean;
	pushed_at: string | null;
	first_viewed_at: string | null;
	completed: boolean;
}

interface BookHistorySummary {
	total_pushed: number;
	completed_count: number;
	unfinished_count: number;
	books: BookHistoryItem[];
}

interface ChildDetailData {
	child?: Record<string, unknown> | null;
	confirmed_level?: string | null;
	level?: string | null;
	total_char_questions?: number | null;
	book_history?: BookHistorySummary | null;
	[key: string]: unknown;
}

interface ChildDetailResponse {
	success: boolean;
	data?: ChildDetailData | null;
}

async function main(): Promise<void> {
	console.log("[b2-book-history.test.ts] SRC-P5-BUG-B2 book_history 集成测试");

	// —— 鉴权 ——
	{
		console.log("\n— 鉴权 —");
		const db = createFreshDb();
		seedBailee(db);
		const noAuth = await worker.fetch(
			makeRequest("/v1/admin/children/c_bailee"),
			makeEnv(db),
		);
		check("无口令 → 401", noAuth.status === 401, String(noAuth.status));
		const wrongAuth = await worker.fetch(
			makeRequest("/v1/admin/children/c_bailee", {
				headers: { "x-admin-password": "WRONG", "X-SRC-Service-Key": TEST_SERVICE_KEY },
			}),
			makeEnv(db),
		);
		check("错误口令 → 401", wrongAuth.status === 401, String(wrongAuth.status));
	}

	// —— Bailee 历史（4 本：2 home + 1 class + 1 archived）——
	{
		console.log("\n— Bailee 绘本历史 —");
		const db = createFreshDb();
		seedBailee(db);
		const res = await worker.fetch(
			makeRequest("/v1/admin/children/c_bailee", {
				headers: makeAdminHeaders(),
			}),
			makeEnv(db),
		);
		check("200 OK", res.status === 200, String(res.status));
		const body = (await res.json()) as ChildDetailResponse;
		check("success=true", body.success === true);
		const bh = body.data?.book_history;
		check("book_history 存在", !!bh, JSON.stringify(body.data));
		if (bh) {
			check("total_pushed=4", bh.total_pushed === 4, String(bh.total_pushed));
			check("completed_count=2", bh.completed_count === 2, String(bh.completed_count));
			// 未完成 = active 且无 completed → 仅 ep3；ep7 archived 不算未完成
			check("unfinished_count=1", bh.unfinished_count === 1, String(bh.unfinished_count));
			check("books 数组 4 条", Array.isArray(bh.books) && bh.books.length === 4, String(bh.books?.length));

			const byEpisode = new Map<number, BookHistoryItem>(
				(bh.books as BookHistoryItem[]).map((b) => [b.episode_id, b]),
			);
			const ep2 = byEpisode.get(2);
			check("ep2 存在且 home/active/completed",
				!!ep2 && ep2.channel === 'home' && ep2.status === 'active' && ep2.completed === true,
				JSON.stringify(ep2));
			check("ep2 标题正确", ep2?.episode_title === '大家都叫他孙悟空', ep2?.episode_title);
			check("ep2 等级 SRC300", ep2?.level_tier === 'SRC300', ep2?.level_tier);
			check("ep2 pushed_at 已解析 ISO", !!ep2?.pushed_at && !isNaN(Date.parse(ep2.pushed_at)), ep2?.pushed_at ?? 'null');
			const ep3 = byEpisode.get(3);
			check("ep3 存在且 home/active/未完成",
				!!ep3 && ep3.channel === 'home' && ep3.status === 'active' && ep3.completed === false,
				JSON.stringify(ep3));
			const ep5 = byEpisode.get(5);
			check("ep5 class 渠道 completed",
				!!ep5 && ep5.channel === 'class' && ep5.completed === true,
				JSON.stringify(ep5));
			const ep7 = byEpisode.get(7);
			check("ep7 archived 存在且 completed=false",
				!!ep7 && ep7.status === 'archived' && ep7.completed === false,
				JSON.stringify(ep7));
		}
	}

	// —— 未推送孩子 ——
	{
		console.log("\n— 未推送孩子 —");
		const db = createFreshDb();
		seedBailee(db);
		const res = await worker.fetch(
			makeRequest("/v1/admin/children/c_other", {
				headers: makeAdminHeaders(),
			}),
			makeEnv(db),
		);
		const body = (await res.json()) as ChildDetailResponse;
		const bh = body.data?.book_history;
		check("total=0", bh?.total_pushed === 0, String(bh?.total_pushed));
		check("books=[]", Array.isArray(bh?.books) && bh?.books.length === 0, JSON.stringify(bh?.books));
	}

	// —— 缺表 → 500（fail-closed，不降级为「尚未推送」）——
	{
		console.log("\n— 缺 custom_books 表 fail-closed —");
		const db = new DatabaseSync(":memory:");
		db.exec(`PRAGMA foreign_keys = ON;
CREATE TABLE children (
  id TEXT PRIMARY KEY, parent_id TEXT NOT NULL, nickname TEXT NOT NULL,
  age INTEGER NOT NULL DEFAULT 0, grade TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT '',
  home_language TEXT NOT NULL DEFAULT '', confirmed_level TEXT, assessment_status TEXT,
  status TEXT NOT NULL DEFAULT 'active'
);
INSERT INTO children (id, parent_id, nickname, status) VALUES ('c_x', 'p1', 'X', 'active');`);
		const res = await worker.fetch(
			makeRequest("/v1/admin/children/c_x", {
				headers: makeAdminHeaders(),
			}),
			makeEnv(db),
		);
		check("缺表 → 500", res.status === 500, String(res.status));
		const body = (await res.json()) as { error?: string };
		check("返回 error 字段", typeof body.error === 'string' && body.error.length > 0, JSON.stringify(body));
		// 关键：绝不返回 book_history.total=0（那会让管理员误以为「尚未推送」）
		check("响应不含 success book_history", body.error !== undefined && !('data' in body), JSON.stringify(body));
	}

	// —— 总结 ——
	console.log(`\n结果: ${passCount} PASS, ${failCount} FAIL`);
	if (failures.length > 0) {
		console.log("失败项:");
		failures.forEach((f) => console.log(`  - ${f}`));
	}
	process.exit(failCount > 0 ? 1 : 0);
}

main().catch((err) => {
	console.error("测试异常:", err);
	process.exit(1);
});