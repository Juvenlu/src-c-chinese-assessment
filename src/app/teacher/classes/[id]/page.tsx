'use client';

import { use, useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useAuth } from '@/lib/auth-context';
import {
  AlertCircle,
  ArrowLeft,
  BookOpen,
  Check,
  Copy,
  Library,
  Loader2,
  RefreshCw,
  TrendingUp,
  UserRound,
  Users,
} from 'lucide-react';

interface ClassDetail {
  id: string;
  name: string;
  invite_code: string;
  status: string;
  created_at: number;
  /** 班级故事系列（P4-T9）：创建推送申请时由 Worker 原样快照 */
  story_series_id: number | null;
}

/** 课堂绘本逐本阅读状态（S5H-3B-1） */
interface ClassBookItem {
  custom_book_id: number;
  episode_id: number;
  episode_title: string | null;
  book_status: string;
  /** SRC 等级（P0 教师阅读看板：明细展示用） */
  level_tier: string;
  /** 成功上架时间戳（epoch 秒）；NULL=未上架 */
  pushed_at: number | null;
  read_state: 'not_started' | 'reading' | 'completed';
  completed_at: number | null;
}

/** 学生累计阅读成果（S5H-3B-1）：家庭绘本仅聚合数字，不返回标题/明细 */
interface MemberReading {
  completed_books: number;
  total_read_chars: number;
  last_completed_at: number | null;
  class_books: ClassBookItem[];
}

interface MemberItem {
  child_id: string;
  authorized_at: number;
  nickname: string;
  grade: string;
  confirmed_level: string | null;
  /** 累计阅读成果；旧版 Worker 可能未返回，渲染时兜底 */
  reading?: MemberReading;
}

/** epoch 秒 → 本地日期（成员数据在客户端 fetch 后才渲染，无 SSR 时区不一致问题） */
function formatEpochDate(epochSec: number): string {
  return new Date(epochSec * 1000).toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

const READ_STATE_LABEL: Record<ClassBookItem['read_state'], string> = {
  not_started: '未开始',
  reading: '阅读中',
  completed: '已完成',
};

const READ_STATE_CLASS: Record<ClassBookItem['read_state'], string> = {
  not_started: 'bg-gray-100 text-gray-400',
  reading: 'bg-[var(--color-src-accent)]/25 text-amber-700',
  completed: 'bg-[var(--color-src-secondary)]/15 text-teal-700',
};

/** 课堂绘本统计（P0）：仅统计有成功上架依据（pushed_at 非空）的实例；
 *  已完成含历史归档记录；当前未完成 = 阅读中 + 未开始（均限于已上架实例）。 */
function deriveClassStats(books: ClassBookItem[] | undefined) {
  const pushed = (Array.isArray(books) ? books : []).filter((b) => b.pushed_at != null);
  const completed = pushed.filter((b) => b.read_state === 'completed').length;
  const reading = pushed.filter((b) => b.read_state === 'reading').length;
  const notStarted = pushed.filter((b) => b.read_state === 'not_started').length;
  return {
    /** 累计成功上架课堂绘本数 */
    pushedCount: pushed.length,
    /** 累计已完成（含历史） */
    completed,
    /** 阅读中 */
    reading,
    /** 未开始 */
    notStarted,
    /** 当前未完成（阅读中 + 未开始） */
    unfinished: reading + notStarted,
  };
}

/** 班级/学生统计数字块（P0 教师阅读看板） */
function OverviewStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-2xl bg-gray-50/70 p-4 text-center">
      <p
        className="text-2xl font-bold text-gray-800"
        style={{ fontFamily: "'ZCOOL KuaiLe', cursive" }}
      >
        {value}
      </p>
      <p className="text-xs text-gray-500 mt-1">{label}</p>
    </div>
  );
}

/** 学生课堂阅读整体状态（Epic 参考：教师可一眼区分未开始 / 阅读中 / 全部完成） */
function classReadingBadge(st: ReturnType<typeof deriveClassStats>): {
  text: string;
  cls: string;
} {
  if (st.pushedCount === 0) return { text: '暂无课堂绘本', cls: 'bg-gray-100 text-gray-400' };
  if (st.unfinished === 0) {
    return { text: '全部完成', cls: 'bg-[var(--color-src-secondary)]/15 text-teal-700' };
  }
  if (st.reading > 0) return { text: `阅读中 ${st.reading} 本`, cls: 'bg-[var(--color-src-accent)]/25 text-amber-700' };
  return { text: '未开始', cls: 'bg-gray-100 text-gray-400' };
}

