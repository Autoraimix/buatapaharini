import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Download,
  Layers,
  Radio,
  RefreshCw,
  Search,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { clearActivityLogs, fetchActivityLogs } from '../api';
import { ConfirmDialog } from './ActionModals';

const CATEGORY_TABS = [
  { id: 'all', label: 'All' },
  { id: 'catalog', label: 'Catalog' },
  { id: 'chrome', label: 'Chrome Sync' },
  { id: 'ai', label: 'Gemini & AI' },
  { id: 'threads', label: 'Threads' },
  { id: 'storefront', label: 'Storefront' },
  { id: 'auth', label: 'Auth' },
];

const CATEGORY_LABELS = {
  catalog: 'Catalog',
  chrome: 'Chrome Sync',
  ai: 'Gemini & AI',
  threads: 'Threads',
  storefront: 'Storefront',
  auth: 'Auth',
  system: 'System',
};

function formatRelativeTime(iso) {
  if (!iso) return '';
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 10) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

function formatLocalTimestamp(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function escapeCsvCell(val) {
  const s = val === null || val === undefined ? '' : String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function AdminActivityLog({ onStatusBanner, onApiError }) {
  const [items, setItems] = useState([]);
  const [summary, setSummary] = useState({
    total: 0,
    successCount: 0,
    errorCount: 0,
    todayCount: 0,
    byCategory: {},
  });
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);

  const [statusFilter, setStatusFilter] = useState('all'); // 'all' | 'success' | 'error'
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [searchInput, setSearchInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(25);

  const [loading, setLoading] = useState(true);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [expandedIds, setExpandedIds] = useState({});
  const [clearModalOpen, setClearModalOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [exporting, setExporting] = useState(false);

  const loadLogs = useCallback(
    async ({ silent = false } = {}) => {
      if (!silent) setLoading(true);
      try {
        const res = await fetchActivityLogs({
          status: statusFilter,
          category: categoryFilter,
          q: appliedQuery,
          page,
          limit,
        });
        setItems(Array.isArray(res.items) ? res.items : []);
        setTotal(res.total || 0);
        setTotalPages(res.totalPages || 1);
        if (res.summary) setSummary(res.summary);
      } catch (err) {
        if (err?.status === 401) {
          onApiError?.(err);
        } else if (!silent) {
          onStatusBanner?.({ type: 'error', text: err.message || 'Failed to load activity logs.' });
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [statusFilter, categoryFilter, appliedQuery, page, limit, onApiError, onStatusBanner]
  );

  useEffect(() => {
    loadLogs();
  }, [loadLogs]);

  useEffect(() => {
    if (!autoRefresh) return undefined;
    const id = setInterval(() => {
      loadLogs({ silent: true });
    }, 5000);
    return () => clearInterval(id);
  }, [autoRefresh, loadLogs]);

  function handleSearchSubmit(e) {
    e.preventDefault();
    setPage(1);
    setAppliedQuery(searchInput.trim());
  }

  function handleClearSearch() {
    setSearchInput('');
    setAppliedQuery('');
    setPage(1);
  }

  function toggleExpanded(id) {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  async function handleExportCsv() {
    setExporting(true);
    try {
      const res = await fetchActivityLogs({
        status: statusFilter,
        category: categoryFilter,
        q: appliedQuery,
        page: 1,
        limit: 200,
      });
      const rows = Array.isArray(res.items) ? res.items : [];
      const headers = [
        'id',
        'status',
        'category',
        'action',
        'message',
        'actor',
        'method',
        'path',
        'http_status',
        'duration_ms',
        'created_at',
        'metadata',
      ];
      const csv = [
        headers.join(','),
        ...rows.map((row) =>
          headers
            .map((h) =>
              escapeCsvCell(
                h === 'metadata' && row.metadata && typeof row.metadata === 'object'
                  ? JSON.stringify(row.metadata)
                  : row[h]
              )
            )
            .join(',')
        ),
      ].join('\n');

      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `buatapaharini-activity-logs-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      onStatusBanner?.({
        type: 'success',
        text: `Exported ${rows.length} activity log record(s) to CSV.`,
      });
    } catch (err) {
      if (err?.status === 401) onApiError?.(err);
      else onStatusBanner?.({ type: 'error', text: err.message || 'Could not export logs.' });
    } finally {
      setExporting(false);
    }
  }

  async function executeClearLogs() {
    setClearing(true);
    try {
      const res = await clearActivityLogs(statusFilter);
      setClearModalOpen(false);
      setPage(1);
      await loadLogs();
      onStatusBanner?.({
        type: 'success',
        text: `Cleared ${res?.deleted ?? 0} ${statusFilter === 'all' ? '' : `${statusFilter} `}activity log(s).`,
      });
    } catch (err) {
      setClearModalOpen(false);
      if (err?.status === 401) onApiError?.(err);
      else onStatusBanner?.({ type: 'error', text: err.message || 'Could not clear activity logs.' });
    } finally {
      setClearing(false);
    }
  }

  const successRate =
    summary.total > 0 ? Math.round((summary.successCount / summary.total) * 100) : 100;
  const activeCategoryCount = Object.keys(summary.byCategory || {}).length;

  return (
    <div className="space-y-4">
      <ConfirmDialog
        open={clearModalOpen}
        loading={clearing}
        variant="danger"
        title={
          statusFilter === 'all'
            ? 'Clear All Activity Logs?'
            : `Clear ${statusFilter === 'success' ? 'Success' : 'Error'} Logs?`
        }
        description="This permanently removes the selected activity log entries from SQLite. New activities will continue to be recorded automatically."
        confirmLabel="Yes, Clear Logs"
        cancelLabel="Keep Logs"
        details={[
          {
            label: 'Target Scope',
            value:
              statusFilter === 'all'
                ? `All logs (${summary.total})`
                : `${statusFilter.toUpperCase()} logs (${statusFilter === 'success' ? summary.successCount : summary.errorCount})`,
          },
        ]}
        onConfirm={executeClearLogs}
        onCancel={() => {
          if (!clearing) setClearModalOpen(false);
        }}
      />

      {/* Header + Color Legend + Quick Controls */}
      <section className="rounded-[24px] border border-[#EFE9E0] bg-white p-4 shadow-[0_6px_22px_rgba(32,24,16,0.04)] sm:rounded-[28px] sm:p-5">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="flex items-center gap-2 text-base font-extrabold text-[#1D1C1A] sm:text-lg">
                <Activity className="h-5 w-5 text-[#F58C56]" />
                Activity Log
              </h3>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-extrabold text-emerald-700">
                <span className="h-2 w-2 rounded-full bg-emerald-500" />
                Green = Success
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-200 bg-rose-50 px-2.5 py-0.5 text-[11px] font-extrabold text-rose-700">
                <span className="h-2 w-2 rounded-full bg-rose-500" />
                Red = Error
              </span>
            </div>
            <p className="mt-1 text-xs text-[#8C837A]">
              Unified audit stream of every catalog change, Chrome sync, Gemini AI generation,
              Threads publish/drip job, storefront click, and admin session event.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setAutoRefresh((v) => !v)}
              aria-pressed={autoRefresh}
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-2 text-xs font-bold transition ${
                autoRefresh
                  ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200'
                  : 'bg-[#FAF7F2] text-[#6E655D] hover:bg-[#EFE9E0]'
              }`}
            >
              <Radio className={`h-3.5 w-3.5 ${autoRefresh ? 'animate-pulse text-emerald-600' : ''}`} />
              {autoRefresh ? 'Live (5s)' : 'Auto-Refresh Off'}
            </button>

            <button
              type="button"
              onClick={() => loadLogs()}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-full bg-[#FAF7F2] px-3 py-2 text-xs font-bold text-[#1D1C1A] transition hover:bg-[#EFE9E0] disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>

            <button
              type="button"
              onClick={handleExportCsv}
              disabled={exporting}
              className="inline-flex items-center gap-1.5 rounded-full border border-[#EFE9E0] bg-white px-3 py-2 text-xs font-bold text-[#1D1C1A] transition hover:bg-[#FAF7F2] disabled:opacity-60"
            >
              <Download className="h-3.5 w-3.5" />
              Export CSV
            </button>

            <button
              type="button"
              onClick={() => setClearModalOpen(true)}
              disabled={summary.total === 0}
              className="inline-flex items-center gap-1.5 rounded-full bg-rose-50 px-3 py-2 text-xs font-bold text-rose-700 transition hover:bg-rose-100 disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Clear Logs
            </button>
          </div>
        </div>
      </section>

      {/* 4 Bento Summary KPI Cards */}
      <section className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <button
          type="button"
          onClick={() => {
            setStatusFilter('all');
            setPage(1);
          }}
          className="rounded-[22px] border border-[#EFE9E0] bg-white p-3.5 text-left shadow-xs transition hover:border-[#D7CEC2] sm:p-4"
        >
          <div className="flex items-center justify-between text-[11px] font-bold text-[#8C837A]">
            <span>Total Activities</span>
            <Activity className="h-4 w-4 text-[#F58C56]" />
          </div>
          <div className="mt-1.5 text-2xl font-extrabold text-[#1D1C1A]">{summary.total}</div>
          <div className="mt-0.5 text-[11px] font-semibold text-[#8C837A]">
            Today: {summary.todayCount} event(s)
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setStatusFilter('success');
            setPage(1);
          }}
          className={`rounded-[22px] border p-3.5 text-left shadow-xs transition sm:p-4 ${
            statusFilter === 'success'
              ? 'border-emerald-400 bg-emerald-50/70'
              : 'border-emerald-200 bg-emerald-50/40 hover:border-emerald-300'
          }`}
        >
          <div className="flex items-center justify-between text-[11px] font-bold text-emerald-700">
            <span>Success</span>
            <CheckCircle2 className="h-4 w-4 text-emerald-600" />
          </div>
          <div className="mt-1.5 text-2xl font-extrabold text-emerald-800">
            {summary.successCount}
          </div>
          <div className="mt-0.5 text-[11px] font-semibold text-emerald-700">
            {successRate}% success rate
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setStatusFilter('error');
            setPage(1);
          }}
          className={`rounded-[22px] border p-3.5 text-left shadow-xs transition sm:p-4 ${
            statusFilter === 'error'
              ? 'border-rose-400 bg-rose-50/80'
              : 'border-rose-200 bg-rose-50/40 hover:border-rose-300'
          }`}
        >
          <div className="flex items-center justify-between text-[11px] font-bold text-rose-700">
            <span>Errors</span>
            <XCircle className="h-4 w-4 text-rose-600" />
          </div>
          <div className="mt-1.5 text-2xl font-extrabold text-rose-800">{summary.errorCount}</div>
          <div className="mt-0.5 text-[11px] font-semibold text-rose-700">
            Click to filter errors
          </div>
        </button>

        <div className="rounded-[22px] border border-[#EFE9E0] bg-white p-3.5 shadow-xs sm:p-4">
          <div className="flex items-center justify-between text-[11px] font-bold text-[#8C837A]">
            <span>Categories Tracked</span>
            <Layers className="h-4 w-4 text-[#1E1D1B]" />
          </div>
          <div className="mt-1.5 text-2xl font-extrabold text-[#1D1C1A]">
            {activeCategoryCount}
          </div>
          <div className="mt-0.5 text-[11px] font-semibold text-[#8C837A]">
            {autoRefresh ? 'Live stream active' : 'Manual refresh mode'}
          </div>
        </div>
      </section>

      {/* Filters, Search & Activity List */}
      <section className="rounded-[24px] border border-[#EFE9E0] bg-white p-4 shadow-[0_6px_22px_rgba(32,24,16,0.04)] sm:rounded-[28px] sm:p-5">
        <div className="space-y-3 border-b border-[#EFE9E0] pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {/* Status Filter Pills */}
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by status">
              {[
                { id: 'all', label: `All (${summary.total})`, activeCls: 'bg-[#1E1D1B] text-white' },
                {
                  id: 'success',
                  label: `Success (${summary.successCount})`,
                  activeCls: 'bg-emerald-600 text-white',
                },
                {
                  id: 'error',
                  label: `Error (${summary.errorCount})`,
                  activeCls: 'bg-rose-600 text-white',
                },
              ].map((st) => {
                const active = statusFilter === st.id;
                return (
                  <button
                    key={st.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setStatusFilter(st.id);
                      setPage(1);
                    }}
                    className={`rounded-full px-3 py-1.5 text-xs font-extrabold transition ${
                      active ? st.activeCls : 'bg-[#FAF7F2] text-[#6E655D] hover:bg-[#EFE9E0]'
                    }`}
                  >
                    {st.label}
                  </button>
                );
              })}
            </div>

            {/* Search Input */}
            <form onSubmit={handleSearchSubmit} className="flex w-full items-center gap-1.5 sm:w-auto sm:min-w-[300px]">
              <div className="flex flex-1 items-center gap-2 rounded-full bg-[#FAF7F2] px-3.5 py-2 focus-within:ring-2 focus-within:ring-[#F58C56]">
                <Search className="h-3.5 w-3.5 shrink-0 text-[#8C837A]" />
                <input
                  type="text"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  placeholder="Search activities, #code, @account, endpoint, or error..."
                  className="w-full bg-transparent text-xs font-semibold text-[#1D1C1A] placeholder:text-[#A39A91] focus:outline-none"
                />
                {(searchInput || appliedQuery) && (
                  <button
                    type="button"
                    onClick={handleClearSearch}
                    aria-label="Clear log search"
                    className="text-[#8C837A] hover:text-[#1D1C1A]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              <button
                type="submit"
                className="rounded-full bg-[#1E1D1B] px-3.5 py-2 text-xs font-bold text-white transition hover:bg-black"
              >
                Search
              </button>
            </form>
          </div>

          {/* Category Filter Pills */}
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by category">
            {CATEGORY_TABS.map((cat) => {
              const active = categoryFilter === cat.id;
              const catCount =
                cat.id === 'all' ? summary.total : summary.byCategory?.[cat.id] || 0;
              return (
                <button
                  key={cat.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setCategoryFilter(cat.id);
                    setPage(1);
                  }}
                  className={`rounded-xl px-2.5 py-1 text-[11px] font-bold transition ${
                    active
                      ? 'bg-[#F58C56] text-white shadow-xs'
                      : 'bg-[#FAF7F2] text-[#6E655D] hover:bg-[#EFE9E0]'
                  }`}
                >
                  {cat.label}
                  <span className={`ml-1 text-[10px] ${active ? 'opacity-90' : 'text-[#8C837A]'}`}>
                    {catCount}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Rows */}
        <div className="mt-4 space-y-2.5">
          {loading && items.length === 0 ? (
            <div className="rounded-2xl bg-[#FAF7F2] px-4 py-10 text-center text-xs font-semibold text-[#8C837A]">
              Loading activity logs...
            </div>
          ) : items.length === 0 ? (
            <div className="rounded-2xl bg-[#FAF7F2] px-4 py-10 text-center text-xs font-semibold text-[#8C837A]">
              No activity log entries match the current filter.
            </div>
          ) : (
            items.map((item) => {
              const isError = item.status === 'error';
              const isExpanded = Boolean(expandedIds[item.id]);
              return (
                <article
                  key={item.id}
                  data-testid="activity-log-row"
                  data-log-status={item.status}
                  className={`rounded-2xl border border-l-4 p-3.5 transition ${
                    isError
                      ? 'border-[#F5C2C7] border-l-rose-500 bg-rose-50/35'
                      : 'border-[#EFE9E0] border-l-emerald-500 bg-white'
                  }`}
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wide ${
                            isError
                              ? 'border-rose-200 bg-rose-50 text-rose-700'
                              : 'border-emerald-200 bg-emerald-50 text-emerald-700'
                          }`}
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              isError ? 'bg-rose-500' : 'bg-emerald-500'
                            }`}
                          />
                          {isError ? (
                            <XCircle className="h-3 w-3" />
                          ) : (
                            <CheckCircle2 className="h-3 w-3" />
                          )}
                          {isError ? 'ERROR' : 'SUCCESS'}
                        </span>

                        <span className="rounded-full bg-[#FAF7F2] px-2 py-0.5 text-[10px] font-bold text-[#6E655D]">
                          {CATEGORY_LABELS[item.category] || item.category}
                        </span>

                        {item.actor && (
                          <span className="rounded-full bg-[#FAF7F2] px-2 py-0.5 text-[10px] font-bold text-[#8C837A]">
                            @{item.actor}
                          </span>
                        )}

                        {(item.method || item.http_status || item.duration_ms !== null) && (
                          <span className="rounded-full bg-[#1E1D1B]/5 px-2 py-0.5 font-mono text-[10px] font-semibold text-[#6E655D]">
                            {[
                              item.method,
                              item.http_status ? `HTTP ${item.http_status}` : null,
                              Number.isFinite(item.duration_ms) ? `${item.duration_ms}ms` : null,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        )}
                      </div>

                      <h4 className="break-words text-xs font-extrabold text-[#1D1C1A] sm:text-sm">
                        {item.action}
                      </h4>

                      {item.message && (
                        <p
                          className={`break-words text-xs leading-relaxed ${
                            isError
                              ? 'rounded-xl border border-rose-200 bg-rose-50 px-2.5 py-1.5 font-semibold text-rose-700'
                              : 'text-[#574F48]'
                          }`}
                        >
                          {item.message}
                        </p>
                      )}
                    </div>

                    <div className="flex shrink-0 flex-row items-center justify-between gap-2 sm:flex-col sm:items-end">
                      <div className="flex items-center gap-1 text-[11px] font-semibold text-[#8C837A]">
                        <Clock className="h-3 w-3" />
                        <span>{formatRelativeTime(item.created_at)}</span>
                      </div>
                      <div className="text-[10px] font-medium text-[#A39A91]">
                        {formatLocalTimestamp(item.created_at)}
                      </div>
                      {(item.metadata || item.path) && (
                        <button
                          type="button"
                          onClick={() => toggleExpanded(item.id)}
                          className="inline-flex items-center gap-1 rounded-lg bg-[#FAF7F2] px-2 py-1 text-[10px] font-bold text-[#6E655D] hover:bg-[#EFE9E0]"
                        >
                          {isExpanded ? (
                            <>
                              Hide Details <ChevronUp className="h-3 w-3" />
                            </>
                          ) : (
                            <>
                              Details <ChevronDown className="h-3 w-3" />
                            </>
                          )}
                        </button>
                      )}
                    </div>
                  </div>

                  {isExpanded && (item.metadata || item.path) && (
                    <div className="mt-2.5 space-y-1.5 border-t border-[#EFE9E0] pt-2.5 text-[11px]">
                      {item.path && (
                        <div className="break-all font-mono text-[10px] font-semibold text-[#6E655D]">
                          Endpoint: {item.method || 'EVENT'} {item.path}
                        </div>
                      )}
                      {item.metadata && (
                        <pre className="max-h-48 overflow-x-auto rounded-xl bg-[#1E1D1B] p-2.5 font-mono text-[10px] text-[#FAF7F2]">
                          {typeof item.metadata === 'string'
                            ? item.metadata
                            : JSON.stringify(item.metadata, null, 2)}
                        </pre>
                      )}
                    </div>
                  )}
                </article>
              );
            })
          )}
        </div>

        {/* Pagination Bar */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[#EFE9E0] pt-3">
          <div className="flex items-center gap-2 text-xs font-semibold text-[#6E655D]">
            <span>
              Showing {items.length} of {total} log(s)
            </span>
            <select
              value={limit}
              onChange={(e) => {
                setLimit(Number(e.target.value));
                setPage(1);
              }}
              aria-label="Logs per page"
              className="rounded-xl bg-[#FAF7F2] px-2 py-1 text-xs font-bold text-[#1D1C1A]"
            >
              <option value={25}>25 / page</option>
              <option value={50}>50 / page</option>
              <option value={100}>100 / page</option>
            </select>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1}
              className="inline-flex items-center gap-1 rounded-xl bg-[#FAF7F2] px-3 py-1.5 text-xs font-bold text-[#1D1C1A] transition hover:bg-[#EFE9E0] disabled:opacity-40"
            >
              <ChevronLeft className="h-3.5 w-3.5" /> Previous
            </button>
            <span className="px-2 text-xs font-bold text-[#6E655D]">
              Page {page} / {totalPages}
            </span>
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={page >= totalPages}
              className="inline-flex items-center gap-1 rounded-xl bg-[#FAF7F2] px-3 py-1.5 text-xs font-bold text-[#1D1C1A] transition hover:bg-[#EFE9E0] disabled:opacity-40"
            >
              Next <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
