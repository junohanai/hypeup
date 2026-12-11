import { useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as AlertDialog from "@radix-ui/react-alert-dialog";
import { MessageCircle, Send, Pencil, Plus, Trash2, X, Zap } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { toast } from "sonner";
import { EmptyState } from "@/components/empty-state";
import { LensConfirm } from "@/components/lens-confirm";
import { PageHeader } from "@/components/page-header";
import {
  MATCH_LABELS,
  RuleForm,
  RuleSwitch,
  type RuleDraft,
} from "@/components/rule-form";
import { RuleSimulator } from "@/components/rule-simulator";
import { copy } from "@/lib/hypeup/copy";
import { deleteRuleFn, getAutomations, getRuleActivity, saveRuleFn } from "@/lib/hypeup/api";
import type { RuleActivity, RuleItem } from "@/lib/hypeup/types";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_app/automations")({
  loader: () => getAutomations(),
  component: AutomationsPage,
});

function AutomationsPage() {
  const { rules, media, activity: loadedActivity } = Route.useLoaderData();
  const { user } = Route.useRouteContext();
  const router = useRouter();
  const { data: activity = loadedActivity, refetch: refreshActivity } = useQuery({
    queryKey: ["automation-sends", user.id],
    queryFn: () => getRuleActivity(),
    placeholderData: loadedActivity,
    enabled: typeof window !== "undefined" && rules.length > 0,
    staleTime: 5_000,
    refetchInterval: (query) => Object.values(query.state.data ?? {}).some(a => a.catchup?.state === "checking") ?
      5_000 : rules.some(r => r.enabled) ? 25_000 : false,
    refetchIntervalInBackground: false,
  });
  const openButton = useRef<HTMLButtonElement | null>(null);
  const createButton = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [editor, setEditor] = useState<{
    open: boolean;
    rule: RuleItem | null;
  }>({ open: false, rule: null });
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [activation, setActivation] = useState<{ draft: RuleDraft; fromEditor: boolean } | null>(null);
  const newRuleId = useRef("");

  function openEditor(rule: RuleItem | null, trigger: HTMLButtonElement) {
    openButton.current = trigger;
    if (!rule) newRuleId.current = crypto.randomUUID();
    setEditor({ open: true, rule });
  }

  function closeEditor() {
    setEditor((current) => ({ ...current, open: false }));
  }

  async function persist(draft: RuleDraft) {
    if (draft.enabled && !editor.rule?.enabled) {
      setActivation({ draft: { ...draft, id: draft.id || newRuleId.current }, fromEditor: true });
      return;
    }
    await saveRuleFn({ data: { ...draft, id: draft.id || newRuleId.current } });
    toast.success("룰을 저장했습니다.");
    closeEditor();
    await router.invalidate();
    void refreshActivity();
  }

  async function updateRule(
    id: string,
    action: () => Promise<unknown>,
    success?: string,
  ) {
    setPendingId(id);
    try {
      await action();
      await router.invalidate();
      void refreshActivity();
      if (success) toast.success(success);
    } catch {
      toast.error(copy.genericError);
    } finally {
      setPendingId(null);
    }
  }

  return (
    <div>
      <PageHeader
        title="자동화"
        description="자동화를 켜면 그때부터 새로 달리는 댓글에 응답해요. 보낸 DM에는 팔로우 확인 안내도 포함돼요."
        action={
          rules.length ? (
            <button
              ref={createButton}
              type="button"
              className="lens-button lens-button-primary"
              onClick={(event) => openEditor(null, event.currentTarget)}
            >
              <Plus aria-hidden className="size-4" /> 룰 만들기
            </button>
          ) : null
        }
      />

      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)] xl:gap-6">
        {rules.length === 0 ? (
          <EmptyState
            title="아직 자동화 룰이 없습니다"
            body="예를 들어 ‘가격’이 포함된 댓글에 견적을 DM으로 보낼 수 있어요."
            action={
              <button
                type="button"
                className="lens-button lens-button-primary"
                onClick={(event) => openEditor(null, event.currentTarget)}
              >
                <Plus aria-hidden className="size-4" /> 첫 룰 만들기
              </button>
            }
          />
        ) : (
          <ul className="lens-panel divide-y divide-border">
            {rules.map((rule) => (
              <li
                key={rule.id}
                className="px-4 py-4 sm:px-5"
                aria-busy={pendingId === rule.id}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-3">
                    <span className="grid size-10 shrink-0 place-items-center rounded-full bg-surface-2 text-muted">
                      <Zap
                        aria-hidden
                        className="size-[18px]"
                        strokeWidth={1.7}
                      />
                    </span>
                    <div className="min-w-0">
                      <h2 className="text-base font-semibold break-words">
                        {rule.name}
                      </h2>
                      <p className="mt-1 text-sm text-muted">
                        {MATCH_LABELS[rule.matchMode]} ·{" "}
                        {rule.scope === "ALL" ? "모든 게시물" : "선택한 게시물"}
                        {rule.followersOnly ? " · 팔로워만" : ""}
                      </p>
                    </div>
                  </div>
                  <RuleSwitch
                    label={`${rule.name} 룰 켜기`}
                    checked={rule.enabled}
                    disabled={pendingId !== null}
                    onChange={(enabled) => {
                      if (enabled) {
                        openButton.current = document.activeElement instanceof HTMLButtonElement
                          ? document.activeElement : null;
                        setActivation({ draft: { ...rule, enabled: true }, fromEditor: false });
                      } else {
                        void updateRule(rule.id, () => saveRuleFn({ data: { ...rule, enabled: false } }));
                      }
                    }}
                  />
                </div>
                <RuleSendCounts activity={activity[rule.id] ?? loadedActivity[rule.id]} />
                {rule.keywords.length ? (
                  <div
                    className="mt-3 flex flex-wrap gap-1.5 pl-1 sm:pl-[3.25rem]"
                    aria-label="키워드"
                  >
                    {[...new Set(rule.keywords)].map((keyword) => (
                      <span
                        key={keyword}
                        className="max-w-full rounded-full bg-surface-2 px-3 py-1 text-sm break-words text-muted"
                      >
                        {keyword}
                      </span>
                    ))}
                  </div>
                ) : null}
                <div className="mt-2 flex flex-wrap gap-1.5 sm:pl-[2.5rem]">
                  <button
                    type="button"
                    className="lens-button lens-button-quiet min-h-11 px-3"
                    disabled={pendingId !== null}
                    onClick={(event) => openEditor(rule, event.currentTarget)}
                  >
                    <Pencil aria-hidden className="size-4" /> 수정
                  </button>
                  <LensConfirm
                    title="이 룰을 삭제할까요?"
                    description={`‘${rule.name}’ 룰의 자동 응답이 중단됩니다.`}
                    confirmLabel="룰 삭제"
                    onConfirm={() =>
                      void updateRule(
                        rule.id,
                        () => deleteRuleFn({ data: { id: rule.id } }),
                        "룰을 삭제했습니다.",
                      )
                    }
                  >
                    <button
                      type="button"
                      className="lens-button lens-button-quiet min-h-11 px-3 text-danger"
                      disabled={pendingId !== null}
                    >
                      <Trash2 aria-hidden className="size-4" /> 삭제
                    </button>
                  </LensConfirm>
                </div>
              </li>
            ))}
          </ul>
        )}
        <RuleSimulator
          rules={rules}
          media={media}
          username={user.username}
          igUserId={user.igUserId}
        />
      </div>

      <Dialog.Root
        open={editor.open}
        onOpenChange={(open) => {
          if (!open) closeEditor();
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="lens-overlay" />
          <Dialog.Content
            className="lens-sheet fixed inset-x-0 bottom-0 z-[55] flex h-[calc(100dvh_-_max(0.75rem,env(safe-area-inset-top)))] min-h-0 flex-col overflow-hidden rounded-b-none bg-surface outline-none sm:inset-0 sm:m-auto sm:h-[min(46rem,calc(100dvh_-_3rem))] sm:w-[min(calc(100%_-_3rem),44rem)] sm:rounded-xl"
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              heading.current?.focus({ preventScroll: true });
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              const target = openButton.current?.isConnected
                ? openButton.current
                : createButton.current;
              target?.focus({ preventScroll: true });
            }}
          >
            <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border bg-surface px-4 py-3.5 sm:px-6 sm:py-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                  <Dialog.Title
                    ref={heading}
                    tabIndex={-1}
                    className="text-2xl font-bold tracking-tight outline-none"
                  >
                    {editor.rule ? "룰 수정" : "새 자동화 룰"}
                  </Dialog.Title>
                  {editor.rule ? (
                    <span
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-sm font-medium",
                        editor.rule.enabled
                          ? "bg-accent-soft text-accent-ink"
                          : "bg-surface-2 text-muted",
                      )}
                    >
                      <span
                        className="size-1.5 rounded-full bg-current"
                        aria-hidden
                      />
                      {editor.rule.enabled ? "사용 중" : "일시정지"}
                    </span>
                  ) : null}
                </div>
                <Dialog.Description className="mt-1 truncate text-sm text-muted">
                  {editor.rule?.name ??
                    "어떤 댓글에 어떻게 응답할지 설정하세요."}
                </Dialog.Description>
              </div>
              <Dialog.Close
                className="lens-icon-button"
                aria-label="룰 편집 닫기"
              >
                <X aria-hidden className="size-5" />
              </Dialog.Close>
            </div>
            <RuleForm
              key={editor.rule?.id ?? "new"}
              initial={editor.rule}
              media={media}
              onCancel={closeEditor}
              onSave={persist}
            />
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      {activation && (
        <ActivateRuleDialog
          name={activation.draft.name}
          onCancel={() => setActivation(null)}
          onConfirm={async (includeRecentComments) => {
            await saveRuleFn({ data: { ...activation.draft, includeRecentComments } });
            if (activation.fromEditor) closeEditor();
            setActivation(null);
            toast.success(includeRecentComments ? "자동화를 켰어요. 최근 24시간 댓글도 확인할게요." : "자동화를 켰어요.");
            await router.invalidate();
            void refreshActivity();
          }}
          onCloseFocus={() => {
            if (!activation.fromEditor) openButton.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </div>
  );
}

function RuleSendCounts({ activity }: { activity?: RuleActivity }) {
  const recent = activity?.catchup;
  const status = !recent ? null :
    recent.state === "checking" ? "최근 24시간 댓글 확인 중" :
    recent.state === "waiting" ? "Instagram 응답 대기 · 자동으로 다시 확인해요" :
    recent.state === "failed" ? "최근 24시간 댓글을 끝까지 확인하지 못했어요" :
    recent.state === "cancelled" ? "24시간 소급 처리 중단" :
    recent.matched ? `24시간 소급 완료 · 대상 ${recent.matched.toLocaleString("ko-KR")}개` : "24시간 확인 완료 · 새로 응답할 댓글 없음";
  return (
    <div className="mt-2.5 sm:pl-[3.25rem]">
      <dl aria-label="룰 누적 발송" className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
        <div className="flex items-center gap-1.5"><dt className="inline-flex items-center gap-1.5 text-muted"><MessageCircle aria-hidden className="size-3.5" />보낸 답글</dt>
          <dd className="font-semibold tabular-nums">{(activity?.replies ?? 0).toLocaleString("ko-KR")}개</dd></div>
        <div className="flex items-center gap-1.5"><dt className="inline-flex items-center gap-1.5 text-muted"><Send aria-hidden className="size-3.5" />보낸 DM</dt>
          <dd className="font-semibold tabular-nums">{(activity?.dms ?? 0).toLocaleString("ko-KR")}통</dd></div>
      </dl>
      {status && <p role="status" className={cn("mt-1.5 text-xs text-muted", recent?.state === "failed" && "text-danger")}>{status}</p>}
    </div>
  );
}

function ActivateRuleDialog({ name, onCancel, onConfirm, onCloseFocus }: {
  name: string;
  onCancel: () => void;
  onConfirm: (includeRecentComments: boolean) => Promise<void>;
  onCloseFocus: () => void;
}) {
  const [recent, setRecent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const submitting = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  async function confirm() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(false);
    try {
      await onConfirm(recent);
    } catch {
      submitting.current = false;
      setBusy(false);
      setError(true);
    }
  }
  return (
    <AlertDialog.Root open onOpenChange={(open) => { if (!open && !submitting.current) onCancel(); }}>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="lens-overlay z-[70]" />
        <AlertDialog.Content
          className="lens-sheet fixed inset-0 z-[80] m-auto h-fit max-h-[calc(100dvh-32px)] w-[calc(100%-32px)] max-w-[420px] overflow-y-auto p-5 sm:p-6"
          onOpenAutoFocus={() => {
            opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (opener.current?.isConnected && !opener.current.closest('[data-state="closed"]')) {
              opener.current.focus({ preventScroll: true });
            } else onCloseFocus();
          }}
          aria-busy={busy}
        >
          <AlertDialog.Title className="text-xl font-bold tracking-tight">자동화를 켤까요?</AlertDialog.Title>
          <AlertDialog.Description className="mt-2 text-sm leading-6 text-muted break-words">
            지금부터 새로 달리는 댓글에 ‘{name}’ 룰을 적용해요.
          </AlertDialog.Description>
          <label className="mt-4 flex cursor-pointer items-start gap-3 rounded-md border border-border px-3.5 py-3">
            <input type="checkbox" checked={recent} disabled={busy} onChange={(e) => setRecent(e.target.checked)}
              aria-labelledby="include-recent-label" aria-describedby="include-recent-help"
              className="mt-0.5 size-5 shrink-0 accent-[var(--color-accent)]" />
            <span>
              <span id="include-recent-label" className="block text-sm font-semibold">최근 24시간 댓글도 처리</span>
              <span id="include-recent-help" className="mt-1 block text-sm leading-5 text-muted">
                Instagram에서 지난 24시간 댓글을 한 번 불러와요. 내가 썼거나 이미 답글·DM을 보낸 것으로 확인된 댓글은 건너뛰어요.
              </span>
            </span>
          </label>
          {error && <p className="mt-3 text-sm text-danger" role="alert">{copy.genericError}</p>}
          <div className="mt-5 grid grid-cols-2 gap-2">
            <AlertDialog.Cancel disabled={busy} className="lens-button lens-button-secondary">취소</AlertDialog.Cancel>
            <button type="button" disabled={busy} onClick={() => void confirm()} className="lens-button lens-button-primary">
              {busy ? "켜는 중…" : "자동화 켜기"}
            </button>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
