"use client";
import { useState, useEffect, Suspense } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { ArrowLeft, BookOpen } from "lucide-react";
import { useAuth } from "@/lib/auth-context";

const SERIES = [
  { id: "xiyouji", name: "西游记系列", icon: "🐵", color: "from-orange-400 to-red-400" },
  { id: "harrypotter", name: "哈利波特系列", icon: "🧙", color: "from-purple-400 to-blue-400" },
  { id: "traditional", name: "传统/成语故事系列", icon: "🏮", color: "from-red-400 to-yellow-400" },
];

function BookSelectContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { activeChild } = useAuth();
  const queryChildId = searchParams.get("childId") || "";
  const childId = activeChild?.id || queryChildId || "";
  const [child, setChild] = useState<any>(null);
  const [selectedSeries, setSelectedSeries] = useState<string | null>(null);
  const [customBooks, setCustomBooks] = useState<any[]>([]);
  const [aiRewrites, setAiRewrites] = useState<any[]>([]);

  useEffect(() => {
    if (childId) {
      fetch(`/api/children?id=${childId}`).then(r => r.json()).then(d => setChild(d.data?.[0]));
      fetch(`/api/books/custom?child_id=${childId}`).then(r => r.json()).then(d => setCustomBooks(d.data || []));
      fetch(`/api/books/rewrites?child_id=${childId}&status=final`).then(r => r.json()).then(d => setAiRewrites(d.rewrites || []));
    }
  }, [childId]);

  const filteredCustomBooks = selectedSeries
    ? customBooks.filter((book) => book.episodes?.series_name === SERIES.find((s) => s.id === selectedSeries)?.name)
    : [];

  return (
    <div className="min-h-screen bg-gradient-to-b from-orange-50 to-yellow-50">
      {/* Header */}
      <div className="bg-white shadow-sm p-4">
        <div className="max-w-2xl mx-auto flex items-center gap-4">
          <button onClick={() => router.push('/hub')} className="text-gray-600">
            <ArrowLeft size={24} />
          </button>
          <h1 className="text-2xl font-display text-gray-800">📚 绘本图书馆</h1>
        </div>
      </div>

      <div className="max-w-2xl mx-auto p-4 space-y-6">
        {/* 孩子信息 */}
        {child && (
          <div className="bg-white rounded-2xl p-4 shadow">
            <div className="text-sm text-gray-500">为</div>
            <div className="text-xl font-bold text-gray-800">{child.name}</div>
            <div className="text-sm text-gray-500">{child.age}岁 · {child.grade}年级</div>
          </div>
        )}

        {/* 已生成的绘本 */}
        {customBooks.length > 0 && (
          <div className="bg-white rounded-2xl p-6 shadow">
            <h2 className="text-lg font-bold mb-4">📖 我的绘本</h2>
            <div className="space-y-3">
              {customBooks.map((book) => (
                <a
                  key={book.id}
                  href={`/book/${book.id}`}
                  className="block border rounded-xl p-4 hover:shadow-md transition"
                >
                  <div className="flex gap-4">
                    {/* 封面：有则显示原比例缩略图；无封面/加载失败时显示统一占位 */}
                    <div className="flex-shrink-0 w-20 h-28 rounded-lg overflow-hidden bg-orange-50 border border-orange-100 flex items-center justify-center">
                      {book.episodes?.cover_image_url ? (
                        <img
                          src={book.episodes.cover_image_url}
                          alt={`${book.episodes?.episode_title || book.episodes?.series_name || ''} 封面`}
                          className="w-full h-full object-contain"
                          loading="lazy"
                          onError={(e) => {
                            (e.currentTarget as HTMLImageElement).style.display = 'none';
                          }}
                        />
                      ) : (
                        <BookOpen size={20} className="text-orange-200" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="font-bold flex items-center gap-2">
                        {book.episodes?.series_name} 第{book.episodes?.episode_number}集
                        {book.is_new === true && (
                          <span className="text-xs bg-orange-100 text-orange-700 px-2 py-0.5 rounded-full">
                            新
                          </span>
                        )}
                      </div>
                      <div className="text-sm text-gray-500">{book.episodes?.episode_title}</div>
                      <div className="text-xs text-gray-400 mt-1">
                        {book.level_tier} · {new Date(book.created_at).toLocaleDateString()}
                      </div>
                    </div>
                  </div>
                </a>
              ))}
            </div>
          </div>
        )}

        {/* AI 定制绘本 */}
        {aiRewrites.length > 0 && (
          <div className="bg-white rounded-2xl p-6 shadow">
            <h2 className="text-lg font-bold mb-4">🎯 AI 定制绘本</h2>
            <div className="space-y-3">
              {aiRewrites.map((rw) => (
                <a
                  key={rw.id}
                  href={`/book-rewrite/${rw.id}`}
                  className="block border-2 border-orange-200 bg-gradient-to-r from-orange-50 to-amber-50 rounded-xl p-4 hover:shadow-md hover:border-orange-300 transition"
                >
                  <div className="font-bold text-orange-700">
                    {rw.series_name} · 第{rw.episode_number}集
                  </div>
                  <div className="text-sm text-gray-600">{rw.episode_title}</div>
                  <div className="flex items-center gap-2 mt-2">
                    <span className="text-xs bg-orange-100 text-orange-700 px-2 py-0.5 rounded-full">
                      {rw.target_level}
                    </span>
                    <span className="text-xs text-gray-400">
                      v{rw.version} · {new Date(rw.finalized_at || rw.created_at).toLocaleDateString()}
                    </span>
                  </div>
                </a>
              ))}
            </div>
          </div>
        )}

        {/* 系列选择 */}
        {!selectedSeries ? (
          <div>
            <h2 className="text-lg font-bold mb-4">选择绘本系列</h2>
            <div className="grid grid-cols-1 gap-4">
              {SERIES.map((series) => (
                <button
                  key={series.id}
                  onClick={() => setSelectedSeries(series.id)}
                  className={`bg-gradient-to-r ${series.color} text-white rounded-2xl p-6 shadow-lg hover:scale-105 transition`}
                >
                  <div className="text-4xl mb-2">{series.icon}</div>
                  <div className="text-xl font-bold">{series.name}</div>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div>
            <div className="flex items-center gap-4 mb-4">
              <button onClick={() => setSelectedSeries(null)} className="text-gray-600">
                <ArrowLeft size={20} />
              </button>
              <h2 className="text-lg font-bold">
                {SERIES.find((s) => s.id === selectedSeries)?.name}
              </h2>
            </div>
            <div className="space-y-3">
              {filteredCustomBooks.map((book) => (
                <a
                  key={book.id}
                  href={`/book/${book.id}`}
                  className="block bg-white rounded-xl p-4 shadow hover:shadow-md transition"
                >
                  <div className="flex gap-4 items-center">
                    {/* 封面：有则显示原比例缩略图；无封面/加载失败时显示统一占位 */}
                    <div className="flex-shrink-0 w-16 h-22 rounded-lg overflow-hidden bg-orange-50 border border-orange-100 flex items-center justify-center">
                      {book.episodes?.cover_image_url ? (
                        <img
                          src={book.episodes.cover_image_url}
                          alt={`${book.episodes?.episode_title || book.episodes?.series_name || ''} 封面`}
                          className="w-full h-full object-contain"
                          loading="lazy"
                          onError={(e) => {
                            (e.currentTarget as HTMLImageElement).style.display = 'none';
                          }}
                        />
                      ) : (
                        <BookOpen size={18} className="text-orange-200" />
                      )}
                    </div>
                    <div className="flex-1">
                      <div className="font-bold">
                        {book.episodes?.series_name} 第{book.episodes?.episode_number}集
                      </div>
                      <div className="text-sm text-gray-500">{book.episodes?.episode_title}</div>
                      <div className="text-xs text-gray-400 mt-1">
                        {book.level_tier} · v{book.version} · {new Date(book.created_at).toLocaleDateString()}
                      </div>
                    </div>
                    <div className="flex-shrink-0 bg-orange-500 text-white px-4 py-2 rounded-lg flex items-center gap-2">
                      <BookOpen size={16} /> 阅读
                    </div>
                  </div>
                </a>
              ))}
              {filteredCustomBooks.length === 0 && (
                <div className="text-center text-gray-500 py-8">
                  该系列暂无绘本，请联系管理员添加
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default function BookSelectPage() {
  return (
    <Suspense fallback={
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-5xl animate-bounce">📚</div>
      </div>
    }>
      <BookSelectContent />
    </Suspense>
  );
}
