/**
 * SRC Primary Database - Cloudflare Worker
 *
 * 目标架构：
 *   Vercel Production → Cloudflare Worker → D1「SRC Primary Database」
 */

import { verifyPassword, hashPassword } from "./password";
import { runPbkdf2Diagnostic, runPbkdf2Sha512Diagnostic } from "./pbkdf2-diag";
import { runArgon2BatchDiagnostic, runArgon2VerifyDiagnostic } from "./argon2-diag";
import { runArgon2WasmBatchDiagnostic } from "./argon2-wasm-diag";
import { runArgon2EdgeBatchDiagnostic } from "./argon2-edge-diag";
import {
	signSession,
	createSessionCookie,
	getAuthedSession,
	SESSION_COOKIE_NAME,
} from "./session";
import { handleGetGrowthMap } from "./growth-map";
import {
	handlePasswordResetRequest,
	handlePasswordResetsList,
	handlePasswordResetApprove,
	handlePasswordResetReject,
	handlePasswordResetCommit,
	handleChangePassword,
} from "./password-reset";
import { handleV1ChildrenGet, handleV1ChildrenPost, handleV1ChildPatch } from "./children";
import { handleGetQuestions } from "./questions";
import { handleV1SessionsGet, handleV1SessionsPost, handleV1SessionPatch } from "./sessions";
import { handleV1AnswersGet, handleV1AnswersPost } from "./answers";
import { handleV1ResultsGet, handleV1ResultsPost } from "./results";
import { handleV1CustomBooksList, handleV1CustomBookDetail } from "./custom-books";
import { handleReadingRecords } from "./reading-records";
import { handleReadingFeedback } from "./reading-feedback";
import { handleV1AdminRewriteFinalize } from "./admin-rewrites";
import { handleV1AdminChildren } from "./admin-children";
import { handleV1AdminResults, handleV1AdminUsers, handleV1AdminReadingFeedback } from "./admin-data";
import {
	handleV1AdminManualDraft,
	handleV1AdminGeneratedDraft,
	handleV1AdminRewriteDetail,
	handleV1AdminRewritePatch,
	handleV1AdminRewriteReject,
	handleV1AdminEpisodeRewrites,
	handleV1AdminChildDetail,
	handleV1AdminChildReadingProfile,
	handleV1AdminEpisodesList,
	handleV1AdminEpisodePages,
} from "./admin-book-writer";
import {
	handleAdminListVersions,
	handleAdminActivate,
	handleAdminArchive,
	handleAdminRestore,
	handleAdminDelete,
	handleAdminDeletePreview,
	handleAdminPush,
} from "./admin-versioning";

import {
	handleCreateClass,
	handleListClasses,
	handleGetClass,
	handleRegenerateInviteCode,
	handleUpdateClassSeries,
	handleJoinClass,
	handleRevokeMember,
	handleMasterStories,
	handleCreatePushRequest,
	handleListPushRequests,
} from "./classes";
import {
	handleAdminListPushRequests,
	handleAdminClaimPushRequest,
	handleAdminGetPushRequest,
	handleAdminActivateForChild,
	handleAdminCompletePushRequest,
} from "./admin-push-queue";
import type { Env } from "./types";
import { parseRoles, hasRole } from "./roles";

export type { Env };

// ===== 工具函数 =====

function jsonResponse(data: unknown, status: number = 200, extraHeaders: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: {
			"Content-Type": "application/json",
			...extraHeaders,
		},
	});
}

function verifyServiceKey(request: Request, env: Env): boolean {
	const key = request.headers.get("X-SRC-Service-Key");
	if (!key || !env.SRC_WORKER_SERVICE_KEY) return false;
	// 安全比较：长度相同且逐字节一致
	if (key.length !== env.SRC_WORKER_SERVICE_KEY.length) return false;
	let result = 0;
	for (let i = 0; i < key.length; i++) {
		result |= key.charCodeAt(i) ^ env.SRC_WORKER_SERVICE_KEY.charCodeAt(i);
	}
	return result === 0;
}

function nowUnix(): number {
	return Math.floor(Date.now() / 1000);
}

// ===== 业务类型 =====

type Level = 'SRC100' | 'SRC300' | 'SRC500' | 'SRC800';

interface QuickResultPostBody {
	device_id: string;
	result_data: {
		characterLevel: Level;
		characterLevelLower: Level;
		characterLevelUpper: Level;
		wordLevel: Level;
		wordLevelLower: Level;
		wordLevelUpper: Level;
		readingBaseLevel: Level;
		readingBaseDesc?: string;
		recommendedReadingLevel: Level;
		recommendedReadingDesc?: string;
		confidence: string;
		totalQuestions: number;
		totalCharQuestions: number;
		totalWordQuestions: number;
		totalTimeMs: number;
		levelResults?: Array<Record<string, unknown>>;
	};
	answers: Array<{
		questionId: string;
		questionType: string;
		userAnswer: boolean;
		correct?: boolean;
		reactionTimeMs?: number;
		minimumSrcLevel?: number;
		questionRole?: string;
	}>;
	device_info?: {
		userAgent?: string;
		language?: string;
		platform?: string;
	};
}

// ===== Handler：POST /v1/guest/test-result =====

