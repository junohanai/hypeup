import type { BrowserContext, Locator, Page } from "playwright-core";
import { InstagramPageUnavailable } from "./discovery-page.ts";
import { DISCOVERY_ROSTER_FOLLOWING_LIMIT } from "./discovery-roster-types.ts";
import {
  instagramProfileUrl,
  normalizeInstagramHandle,
  readLabeledCountSample,
} from "./discovery.ts";

export type DiscoveryFollowing = {
  handles: string[];
  total: number | null;
  complete: boolean;
};

const followingLabel = /following|팔로잉/i;
const followingTitle = /^(?:following|팔로잉)$/i;
const followingAmount = String.raw`\d+(?:,\d{3})*(?:\.\d+)?(?:\s*[kmb천만억])?`;
const followingControlName = new RegExp(
  String.raw`^(?:${followingAmount}\s*following|following\s*[:：]?\s*${followingAmount}|${followingAmount}(?:\s*명)?\s*팔로잉|팔로잉\s*[:：]?\s*${followingAmount}(?:\s*명)?)$`,
  "i",
);
const explicitEmptyList =
  /^(?:not following anyone(?: yet)?|no accounts followed(?: yet)?|팔로잉하는 계정이 없습니다|아직 팔로잉하는 계정이 없어요)[.!]?$/i;
// Boot and verification have their own outer limits. Only the visible list
// traversal gets this longer budget to allow for lazy pagination.
const MAX_FOLLOWING_BUDGET_MS = 70_000;
const FOLLOWING_PAGE_IDLE_MS = 3_500;
const FOLLOWING_LOADING_IDLE_MS = 6_000;
const FOLLOWING_SCROLL_IDLE_MS = 1_350;
const reservedPaths = [
  "about",
  "accounts",
  "api",
  "challenge",
  "checkpoint",
  "developer",
  "direct",
  "directory",
  "explore",
  "following",
  "followers",
  "legal",
  "oauth",
  "p",
  "privacy",
  "reel",
  "reels",
  "stories",
  "terms",
  "web",
];

const timeLeft = (deadline: number, max: number) =>
  Math.max(1, Math.min(max, deadline - Date.now()));
const isTimeout = (error: unknown) =>
  error instanceof Error && error.name === "TimeoutError";

function retryDelay(value: string | undefined) {
  if (!value) return undefined;
  const milliseconds = /^\d+$/.test(value)
    ? Number(value) * 1_000
    : Date.parse(value) - Date.now();
  return Number.isFinite(milliseconds) && milliseconds > 0
    ? Math.min(milliseconds, 604_800_000)
    : undefined;
}

async function assertPublicFollowingPage(
  page: Page,
  profile: URL,
  deadline: number,
  allowFollowing = false,
) {
  const location = new URL(page.url());
  const path = location.pathname.replace(/\/$/, "");
  const expected = profile.pathname.replace(/\/$/, "");
  if (
    location.origin !== profile.origin ||
    /^\/(?:accounts|challenge|checkpoint)(?:\/|$)/i.test(path)
  ) {
    throw new InstagramPageUnavailable("restricted");
  }
  if (
    path !== expected &&
    (!allowFollowing || path !== `${expected}/following`)
  )
    throw new InstagramPageUnavailable("unavailable");
  const state = await page.locator("body").evaluate(
    (body) => ({
      text: (body as HTMLElement).innerText.slice(0, 18_000),
      login: Boolean(body.querySelector('form input[type="password"]')),
    }),
    undefined,
    { timeout: timeLeft(deadline, 1_000) },
  );
  if (/this account is private|이 계정은 비공개/i.test(state.text))
    throw new InstagramPageUnavailable("private");
  if (
    state.login ||
    /log in (?:or sign up|to (?:continue|see|view|load))|login required|try again later|challenge required|confirm you.re human|too many requests|we (?:restrict|limit)|access denied|로그인하여|로그인이 필요|요청이 너무 많|다시 시도해/i.test(
      state.text,
    )
  )
    throw new InstagramPageUnavailable("restricted");
}

