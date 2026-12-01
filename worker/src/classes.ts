/**
 * classes.ts — 教师班级 MVP（P4-T2）
 *
 * 数据表（迁移 007）：
 *   classes(id, teacher_id→parents, name, invite_code UNIQUE, status active|archived, created_at, updated_at)
 *   class_memberships(id, class_id→classes, child_id→children, parent_id→parents,
 *                     status active|revoked, authorized_at, revoked_at, created_at)
 *   部分唯一索引 idx_cm_active_unique(class_id, child_id) WHERE status='active'
 *
 * 权限模型：
 *   - 教师接口：Session + parents.status='active' + parseRoles 含 teacher
 *     + classes.teacher_id = session.parent_id（他班一律 404，不泄露存在性）
 *   - 家长加入：Session + children.parent_id = session.parent_id 强制归属
 *   - 撤销：本班教师 或 授权家长本人（membership.parent_id = session.parent_id）
 *   - 邀请码仅授予"加入"能力，任何接口不允许仅凭邀请码读取班级/成员信息
 *
 * 邀请码安全：
 *   - crypto.getRandomValues 生成 8 字符 Crockford Base32（去 I/L/O/U，40bit 熵）
 *   - 插入撞 UNIQUE 自动换码重试（最多 5 次）
 *   - 重新生成 = UPDATE 单码值，旧码立即失效
 *   - join 接口双层频率限制（含失败尝试计数，防枚举）：
 *     ① 平台级：Cloudflare Rate Limiting binding（跨 isolate 一致，权威防线）
 *     ② 内存级：模块内滑动窗口（单实例快拒辅助，减少 binding 调用）
 *     40bit 熵 + 频控 + 统一错误文案构成实际防线。
 */

import { getAuthedSession } from "./session";
import { parseRoles, hasRole } from "./roles";
import { getConfirmedLevel } from "./level-service";
import type { Level } from "./types";

interface Env {
	DB: D1Database;
	SESSION_SECRET: string;
	JOIN_RATE_LIMITER: RateLimit;
}

// ==================== 常量 ====================

/** Crockford Base32 字母表（去除易混淆 I/L/O/U） */
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 8;
const CODE_MAX_RETRIES = 5;

/** join 频率限制：每账号每窗口最多尝试次数（成功失败都计数） */
const JOIN_RATE_WINDOW_MS = 60_000;
const JOIN_RATE_MAX = 10;

// ==================== 类型 ====================

interface SessionPayload {
	parent_id: string;
	[key: string]: unknown;
}

interface ClassRow {
	id: string;
	teacher_id: string;
	name: string;
	invite_code: string;
	status: string;
	created_at: number;
	updated_at: number;
	/** 班级故事系列（009 迁移；引用 book_episodes.series_id，NULL=未设置） */
	story_series_id: number | null;
}

// ==================== 工具 ====================

function jsonResponse(data: unknown, status = 200): Response {
	return Response.json(data, { status });
}

function nowSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

/** 校验故事系列存在（book_episodes.series_id 至少一行） */
async function seriesExists(env: Env, seriesId: number): Promise<boolean> {
	const row = await env.DB.prepare(
		"SELECT 1 AS ok FROM book_episodes WHERE series_id = ?1 LIMIT 1"
	).bind(seriesId).first<{ ok: number }>();
	return row !== null;
}

/** 生成邀请码（Crockford Base32 × 8，crypto 安全随机） */
function generateInviteCode(): string {
	const buf = new Uint8Array(CODE_LENGTH);
	crypto.getRandomValues(buf);
	let code = "";
	for (let i = 0; i < CODE_LENGTH; i++) {
		code += CODE_ALPHABET[buf[i] % CODE_ALPHABET.length];
	}
	return code;
}

// ==================== 频率限制（内存滑动窗口） ====================

const joinAttempts = new Map<string, number[]>();

