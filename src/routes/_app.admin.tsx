import { useEffect, useState } from "react";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { LoaderCircle, MonitorCog, RefreshCw } from "lucide-react";
import { DiscoveryRosterAdmin } from "@/components/discovery-roster-admin";
import { PageHeader } from "@/components/page-header";
import {
  checkDiscoveryAdminBrowser,
  getDiscoveryAdminStatus,
} from "@/lib/instagram/discovery-admin-api";
import type { DiscoveryAdminStatus } from "@/lib/instagram/discovery-admin-types";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_app/admin")({
  beforeLoad: ({ context }) => {
    if (!context.user?.canManageDiscovery) throw notFound();
  },
  loader: () => getDiscoveryAdminStatus(),
  head: () => ({
    meta: [{ title: "관리자 · Lens" }, { name: "robots", content: "noindex" }],
  }),
  component: AdminPage,
});

const statusLabels: Record<
  DiscoveryAdminStatus["state"],
  { title: string; detail: string; tone: string }
> = {
  unconfigured: {
    title: "설정 필요",
    detail: "Explorer에서 사용할 브라우저 연결이 아직 설정되지 않았어요.",
    tone: "text-muted",
  },
  waiting: {
    title: "첫 확인 대기",
    detail: "연결 확인을 눌러 브라우저와 Instagram 세션을 점검하세요.",
    tone: "text-muted",
  },
  ready: {
    title: "연결 정상",
    detail: "브라우저가 공개 계정 조회를 처리할 수 있어요.",
    tone: "text-ok",
  },
  searching: {
    title: "요청 처리 중",
    detail: "브라우저가 이미 요청을 처리하고 있어요.",
    tone: "text-accent-ink",
  },
  needs_login: {
    title: "Instagram 로그인 필요",
    detail: "운영 브라우저에서 Instagram 연결을 다시 확인해 주세요.",
    tone: "text-danger",
  },
  restricted: {
    title: "접근 제한",
    detail: "Instagram이 현재 운영 브라우저의 접근을 제한하고 있어요.",
    tone: "text-danger",
  },
  account_not_eligible: {
    title: "조회 계정 확인 필요",
    detail:
      "운영 브라우저에 연결된 Instagram 계정이 조회 조건을 충족하지 않아요.",
    tone: "text-danger",
  },
  offline: {
    title: "연결 확인 불가",
    detail:
      "운영 브라우저의 상태를 확인하지 못했어요. 잠시 후 다시 점검해 주세요.",
    tone: "text-danger",
  },
};

const date = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium",
  timeStyle: "medium",
  timeZone: "Asia/Seoul",
});
const duration = new Intl.NumberFormat("ko-KR", {
  maximumFractionDigits: 1,
});

function AdminPage() {
  const initial = Route.useLoaderData();
  const [status, setStatus] = useState(initial);
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const configured = status.mode === "signed_in_browser";
  const description = statusLabels[status.state];

  useEffect(() => {
    if (checking) return;
    let active = true;
    let refreshing = false;

    async function refresh() {
      if (document.hidden || refreshing) return;
      refreshing = true;
      try {
        const nextStatus = await getDiscoveryAdminStatus();
        if (active) setStatus(nextStatus);
      } catch {
        // Keep the last known status and its timestamp visible.
      } finally {
        refreshing = false;
      }
    }

    const timer = window.setInterval(refresh, 30_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [checking]);

  async function checkConnection() {
    if (!configured || checking || status.state === "searching") return;
    setChecking(true);
    setNotice(null);
    try {
      const nextStatus = await checkDiscoveryAdminBrowser();
      setStatus(nextStatus);
      if (nextStatus.lastCheckedAt === status.lastCheckedAt) {
        setNotice("새 점검 기록이 없어요. 잠시 후 다시 확인해 주세요.");
      }
    } catch {
      setNotice("연결을 점검하지 못했어요. 잠시 후 다시 시도해 주세요.");
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className="max-w-6xl">
      <PageHeader
        title="관리자"
        description="공개 계정의 개별 조회와 백그라운드 수집 상태를 확인하세요."
      />
      <section
        aria-labelledby="discovery-browser-heading"
        className="lens-panel p-4 sm:p-6"
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span className="grid size-11 shrink-0 place-items-center rounded-full bg-surface-2 text-muted">
              <MonitorCog className="size-5" aria-hidden />
            </span>
            <div className="min-w-0">
              <h2
                id="discovery-browser-heading"
                className="text-base font-semibold"
              >
                Explorer 조회 브라우저
              </h2>
              <p className="text-sm text-muted">
                {configured ? "Instagram 연결 브라우저" : "연결 설정 없음"}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="lens-button lens-button-secondary"
            disabled={!configured || checking || status.state === "searching"}
            onClick={() => void checkConnection()}
          >
            {checking ? (
              <LoaderCircle
                className="size-4 motion-safe:animate-spin"
                aria-hidden
              />
            ) : (
              <RefreshCw className="size-4" aria-hidden />
            )}
            {checking ? "연결 확인 중" : "연결 확인"}
          </button>
        </div>

        <div
          className="mt-5 rounded-md bg-surface-2 p-4"
          role="status"
          aria-atomic="true"
        >
          <p
            className={cn(
              "flex items-center gap-2 font-semibold",
              checking ? "text-accent-ink" : description.tone,
            )}
          >
            <span
              className="size-2 shrink-0 rounded-full bg-current"
              aria-hidden
            />
            {checking ? "연결 점검 중" : description.title}
          </p>
          <p className="mt-1 text-sm text-muted">
            {checking
              ? "브라우저와 Instagram 세션을 확인하고 있어요."
              : description.detail}
          </p>
          {notice ? <p className="mt-2 text-sm text-muted">{notice}</p> : null}
        </div>

        <dl className="mt-5 grid gap-4 border-t border-border pt-4 sm:grid-cols-3">
          <div>
            <dt className="text-sm text-muted">마지막 상태 확인</dt>
            <dd className="mt-1 text-sm font-semibold tabular-nums">
              <Timestamp value={status.lastCheckedAt} />
            </dd>
          </div>
          <div>
            <dt className="text-sm text-muted">마지막 공개 조회 성공</dt>
            <dd className="mt-1 text-sm font-semibold tabular-nums">
              <Timestamp value={status.lastSuccessAt} />
            </dd>
          </div>
          <div>
            <dt className="text-sm text-muted">마지막 요청 소요 시간</dt>
            <dd className="mt-1 text-sm font-semibold tabular-nums">
              {status.lastDurationMs === null
                ? "기록 없음"
                : `${duration.format(status.lastDurationMs / 1000)}초`}
            </dd>
          </div>
        </dl>
      </section>
      <DiscoveryRosterAdmin />
    </div>
  );
}

function Timestamp({ value }: { value: string | null }) {
  if (!value) return "기록 없음";
  return <time dateTime={value}>{date.format(new Date(value))} (KST)</time>;
}