async function observeFollowingViewport(
  dialog: Locator,
  deadline: number,
  scroll = false,
) {
  return dialog.evaluate(
    (element, { reserved, scroll }) => {
      const root = element as HTMLElement;
      const painted = (node: Element) => {
        for (
          let parent: Element | null = node;
          parent;
          parent = parent.parentElement
        ) {
          const style = getComputedStyle(parent);
          if (
            style.display === "none" ||
            style.visibility !== "visible" ||
            Number(style.opacity) === 0 ||
            style.contentVisibility === "hidden"
          )
            return false;
          if (parent === root) break;
        }
        return true;
      };
      const visible = (node: Element, clip = root.getBoundingClientRect()) => {
        const rect = node.getBoundingClientRect();
        if (
          rect.width <= 0 ||
          rect.height <= 0 ||
          rect.right <= Math.max(0, clip.left) ||
          rect.left >= Math.min(innerWidth, clip.right) ||
          rect.bottom <= Math.max(0, clip.top) ||
          rect.top >= Math.min(innerHeight, clip.bottom)
        )
          return false;
        return painted(node);
      };
      const suggestionHeadings = Array.from(
        root.querySelectorAll<HTMLElement>(
          'h1, h2, h3, h4, [role="heading"], span, div',
        ),
      ).filter(
        (heading) =>
          !heading.children.length &&
          !heading.closest("a") &&
          /^(?:suggested for you|suggested accounts|추천 계정|회원님을 위한 추천)$/i.test(
            heading.innerText.trim(),
          ) &&
          painted(heading),
      );
      const reservedSet = new Set(reserved);
      const links = Array.from(
        root.querySelectorAll<HTMLAnchorElement>("a[href]"),
      ).flatMap((link) => {
        const match = /^\/([\w.]{1,30})\/?$/.exec(link.pathname);
        const handle = match?.[1].toLowerCase();
        const label = link.innerText.trim().replace(/^@/, "").toLowerCase();
        const row = link.closest('li, [role="listitem"]');
        const privateLabel = /^(?:private account|비공개 계정)$/i;
        if (
          !handle ||
          link.origin !== location.origin ||
          handle !== label ||
          reservedSet.has(handle) ||
          (row &&
            Array.from(row.querySelectorAll("[aria-label], [title]")).some(
              (marker) =>
                painted(marker) &&
                privateLabel.test(
                  marker.getAttribute("aria-label") ??
                    marker.getAttribute("title") ??
                    "",
                ),
            ))
        )
          return [];
        return [{ link, handle }];
      });
      const visibleLinks = links.filter(({ link }) => visible(link));
      const lead = visibleLinks[0]?.link ?? links[0]?.link;
      const followsHeading = (heading: Element, link: Element) =>
        Boolean(
          heading.compareDocumentPosition(link) &
          Node.DOCUMENT_POSITION_FOLLOWING,
        );
      const scrollOwner = (link: HTMLAnchorElement) => {
        for (
          let parent = link.parentElement;
          parent && root.contains(parent);
          parent = parent.parentElement
        ) {
          const candidate = parent;
          if (
            candidate.clientHeight > 0 &&
            candidate.scrollHeight - candidate.clientHeight > 2 &&
            visible(candidate) &&
            /^(?:auto|scroll|overlay)$/.test(
              getComputedStyle(candidate).overflowY,
            ) &&
            !suggestionHeadings.some(
              (heading) =>
                candidate.contains(heading) && followsHeading(heading, link),
            )
          )
            return candidate;
          if (candidate === root) break;
        }
        return null;
      };
      let scroller: HTMLElement | null = null;
      for (const { link } of visibleLinks) {
        scroller = scrollOwner(link);
        if (scroller) break;
      }
      const list = scroller ?? lead?.closest('ul, ol, [role="list"]') ?? root;
      const suggested = suggestionHeadings.find((heading) =>
        list.contains(heading),
      );
      const clip = list.getBoundingClientRect();
      const handles = links
        .filter(
          ({ link }) =>
            list.contains(link) &&
            visible(link, clip) &&
            (!suggested || !followsHeading(suggested, link)),
        )
        .map(({ handle }) => handle);
      const loading =
        list.getAttribute("aria-busy") === "true" ||
        root.getAttribute("aria-busy") === "true" ||
        Array.from(
          root.querySelectorAll(
            '[aria-busy="true"], [role="progressbar"], progress:not([value])',
          ),
        ).some((indicator) => visible(indicator));
      if (scroll && scroller)
        scroller.scrollBy({
          top: Math.max(1, Math.floor(scroller.clientHeight * 0.8)),
          behavior: "instant",
        });
      return {
        handles,
        text: root.innerText.slice(0, 2_000),
        reachedRecommendations: Boolean(suggested && visible(suggested, clip)),
        loading,
        atBottom:
          !scroller ||
          scroller.scrollTop + scroller.clientHeight >=
            scroller.scrollHeight - 2,
        position: scroller?.scrollTop ?? 0,
        height: scroller?.scrollHeight ?? 0,
      };
    },
    { reserved: reservedPaths, scroll },
    { timeout: timeLeft(deadline, 1_000) },
  );
}