/** 清理 + 计数。返回 true = 允许本次尝试；false = 超限 */
function joinRateAllow(key: string): boolean {
	const now = Date.now();
	const list = (joinAttempts.get(key) ?? []).filter((t) => now - t < JOIN_RATE_WINDOW_MS);
	if (list.length >= JOIN_RATE_MAX) {
		joinAttempts.set(key, list);
		return false;
	}
	list.push(now);
	joinAttempts.set(key, list);
	// 防止 Map 无限增长（极端多账号场景）：超过 1000 个 key 时清空过期项
	if (joinAttempts.size > 1000) {
		for (const [k, v] of joinAttempts) {
			const alive = v.filter((t) => now - t < JOIN_RATE_WINDOW_MS);
			if (alive.length === 0) joinAttempts.delete(k);
			else joinAttempts.set(k, alive);
		}
	}
	return true;
}

/** 测试专用：重置频控状态 */
export function __resetJoinRateForTest(): void {
	joinAttempts.clear();
}

// ==================== 鉴权辅助 ====================

/** Session + 账号 active 校验。返回 session 或 null（调用方返回 401） */
async function requireSession(request: Request, env: Env): Promise<SessionPayload | null> {
	const session = (await getAuthedSession(request, env)) as SessionPayload | null;
	if (!session || !session.parent_id) return null;
	const account = await env.DB.prepare(
		"SELECT status FROM parents WHERE id = ?1"
	).bind(session.parent_id).first<{ status: string }>();
	if (!account || account.status !== "active") return null;
	return session;
}

/** Session + teacher 角色校验。返回 session 或 Response（直接返回给客户端） */
async function requireTeacher(request: Request, env: Env): Promise<SessionPayload | Response> {
	const session = await requireSession(request, env);
	if (!session) return jsonResponse({ error: "未登录" }, 401);
	const row = await env.DB.prepare(
		"SELECT roles FROM parents WHERE id = ?1"
	).bind(session.parent_id).first<{ roles: string | null }>();
	const roles = parseRoles(row?.roles ?? null);
	if (!hasRole(roles, "teacher")) {
		return jsonResponse({ error: "该账号未开通教师身份" }, 403);
	}
	return session;
}

/** 校验班级存在且属于当前教师。返回班级行或 null（调用方返回 404） */
async function getOwnedClass(env: Env, classId: string, teacherId: string): Promise<ClassRow | null> {
	return env.DB.prepare(
		"SELECT * FROM classes WHERE id = ?1 AND teacher_id = ?2"
	).bind(classId, teacherId).first<ClassRow>();
}

/** 插入班级（邀请码碰撞自动换码重试）；story_series_id 可空（009） */
async function insertClassWithUniqueCode(
	env: Env, id: string, teacherId: string, name: string, now: number, storySeriesId: number | null
): Promise<string> {
	for (let attempt = 0; attempt < CODE_MAX_RETRIES; attempt++) {
		const code = generateInviteCode();
		try {
			await env.DB.prepare(
				"INSERT INTO classes (id, teacher_id, name, invite_code, status, created_at, updated_at, story_series_id) VALUES (?1,?2,?3,?4,'active',?5,?5,?6)"
			).bind(id, teacherId, name, code, now, storySeriesId).run();
			return code;
		} catch (e) {
			if (isUniqueViolation(e)) continue; // 邀请码碰撞，换码重试
			throw e;
		}
	}
	throw new Error("invite code generation exhausted");
}

function isUniqueViolation(e: unknown): boolean {
	return e instanceof Error && /UNIQUE constraint failed/i.test(e.message);
}

// ==================== 1. POST /v1/classes — 教师创建班级 ====================