/** 推送请求（P4-T7-1）：episode_id 第一阶段为 NULL，故事由管理员处理时指定 */
interface PushRequestItem {
  id: string;
  episode_id: number | null;
  status: 'pending' | 'processing' | 'done' | 'failed';
  failure_reason: string | null;
  created_at: number;
  updated_at: number | null;
  episode_title: string | null;
  /** 申请时刻的班级系列快照（P4-T9；历史申请为 NULL） */
  story_series_id?: number | null;
}

/** 故事系列选项（P4-T9）：从已发布 Master 列表聚合去重 */
interface SeriesOption {
  id: number;
  name: string;
}

type PageState = 'loading' | 'ok' | 'not-found' | 'forbidden' | 'error';

// ==================== 页面 ====================
export default function TeacherClassDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id: classId } = use(params);
  const router = useRouter();
  const { user, loading, authFetch } = useAuth();

  const [pageState, setPageState] = useState<PageState>('loading');
  const [classDetail, setClassDetail] = useState<ClassDetail | null>(null);
  const [members, setMembers] = useState<MemberItem[]>([]);

  const [copied, setCopied] = useState(false);
  const [confirmRegen, setConfirmRegen] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [actionError, setActionError] = useState('');

  // 课堂绘本推送（P4-T7-1 提交 / P4-T7-2B 状态加载异常处理）
  const [pushRequests, setPushRequests] = useState<PushRequestItem[]>([]);
  const [pushSubmitting, setPushSubmitting] = useState(false);
  const [pushError, setPushError] = useState('');
  // pushLoaded=false 期间禁止提交（状态未知不得误显示可提交按钮）；
  // pushSeqRef 防竞态：仅最后一次查询的结果允许落地，旧响应不得覆盖新状态
  const [pushLoaded, setPushLoaded] = useState(false);
  const [pushLoadError, setPushLoadError] = useState(false);
  const pushSeqRef = useRef(0);

  // 故事系列设置（P4-T9）：选项列表 + 当前选择 + 保存状态
  const [seriesOptions, setSeriesOptions] = useState<SeriesOption[]>([]);
  const [seriesSelected, setSeriesSelected] = useState<string>(''); // '' 表示未选择/清除
  const [seriesSaving, setSeriesSaving] = useState(false);
  const [seriesError, setSeriesError] = useState('');
  const [seriesSavedTick, setSeriesSavedTick] = useState(false);
  const [seriesLoaded, setSeriesLoaded] = useState(false);
  const [seriesLoadError, setSeriesLoadError] = useState(false);
  const seriesSeqRef = useRef(0);

  // 推送请求状态加载（P4-T7-2B）：独立加载 + 8s 超时中止 + 序号防竞态
  // 非成功状态 / 网络异常 / 超时 / 响应格式错误 → pushLoadError（显示错误与重试，不显示提交按钮）
  const loadPushRequests = useCallback(async () => {
    const seq = ++pushSeqRef.current;
    setPushLoadError(false);
    setPushLoaded(false);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const pr = await authFetch(`/api/classes/${classId}/push-requests`, { signal: ctrl.signal });
      if (seq !== pushSeqRef.current) return;
      if (pr.status === 401) {
        router.push('/teacher/login');
        return;
      }
      if (!pr.ok) {
        setPushLoadError(true);
        return;
      }
      const prData = await pr.json().catch(() => null);
      if (seq !== pushSeqRef.current) return;
      if (!Array.isArray(prData?.requests)) {
        setPushLoadError(true); // 格式错误视同加载失败，不得当作「无请求」
        return;
      }
      setPushRequests(prData.requests);
      setPushLoaded(true);
    } catch {
      if (seq === pushSeqRef.current) setPushLoadError(true);
    } finally {
      clearTimeout(timer);
    }
  }, [authFetch, classId, router]);

  // 故事系列选项加载（P4-T9）：独立加载，失败不阻塞页面，卡片内重试
  const loadSeriesOptions = useCallback(async () => {
    const seq = ++seriesSeqRef.current;
    setSeriesLoadError(false);
    setSeriesLoaded(false);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await authFetch('/api/classes/master-stories', { signal: ctrl.signal });
      if (seq !== seriesSeqRef.current) return;
      if (res.status === 401) {
        router.push('/teacher/login');
        return;
      }
      if (!res.ok) {
        setSeriesLoadError(true);
        return;
      }
      const data = await res.json().catch(() => null);
      if (seq !== seriesSeqRef.current) return;
      if (!Array.isArray(data?.stories)) {
        setSeriesLoadError(true);
        return;
      }
      // 按 series_id 聚合去重（同名系列以首次出现的 id 为准）
      const seen = new Map<number, string>();
      for (const s of data.stories as { series_id: number; series_name: string }[]) {
        if (typeof s.series_id === 'number' && !seen.has(s.series_id)) {
          seen.set(s.series_id, s.series_name);
        }
      }
      setSeriesOptions(
        Array.from(seen.entries())
          .map(([id, name]) => ({ id, name }))
          .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
      );
      setSeriesLoaded(true);
    } catch {
      if (seq === seriesSeqRef.current) setSeriesLoadError(true);
    } finally {
      clearTimeout(timer);
    }
  }, [authFetch, router]);

  // 未登录 → 教师登录页
  useEffect(() => {
    if (!loading && !user) {
      router.push('/teacher/login');
    }
  }, [user, loading, router]);

  // 加载班级详情 + 学生名单
  useEffect(() => {
    if (loading || !user) return;
    let cancelled = false;

    const load = async () => {
      try {
        const res = await authFetch(`/api/classes/${classId}`);
        if (cancelled) return;
        if (res.status === 401) {
          router.push('/teacher/login');
          return;
        }
        if (res.status === 403) {
          setPageState('forbidden');
          return;
        }
        if (res.status === 404) {
          setPageState('not-found');
          return;
        }
        if (!res.ok) {
          setPageState('error');
          return;
        }
        const data = await res.json().catch(() => null);
        if (!data?.class) {
          setPageState('error');
          return;
        }
        setClassDetail(data.class);
        setMembers(Array.isArray(data.members) ? data.members : []);
        // 系列当前选择初始化为班级已保存值（null → '' 未设置）
        setSeriesSelected(
          typeof data.class.story_series_id === 'number' ? String(data.class.story_series_id) : '',
        );
        setPageState('ok');
        // 推送请求状态独立加载：失败不阻塞班级详情，由卡片内错误分支承担展示与重试
        loadPushRequests();
        // 系列选项独立加载：失败不阻塞页面，卡片内重试
        loadSeriesOptions();
      } catch {
        if (!cancelled) setPageState('error');
      }
    };
    load();
    return () => {
      cancelled = true;
    };
  }, [user, loading, router, authFetch, classId, loadPushRequests, loadSeriesOptions]);

  const handleCopy = async () => {
    if (!classDetail) return;
    setActionError('');
    try {
      await navigator.clipboard.writeText(classDetail.invite_code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // 剪贴板 API 不可用（如非安全上下文）：降级为选中文本提示
      setActionError('复制失败，请手动长按选中邀请码复制');
    }
  };

  const handleRegenerate = async () => {
    if (!classDetail) return;
    setActionError('');
    setRegenerating(true);
    try {
      const res = await authFetch(`/api/classes/${classId}/invite-code`, {
        method: 'POST',
      });
      const data = await res.json().catch(() => null);
      if (res.status === 401) {
        router.push('/teacher/login');
        return;
      }
      if (!res.ok) {
        setActionError((data && data.error) || '重新生成失败，请稍后重试');
        return;
      }
      if (data?.invite_code) {
        setClassDetail({ ...classDetail, invite_code: data.invite_code });
        setConfirmRegen(false);
      } else {
        setActionError('返回异常，请刷新确认');
      }
    } catch {
      setActionError('网络异常，请稍后重试');
    } finally {
      setRegenerating(false);
    }
  };

  // 保存班级故事系列（P4-T9）：PATCH /api/classes/:id/series
  // '' 选择 → null（清除系列）；保存成功后同步本地 classDetail
  const handleSaveSeries = async () => {
    if (!classDetail || seriesSaving) return;
    setSeriesError('');
    setSeriesSavedTick(false);
    setSeriesSaving(true);
    try {
      const payload = {
        story_series_id: seriesSelected === '' ? null : Number(seriesSelected),
      };
      const res = await authFetch(`/api/classes/${classId}/series`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => null);
      if (res.status === 401) {
        router.push('/teacher/login');
        return;
      }
      if (!res.ok) {
        setSeriesError((data && data.error) || '保存失败，请稍后重试');
        return;
      }
      if (data?.class && typeof data.class.story_series_id !== 'undefined') {
        setClassDetail({ ...classDetail, story_series_id: data.class.story_series_id });
        setSeriesSavedTick(true);
        setTimeout(() => setSeriesSavedTick(false), 2500);
      } else {
        setSeriesError('返回异常，请刷新确认');
      }
    } catch {
      setSeriesError('网络异常，请稍后重试');
    } finally {
      setSeriesSaving(false);
    }
  };

  // 一键提交绘本推送请求（P4-T7-1）：幂等，重复提交返回既有未完成请求
  const handlePushSubmit = async () => {
    if (!classDetail || pushSubmitting) return;
    setPushError('');
    setPushSubmitting(true);
    try {
      const res = await authFetch(`/api/classes/${classId}/push-requests`, { method: 'POST' });
      const data = await res.json().catch(() => null);
      if (res.status === 401) {
        router.push('/teacher/login');
        return;
      }
      if (!res.ok) {
        setPushError((data && data.error) || '提交失败，请稍后重试');
        return;
      }
      if (data?.request) {
        // 本地置顶更新（GET 列表按 created_at 倒序）
        const req: PushRequestItem = {
          episode_title: null,
          failure_reason: null,
          updated_at: null,
          ...data.request,
        };
        setPushRequests((prev) => [req, ...prev.filter((r) => r.id !== req.id)]);
      } else {
        setPushError('返回异常，请刷新确认');
      }
    } catch {
      setPushError('网络异常，请稍后重试');
    } finally {
      setPushSubmitting(false);
    }
  };

  // ==================== 渲染 ====================
  if (loading || !user || pageState === 'loading') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[var(--color-src-bg)]">
        <div className="flex items-center gap-2 text-lg text-gray-500">
          <Loader2 className="w-5 h-5 animate-spin" />
          加载中...
        </div>
      </div>
    );
  }

  if (pageState === 'forbidden' || pageState === 'not-found') {
    return (
      <div className="min-h-screen bg-[var(--color-src-bg)] py-8 px-4 flex items-center justify-center">
        <div className="w-full max-w-md bg-white rounded-2xl shadow-lg p-6 text-center space-y-4">
          <div className="flex justify-center">
            <AlertCircle className="w-10 h-10 text-amber-500" />
          </div>
          <h1 className="text-xl font-bold text-gray-800">
            {pageState === 'not-found' ? '班级不存在' : '无权查看该班级'}
          </h1>
          <p className="text-sm text-gray-500 leading-relaxed">
            {pageState === 'not-found'
              ? '班级可能已被删除，或链接有误。'
              : '只有教师账号可以查看班级。'}
          </p>
          <Link href="/teacher/classes" className="block">
            <button className="w-full px-4 py-3 rounded-2xl bg-[var(--color-src-primary)] text-white font-medium shadow-md transition-all duration-200 hover:shadow-lg active:scale-95">
              返回我的班级
            </button>
          </Link>
        </div>
      </div>
    );
  }

  if (pageState === 'error' || !classDetail) {
    return (
      <div className="min-h-screen bg-[var(--color-src-bg)] py-8 px-4 flex items-center justify-center">
        <div className="w-full max-w-md bg-white rounded-2xl shadow-lg p-6 text-center space-y-4">
          <AlertCircle className="w-10 h-10 text-red-400 mx-auto" />
          <h1 className="text-xl font-bold text-gray-800">加载失败</h1>
          <p className="text-sm text-gray-500">请稍后重试。</p>
          <Link href="/teacher/classes" className="block">
            <button className="w-full px-4 py-3 rounded-2xl bg-[var(--color-src-primary)] text-white font-medium shadow-md transition-all duration-200 hover:shadow-lg active:scale-95">
              返回我的班级
            </button>
          </Link>
        </div>
      </div>
    );
  }

  // 班级阅读总览（P0）：前端聚合，仅统计已上架课堂实例
  const overviewStats = (() => {
    const all = members.flatMap((m) => m.reading?.class_books ?? []);
    const s = deriveClassStats(all);
    return { studentCount: members.length, ...s };
  })();

  return (
    <div className="min-h-screen bg-[var(--color-src-bg)] py-8 px-4">
      <div className="max-w-2xl mx-auto space-y-6">
        {/* 顶部：返回 + 标题 */}
        <div className="flex items-center gap-3">
          <Link
            href="/teacher/classes"
            className="inline-flex items-center justify-center w-9 h-9 bg-white/80 rounded-full shadow-sm text-gray-600 hover:bg-white hover:shadow-md transition-all"
            aria-label="返回我的班级"
          >
            <ArrowLeft className="w-4 h-4" />
          </Link>
          <h1
            className="text-2xl sm:text-3xl font-bold truncate"
            style={{ fontFamily: "'ZCOOL KuaiLe', cursive", color: 'var(--color-src-primary)' }}
          >
            {classDetail.name}
          </h1>
        </div>

        {/* 邀请码卡片 */}
        <div className="bg-white rounded-2xl shadow-lg p-6 space-y-4">
          <h2 className="font-bold text-gray-800">班级邀请码</h2>
          <p className="text-xs text-gray-400 leading-relaxed">
            把邀请码发给家长，家长在「中文世界」中输入邀请码并授权孩子加入。
          </p>
          <div className="flex items-center justify-center gap-3">
            <span
              className="text-3xl sm:text-4xl font-bold tracking-[0.2em] px-6 py-3 rounded-2xl bg-[var(--color-src-accent)]/25 text-gray-800 select-all"
              style={{ fontFamily: "'ZCOOL KuaiLe', cursive" }}
            >
              {classDetail.invite_code}
            </span>
          </div>
          <div className="flex gap-3">
            <button
              onClick={handleCopy}
              className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-3 rounded-2xl bg-[var(--color-src-primary)] text-white font-bold shadow-md transition-all duration-200 hover:shadow-lg active:scale-95"
            >
              {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              {copied ? '已复制' : '复制邀请码'}
            </button>
            {!confirmRegen ? (
              <button
                onClick={() => setConfirmRegen(true)}
                className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-3 rounded-2xl bg-white border-2 border-gray-200 text-gray-700 font-medium transition-all duration-200 hover:shadow-md active:scale-95"
              >
                <RefreshCw className="w-4 h-4" />
                重新生成
              </button>
            ) : (
              <button
                onClick={handleRegenerate}
                disabled={regenerating}
                className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-3 rounded-2xl bg-amber-500 text-white font-bold shadow-md transition-all duration-200 hover:shadow-lg active:scale-95 disabled:opacity-50"
              >
                {regenerating ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
                {regenerating ? '生成中...' : '确认换码（旧码失效）'}
              </button>
            )}
          </div>
          {actionError && (
            <p className="text-sm text-red-500 flex items-center gap-1.5">
              <AlertCircle className="w-4 h-4 shrink-0" />
              {actionError}
            </p>
          )}
        </div>

        {/* 课堂故事系列（P4-T9）：决定推送申请的快照系列，管理员据此选书 */}
        <div className="bg-white rounded-2xl shadow-lg p-6 space-y-4">
          <h2 className="font-bold text-gray-800 flex items-center gap-2">
            <Library className="w-5 h-5 text-[var(--color-src-primary)]" />
            课堂故事系列
          </h2>

          {seriesLoadError ? (
            <div className="space-y-3">
              <p className="text-sm text-red-500 flex items-center gap-1.5">
                <AlertCircle className="w-4 h-4 shrink-0" />
                系列列表加载失败，请重试
              </p>
              <button
                onClick={loadSeriesOptions}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-3 rounded-2xl border-2 border-[var(--color-src-primary)] text-[var(--color-src-primary)] font-bold transition-all duration-200 hover:bg-[var(--color-src-primary)]/5 active:scale-95"
              >
                <RefreshCw className="w-4 h-4" />
                重试
              </button>
            </div>
          ) : !seriesLoaded ? (
            <div className="flex items-center gap-3 rounded-2xl bg-gray-50 p-4">
              <Loader2 className="w-5 h-5 animate-spin text-gray-400 shrink-0" />
              <p className="text-sm text-gray-400">正在加载故事系列...</p>
            </div>
          ) : (
            <>
              <p className="text-xs text-gray-400 leading-relaxed">
                选择班级当前阅读的故事系列。提交推送申请时会保存当时的系列快照，管理员将为学生制作该系列的下一本绘本。
              </p>
              <div className="flex flex-col sm:flex-row gap-3">
                <select
                  value={seriesSelected}
                  onChange={(e) => {
                    setSeriesSelected(e.target.value);
                    setSeriesSavedTick(false);
                    setSeriesError('');
                  }}
                  className="flex-1 px-4 py-3 rounded-2xl border-2 border-gray-200 bg-white text-gray-800 font-medium focus:border-[var(--color-src-primary)] focus:outline-none transition-colors"
                  aria-label="选择故事系列"
                >
                  <option value="">未设置系列</option>
                  {seriesOptions.map((s) => (
                    <option key={s.id} value={String(s.id)}>
                      {s.name}
                    </option>
                  ))}
                </select>
                <button
                  onClick={handleSaveSeries}
                  disabled={
                    seriesSaving ||
                    seriesSelected ===
                      (classDetail.story_series_id === null ? '' : String(classDetail.story_series_id))
                  }
                  className="inline-flex items-center justify-center gap-2 px-6 py-3 rounded-2xl bg-[var(--color-src-primary)] text-white font-bold shadow-md transition-all duration-200 hover:shadow-lg active:scale-95 disabled:opacity-50"
                >
                  {seriesSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                  {seriesSaving ? '保存中...' : '保存系列'}
                </button>
              </div>
              <div className="flex items-center gap-2 text-sm">
                <span className="text-gray-400">当前系列：</span>
                {classDetail.story_series_id === null ? (
                  <span className="text-amber-600 font-medium">未设置（提交申请前建议先设置）</span>
                ) : (
                  <span className="font-bold text-gray-800">
                    {seriesOptions.find((s) => s.id === classDetail.story_series_id)?.name ||
                      `系列 #${classDetail.story_series_id}`}
                  </span>
                )}
                {seriesSavedTick && (
                  <span className="inline-flex items-center gap-1 text-teal-600 font-medium">
                    <Check className="w-4 h-4" />
                    已保存
                  </span>
                )}
              </div>
              {seriesError && (
                <p className="text-sm text-red-500 flex items-center gap-1.5">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  {seriesError}
                </p>
              )}
            </>
          )}
        </div>

        {/* 课堂绘本（P4-T7-1）：一键申请，管理员为每位学生准备专属版本 */}
        {(() => {
          const openRequest = pushRequests.find(
            (r) => r.status === 'pending' || r.status === 'processing'
          );
          const latestDone = !openRequest ? pushRequests.find((r) => r.status === 'done') : undefined;
          const latestFailed = !openRequest ? pushRequests.find((r) => r.status === 'failed') : undefined;
          return (
            <div className="bg-white rounded-2xl shadow-lg p-6 space-y-4">
              <h2 className="font-bold text-gray-800 flex items-center gap-2">
                <BookOpen className="w-5 h-5 text-[var(--color-src-primary)]" />
                课堂绘本
              </h2>

              {pushLoadError ? (
                <div className="space-y-3">
                  <p className="text-sm text-red-500 flex items-center gap-1.5">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    推送状态加载失败，请重试
                  </p>
                  <button
                    onClick={loadPushRequests}
                    className="w-full inline-flex items-center justify-center gap-2 px-4 py-3 rounded-2xl border-2 border-[var(--color-src-primary)] text-[var(--color-src-primary)] font-bold transition-all duration-200 hover:bg-[var(--color-src-primary)]/5 active:scale-95"
                  >
                    <RefreshCw className="w-4 h-4" />
                    重试
                  </button>
                </div>
              ) : !pushLoaded ? (
                <div className="flex items-center gap-3 rounded-2xl bg-gray-50 p-4">
                  <Loader2 className="w-5 h-5 animate-spin text-gray-400 shrink-0" />
                  <p className="text-sm text-gray-400">正在加载推送状态...</p>
                </div>
              ) : openRequest ? (
                <div className="flex items-center gap-3 rounded-2xl bg-[var(--color-src-secondary)]/10 p-4">
                  {openRequest.status === 'pending' ? (
                    <Check className="w-5 h-5 text-teal-600 shrink-0" />
                  ) : (
                    <Loader2 className="w-5 h-5 animate-spin text-teal-600 shrink-0" />
                  )}
                  <div>
                    <p className="font-bold text-gray-800">
                      {openRequest.status === 'pending' ? '已提交，等待管理员处理' : '正在准备绘本'}
                    </p>
                    <p className="text-xs text-gray-400">
                      提交于 {new Date(openRequest.created_at * 1000).toLocaleString('zh-CN')}
                      {openRequest.story_series_id != null && (
                        <>
                          {' · 系列：'}
                          {seriesOptions.find((s) => s.id === openRequest.story_series_id)?.name ||
                            `#${openRequest.story_series_id}`}
                        </>
                      )}
                    </p>
                  </div>
                </div>
              ) : (
                <>
                  <p className="text-xs text-gray-400 leading-relaxed">
                    一键为全班学生申请个性化绘本，管理员将为每位学生准备适合其水平的专属版本。
                  </p>
                  {latestDone && (
                    <p className="text-sm text-teal-700 flex items-center gap-1.5">
                      <Check className="w-4 h-4 shrink-0" />
                      上一次绘本已推送到学生书架
                    </p>
                  )}
                  {latestFailed && (
                    <p className="text-sm text-red-500 flex items-center gap-1.5">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      上一次推送未成功，可重新提交
                    </p>
                  )}
                  {classDetail.story_series_id === null && (
                    <p className="text-sm text-amber-600 flex items-center gap-1.5 rounded-2xl bg-amber-50 p-3">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      班级还未设置故事系列，管理员将无法确定要制作哪一系列。建议先在上方保存系列后再提交申请。
                    </p>
                  )}
                  <button
                    onClick={handlePushSubmit}
                    disabled={pushSubmitting || members.length === 0}
                    className="w-full inline-flex items-center justify-center gap-2 px-4 py-3 rounded-2xl bg-[var(--color-src-primary)] text-white font-bold shadow-md transition-all duration-200 hover:shadow-lg active:scale-95 disabled:opacity-50"
                  >
                    {pushSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <BookOpen className="w-4 h-4" />}
                    {pushSubmitting ? '提交中...' : '推送绘本给全班'}
                  </button>
                  {members.length === 0 && (
                    <p className="text-xs text-gray-400 text-center">
                      班级还没有学生，等待家长授权孩子加入后即可推送
                    </p>
                  )}
                  {pushError && (
                    <p className="text-sm text-red-500 flex items-center gap-1.5">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      {pushError}
                    </p>
                  )}
                </>
              )}
            </div>
          );
        })()}

        {/* 班级阅读总览（P0）：课堂实例统计，与家庭阅读分开 */}
        <div className="bg-white rounded-2xl shadow-lg p-6 space-y-4">
          <h2 className="font-bold text-gray-800 flex items-center gap-2">
            <TrendingUp className="w-5 h-5 text-[var(--color-src-primary)]" />
            班级阅读总览
          </h2>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <OverviewStat label="班级学生" value={overviewStats.studentCount} />
            <OverviewStat label="累计上架课堂绘本" value={overviewStats.pushedCount} />
            <OverviewStat label="累计已完成" value={overviewStats.completed} />
            <OverviewStat label="当前未完成" value={overviewStats.unfinished} />
          </div>
        </div>

        {/* 学生名单 */}
        <div className="bg-white rounded-2xl shadow-lg p-6 space-y-4">
          <h2 className="font-bold text-gray-800 flex items-center gap-2">
            <Users className="w-5 h-5 text-[var(--color-src-primary)]" />
            班级学生（{members.length}）
          </h2>

          {members.length === 0 ? (
            <div className="text-center py-6 space-y-2">
              <UserRound className="w-10 h-10 text-gray-300 mx-auto" />
              <p className="text-sm text-gray-500">还没有学生加入</p>
              <p className="text-xs text-gray-400">分享邀请码给家长，等待家长授权孩子加入。</p>
            </div>
          ) : (
            <div className="space-y-3">
              {members.map((m) => (
                <div
                  key={m.child_id}
                  className="rounded-2xl border border-gray-100 bg-gray-50/60 p-4 space-y-3"
                >
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-full bg-[var(--color-src-secondary)]/15 flex items-center justify-center text-lg shrink-0">
                      🧒
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="font-bold text-gray-800 truncate">{m.nickname}</p>
                      <p className="text-xs text-gray-400">
                        {m.grade || '未填写年级'}
                      </p>
                    </div>
                    <span
                      className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-bold shrink-0 ${
                        m.confirmed_level
                          ? 'bg-[var(--color-src-secondary)]/15 text-teal-700'
                          : 'bg-gray-100 text-gray-400'
                      }`}
                    >
                      {m.confirmed_level || '未测评'}
                    </span>
                    {(() => {
                      const badge = classReadingBadge(deriveClassStats(m.reading?.class_books));
                      return (
                        <span
                          className={`hidden sm:inline-flex items-center px-2.5 py-1 rounded-full text-xs font-bold shrink-0 ${badge.cls}`}
                          title="课堂绘本阅读状态"
                        >
                          {badge.text}
                        </span>
                      );
                    })()}
                  </div>

                  {/* 累计阅读成果（S5H-3B-1）：home+class 聚合，家庭绘本仅数字 */}
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-500">
                    <span>
                      已读完{' '}
                      <span className="font-bold text-gray-700">
                        {m.reading?.completed_books ?? 0}
                      </span>{' '}
                      本
                    </span>
                    <span>
                      累计阅读量{' '}
                      <span className="font-bold text-gray-700">
                        {m.reading?.total_read_chars ?? 0}
                      </span>{' '}
                      字符
                    </span>
                    <span>
                      最近完成{' '}
                      <span className="font-bold text-gray-700">
                        {m.reading?.last_completed_at
                          ? formatEpochDate(m.reading.last_completed_at)
                          : '—'}
                      </span>
                    </span>
                  </div>

                  {/* 课堂绘本统计（P0）：仅已上架实例；课堂与家庭分开；N/2 为展示性额度提示 */}
                  {(() => {
                    const st = deriveClassStats(m.reading?.class_books);
                    return (
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-500">
                        <span>
                          课堂已上架 <span className="font-bold text-gray-700">{st.pushedCount}</span> 本
                        </span>
                        <span>
                          已完成 <span className="font-bold text-gray-700">{st.completed}</span>
                        </span>
                        <span>
                          阅读中 <span className="font-bold text-gray-700">{st.reading}</span>
                        </span>
                        <span>
                          未开始 <span className="font-bold text-gray-700">{st.notStarted}</span>
                        </span>
                        <span>
                          当前未完成{' '}
                          <span className="font-bold text-gray-700">
                            {st.unfinished}/2
                          </span>
                        </span>
                      </div>
                    );
                  })()}

                  {/* 课堂绘本逐本明细（P0）：标题 / SRC 等级 / 上架日期 / 状态 / 完成日期 */}
                  {(m.reading?.class_books?.length ?? 0) > 0 && (
                    <div className="flex flex-col gap-1.5">
                      {m.reading!.class_books.map((b) => (
                        <div
                          key={b.custom_book_id}
                          className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
                        >
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded-full font-medium ${READ_STATE_CLASS[b.read_state]}`}
                          >
                            {READ_STATE_LABEL[b.read_state]}
                          </span>
                          <span className="font-medium text-gray-700">
                            {b.episode_title || `课堂绘本 #${b.custom_book_id}`}
                          </span>
                          <span className="text-gray-400">{b.level_tier || '—'}</span>
                          <span className="text-gray-400">
                            {b.pushed_at != null ? `上架 ${formatEpochDate(b.pushed_at)}` : '未上架'}
                          </span>
                          {b.read_state === 'completed' && b.completed_at != null && (
                            <span className="text-teal-600">完成于 {formatEpochDate(b.completed_at)}</span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