async function handlePostGuestTestResult(request: Request, env: Env): Promise<Response> {
	let body: QuickResultPostBody;
	try {
		body = await request.json() as QuickResultPostBody;
	} catch {
		return jsonResponse({ error: "Invalid request body" }, 400);
	}

	// 基础校验
	if (!body.device_id || typeof body.device_id !== "string") {
		return jsonResponse({ error: "device_id is required" }, 400);
	}
	if (!body.result_data || typeof body.result_data !== "object") {
		return jsonResponse({ error: "result_data is required" }, 400);
	}
	if (!body.answers || !Array.isArray(body.answers)) {
		return jsonResponse({ error: "answers is required" }, 400);
	}

	const rd = body.result_data;
	const sessionId = crypto.randomUUID();
	const resultId = crypto.randomUUID();
	const nowTs = nowUnix();

	// 计算正确数（优先用 correct 字段，没有则用 userAnswer 近似）
	const correctCount = body.answers.filter(a =>
		typeof a.correct === "boolean" ? a.correct : a.userAnswer === true
	).length;

	// 整个 result_data + answers 序列化存入 result_data_json（保持 Supabase 时代的 blob 语义）
	const resultDataJson = JSON.stringify({
		characterLevel: rd.characterLevel,
		characterLevelLower: rd.characterLevelLower,
		characterLevelUpper: rd.characterLevelUpper,
		wordLevel: rd.wordLevel,
		wordLevelLower: rd.wordLevelLower,
		wordLevelUpper: rd.wordLevelUpper,
		readingBaseLevel: rd.readingBaseLevel,
		readingBaseDesc: rd.readingBaseDesc,
		recommendedReadingLevel: rd.recommendedReadingLevel,
		recommendedReadingDesc: rd.recommendedReadingDesc,
		confidence: rd.confidence,
		totalQuestions: rd.totalQuestions,
		totalCharQuestions: rd.totalCharQuestions,
		totalWordQuestions: rd.totalWordQuestions,
		totalTimeMs: rd.totalTimeMs,
		levelResults: rd.levelResults || [],
		answers: body.answers,
		deviceInfo: body.device_info || null,
	});

	const rawResultJson = resultDataJson;

	try {
		// DB.batch() 原子写入两张表
		const statements = [
			env.DB.prepare(
				`INSERT INTO guest_test_sessions
				(id, device_id, test_type, status, result_data_json, claimed, child_id, created_at, completed_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
			).bind(
				sessionId,
				body.device_id,
				"quick",
				"completed",
				resultDataJson,
				0, // claimed = 0 (false)
				null, // child_id = NULL (游客未注册)
				nowTs,
				nowTs,
			),
			env.DB.prepare(
				`INSERT INTO quick_assessment_results
				(id, session_id, child_id, guest_session_id,
				 character_level_l, character_level_u,
				 word_level_l, word_level_u, reading_base,
				 confidence, recommended_level,
				 total_questions, correct_count,
				 raw_result_json, completed_at, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
			).bind(
				resultId,
				null, // session_id = NULL (guest, 没有正式 test_session)
				null, // child_id = NULL
				sessionId,
				rd.characterLevelLower,
				rd.characterLevelUpper,
				rd.wordLevelLower,
				rd.wordLevelUpper,
				rd.readingBaseLevel,
				rd.confidence || "medium",
				rd.recommendedReadingLevel,
				rd.totalQuestions,
				correctCount,
				rawResultJson,
				nowTs,
				nowTs,
			),
		];

		await env.DB.batch(statements);

		return jsonResponse({
			success: true,
			guest_session_id: sessionId,
			result_id: resultId,
		}, 201);
	} catch (error) {
		return jsonResponse({
			error: "Failed to save guest test result",
			message: error instanceof Error ? error.message : "Unknown error",
		}, 500);
	}
}

// ===== Handler：POST /v1/auth/login =====

interface LoginRequestBody {
	email?: string;
	password?: string;
}

interface ParentRow {
	id: string;
	email: string;
	password_hash: string;
	email_verified: number;
	status: string;
	created_at: number;
	/** 006 迁移后存在；'parent' / 'teacher' / 'parent,teacher'，经 parseRoles 规范化 */
	roles?: string | null;
	/** P5-R1B：010 迁移后存在；全局 Session 失效版本号 */
	session_version?: number | null;
}

interface ChildRow {
	id: string;
	nickname: string;
	age: number;
	grade: string;
	country: string;
	home_language: string | null;
	home_language_other: string | null;
	created_at: number;
	updated_at: number | null;
	status: string;
}

async function handlePostAuthLogin(request: Request, env: Env): Promise<Response> {
	let body: LoginRequestBody;
	try {
		body = await request.json() as LoginRequestBody;
	} catch {
		return jsonResponse({ error: "Email或密码不正确" }, 401);
	}

	const email = (body.email || "").toString().trim().toLowerCase();
	const password = (body.password || "").toString();

	if (!email || !password) {
		return jsonResponse({ error: "Email或密码不正确" }, 401);
	}

	if (!env.SESSION_SECRET) {
		return jsonResponse({ error: "服务配置错误" }, 500);
	}

	try {
		const parentResult = await env.DB.prepare(
			"SELECT id, email, password_hash, email_verified, status, created_at, roles, session_version FROM parents WHERE email = ?"
		).bind(email).all<ParentRow>();

		const parent = parentResult.results?.[0];

		if (!parent) {
			return jsonResponse({ error: "Email或密码不正确" }, 401);
		}

		if (parent.status !== "active") {
			return jsonResponse({ error: "账户已被禁用，请联系管理员" }, 403);
		}

		if (!parent.password_hash) {
			return jsonResponse({ error: "账户需要设置密码，请使用忘记密码功能" }, 401);
		}

		const passwordValid = await verifyPassword(password, parent.password_hash);
		if (!passwordValid) {
			return jsonResponse({ error: "Email或密码不正确" }, 401);
		}

		const childrenResult = await env.DB.prepare(
			`SELECT id, nickname, age, grade, country, home_language, home_language_other,
					 created_at, updated_at, status
			 FROM children
			 WHERE parent_id = ? AND status = 'active'
			 ORDER BY created_at ASC`
		).bind(parent.id).all<ChildRow>();

		const children = childrenResult.results || [];

		const sessionToken = await signSession(
			{ parent_id: parent.id, sv: parent.session_version ?? 0 },
			env.SESSION_SECRET
		);

		const userOut = {
			id: parent.id,
			email: parent.email,
			emailVerified: parent.email_verified === 1,
			created_at: parent.created_at,
			status: parent.status,
			roles: parseRoles(parent.roles),
		};

		const childrenOut = children.map((c) => ({
			id: c.id,
			nickname: c.nickname,
			age: c.age,
			grade: c.grade,
			country: c.country,
			home_language: c.home_language,
			home_language_other: c.home_language_other,
			created_at: c.created_at,
			updated_at: c.updated_at,
			status: c.status,
		}));

		const cookie = createSessionCookie(sessionToken);

		return jsonResponse(
			{
				success: true,
				session: sessionToken,
				user: userOut,
				children: childrenOut,
			},
			200,
			{
				"Set-Cookie": cookie,
			}
		);
	} catch (error) {
		console.error("[Login] error:", error instanceof Error ? error.message : "Unknown");
		return jsonResponse(
			{ error: "登录失败，请稍后重试" },
			500
		);
	}
}

// ===== Handler：POST /v1/auth/signup =====

interface SignupRequestBody {
	email?: string;
	password?: string;
	nickname?: string;
	age?: number;
	grade?: string;
	country?: string;
	home_language?: string;
	home_language_other?: string;
	guest_session_id?: string;
}

interface GuestSessionRow {
	id: string;
	claimed: number;
	result_data_json: string | null;
}

function isValidEmail(email: string): boolean {
	// 简单但够用的 email 正则
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function extractLevelNum(val: unknown): number | null {
	if (val === null || val === undefined) return null;
	if (typeof val === "number") return val;
	const m = String(val).match(/(\d+)/);
	return m ? parseInt(m[1], 10) : null;
}

function numToLevel(num: number | null): string | null {
	if (num === null) return null;
	const map: Record<number, string> = { 100: "SRC100", 300: "SRC300", 500: "SRC500", 800: "SRC800" };
	return map[num] || null;
}

async function handlePostAuthSignup(request: Request, env: Env): Promise<Response> {
	let body: SignupRequestBody;
	let signupStep = "start";
	let hashSubstep = "pre_random_bytes"; // TEMP P0-13F-5-AB: 细粒度 password_hash 子步骤追踪
	try {
		body = await request.json() as SignupRequestBody;
	} catch {
		return jsonResponse({ error: "请求数据格式错误" }, 400);
	}

	const email = (body.email || "").toString().trim().toLowerCase();
	const password = (body.password || "").toString();
	const nickname = (body.nickname || "").toString().trim();
	const age = typeof body.age === "number" ? body.age : parseInt(String(body.age || "0"), 10);
	const grade = (body.grade || "").toString().trim();
	const country = (body.country || "").toString().trim();
	const homeLanguage = body.home_language ? String(body.home_language) : null;
	const homeLanguageOther = body.home_language_other ? String(body.home_language_other) : null;
	const guestSessionId = body.guest_session_id ? String(body.guest_session_id) : null;

	// ===== 基础校验 =====
	if (!email || !isValidEmail(email)) {
		return jsonResponse({ error: "请输入有效的Email地址" }, 400);
	}
	if (!password || password.length < 8) {
		return jsonResponse({ error: "密码至少需要8位" }, 400);
	}
	if (!nickname) {
		return jsonResponse({ error: "请输入孩子昵称" }, 400);
	}
	if (!age || age < 3 || age > 18) {
		return jsonResponse({ error: "请选择有效的年龄" }, 400);
	}
	if (!grade) {
		return jsonResponse({ error: "请选择年级" }, 400);
	}
	if (!country) {
		return jsonResponse({ error: "请选择国家/地区" }, 400);
	}

	if (!env.SESSION_SECRET) {
		return jsonResponse({ error: "服务配置错误" }, 500);
	}

	try {
		// ===== Email 查重 =====
		signupStep = "email_lookup";
		const existing = await env.DB.prepare(
			"SELECT id FROM parents WHERE email = ?"
		).bind(email).first<{ id: string }>();

		if (existing) {
			return jsonResponse({ error: "这个邮箱已经注册，请直接登录" }, 409);
		}

		// ===== 密码哈希 =====
		signupStep = "password_hash";
		hashSubstep = "pre_random_bytes";
		const passwordHash = await hashPassword(password, (sub) => {
			hashSubstep = sub;
		});

		// ===== 生成 IDs =====
		const parentId = crypto.randomUUID();
		const childId = crypto.randomUUID();
		const nowTs = nowUnix();

		// ===== Guest Claim 预校验 =====
		let guestClaimData: {
			sessionId: string;
			resultObj: Record<string, unknown>;
			charL: number | null;
			charU: number | null;
			wordL: number | null;
			wordU: number | null;
			readingBase: number | null;
			confidence: string;
			recommendedLevel: string;
			totalQuestions: number;
			correctCount: number;
			estimatedLevel: string | null;
			resultJson: string;
			assessmentId: string;
		} | null = null;

		if (guestSessionId) {
			signupStep = "guest_session_lookup";
			const guestRow = await env.DB.prepare(
				"SELECT id, claimed, result_data_json FROM guest_test_sessions WHERE id = ?"
			).bind(guestSessionId).first<GuestSessionRow>();

			if (!guestRow) {
				return jsonResponse({ error: "测试结果无效或已被绑定，请重新测试" }, 400);
			}
			if (guestRow.claimed !== 0) {
				return jsonResponse({ error: "测试结果无效或已被绑定，请重新测试" }, 400);
			}
			if (!guestRow.result_data_json) {
				return jsonResponse({ error: "测试结果无效或已被绑定，请重新测试" }, 400);
			}

			let resultObj: Record<string, unknown>;
			try {
				signupStep = "guest_result_parse";
				resultObj = JSON.parse(guestRow.result_data_json) as Record<string, unknown>;
			} catch {
				return jsonResponse({ error: "测试结果无效或已被绑定，请重新测试" }, 400);
			}
			if (!resultObj || typeof resultObj !== "object") {
				return jsonResponse({ error: "测试结果无效或已被绑定，请重新测试" }, 400);
			}

			signupStep = "guest_result_process";
			const charL = extractLevelNum(resultObj.characterLevelLower);
			const charU = extractLevelNum(resultObj.characterLevelUpper || resultObj.characterLevel);
			const wordL = extractLevelNum(resultObj.wordLevelLower);
			const wordU = extractLevelNum(resultObj.wordLevelUpper || resultObj.wordLevel);
			const readingBase = extractLevelNum(resultObj.readingBaseLevel);
			const confidence = resultObj.confidence && ["high", "medium", "low"].includes(String(resultObj.confidence))
				? String(resultObj.confidence)
				: "medium";
			const recommendedLevel = numToLevel(readingBase) || "SRC100";
			const totalQuestions = typeof resultObj.totalQuestions === "number" ? resultObj.totalQuestions : 0;

			// 从 levelResults 或 answers 估算正确数（如果没有 correct 字段，保守设为 0）
			let correctCount = 0;
			if (Array.isArray(resultObj.answers)) {
				correctCount = resultObj.answers.filter((a: any) =>
					typeof a?.correct === "boolean" ? a.correct : a?.userAnswer === true
				).length;
			}

			const estimatedLevel = numToLevel(readingBase);
			const assessmentId = crypto.randomUUID();

			guestClaimData = {
				sessionId: guestRow.id,
				resultObj,
				charL,
				charU,
				wordL,
				wordU,
				readingBase,
				confidence,
				recommendedLevel,
				totalQuestions,
				correctCount,
				estimatedLevel,
				resultJson: guestRow.result_data_json,
				assessmentId,
			};
		}

		// ===== 原子写入 =====
		signupStep = "prepare_batch";
		const statements: D1PreparedStatement[] = [];

		// 1. INSERT parent
		statements.push(
			env.DB.prepare(
				`INSERT INTO parents (id, email, password_hash, email_verified, status, created_at)
				 VALUES (?, ?, ?, 1, 'active', ?)`
			).bind(parentId, email, passwordHash, nowTs)
		);

		// 2. INSERT child
		const childAssessmentStatus = guestClaimData ? "quick_done" : "not_started";
		const childEstimatedLevel = guestClaimData?.estimatedLevel || null;

		statements.push(
			env.DB.prepare(
				`INSERT INTO children
					(id, parent_id, nickname, age, grade, country,
					 home_language, home_language_other, status,
					 assessment_status, estimated_level, confirmed_level, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL, ?)`
			).bind(
				childId,
				parentId,
				nickname,
				age,
				grade,
				country,
				homeLanguage,
				homeLanguageOther,
				childAssessmentStatus,
				childEstimatedLevel,
				nowTs
			)
		);

		// 3. Guest Claim: UPDATE guest_test_sessions + INSERT quick_assessment_results
		if (guestClaimData) {
			statements.push(
				env.DB.prepare(
					`UPDATE guest_test_sessions
					 SET claimed = 1, child_id = ?
					 WHERE id = ?`
				).bind(childId, guestClaimData.sessionId)
			);

			statements.push(
				env.DB.prepare(
					`INSERT INTO quick_assessment_results
						(id, child_id, guest_session_id,
						 character_level_l, character_level_u,
						 word_level_l, word_level_u, reading_base,
						 confidence, recommended_level,
						 total_questions, correct_count,
						 raw_result_json, completed_at, created_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
				).bind(
					guestClaimData.assessmentId,
					childId,
					guestClaimData.sessionId,
					guestClaimData.charL,
					guestClaimData.charU,
					guestClaimData.wordL,
					guestClaimData.wordU,
					guestClaimData.readingBase,
					guestClaimData.confidence,
					guestClaimData.recommendedLevel,
					guestClaimData.totalQuestions,
					guestClaimData.correctCount,
					guestClaimData.resultJson,
					nowTs,
					nowTs
				)
			);
		}

		// 执行 batch
		signupStep = "db_batch";
		await env.DB.batch(statements);

		// ===== 生成 Session =====
		signupStep = "session_sign";
		const sessionToken = await signSession(
			{ parent_id: parentId, sv: 0 },
			env.SESSION_SECRET
		);

		// ===== 构造返回 =====
		// roles 列由 006 迁移 DEFAULT 'parent' 写入，此处直接声明规范化角色
		const userOut = {
			id: parentId,
			email,
			email_verified: true,
			created_at: nowTs,
			roles: ["parent"],
		};

		const childOut = {
			id: childId,
			nickname,
			age,
			grade,
			country,
			home_language: homeLanguage,
			home_language_other: homeLanguageOther,
			status: "active",
			assessment_status: childAssessmentStatus,
			estimated_level: childEstimatedLevel,
			confirmed_level: null,
			created_at: nowTs,
			updated_at: null,
		};

		const cookie = createSessionCookie(sessionToken);

		return jsonResponse(
			{
				success: true,
				session: sessionToken,
				user: userOut,
				child: childOut,
				children: [childOut],
			},
			200,
			{
				"Set-Cookie": cookie,
			}
		);
	} catch (error) {
		// UNIQUE constraint on email = 并发重复注册
		const msg = error instanceof Error ? error.message : "Unknown";
		if (msg.includes("UNIQUE constraint failed: parents.email")) {
			return jsonResponse({ error: "这个邮箱已经注册，请直接登录" }, 409);
		}
		const errName = error instanceof Error ? error.name : "Unknown";
		// 安全分类：只输出 step + name + 通用类别，不输出 message 原文（可能含敏感信息）
		let errCategory = "unknown";
		if (msg.includes("D1") || msg.includes("SQLITE") || msg.includes("database") || msg.includes("batch")) {
			errCategory = "database";
		} else if (msg.includes("crypto") || msg.includes("CryptoKey") || msg.includes("HMAC")) {
			errCategory = "crypto";
		} else if (msg.includes("fetch") || msg.includes("network")) {
			errCategory = "network";
		} else if (msg.includes("JSON")) {
			errCategory = "json_parse";
		} else if (msg.includes("session") || msg.includes("SESSION_SECRET")) {
			errCategory = "session";
		}
		console.error(
			"[signup-error] " +
			"step=" + signupStep + " " +
			"name=" + errName + " " +
			"category=" + errCategory +
			(signupStep === "password_hash" ? " substep=" + hashSubstep : "")
		);
		return jsonResponse(
			{
				error: "注册失败，请稍后重试",
				debug: {
					step: signupStep,
					name: errName,
					category: errCategory,
					...(signupStep === "password_hash" ? { substep: hashSubstep } : {}),
				},
			},
			500
		);
	}
}

// ===== Handler：GET /v1/auth/me =====
// 返回当前登录家长信息 + 孩子列表
// 使用 Worker HMAC Session，不依赖 Supabase
async function handleGetAuthMe(request: Request, env: Env): Promise<Response> {
	try {
		const session = await getAuthedSession(request, env);
		if (!session || !session.parent_id) {
			return jsonResponse({ user: null, children: [] }, 401);
		}

		// 查询家长信息（不含 password_hash）
		const parentResult = await env.DB.prepare(
			"SELECT id, email, email_verified, status, created_at, roles FROM parents WHERE id = ?"
		).bind(session.parent_id).all<ParentRow>();

		const parent = parentResult.results?.[0];
		if (!parent) {
			return jsonResponse({ user: null, children: [] }, 401);
		}

		if (parent.status !== "active") {
			return jsonResponse({ user: null, children: [] }, 401);
		}

		// 查询孩子列表
		const childrenResult = await env.DB.prepare(
			`SELECT id, nickname, age, grade, country, home_language, home_language_other,
					 created_at, updated_at, status
			 FROM children
			 WHERE parent_id = ? AND status = 'active'
			 ORDER BY created_at ASC`
		).bind(parent.id).all<ChildRow>();

		const children = childrenResult.results || [];

		const userOut = {
			id: parent.id,
			email: parent.email,
			emailVerified: parent.email_verified === 1,
			created_at: parent.created_at,
			status: parent.status,
			roles: parseRoles(parent.roles),
		};

		const childrenOut = children.map((c) => ({
			id: c.id,
			nickname: c.nickname,
			age: c.age,
			grade: c.grade,
			country: c.country,
			home_language: c.home_language,
			home_language_other: c.home_language_other,
			created_at: c.created_at,
			updated_at: c.updated_at,
			status: c.status,
		}));

		return jsonResponse(
			{
				user: userOut,
				children: childrenOut,
			},
			200
		);
	} catch (error) {
		console.error("[me] error:", error instanceof Error ? error.message : String(error));
		return jsonResponse({ error: "获取用户信息失败" }, 500);
	}
}

// ===== Handler：POST /v1/auth/logout =====
// 清除 Session Cookie（Worker 侧）
async function handlePostAuthLogout(_request: Request, _env: Env): Promise<Response> {
	// 设置过期的 cookie 来清除 src_auth_session
	const expiredCookie = `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;

	return jsonResponse(
		{ success: true },
		200,
		{ "Set-Cookie": expiredCookie }
	);
}

// ===== Handler：POST /v1/auth/teacher/signup =====
// P4-T1 教师注册：统一账号体系 + teacher 角色
// 与家长 signup 的差异：不要求孩子资料、不创建 children、roles='teacher'
// 复用同一套 Argon2id 密码哈希、HMAC Session、邮箱全局唯一约束
interface TeacherSignupRequestBody {
	email?: string;
	password?: string;
}

async function handlePostAuthTeacherSignup(request: Request, env: Env): Promise<Response> {
	let body: TeacherSignupRequestBody;
	try {
		body = await request.json() as TeacherSignupRequestBody;
	} catch {
		return jsonResponse({ error: "请求数据格式错误" }, 400);
	}

	const email = (body.email || "").toString().trim().toLowerCase();
	const password = (body.password || "").toString();

	// ===== 基础校验（与家长注册同规则）=====
	if (!email || !isValidEmail(email)) {
		return jsonResponse({ error: "请输入有效的Email地址" }, 400);
	}
	if (!password || password.length < 8) {
		return jsonResponse({ error: "密码至少需要8位" }, 400);
	}

	// ===== 教师自主注册（P4-T9-1C-S5G-6B）=====
	// 管理员已确认首期不启用注册白名单：教师通过本入口自主注册。
	// 仅依赖既有邮箱校验、409 查重与角色权限体系；学生数据访问仍需家长主动入班授权。

	if (!env.SESSION_SECRET) {
		return jsonResponse({ error: "服务配置错误" }, 500);
	}

	try {
		// ===== Email 全局查重（家长/教师共用 parents 表）=====
		const existing = await env.DB.prepare(
			"SELECT id FROM parents WHERE email = ?"
		).bind(email).first<{ id: string }>();

		if (existing) {
			return jsonResponse(
				{ error: "这个邮箱已经注册。如果您已是家长用户，请直接登录；现有账号开通教师身份的功能即将开放。" },
				409
			);
		}

		// ===== 密码哈希（Argon2id，与家长一致）=====
		const passwordHash = await hashPassword(password);

		// ===== 写入教师账号（roles='teacher'，不创建 children）=====
		const parentId = crypto.randomUUID();
		const nowTs = nowUnix();

		await env.DB.prepare(
			`INSERT INTO parents (id, email, password_hash, email_verified, status, roles, created_at)
			 VALUES (?, ?, ?, 1, 'active', 'teacher', ?)`
		).bind(parentId, email, passwordHash, nowTs).run();

		// ===== 生成 Session（payload 结构与家长一致）=====
		const sessionToken = await signSession(
			{ parent_id: parentId, sv: 0 },
			env.SESSION_SECRET
		);

		const userOut = {
			id: parentId,
			email,
			emailVerified: true,
			created_at: nowTs,
			status: "active",
			roles: ["teacher"],
		};

		const cookie = createSessionCookie(sessionToken);

		return jsonResponse(
			{
				success: true,
				session: sessionToken,
				user: userOut,
				children: [],
			},
			200,
			{
				"Set-Cookie": cookie,
			}
		);
	} catch (error) {
		// UNIQUE constraint on email = 并发重复注册
		const msg = error instanceof Error ? error.message : "Unknown";
		if (msg.includes("UNIQUE constraint failed: parents.email")) {
			return jsonResponse(
				{ error: "这个邮箱已经注册。如果您已是家长用户，请直接登录；现有账号开通教师身份的功能即将开放。" },
				409
			);
		}
		console.error("[TeacherSignup] error:", msg);
		return jsonResponse({ error: "注册失败，请稍后重试" }, 500);
	}
}

// ===== Handler：GET /v1/teacher/me =====
// P4-T1 教师中心服务端鉴权：Session 有效 + roles 含 teacher 才放行
// 非教师账号（仅 parent）返回 403，杜绝仅靠 URL 访问教师数据
async function handleGetTeacherMe(request: Request, env: Env): Promise<Response> {
	try {
		const session = await getAuthedSession(request, env);
		if (!session || !session.parent_id) {
			return jsonResponse({ user: null, error: "未登录" }, 401);
		}

		const parentResult = await env.DB.prepare(
			"SELECT id, email, email_verified, status, created_at, roles FROM parents WHERE id = ?"
		).bind(session.parent_id).all<ParentRow>();

		const parent = parentResult.results?.[0];
		if (!parent || parent.status !== "active") {
			return jsonResponse({ user: null, error: "未登录" }, 401);
		}

		const roles = parseRoles(parent.roles);
		if (!hasRole(roles, "teacher")) {
			return jsonResponse({ user: null, error: "该账号未开通教师身份" }, 403);
		}

		return jsonResponse(
			{
				user: {
					id: parent.id,
					email: parent.email,
					emailVerified: parent.email_verified === 1,
					created_at: parent.created_at,
					status: parent.status,
					roles,
				},
			},
			200
		);
	} catch (error) {
		console.error("[TeacherMe] error:", error instanceof Error ? error.message : String(error));
		return jsonResponse({ error: "获取教师信息失败" }, 500);
	}
}

// ===== Growth Map =====

/**
 * GET /v1/growth-map
 *
 * 鉴权链：
 * 1. X-SRC-Service-Key（由外层 /v1/ 路由统一校验）
 * 2. Cookie src_auth_session（家长登录态）
 * 3. child_id 归属校验（在 growth-map module 内）
 */
async function handleV1GrowthMap(request: Request, env: Env): Promise<Response> {
	const session = await getAuthedSession(request, env);
	if (!session) {
		return jsonResponse({ error: "未登录" }, 401);
	}

	const parentId = session.parent_id;
	return handleGetGrowthMap(request, env, parentId);
}

// ===== 主入口 =====

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;

		// CORS headers
		const corsHeaders = {
			"Access-Control-Allow-Origin": "*",
			"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
			"Access-Control-Allow-Headers": "Content-Type, X-SRC-Service-Key, X-Diag-Password",
		};

		// CORS preflight
		if (request.method === "OPTIONS") {
			return new Response(null, { status: 204, headers: corsHeaders });
		}

		// GET /health — 只读健康检查
		if (path === "/health" && request.method === "GET") {
			try {
				const result = await env.DB.prepare("SELECT 1 as ok").run();
				const row = result.results?.[0] as { ok: number } | undefined;
				return jsonResponse({
					status: "ok",
					database: "src-primary-database",
					query: row?.ok === 1 ? "verified" : "unknown",
				}, 200);
			} catch (error) {
				return jsonResponse({
					status: "error",
					database: "src-primary-database",
					message: error instanceof Error ? error.message : "Unknown error",
				}, 500);
			}
		}

		// ===== /v1/* — 业务 API（需要 Service Key 鉴权） =====
		if (path.startsWith("/v1/")) {
			// Service Key 鉴权
			if (!verifyServiceKey(request, env)) {
				return jsonResponse({ error: "Unauthorized" }, 401);
			}

			// POST /v1/guest/test-result
			if (path === "/v1/guest/test-result" && request.method === "POST") {
				return handlePostGuestTestResult(request, env);
			}

			// POST /v1/auth/login
			if (path === "/v1/auth/login" && request.method === "POST") {
				return handlePostAuthLogin(request, env);
			}

			// POST /v1/auth/signup
			if (path === "/v1/auth/signup" && request.method === "POST") {
				return handlePostAuthSignup(request, env);
			}
			// GET /v1/auth/me — 当前登录家长信息（Worker HMAC Session）
			if (path === "/v1/auth/me" && request.method === "GET") {
				return handleGetAuthMe(request, env);
			}

			// POST /v1/auth/logout — 清除 Session Cookie
			if (path === "/v1/auth/logout" && request.method === "POST") {
				return handlePostAuthLogout(request, env);
			}

			// POST /v1/auth/password-reset/request — 家长提交重置申请（P5-R1B，防枚举+双维限流）
			if (path === "/v1/auth/password-reset/request" && request.method === "POST") {
				return handlePasswordResetRequest(request, env);
			}

			// POST /v1/auth/password-reset/commit — 家长凭一次性 Token 设置新密码（原子消费）
			if (path === "/v1/auth/password-reset/commit" && request.method === "POST") {
				return handlePasswordResetCommit(request, env);
			}

			// POST /v1/auth/change-password — 正常修改密码（Argon2id + D1 + 旧 Session 失效）
			if (path === "/v1/auth/change-password" && request.method === "POST") {
				return handleChangePassword(request, env);
			}

			// POST /v1/auth/teacher/signup — 教师注册（teacher 角色，不创建孩子）
			if (path === "/v1/auth/teacher/signup" && request.method === "POST") {
				return handlePostAuthTeacherSignup(request, env);
			}

			// GET /v1/teacher/me — 教师中心服务端鉴权（Session + teacher 角色）
			if (path === "/v1/teacher/me" && request.method === "GET") {
				return handleGetTeacherMe(request, env);
			}

			// ===== 教师班级（P4-T2）=====
			// 注意：join / master-stories 精确匹配必须先于 /v1/classes/:id 正则
			// POST /v1/classes — 教师创建班级（Session + teacher）
			if (path === "/v1/classes" && request.method === "POST") {
				return handleCreateClass(request, env);
			}
			// GET /v1/classes — 教师查看自己的班级列表
			if (path === "/v1/classes" && request.method === "GET") {
				return handleListClasses(request, env);
			}
			// POST /v1/classes/join — 家长授权自己孩子入班（频控 + 归属校验）
			if (path === "/v1/classes/join" && request.method === "POST") {
				return handleJoinClass(request, env);
			}
			// GET /v1/classes/master-stories — 已发布 Master 故事（教师只读）
			if (path === "/v1/classes/master-stories" && request.method === "GET") {
				return handleMasterStories(request, env);
			}
			// GET /v1/classes/:id — 教师查看本班及学生（他班 404）
			const classGetMatch = path.match(/^\/v1\/classes\/([^/]+)$/);
			if (classGetMatch && request.method === "GET") {
				return handleGetClass(request, env, classGetMatch[1]);
			}
			// PATCH /v1/classes/:id/series — 设置班级故事系列（P4-T9；仅所属教师）
			const classSeriesMatch = path.match(/^\/v1\/classes\/([^/]+)\/series$/);
			if (classSeriesMatch && request.method === "PATCH") {
				return handleUpdateClassSeries(request, env, classSeriesMatch[1]);
			}
			// POST /v1/classes/:id/invite-code — 重新生成邀请码（旧码即失效）
			const inviteRegenMatch = path.match(/^\/v1\/classes\/([^/]+)\/invite-code$/);
			if (inviteRegenMatch && request.method === "POST") {
				return handleRegenerateInviteCode(request, env, inviteRegenMatch[1]);
			}
			// POST /v1/classes/:id/members/:childId/revoke — 授权家长或本班教师撤销
			const revokeMatch = path.match(/^\/v1\/classes\/([^/]+)\/members\/([^/]+)\/revoke$/);
			if (revokeMatch && request.method === "POST") {
				return handleRevokeMember(request, env, revokeMatch[1], revokeMatch[2]);
			}
			// POST/GET /v1/classes/:id/push-requests — 教师一键提交/查询绘本推送请求（P4-T7-1）
			const pushReqMatch = path.match(/^\/v1\/classes\/([^/]+)\/push-requests$/);
			if (pushReqMatch && request.method === "POST") {
				return handleCreatePushRequest(request, env, pushReqMatch[1]);
			}
			if (pushReqMatch && request.method === "GET") {
				return handleListPushRequests(request, env, pushReqMatch[1]);
			}

			// GET /v1/growth-map — 成长地图（需要登录 Session + child_id 归属校验）
			if (path === "/v1/growth-map" && request.method === "GET") {
				return handleV1GrowthMap(request, env);
			}

			// GET /v1/children — 孩子列表（需要登录 Session）
			if (path === "/v1/children" && request.method === "GET") {
				return handleV1ChildrenGet(request, env);
			}

			// POST /v1/children — 创建孩子（需要登录 Session，可选 guest 绑定）
			if (path === "/v1/children" && request.method === "POST") {
				return handleV1ChildrenPost(request, env);
			}

			// PATCH /v1/children/:id — 更新孩子信息（需要登录 Session + 归属校验）
			const childPatchMatch = path.match(/^\/v1\/children\/([^/]+)$/);
			if (childPatchMatch && request.method === "PATCH") {
				return handleV1ChildPatch(request, env, childPatchMatch[1]);
			}

			// GET /v1/questions — 题库查询（Service Key 外层已校验，公开读）
			if (path === "/v1/questions" && request.method === "GET") {
				return handleGetQuestions(request, env);
			}

			// GET /v1/sessions — 会话列表（需要登录 Session + child 归属）
			if (path === "/v1/sessions" && request.method === "GET") {
				return handleV1SessionsGet(request, env);
			}

			// POST /v1/sessions — 创建会话（需要登录 Session + child 归属）
			if (path === "/v1/sessions" && request.method === "POST") {
				return handleV1SessionsPost(request, env);
			}

			// PATCH /v1/sessions/:id — 更新会话（需要登录 Session + session 归属）
			const sessionPatchMatch = path.match(/^\/v1\/sessions\/([^/]+)$/);
			if (sessionPatchMatch && request.method === "PATCH") {
				return handleV1SessionPatch(request, env, sessionPatchMatch[1]);
			}

			// GET /v1/answers — 答题记录（需要登录 Session）
			if (path === "/v1/answers" && request.method === "GET") {
				return handleV1AnswersGet(request, env);
			}

			// POST /v1/answers — 提交答题（需要登录 Session）
			if (path === "/v1/answers" && request.method === "POST") {
				return handleV1AnswersPost(request, env);
			}

			// GET /v1/results — 测试结果（需要登录 Session）
			if (path === "/v1/results" && request.method === "GET") {
				return handleV1ResultsGet(request, env);
			}

			// POST /v1/results — 计算并保存结果（需要登录 Session）
			if (path === "/v1/results" && request.method === "POST") {
				return handleV1ResultsPost(request, env);
			}

			// GET /v1/books/custom — 孩子定制绘本列表（需要登录 Session + child 归属）
			if (path === "/v1/books/custom" && request.method === "GET") {
				return handleV1CustomBooksList(request, env);
			}

			// GET /v1/books/custom/:id — 孩子定制绘本详情（需要登录 Session + 归属校验）
			const customBookMatch = path.match(/^\/v1\/books\/custom\/([^/]+)$/);
			if (customBookMatch && request.method === "GET") {
				return handleV1CustomBookDetail(request, env, customBookMatch[1]);
			}

			// Reading Records — 绘本阅读进度（Session + child 归属，见 reading-records）
			// POST /v1/reading-records — 获取或初始化
			if (path === "/v1/reading-records" && request.method === "POST") {
				return handleReadingRecords(request, env);
			}
			// PATCH /v1/reading-records/:id — 更新进度/完成
			// POST  /v1/reading-records/:id — 兼容 sendBeacon
			const readingRecordMatch = path.match(/^\/v1\/reading-records\/([^/]+)$/);
			if (readingRecordMatch && (request.method === "PATCH" || request.method === "POST")) {
				return handleReadingRecords(request, env);
			}

			// Reading Feedback — 绘本阅读反馈（兴趣/难度，Session + child 归属）
			// GET  /v1/reading-feedback — 读取一组反馈
			// POST /v1/reading-feedback — 新增 / 更新（upsert，支持部分更新）
			if (path === "/v1/reading-feedback" && (request.method === "GET" || request.method === "POST")) {
				return handleReadingFeedback(request, env);
			}

			// GET /v1/admin/children — Admin 全量孩子列表（D1）
			if (path === "/v1/admin/children" && request.method === "GET") {
				return handleV1AdminChildren(request, env);
			}

			// GET /v1/admin/results — Admin 测试结果（D1，SRC-ADMIN-BUG-02）
			if (path === "/v1/admin/results" && request.method === "GET") {
				return handleV1AdminResults(request, env);
			}

			// GET /v1/admin/users — Admin 用户数据：家长+孩子（D1，SRC-ADMIN-BUG-02）
			if (path === "/v1/admin/users" && request.method === "GET") {
				return handleV1AdminUsers(request, env);
			}

			// GET /v1/admin/reading-feedback — Admin 阅读反馈：已完成绘本+反馈（D1，READING-FEEDBACK-V2）
			if (path === "/v1/admin/reading-feedback" && request.method === "GET") {
				return handleV1AdminReadingFeedback(request, env);
			}

			// POST /v1/admin/rewrite/manual — 绘本写手：人工创建初稿（从 Master Pages）
			if (path === "/v1/admin/rewrite/manual" && request.method === "POST") {
				return handleV1AdminManualDraft(request, env);
			}

			// GET /v1/admin/children/:id/reading-profile — 孩子阅读档案明细（AI 个性化数据源，D1）
			const adminReadingProfileMatch = path.match(/^\/v1\/admin\/children\/([^/]+)\/reading-profile$/);
			if (adminReadingProfileMatch && request.method === "GET") {
				return handleV1AdminChildReadingProfile(request, env, adminReadingProfileMatch[1]);
			}

			// POST /v1/admin/rewrite/generated — AI 生成稿受控写入（status=review，幂等）
			if (path === "/v1/admin/rewrite/generated" && request.method === "POST") {
				return handleV1AdminGeneratedDraft(request, env);
			}

			// GET /v1/admin/rewrite/:id — Admin 读取单条 rewrite 详情（D1）
			const adminRewriteMatch = path.match(/^\/v1\/admin\/rewrite\/([^/]+)$/);
			if (adminRewriteMatch && request.method === "GET") {
				return handleV1AdminRewriteDetail(request, env, adminRewriteMatch[1]);
			}

			// PATCH /v1/admin/rewrite/:id — Admin 编辑 rewrite pages / status
			if (adminRewriteMatch && request.method === "PATCH") {
				return handleV1AdminRewritePatch(request, env, adminRewriteMatch[1]);
			}

			// POST /v1/admin/rewrite/:id/finalize — Admin Finalize（P3-H-12C 起与上架解耦，不再自动发布 custom_books）
			const adminFinalizeMatch = path.match(/^\/v1\/admin\/rewrite\/([^/]+)\/finalize$/);
			if (adminFinalizeMatch && request.method === "POST") {
				return handleV1AdminRewriteFinalize(request, env, adminFinalizeMatch[1]);
			}

			// POST /v1/admin/rewrite/:id/reject — Admin 驳回 rewrite
			const adminRejectMatch = path.match(/^\/v1\/admin\/rewrite\/([^/]+)\/reject$/);
			if (adminRejectMatch && request.method === "POST") {
				return handleV1AdminRewriteReject(request, env, adminRejectMatch[1]);
			}

			// ===== P3-H-12C 绘本正式版本管理（x-admin-password）=====

			// GET /v1/admin/children/:childId/episodes/:episodeId/versions
			const adminVersionsMatch = path.match(
				/^\/v1\/admin\/children\/([^/]+)\/episodes\/([^/]+)\/versions$/,
			);
			if (adminVersionsMatch && request.method === "GET") {
				return handleAdminListVersions(request, env, adminVersionsMatch[1], adminVersionsMatch[2]);
			}

			// POST /v1/admin/rewrite/:id/activate — 显式设为唯一正式版
			const adminActivateMatch = path.match(/^\/v1\/admin\/rewrite\/([^/]+)\/activate$/);
			if (adminActivateMatch && request.method === "POST") {
				return handleAdminActivate(request, env, adminActivateMatch[1]);
			}

			// POST /v1/admin/custom-books/:id/archive
			const adminArchiveMatch = path.match(/^\/v1\/admin\/custom-books\/([^/]+)\/archive$/);
			if (adminArchiveMatch && request.method === "POST") {
				return handleAdminArchive(request, env, adminArchiveMatch[1]);
			}

			// POST /v1/admin/custom-books/:id/restore
			const adminRestoreMatch = path.match(/^\/v1\/admin\/custom-books\/([^/]+)\/restore$/);
			if (adminRestoreMatch && request.method === "POST") {
				return handleAdminRestore(request, env, adminRestoreMatch[1]);
			}

			// GET /v1/admin/custom-books/:id/delete — 删除前依赖预检查（只读）
			// POST /v1/admin/custom-books/:id/delete — 安全软删除（body confirm=true）
			const adminDeleteMatch = path.match(/^\/v1\/admin\/custom-books\/([^/]+)\/delete$/);
			if (adminDeleteMatch && request.method === "GET") {
				return handleAdminDeletePreview(request, env, adminDeleteMatch[1]);
			}
			if (adminDeleteMatch && request.method === "POST") {
				return handleAdminDelete(request, env, adminDeleteMatch[1]);
			}

			// POST /v1/admin/custom-books/:id/push — 推送（置“新”）
			const adminPushMatch = path.match(/^\/v1\/admin\/custom-books\/([^/]+)\/push$/);
			if (adminPushMatch && request.method === "POST") {
				return handleAdminPush(request, env, adminPushMatch[1]);
			}

			// ===== P4-T9 课堂推送队列（x-admin-password）=====
			// 注意：children/:childId/activate 正则必须先于 /:id 通用匹配

			// POST /v1/admin/push-requests/:id/children/:childId/activate
			// 孩子级课堂上架 + 推送 + 结果记录（全服务端校验，幂等，可中断恢复）
			const adminChildActivateMatch = path.match(
				/^\/v1\/admin\/push-requests\/([^/]+)\/children\/([^/]+)\/activate$/,
			);
			if (adminChildActivateMatch && request.method === "POST") {
				return handleAdminActivateForChild(request, env, adminChildActivateMatch[1], adminChildActivateMatch[2]);
			}

			// POST /v1/admin/push-requests/:id/claim — 领取申请（幂等重入）
			const adminClaimMatch = path.match(/^\/v1\/admin\/push-requests\/([^/]+)\/claim$/);
			if (adminClaimMatch && request.method === "POST") {
				return handleAdminClaimPushRequest(request, env, adminClaimMatch[1]);
			}

			// POST /v1/admin/push-requests/:id/complete — 汇总关闭申请
			const adminCompleteMatch = path.match(/^\/v1\/admin\/push-requests\/([^/]+)\/complete$/);
			if (adminCompleteMatch && request.method === "POST") {
				return handleAdminCompletePushRequest(request, env, adminCompleteMatch[1]);
			}

			// GET /v1/admin/push-requests — 待办队列
			if (path === "/v1/admin/push-requests" && request.method === "GET") {
				return handleAdminListPushRequests(request, env);
			}

			// GET /v1/admin/push-requests/:id — 申请详情（学生/等级/额度/结果/可选 Master）
			const adminPushReqGetMatch = path.match(/^\/v1\/admin\/push-requests\/([^/]+)$/);
			if (adminPushReqGetMatch && request.method === "GET") {
				return handleAdminGetPushRequest(request, env, adminPushReqGetMatch[1]);
			}

			// GET /v1/admin/episodes/:id/rewrites — Admin 列出某 episode 的所有 rewrite
			const adminEpRewritesMatch = path.match(/^\/v1\/admin\/episodes\/([^/]+)\/rewrites$/);
			if (adminEpRewritesMatch && request.method === "GET") {
				return handleV1AdminEpisodeRewrites(request, env, adminEpRewritesMatch[1]);
			}

				// GET /v1/admin/children/:id — Admin 查看孩子详情 + Reading Profile
				const adminChildMatch = path.match(/^\/v1\/admin\/children\/([^/]+)$/);
				if (adminChildMatch && request.method === "GET") {
					return handleV1AdminChildDetail(request, env, adminChildMatch[1]);
				}

				// GET /v1/admin/episodes — Admin Master Story 列表
				if (path === "/v1/admin/episodes" && request.method === "GET") {
					return handleV1AdminEpisodesList(request, env);
				}

				// GET /v1/admin/episodes/:id/pages — Admin Master Pages
				const adminEpPagesMatch = path.match(/^\/v1\/admin\/episodes\/([^/]+)\/pages$/);
				if (adminEpPagesMatch && request.method === "GET") {
					return handleV1AdminEpisodePages(request, env, adminEpPagesMatch[1]);
				}

				// ===== P5-R1B 密码重置管理（x-admin-password）=====

				// GET /v1/admin/password-resets — 全部申请列表（含 token_hash 摘要，不含明文 Token）
				if (path === "/v1/admin/password-resets" && request.method === "GET") {
					return handlePasswordResetsList(request, env);
				}

				// POST /v1/admin/password-resets/:id/approve — 核实身份后批准，签发一次性链接
				const pwApproveMatch = path.match(/^\/v1\/admin\/password-resets\/([^/]+)\/approve$/);
				if (pwApproveMatch && request.method === "POST") {
					return handlePasswordResetApprove(request, env, pwApproveMatch[1]);
				}

				// POST /v1/admin/password-resets/:id/reject — 拒绝并记录原因
				const pwRejectMatch = path.match(/^\/v1\/admin\/password-resets\/([^/]+)\/reject$/);
				if (pwRejectMatch && request.method === "POST") {
					return handlePasswordResetReject(request, env, pwRejectMatch[1]);
				}

			// v1 404
			return jsonResponse({ error: "Not found", path }, 404);
		}

		// ===== /debug/* — 只读诊断端点（需要 Service Key 鉴权）=====
		// 用于定位 Production 密码学运行时问题，不修改业务数据
		if (path.startsWith("/debug/")) {
			if (!verifyServiceKey(request, env)) {
				return jsonResponse({ error: "Unauthorized" }, 401);
			}

			// GET /debug/pbkdf2?iterations=200000
			if (path === "/debug/pbkdf2" && request.method === "GET") {
				const itersParam = url.searchParams.get("iterations");
				const iterations = itersParam ? parseInt(itersParam, 10) : 1000;
				if (isNaN(iterations) || iterations <= 0) {
					return jsonResponse(
						{ error: "Invalid iterations parameter" },
						400,
						corsHeaders,
					);
				}
				const result = await runPbkdf2Diagnostic(iterations);
				return jsonResponse(result, 200);
			}

			// GET /debug/pbkdf2/batch?list=1000,10000,100000,200000
			if (path === "/debug/pbkdf2/batch" && request.method === "GET") {
				const listParam = url.searchParams.get("list") || "1000,10000,100000,200000";
				const iterationsList = listParam
					.split(",")
					.map((s) => parseInt(s.trim(), 10))
					.filter((n) => !isNaN(n) && n > 0);

				const results = [];
				for (const iters of iterationsList) {
					results.push(await runPbkdf2Diagnostic(iters));
				}
				return jsonResponse(
					{ algorithm: "PBKDF2", hash: "SHA-256", saltBytes: 16, outputBits: 256, results },
					200,
					corsHeaders,
				);
			}
				// GET /debug/pbkdf2/sha512?iterations=100000
				if (path === "/debug/pbkdf2/sha512" && request.method === "GET") {
					const itersParam = url.searchParams.get("iterations");
					const iterations = itersParam ? parseInt(itersParam, 10) : 100000;
					if (isNaN(iterations) || iterations <= 0) {
						return jsonResponse(
							{ error: "Invalid iterations parameter" },
							400,
							corsHeaders,
						);
					}
					const result = await runPbkdf2Sha512Diagnostic(iterations);
					return jsonResponse(result, 200);
				}

				// GET /debug/pbkdf2/sha512/batch?list=100000,100001
				if (path === "/debug/pbkdf2/sha512/batch" && request.method === "GET") {
					const listParam = url.searchParams.get("list") || "100000,100001";
					const iterationsList = listParam
						.split(",")
						.map((s) => parseInt(s.trim(), 10))
						.filter((n) => !isNaN(n) && n > 0);

					const results = [];
					for (const iters of iterationsList) {
						results.push(await runPbkdf2Sha512Diagnostic(iters));
					}
					return jsonResponse(
						{ algorithm: "PBKDF2", hash: "SHA-512", saltBytes: 16, outputBits: 512, results },
						200,
						corsHeaders,
					);
				}
				// GET /debug/argon2 - Argon2id WASM 可行性诊断
				if (path === "/debug/argon2" && request.method === "GET") {
					const result = await runArgon2BatchDiagnostic();
					return jsonResponse(result, 200);
				}

				// GET /debug/argon2/verify - Argon2id hash+verify 诊断
				if (path === "/debug/argon2/verify" && request.method === "GET") {
					const result = await runArgon2VerifyDiagnostic();
					return jsonResponse(result, 200);
				}
				// GET /debug/argon2-wasm - 预编译 WASM 版 Argon2id 可行性诊断
				if (path === "/debug/argon2-wasm" && request.method === "GET") {
					const result = await runArgon2WasmBatchDiagnostic();
					return jsonResponse(result, 200);
				}
				// GET /debug/argon2-edge - argon2-wasm-edge 版 Argon2id 可行性诊断
				if (path === "/debug/argon2-edge" && request.method === "GET") {
					const result = await runArgon2EdgeBatchDiagnostic();
					return jsonResponse(result, 200);
				}




			return jsonResponse({ error: "Not found", path }, 404);
		}

		// 根路径 404
		return jsonResponse({ error: "Not found", path }, 404);
	},
};