export async function handleCreateClass(request: Request, env: Env): Promise<Response> {
	const auth = await requireTeacher(request, env);
	if (auth instanceof Response) return auth;

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return jsonResponse({ error: "请求格式错误" }, 400);
	}
	const name = typeof body.name === "string" ? body.name.trim() : "";
	if (name.length < 1 || name.length > 50) {
		return jsonResponse({ error: "班级名称需为 1-50 个字符" }, 400);
	}

	// 可选：创建时直接指定故事系列（009）；提供时必须存在
	let storySeriesId: number | null = null;
	if (body.story_series_id !== undefined && body.story_series_id !== null) {
		const n = Number(body.story_series_id);
		if (!Number.isInteger(n) || n <= 0) {
			return jsonResponse({ error: "story_series_id 必须为正整数" }, 400);
		}
		if (!(await seriesExists(env, n))) {
			return jsonResponse({ error: "故事系列不存在" }, 400);
		}
		storySeriesId = n;
	}

	const id = crypto.randomUUID();
	const now = nowSeconds();
	const code = await insertClassWithUniqueCode(env, id, auth.parent_id, name, now, storySeriesId);

	return jsonResponse({
		class: { id, name, invite_code: code, status: "active", created_at: now, story_series_id: storySeriesId },
	}, 201);
}

// ==================== 2. GET /v1/classes — 教师查看自己的班级 ====================

export async function handleListClasses(request: Request, env: Env): Promise<Response> {
	const auth = await requireTeacher(request, env);
	if (auth instanceof Response) return auth;

	const { results } = await env.DB.prepare(
		`SELECT c.id, c.name, c.invite_code, c.status, c.created_at, c.story_series_id,
		        (SELECT COUNT(*) FROM class_memberships m
		          WHERE m.class_id = c.id AND m.status = 'active') AS member_count
		 FROM classes c
		 WHERE c.teacher_id = ?1 AND c.status = 'active'
		 ORDER BY c.created_at DESC`
	).bind(auth.parent_id).all();

	return jsonResponse({ classes: results });
}

// ==================== 3. GET /v1/classes/:id — 教师查看本班及学生 ====================

/** 课堂绘本逐本阅读状态（S5H-3B-1；book_status 供前端区分已归档课堂书） */
interface ClassBookReadingState {
	custom_book_id: number;
	episode_id: number;
	episode_title: string | null;
	book_status: string;
	/** 课堂绘本 SRC 等级（P0 教师阅读看板：明细展示用） */
	level_tier: string;
	/** 成功上架时间戳 epoch 秒；NULL=未上架（近端查询不提供） */
	pushed_at: number | null;
	read_state: "not_started" | "reading" | "completed";
	completed_at: number | null;
}

