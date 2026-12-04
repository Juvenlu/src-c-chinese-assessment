/**
 * Admin Data — D1 只读数据端点（测试结果 / 用户数据）
 *
 * GET /v1/admin/results — 全部测试结果（按 completed_at DESC）
 * GET /v1/admin/users   — 家长列表 + 全量孩子（all_children 含 parent_email）
 *
 * 背景（SRC-ADMIN-BUG-01/02）：
 *   admin results/users 原直连已弃用的 Supabase 旧库，导致 A02/A03/A04 后台
 *   数据停在新旧分界点。本模块将该数据源迁移到唯一 Production 权威库 D1，
 *   复用既有 x-admin-password 常量时间鉴权，不降低安全标准。
 *
 * 架构：Vercel → Worker → D1
 */

import type { Env } from "./types";

// ===== 工具函数 =====

function jsonResponse(data: unknown, status: number = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: {
			"Content-Type": "application/json",
		},
	});
}

function verifyAdminPassword(request: Request, env: Env): boolean {
	const pwd = request.headers.get("x-admin-password");
	if (!pwd || !env.ADMIN_PASSWORD) return false;
	if (pwd.length !== env.ADMIN_PASSWORD.length) return false;
	let result = 0;
	for (let i = 0; i < pwd.length; i++) {
		result |= pwd.charCodeAt(i) ^ env.ADMIN_PASSWORD.charCodeAt(i);
	}
	return result === 0;
}

/** D1 时间戳为秒级 unix，转为 ISO 字符串（与 admin-children.ts 一致） */
function toIso(sec: number | null | undefined): string | null {
	return sec ? new Date(sec * 1000).toISOString() : null;
}