export async function readDiscoveryFollowing(
  context: BrowserContext,
  username: string,
  budgetMs = MAX_FOLLOWING_BUDGET_MS,
): Promise<DiscoveryFollowing> {
  const target = normalizeInstagramHandle(username);
  if (!target) throw new InstagramPageUnavailable("unavailable");
  const profile = new URL(instagramProfileUrl(target));
  const followingUrl = new URL("following/", profile);
  const deadline =
    Date.now() + Math.min(MAX_FOLLOWING_BUDGET_MS, Math.max(1, budgetMs));
  const page = await context.newPage();
  let restricted: InstagramPageUnavailable | undefined;
  const watchNavigation = (response: Awaited<ReturnType<Page["goto"]>>) => {
    if (!response?.request().isNavigationRequest()) return;
    try {
      if (response.request().frame() !== page.mainFrame()) return;
    } catch {
      return;
    }
    if (
      [401, 403, 429].includes(response.status()) ||
      response.headers()["cf-mitigated"] === "challenge"
    )
      restricted = new InstagramPageUnavailable(
        "restricted",
        retryDelay(response.headers()["retry-after"]),
      );
  };
  const guard = async (allowFollowing = false) => {
    if (restricted) throw restricted;
    await assertPublicFollowingPage(page, profile, deadline, allowFollowing);
    if (restricted) throw restricted;
  };
  page.on("response", watchNavigation);
  try {
    const response = await page.goto(profile.href, {
      waitUntil: "domcontentloaded",
      timeout: timeLeft(deadline, 8_000),
    });
    if (restricted) throw restricted;
    if (!response?.ok()) throw new InstagramPageUnavailable("unavailable");
    await guard();
    const hrefs = [
      followingUrl.pathname,
      followingUrl.pathname.slice(0, -1),
      followingUrl.href,
      followingUrl.href.slice(0, -1),
    ];
    const exactLink = page.locator(
      hrefs
        .map((href) => `header a[href=${JSON.stringify(href)}]:visible`)
        .join(", "),
    );
    // Instagram also renders the count as a modal control/fragment link. A
    // bare "Following" button is a relationship action, never a list entry.
    const namedControls = (scope: Page | Locator) =>
      scope
        .getByRole("link", { name: followingControlName })
        .or(scope.getByRole("button", { name: followingControlName }))
        .filter({ visible: true });
    const headerControl = namedControls(page.locator("header"));
    const anyProfileControl = namedControls(page);
    await exactLink
      .or(anyProfileControl)
      .first()
      .waitFor({ state: "visible", timeout: timeLeft(deadline, 3_500) })
      .catch(async (error: unknown) => {
        if (!isTimeout(error)) throw error;
        await guard();
        throw new InstagramPageUnavailable("unavailable");
      });
    const link = (await exactLink.count())
      ? exactLink.first()
      : (await headerControl.count())
        ? headerControl
        : anyProfileControl;
    if ((await link.count()) !== 1)
      throw new InstagramPageUnavailable("unavailable");
    const label = await link.evaluate(
      (anchor) => ({
        title:
          anchor.querySelector("[title]")?.getAttribute("title") ??
          anchor.getAttribute("title") ??
          "",
        text: (anchor as HTMLElement).innerText,
        aria: anchor.getAttribute("aria-label") ?? "",
        href: anchor instanceof HTMLAnchorElement ? anchor.href : "",
      }),
      undefined,
      { timeout: timeLeft(deadline, 750) },
    );
    if (label.href) {
      const destination = new URL(label.href, profile);
      if (
        destination.origin !== profile.origin ||
        ![profile.pathname, followingUrl.pathname].some(
          (path) =>
            path.replace(/\/$/, "") === destination.pathname.replace(/\/$/, ""),
        )
      )
        throw new InstagramPageUnavailable("unavailable");
    }
    const exact = [label.title, label.text, label.aria]
      .map((text) =>
        readLabeledCountSample(`${text} following`, followingLabel),
      )
      .find((entry) => entry && !entry.approximate);
    const total = exact?.count ?? null;
    await guard();
    if (total === 0) return { handles: [], total, complete: true };

    await link
      .click({ timeout: timeLeft(deadline, 2_500) })
      .catch(async (error: unknown) => {
        if (!isTimeout(error)) throw error;
        await guard(true);
        throw new InstagramPageUnavailable("unavailable");
      });
    const dialog = page
      .getByRole("dialog")
      .filter({ has: page.getByText(followingTitle) })
      .first();
    await dialog
      .waitFor({ state: "visible", timeout: timeLeft(deadline, 3_500) })
      .catch(async (error: unknown) => {
        if (!isTimeout(error)) throw error;
        await guard(true);
        throw new InstagramPageUnavailable("unavailable");
      });
    const seen = new Set<string>();
    const firstRowsDeadline = Math.min(deadline, Date.now() + 4_000);
    let idleSince = 0;
    let previous = "";
    while (
      Date.now() + 80 < deadline &&
      seen.size < DISCOVERY_ROSTER_FOLLOWING_LIMIT
    ) {
      await guard(true);
      const snapshot = await observeFollowingViewport(dialog, deadline).catch(
        (error: unknown) => {
          if (!isTimeout(error)) throw error;
          return null;
        },
      );
      if (!snapshot) break;
      if (restricted) throw restricted;
      for (const handle of snapshot.handles) {
        if (seen.size >= DISCOVERY_ROSTER_FOLLOWING_LIMIT) break;
        if (normalizeInstagramHandle(handle) === handle && handle !== target)
          seen.add(handle);
      }
      if (total !== null && seen.size === total)
        return { handles: [...seen], total, complete: true };
      const explicitEmpty = snapshot.text
        .split("\n")
        .map((line) => line.trim())
        .some((line) => explicitEmptyList.test(line));
      if (total === null && seen.size === 0 && explicitEmpty)
        return { handles: [], total: 0, complete: true };
      if (!seen.size && !explicitEmpty && Date.now() < firstRowsDeadline) {
        // The dialog shell can render before the list. Keep checking access
        // walls while its first rows hydrate, before counting idle scrolls.
        await page.waitForTimeout(timeLeft(firstRowsDeadline, 180));
        continue;
      }
      const signature = `${snapshot.position}/${snapshot.height}/${seen.size}`;
      const now = Date.now();
      if (signature !== previous) idleSince = now;
      previous = signature;
      const idleLimit = snapshot.loading
        ? FOLLOWING_LOADING_IDLE_MS
        : snapshot.atBottom
          ? FOLLOWING_PAGE_IDLE_MS
          : FOLLOWING_SCROLL_IDLE_MS;
      if (
        (snapshot.reachedRecommendations && !snapshot.loading) ||
        now - idleSince >= idleLimit ||
        seen.size >= DISCOVERY_ROSTER_FOLLOWING_LIMIT
      )
        break;
      if (Date.now() + 80 >= deadline) break;
      if (!snapshot.atBottom && !snapshot.reachedRecommendations)
        if (
          !(await observeFollowingViewport(dialog, deadline, true).catch(
            (error: unknown) => {
              if (!isTimeout(error)) throw error;
              return null;
            },
          ))
        )
          break;
      await page.waitForTimeout(
        timeLeft(deadline, snapshot.atBottom ? 450 : 130),
      );
    }
    if (restricted) throw restricted;
    if (Date.now() + 40 < deadline) await guard(true);
    return { handles: [...seen], total, complete: false };
  } finally {
    page.off("response", watchNavigation);
    await page.close().catch(() => undefined);
  }
}