export async function handleGetClass(request: Request, env: Env, classId: string): Promise<Response> {
	const auth = await requireTeacher(request, env);
	if (auth instanceof Response) return auth;

	const cls = await getOwnedClass(env, classId, auth.parent_id);
	if (!cls) return jsonResponse({ error: "班级不存在" }, 404); // 他班同 404，不泄露存在性

	// 最小字段投影：仅 nickname / grade + 必要标识
	// confirmed_level 不读 children 静态字段（无写入路径），由下方权威计算统一注入
	const { results: memberRows } = await env.DB.prepare(
		`SELECT m.child_id, m.authorized_at,
		        ch.nickname, ch.grade
		 FROM class_memberships m
		 JOIN children ch ON ch.id = m.child_id
		 WHERE m.class_id = ?1 AND m.status = 'active'
		 ORDER BY m.authorized_at ASC`
	).bind(classId).all<{ child_id: string; authorized_at: number; nickname: string; grade: string }>();

	// 权威等级（与成长地图同一链路，P4-T6B-4）：
	// 批量取每位成员最新一条正式测评（窗口函数每孩仅 1 行，不加载全部测评历史），
	// 经 level-service.getConfirmedLevel 纯函数计算 —— 固定 2 条 SQL，无 N+1，零学习数据写入。
	const levelByChild = new Map<string, Level | null>();
	if (memberRows.length > 0) {
		const { results: latestFormals } = await env.DB.prepare(
			`SELECT child_id, stable_char_count, level FROM (
			   SELECT child_id, stable_char_count, level,
			          ROW_NUMBER() OVER (PARTITION BY child_id ORDER BY completed_at DESC) AS rn
			   FROM test_results
			   WHERE test_type = 'formal' AND status = 'completed'
			     AND child_id IN (SELECT child_id FROM class_memberships WHERE class_id = ?1 AND status = 'active')
			 ) WHERE rn = 1`
		).bind(classId).all<{ child_id: string; stable_char_count: number | null; level: Level | null }>();
		for (const r of latestFormals) {
			levelByChild.set(r.child_id, getConfirmedLevel({ stable_char_count: r.stable_char_count, level: r.level }));
		}
	}
	// 累计阅读成果（S5H-3B-1）：固定 2 条批量 SQL，无 N+1，只读。
	// 口径（管理员最终确认）：
	//   - 完成绘本数：completed=1 按 custom_book_id 去重（同一本重复阅读只计 1 次）；
	//   - 累计阅读量：先按 custom_book_id 去重，再逐本 SUM(total_chars)
	//     —— 严禁 SUM(DISTINCT total_chars)，不同绘本字符数相同也分别累计；
	//   - total_chars 含标点等字符，前端显示「字符」，不称纯汉字数；
	//   - 已完成的归档绘本计入累计；未完成不计入；home+class 均计入聚合；
	//   - 课堂绘本（channel='class'）返回逐本状态；家庭绘本仅聚合数字，不输出明细。
	const readingByChild = new Map<string, { completed_books: number; total_read_chars: number; last_completed_at: number | null }>();
	const classBooksByChild = new Map<string, ClassBookReadingState[]>();
	if (memberRows.length > 0) {
		const memberIds = memberRows.map((m) => m.child_id);
		const ph = memberIds.map((_, i) => `?${i + 1}`).join(",");
		const { results: aggRows } = await env.DB.prepare(
			`SELECT child_id, COUNT(*) AS completed_books,
			        SUM(book_chars) AS total_read_chars,
			        MAX(last_end) AS last_completed_at
			 FROM (
			   SELECT rr.child_id, rr.custom_book_id,
			          brv.total_chars AS book_chars,
			          MAX(rr.end_time) AS last_end
			   FROM reading_records rr
			   JOIN custom_books cb ON cb.id = rr.custom_book_id
			   JOIN book_rewrite_versions brv ON brv.id = cb.rewrite_id
			   WHERE rr.completed = 1 AND rr.child_id IN (${ph})
			   GROUP BY rr.child_id, rr.custom_book_id
			 ) per_book
			 GROUP BY child_id`
		).bind(...memberIds).all<{ child_id: string; completed_books: number; total_read_chars: number | null; last_completed_at: number | null }>();
		for (const r of aggRows) {
			readingByChild.set(r.child_id, {
				completed_books: r.completed_books,
				total_read_chars: r.total_read_chars ?? 0,
				last_completed_at: r.last_completed_at,
			});
		}
		const { results: classBookRows } = await env.DB.prepare(
			`SELECT cb.child_id, cb.id AS custom_book_id, cb.episode_id, cb.status AS book_status,
			        be.episode_title, cb.level_tier, cb.pushed_at,
			        CASE WHEN MAX(COALESCE(rr.completed, 0)) = 1 THEN 'completed'
			             WHEN COALESCE(MAX(rr.pages_read), 0) > 0 THEN 'reading'
			             ELSE 'not_started' END AS read_state,
			        MAX(CASE WHEN rr.completed = 1 THEN rr.end_time END) AS completed_at
			 FROM custom_books cb
			 LEFT JOIN reading_records rr ON rr.custom_book_id = cb.id
			 LEFT JOIN book_episodes be ON be.id = cb.episode_id
			 WHERE cb.channel = 'class' AND cb.child_id IN (${ph})
			 GROUP BY cb.id
			 ORDER BY cb.id`
		).bind(...memberIds).all<{ child_id: string; custom_book_id: number; episode_id: number; book_status: string; episode_title: string | null; level_tier: string; pushed_at: number | null; read_state: ClassBookReadingState["read_state"]; completed_at: number | null }>();
		for (const r of classBookRows) {
			const arr = classBooksByChild.get(r.child_id) ?? [];
			arr.push({
				custom_book_id: r.custom_book_id,
				episode_id: r.episode_id,
				episode_title: r.episode_title,
				book_status: r.book_status,
				level_tier: r.level_tier,
				pushed_at: r.pushed_at,
				read_state: r.read_state,
				completed_at: r.completed_at,
			});
			classBooksByChild.set(r.child_id, arr);
		}
	}

	const members = memberRows.map((m) => ({
		...m,
		// 未测评（无正式测评记录）→ null → 前端显示「未测评」
		confirmed_level: levelByChild.get(m.child_id) ?? null,
		// 累计阅读成果：无阅读记录 → 0 / null / 空列表
		reading: {
			completed_books: readingByChild.get(m.child_id)?.completed_books ?? 0,
			total_read_chars: readingByChild.get(m.child_id)?.total_read_chars ?? 0,
			last_completed_at: readingByChild.get(m.child_id)?.last_completed_at ?? null,
			class_books: classBooksByChild.get(m.child_id) ?? [],
		},
	}));

	return jsonResponse({
		class: {
			id: cls.id, name: cls.name, invite_code: cls.invite_code,
			status: cls.status, created_at: cls.created_at,
			story_series_id: cls.story_series_id ?? null,
		},
		members,
	});
}