/** 安全解析 JSON 文本字段，失败返回兜底值 */
function parseJson<T>(raw: string | null | undefined, fallback: T): T {
	if (!raw) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

// ===== GET /v1/admin/results =====

interface TestResultRow {
	id: string;
	session_id: string;
	child_id: string;
	level: string;
	test_type: string;
	status: string;
	character_score: number;
	vocab_score: number;
	reading_score: number;
	comprehension_score: number;
	total_score: number;
	stable_char_count: number;
	stable_vocab_count: number;
	completion_time_seconds: number;
	total_questions: number;
	correct_count: number;
	known_characters_json: string | null;
	weak_characters_json: string | null;
	part_breakdown_json: string | null;
	completed_at: number;
	created_at: number;
}

/**
 * 测试结果 → 前端现有契约（兼容 legacy Supabase 字段）。
 * 关键映射：
 * - test_mode ← test_type（前端以 test_mode === 'sampling' 渲染「估算」标记）
 * - known_characters ← JSON.parse(known_characters_json)（A03 字库数据源）
 */
function rowToResult(row: TestResultRow): Record<string, unknown> {
	return {
		id: row.id,
		session_id: row.session_id,
		child_id: row.child_id,
		level: row.level,
		test_mode: row.test_type,
		test_type: row.test_type,
		status: row.status,
		character_score: row.character_score,
		vocab_score: row.vocab_score,
		reading_score: row.reading_score,
		comprehension_score: row.comprehension_score,
		total_score: row.total_score,
		stable_char_count: row.stable_char_count,
		stable_vocab_count: row.stable_vocab_count,
		completion_time_seconds: row.completion_time_seconds,
		total_questions: row.total_questions,
		correct_count: row.correct_count,
		known_characters: parseJson<string[]>(row.known_characters_json, []),
		weak_characters: parseJson<string[]>(row.weak_characters_json, []),
		part_breakdown: parseJson<unknown>(row.part_breakdown_json, null),
		completed_at: toIso(row.completed_at),
		created_at: toIso(row.created_at),
	};
}

/**
 * Admin 获取全部测试结果（D1 权威数据，按完成时间倒序）。
 * 返回 { success, data } 契约与历史 API 一致。
 */
export async function handleV1AdminResults(
	request: Request,
	env: Env,
): Promise<Response> {
	if (!verifyAdminPassword(request, env)) {
		return jsonResponse({ error: "Unauthorized" }, 401);
	}

	try {
		const { results } = await env.DB.prepare(
			`SELECT * FROM test_results
			 ORDER BY completed_at DESC, created_at DESC`
		).bind().all<TestResultRow>();

		const rows = (results ?? []).map(rowToResult);
		return jsonResponse({ success: true, data: rows });
	} catch (error) {
		console.error("[admin-data] results query error:", error);
		return jsonResponse({ error: "Internal server error" }, 500);
	}
}

// ===== GET /v1/admin/users =====

interface ParentRow {
	id: string;
	email: string;
	email_verified: number;
	status: string;
	created_at: number;
	updated_at: number | null;
	roles: string;
}

interface ChildRow {
	id: string;
	parent_id: string;
	nickname: string;
	age: number;
	grade: string;
	country: string;
	home_language: string | null;
	home_language_other: string | null;
	status: string;
	estimated_level: string | null;
	confirmed_level: string | null;
	assessment_status: string;
	created_at: number;
	updated_at: number | null;
}

/** class_memberships JOIN classes JOIN parents 的一行（管理员用户数据的班级归属） */
interface ClassMembershipJoinRow {
	child_id: string;
	class_id: string;
	class_name: string;
	teacher_email: string | null;
}

/** 教师邮箱脱敏：仅暴露首字符 + 域名，供 admin 用户页 teacher_label 使用 */
function maskEmail(email: string | null | undefined): string | null {
	if (!email) return null;
	const at = email.indexOf("@");
	if (at <= 0) return "***";
	return `${email.slice(0, 1)}***${email.slice(at)}`;
}

/**
 * 家长邮箱脱敏（admin 用户数据「家长邮箱」列专用）：
 * 仅保留用户名首字符，其余字符等量替换为 *，保留完整 @ 及域名。
 * 示例：example@example.com → e******@example.com（"xample"=6 字符 → 6 个 *）
 * 单字符用户名也至少补 1 个 *，避免完整邮箱被显示。
 * 空值 / 无 @ 等异常格式安全兜底，不抛异常、不泄露原值。
 */
function maskParentEmail(email: string | null | undefined): string | null {
	if (!email) return null;
	const at = email.indexOf("@");
	if (at <= 0) return "***";
	const local = email.slice(0, at);
	const domain = email.slice(at); // 含 @，保留完整域名
	const stars = "*".repeat(Math.max(local.length - 1, 1));
	return `${local.slice(0, 1)}${stars}${domain}`;
}

/**
 * Admin 获取用户数据（家长 + 孩子，D1 权威数据）。
 * 返回 { users, all_children } 契约与历史 API 一致：
 * - users：家长列表（不含 password_hash 等敏感字段）
 * - all_children：全量 active 孩子（含未完成测评孩子），注入 parent_email；
 *   D1 children.parent_id 为 NOT NULL 外键，无 orphan 分支（历史契约字段保留为 null 兜底）
 */
export async function handleV1AdminUsers(
	request: Request,
	env: Env,
): Promise<Response> {
	if (!verifyAdminPassword(request, env)) {
		return jsonResponse({ error: "Unauthorized" }, 401);
	}

	try {
		const parentRes = await env.DB.prepare(
			`SELECT id, email, email_verified, status, created_at, updated_at, roles
			 FROM parents
			 ORDER BY created_at DESC`
		).bind().all<ParentRow>();

		const childRes = await env.DB.prepare(
			`SELECT id, parent_id, nickname, age, grade, country,
			        home_language, home_language_other, status,
			        estimated_level, confirmed_level, assessment_status,
			        created_at, updated_at
			 FROM children
			 WHERE status = 'active'
			 ORDER BY created_at DESC`
		).bind().all<ChildRow>();

		// 一次批量查询孩子 → 有效班级 → 教师（避免 N+1）。
		// 仅返回有效成员关系（class_memberships.status='active'）及有效班级（classes.status='active'）。
		// 防御降级：测试/旧库若缺 classes/class_memberships 表则返回空归属，不破坏 users 主链路。
		let membershipRows: ClassMembershipJoinRow[] = [];
		try {
			const membershipRes = await env.DB.prepare(
				`SELECT cm.child_id, c.id AS class_id, c.name AS class_name, p.email AS teacher_email
				 FROM class_memberships cm
				 JOIN classes c ON c.id = cm.class_id AND c.status = 'active'
				 LEFT JOIN parents p ON p.id = c.teacher_id
				 WHERE cm.status = 'active'
				 ORDER BY c.created_at DESC`
			).bind().all<ClassMembershipJoinRow>();
			membershipRows = membershipRes.results ?? [];
		} catch (error) {
			// 表不存在（如本地测试 schema 未建课堂表）→ 空归属；其余异常上抛。
			if (error instanceof Error && /no such table/i.test(error.message)) {
				console.warn("[admin-data] classes/class_memberships 表缺失，class_memberships 降级为空");
			} else {
				throw error;
			}
		}

		const parents = (parentRes.results ?? []).map((p) => ({
			id: p.id,
			email: maskParentEmail(p.email),
			email_verified: p.email_verified === 1,
			status: p.status,
			roles: p.roles,
			created_at: toIso(p.created_at),
			updated_at: toIso(p.updated_at),
		}));

		// 内部关联 Map 保留完整邮箱（仅服务端内部使用，用于注入 parent_email 后脱敏输出）
		const emailById = new Map<string, string>(
			(parentRes.results ?? []).map((p) => [p.id, p.email]),
		);

		// 孩子 ID → 班级归属数组（多班级完整保留；无班级 → 空数组）
		const membershipsByChildId = new Map<string, Array<{
			class_id: string;
			class_name: string;
			teacher_label: string | null;
		}>>();
		for (const m of membershipRows) {
			const key = m.child_id;
			const entry = { class_id: m.class_id, class_name: m.class_name, teacher_label: maskEmail(m.teacher_email) };
			const list = membershipsByChildId.get(key);
			if (list) list.push(entry);
			else membershipsByChildId.set(key, [entry]);
		}

		const allChildren = (childRes.results ?? []).map((c) => ({
			id: c.id,
			parent_id: c.parent_id,
			parent_email: maskParentEmail(emailById.get(c.parent_id) ?? null),
			nickname: c.nickname,
			age: c.age,
			grade: c.grade,
			country: c.country,
			home_language: c.home_language,
			home_language_other: c.home_language_other,
			status: c.status,
			estimated_level: c.estimated_level,
			confirmed_level: c.confirmed_level,
			assessment_status: c.assessment_status,
			class_memberships: membershipsByChildId.get(c.id) ?? [],
			created_at: toIso(c.created_at),
			updated_at: toIso(c.updated_at),
		}));

		return jsonResponse({ users: parents, all_children: allChildren });
	} catch (error) {
		console.error("[admin-data] users query error:", error);
		return jsonResponse({ error: "Internal server error" }, 500);
	}
}