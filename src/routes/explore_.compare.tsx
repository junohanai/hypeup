import { createFileRoute } from "@tanstack/react-router";
import { ExplorerCompare } from "@/components/explorer-compare";
import { LENS_PUBLIC_ORIGIN } from "@/lib/hypeup/public-origin";
import { getExplorerComparisonCache } from "@/lib/instagram/discovery-comparison-api";
import {
  DISCOVERY_COMPARISON_LIMIT,
  normalizeInstagramHandle,
} from "@/lib/instagram/discovery";
import "./explorer.css";

function comparisonUsernames(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 240) return [];
  const handles = new Set<string>();
  for (const value of raw.split(",")) {
    const handle = normalizeInstagramHandle(value);
    if (handle) handles.add(handle);
    if (handles.size === DISCOVERY_COMPARISON_LIMIT) break;
  }
  return [...handles];
}

export const Route = createFileRoute("/explore_/compare")({
  validateSearch: (search: Record<string, unknown>): { creators?: string } => {
    const usernames = comparisonUsernames(search.creators);
    return usernames.length ? { creators: usernames.join(",") } : {};
  },
  loaderDeps: ({ search }) => ({ creators: search.creators }),
  loader: ({ deps }) => {
    const usernames = comparisonUsernames(deps.creators);
    return usernames.length
      ? getExplorerComparisonCache({ data: { usernames } })
      : [];
  },
  head: () => ({
    meta: [
      { title: "인플루언서 비교 · Lens" },
      {
        name: "description",
        content:
          "인스타그램 계정의 콘텐츠 반응과 성과 분포를 나란히 비교해 보세요.",
      },
    ],
    links: [
      { rel: "canonical", href: `${LENS_PUBLIC_ORIGIN}/explore/compare` },
    ],
  }),
  component: ExplorerCompareRoute,
});

function ExplorerCompareRoute() {
  const { creators } = Route.useSearch();
  const initial = Route.useLoaderData();
  const navigate = Route.useNavigate();

  return (
    <ExplorerCompare
      selection={creators ?? ""}
      initial={initial}
      onSelectionChange={(usernames) =>
        navigate({
          search: usernames.length ? { creators: usernames.join(",") } : {},
        })
      }
    />
  );
}