// ==================== 4. POST /v1/classes/:id/invite-code — 重新生成邀请码 ====================

export async function handleRegenerateInviteCode(request: Request, env: Env, classId: string): Promise<Response> {
	const auth = await requireTeacher(request, env);
	if (auth instanceof Response) return auth;

	const cls = await getOwnedClass(env, classId, auth.parent_id);
	if (!cls) return jsonResponse({ error: "班级不存在" }, 404);
	if (cls.status !== "active") return jsonResponse({ error: "班级已归档" }, 403);

	for (let attempt = 0; attempt < CODE_MAX_RETRIES; attempt++) {
		const code = generateInviteCode();
		try {
			await env.DB.prepare(
				"UPDATE classes SET invite_code = ?1, updated_at = ?2 WHERE id = ?3"
			).bind(code, nowSeconds(), classId).run();
			// 旧码立即失效（单码制：值替换即失效）
			return jsonResponse({ invite_code: code });
		} catch (e) {
			if (isUniqueViolation(e)) continue;
			throw e;
		}
	}
	return jsonResponse({ error: "邀请码生成失败，请重试" }, 500);
}

// ==================== 4b. PATCH /v1/classes/:id/series — 设置班级故事系列（P4-T9） ====================
//
// 仅班级所属教师可修改（他班一律 404，不泄露存在性）。
// story_series_id 引用 book_episodes.series_id（逻辑系列标识，无独立 series 表）；
// 传 null 表示清除系列设置。已归档班级拒绝修改。
// 本接口只更新班级当前设置：不回写历史 class_push_requests.story_series_id 快照
// （申请时刻的系列保持不可变，历史 NULL 申请由管理员队列侧阻止直接发布）。

export async function handleUpdateClassSeries(request: Request, env: Env, classId: string): Promise<Response> {
	const auth = await requireTeacher(request, env);
	if (auth instanceof Response) return auth;

	const cls = await getOwnedClass(env, classId, auth.parent_id);
	if (!cls) return jsonResponse({ error: "班级不存在" }, 404);
	if (cls.status !== "active") return jsonResponse({ error: "班级已归档" }, 403);

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return jsonResponse({ error: "请求格式错误" }, 400);
	}

	let storySeriesId: number | null;
	if (body.story_series_id === null) {
		storySeriesId = null; // 显式清除
	} else {
		const n = Number(body.story_series_id);
		if (!Number.isInteger(n) || n <= 0) {
			return jsonResponse({ error: "story_series_id 必须为正整数或 null" }, 400);
		}
		if (!(await seriesExists(env, n))) {
			return jsonResponse({ error: "故事系列不存在" }, 400);
		}
		storySeriesId = n;
	}

	await env.DB.prepare(
		"UPDATE classes SET story_series_id = ?1, updated_at = ?2 WHERE id = ?3"
	).bind(storySeriesId, nowSeconds(), classId).run();

	return jsonResponse({ class: { id: classId, story_series_id: storySeriesId } });
}

