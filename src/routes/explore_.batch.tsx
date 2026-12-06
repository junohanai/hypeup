import { createFileRoute, useLocation } from "@tanstack/react-router";
import { ExplorerBatch } from "@/components/explorer-batch";
import { parseBatchInput } from "@/components/explorer-batch-input";
import { LENS_PUBLIC_ORIGIN } from "@/lib/hypeup/public-origin";
import { getExplorerBatchCache } from "@/lib/instagram/discovery-batch-api";
import "./explorer.css";

export const Route = createFileRoute("/explore_/batch")({
  validateSearch: (search: Record<string, unknown>): { creators?: string } => {
    if (typeof search.creators !== "string") return {};
    const { usernames } = parseBatchInput(search.creators);
    return usernames.length ? { creators: usernames.join(",") } : {};
  },
  loaderDeps: ({ search }) => ({ creators: search.creators }),
  loader: ({ deps }) => {
    const usernames = deps.creators?.split(",") ?? [];
    return usernames.length
      ? getExplorerBatchCache({ data: { usernames } })
      : [];
  },
  head: () => ({
    meta: [
      { title: "연속 조회 · Lens" },
      {
        name: "description",
        content: "여러 인스타그램 계정을 목록에 담고 한 계정씩 조회해 보세요.",
      },
    ],
    links: [{ rel: "canonical", href: `${LENS_PUBLIC_ORIGIN}/explore/batch` }],
  }),
  component: ExplorerBatchRoute,
});

function ExplorerBatchRoute() {
  const { creators } = Route.useSearch();
  const initial = Route.useLoaderData();
  const navigate = Route.useNavigate();
  const searchStr = useLocation({ select: (location) => location.searchStr });
  const raw = new URLSearchParams(searchStr).get("creators");

  return (
    <ExplorerBatch
      selection={creators ?? ""}
      initial={initial}
      initialNotice={raw && raw !== creators ? parseBatchInput(raw) : null}
      onSelectionChange={(usernames) =>
        navigate({
          search: usernames.length ? { creators: usernames.join(",") } : {},
        })
      }
    />
  );
}