// ==================== 5. POST /v1/classes/join — 家长授权孩子入班 ====================

export async function handleJoinClass(request: Request, env: Env): Promise<Response> {
	const session = await requireSession(request, env);
	if (!session) return jsonResponse({ error: "未登录" }, 401);

	// 服务端频率限制（含失败尝试，防邀请码枚举）
	// ① 内存级快拒（单实例辅助防线）
	if (!joinRateAllow(session.parent_id)) {
		return jsonResponse({ error: "操作过于频繁，请稍后再试" }, 429);
	}
	// ② 平台级兜底（跨 isolate 一致）；binding 异常 → 503 安全失败，不静默绕过限流
	try {
		const outcome = await env.JOIN_RATE_LIMITER.limit({ key: session.parent_id });
		if (!outcome.success) {
			return jsonResponse({ error: "操作过于频繁，请稍后再试" }, 429);
		}
	} catch {
		return jsonResponse({ error: "服务暂时不可用，请稍后再试" }, 503);
	}

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return jsonResponse({ error: "请求格式错误" }, 400);
	}
	const inviteCode = typeof body.invite_code === "string" ? body.invite_code.trim().toUpperCase() : "";
	const childId = typeof body.child_id === "string" ? body.child_id : "";
	if (!inviteCode || !childId) {
		return jsonResponse({ error: "缺少邀请码或孩子标识" }, 400);
	}

	// 统一错误文案：码不存在 / 班级已归档 不可区分（防枚举）
	const INVALID = { error: "邀请码无效或已失效" } as const;

	const cls = await env.DB.prepare(
		"SELECT id, status FROM classes WHERE invite_code = ?1"
	).bind(inviteCode).first<{ id: string; status: string }>();
	if (!cls || cls.status !== "active") {
		return jsonResponse(INVALID, 403);
	}

	// 孩子归属强制校验：只能授权自己名下的孩子
	const child = await env.DB.prepare(
		"SELECT id FROM children WHERE id = ?1 AND parent_id = ?2 AND status = 'active'"
	).bind(childId, session.parent_id).first<{ id: string }>();
	if (!child) {
		return jsonResponse({ error: "孩子不存在或不属于当前账号" }, 403);
	}

	// 幂等：已有 active 关联 → 直接返回成功（不重复写）
	const existing = await env.DB.prepare(
		"SELECT id FROM class_memberships WHERE class_id = ?1 AND child_id = ?2 AND status = 'active'"
	).bind(cls.id, childId).first<{ id: string }>();
	if (existing) {
		return jsonResponse({ success: true, already_member: true, class_id: cls.id });
	}

	// 插入新 active 行（revoked 历史行保留；并发重复由部分唯一索引兜底）
	const now = nowSeconds();
	try {
		await env.DB.prepare(
			`INSERT INTO class_memberships (id, class_id, child_id, parent_id, status, authorized_at, revoked_at, created_at)
			 VALUES (?1,?2,?3,?4,'active',?5,NULL,?5)`
		).bind(crypto.randomUUID(), cls.id, childId, session.parent_id, now).run();
	} catch (e) {
		if (isUniqueViolation(e)) {
			// 并发下另一请求已插入 active —— 幂等成功
			return jsonResponse({ success: true, already_member: true, class_id: cls.id });
		}
		throw e;
	}

	return jsonResponse({ success: true, already_member: false, class_id: cls.id }, 201);
}

// ==================== 6. POST /v1/classes/:id/members/:childId/revoke — 撤销授权 ====================

export async function handleRevokeMember(
	request: Request, env: Env, classId: string, childId: string
): Promise<Response> {
	const session = await requireSession(request, env);
	if (!session) return jsonResponse({ error: "未登录" }, 401);

	// 当前 active 授权记录
	const membership = await env.DB.prepare(
		"SELECT id, parent_id, status FROM class_memberships WHERE class_id = ?1 AND child_id = ?2 AND status = 'active'"
	).bind(classId, childId).first<{ id: string; parent_id: string; status: string }>();

	if (!membership) {
		// 幂等：无 active 记录（从未加入或已撤销）→ 不泄露班级存在性，统一 404
		return jsonResponse({ error: "授权记录不存在" }, 404);
	}

	// 权限：授权家长本人 或 本班教师
	let allowed = membership.parent_id === session.parent_id;
	if (!allowed) {
		const cls = await env.DB.prepare(
			"SELECT teacher_id FROM classes WHERE id = ?1"
		).bind(classId).first<{ teacher_id: string }>();
		if (cls && cls.teacher_id === session.parent_id) {
			// 教师身份二次确认（防家长角色账号持有他班 teacher_id 的边界情形——
			// teacher_id 相等即为本班创建者，无需角色判断；创建班级本身已要求 teacher 角色）
			allowed = true;
		}
	}
	if (!allowed) {
		return jsonResponse({ error: "无权撤销该授权" }, 403);
	}

	await env.DB.prepare(
		"UPDATE class_memberships SET status = 'revoked', revoked_at = ?1 WHERE id = ?2 AND status = 'active'"
	).bind(nowSeconds(), membership.id).run();
	// UPDATE 带 status 条件：并发重复撤销时后到的 changes=0，天然幂等

	return jsonResponse({ success: true });
}

// ==================== 7. GET /v1/classes/master-stories — 已发布 Master 故事（只读） ====================

export async function handleMasterStories(request: Request, env: Env): Promise<Response> {
	const auth = await requireTeacher(request, env);
	if (auth instanceof Response) return auth;

	// 可选 ?series_id= 过滤（P4-T9：教师端按班级绑定系列浏览）
	const url = new URL(request.url);
	const seriesParam = url.searchParams.get("series_id");

	// D1 权威数据源；仅 published；最小字段（含 series_id 供推送校验对齐）
	if (seriesParam !== null) {
		const seriesId = Number(seriesParam);
		if (!Number.isInteger(seriesId) || seriesId <= 0) {
			return jsonResponse({ error: "series_id 必须为正整数" }, 400);
		}
		const { results } = await env.DB.prepare(
			`SELECT id, series_id, series_name, episode_number, episode_title,
			        page_count, level_tier, cover_image_url, description
			 FROM book_episodes
			 WHERE status = 'published' AND series_id = ?1
			 ORDER BY episode_number ASC`
		).bind(seriesId).all();
		return jsonResponse({ stories: results });
	}

	const { results } = await env.DB.prepare(
		`SELECT id, series_id, series_name, episode_number, episode_title,
		        page_count, level_tier, cover_image_url, description
		 FROM book_episodes
		 WHERE status = 'published'
		 ORDER BY series_name ASC, episode_number ASC`
	).bind().all();

	return jsonResponse({ stories: results });
}

// ==================== 8. POST /v1/classes/:id/push-requests — 一键提交绘本推送请求（P4-T7-1） ====================
//
// 边界：本接口只写管理数据 class_push_requests（pending）。
// 不制作/推送绘本，不触碰 custom_books / reading_records / book_entitlements / 学生书架。
// episode_id 恒为 NULL：教师不选故事，管理员处理阶段从已发布 Master 中指定。

interface PushRequestRow {
	id: string;
	class_id: string;
	episode_id: number | null;
	status: string;
	created_at: number;
	updated_at: number | null;
	/** 申请时的班级系列快照（009；历史申请为 NULL，不可回填） */
	story_series_id: number | null;
}

/** 查询班级当前未完成请求（pending/processing），供幂等返回与并发兜底复用 */
async function findOpenPushRequest(env: Env, classId: string): Promise<PushRequestRow | null> {
	return await env.DB.prepare(
		`SELECT id, class_id, episode_id, status, created_at, updated_at, story_series_id
		 FROM class_push_requests
		 WHERE class_id = ?1 AND status IN ('pending','processing')
		 LIMIT 1`
	).bind(classId).first<PushRequestRow>();
}

export async function handleCreatePushRequest(request: Request, env: Env, classId: string): Promise<Response> {
	const auth = await requireTeacher(request, env);
	if (auth instanceof Response) return auth;

	const cls = await getOwnedClass(env, classId, auth.parent_id);
	if (!cls) return jsonResponse({ error: "班级不存在" }, 404); // 他班同 404，不泄露存在性

	// 幂等（第一层）：已有未完成请求 → 返回原请求，不新建（双击/刷新/重试安全）
	const existing = await findOpenPushRequest(env, classId);
	if (existing) return jsonResponse({ request: existing, already_pending: true }, 200);

	// 空班级禁止提交（服务器端强制，前端同步禁用按钮）
	const memberCount = await env.DB.prepare(
		`SELECT COUNT(*) AS cnt FROM class_memberships WHERE class_id = ?1 AND status = 'active'`
	).bind(classId).first<{ cnt: number }>();
	if (!memberCount || memberCount.cnt < 1) {
		return jsonResponse({ error: "班级还没有学生，请等待家长授权孩子加入后再推送" }, 400);
	}

	const id = crypto.randomUUID();
	const now = nowSeconds();
	// 系列快照（P4-T9）：申请时刻的班级 story_series_id 原样写入，此后不可变；
	// 班级未设置系列时为 NULL —— 管理员队列侧对 NULL 快照申请阻止直接发布。
	const snapshotSeriesId = cls.story_series_id ?? null;
	try {
		await env.DB.prepare(
			`INSERT INTO class_push_requests (id, class_id, teacher_id, episode_id, status, created_at, story_series_id)
			 VALUES (?1, ?2, ?3, NULL, 'pending', ?4, ?5)`
		).bind(id, classId, auth.parent_id, now, snapshotSeriesId).run();
	} catch (e) {
		// 并发兜底（第二层）：唯一索引 uq_cpr_open 冲突 → 重查并返回既有未完成请求
		const raced = await findOpenPushRequest(env, classId);
		if (raced) return jsonResponse({ request: raced, already_pending: true }, 200);
		throw e;
	}

	return jsonResponse({
		request: { id, class_id: classId, episode_id: null, status: "pending", created_at: now, updated_at: null, story_series_id: snapshotSeriesId },
		already_pending: false,
	}, 201);
}

// ==================== 9. GET /v1/classes/:id/push-requests — 教师查看本班推送请求状态 ====================

export async function handleListPushRequests(request: Request, env: Env, classId: string): Promise<Response> {
	const auth = await requireTeacher(request, env);
	if (auth instanceof Response) return auth;

	const cls = await getOwnedClass(env, classId, auth.parent_id);
	if (!cls) return jsonResponse({ error: "班级不存在" }, 404);

	// 最小字段 + 故事标题预留（episode_id 第一阶段为 NULL，LEFT JOIN 不产生 N+1 之外的查询）
	// 结构即未来管理员队列视图子集：id / episode / status / 时间戳 / failure_reason / 系列快照
	const { results } = await env.DB.prepare(
		`SELECT r.id, r.episode_id, r.status, r.failure_reason, r.created_at, r.updated_at,
		        r.story_series_id, e.episode_title
		 FROM class_push_requests r
		 LEFT JOIN book_episodes e ON e.id = r.episode_id
		 WHERE r.class_id = ?1
		 ORDER BY r.created_at DESC
		 LIMIT 10`
	).bind(classId).all();

	return jsonResponse({ requests: results });
}
