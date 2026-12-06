import type { BrowserContext, Locator, Page } from "playwright-core";
import {
  instagramImageUrl,
  instagramProfileUrl,
  readLabeledCount,
  readUiCount,
  type DiscoveryItem,
  type DiscoveryResult,
} from "./discovery.ts";

type PageStatus = "ok" | "private" | "restricted" | "unavailable";
const instagram = "https://www.instagram.com";
const mediaPath = /^\/(?:[a-z0-9_.]+\/)?(p|reel)\/([\w-]+)\/?$/i;
const gridLinks = "main a[href], article a[href]";
const mediaLinks =
  'main a[href*="/p/"], main a[href*="/reel/"], article a[href*="/p/"], article a[href*="/reel/"]';
const gridSettleMs = 650;
const noPosts = /no posts yet|게시물 없음|게시물이 없습니다/i;
const noReels = /no reels yet|아직 릴스가 없|릴스가 없습니다/i;
const publicLimit = /log in to (see|view|load) more|더 보려면 로그인/i;
const metricLabels = {
  likes: /likes?|좋아요/i,
  comments: /comments?|댓글/i,
  views: /plays?|views?|조회수?|재생/i,
};

export class InstagramPageUnavailable extends Error {
  readonly status: Exclude<PageStatus, "ok">;
  readonly retryAfterMs?: number;

  constructor(status: Exclude<PageStatus, "ok">, retryAfterMs?: number) {
    super(status);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export async function configureDiscoveryNetwork(context: BrowserContext) {
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (
      route.request().resourceType() === "media" ||
      url.protocol !== "https:" ||
      !/(^|\.)(instagram\.com|cdninstagram\.com|fbcdn\.net)$/.test(url.hostname)
    )
      return route.abort();
    return route.continue();
  });
}

function timeLeft(deadline: number, maximum: number): number {
  return Math.max(1, Math.min(maximum, deadline - Date.now()));
}

async function openPublicPage(
  page: Page,
  url: string,
  deadline: number,
): Promise<void> {
  const response = await page.goto(url, {
    waitUntil: "domcontentloaded",
    timeout: timeLeft(deadline, 8_000),
  });
  if (response && [401, 403, 429].includes(response.status())) {
    const retry = response.headers()["retry-after"];
    const milliseconds =
      retry && /^\d+$/.test(retry)
        ? Number(retry) * 1_000
        : retry
          ? Date.parse(retry) - Date.now()
          : undefined;
    throw new InstagramPageUnavailable(
      "restricted",
      typeof milliseconds === "number" &&
        Number.isFinite(milliseconds) &&
        milliseconds > 0
        ? Math.min(milliseconds, 604_800_000)
        : undefined,
    );
  }
  if (!response?.ok()) throw new InstagramPageUnavailable("unavailable");
  await page
    .locator(
      'header, main a[href*="/p/"], main a[href*="/reel/"], form input[name="password"]',
    )
    .first()
    .waitFor({ state: "attached", timeout: timeLeft(deadline, 2_500) })
    .catch(() => undefined);

  await assertPublicPage(page, url, deadline);
}

async function assertPublicPage(page: Page, url: string, deadline: number) {
  const landed = new URL(page.url());
  if (
    landed.origin !== instagram ||
    /^\/(accounts|challenge|checkpoint)\b/.test(landed.pathname)
  ) {
    throw new InstagramPageUnavailable("restricted");
  }
  const requestedPath = new URL(url).pathname.replace(/\/$/, "");
  if (landed.pathname.replace(/\/$/, "") !== requestedPath) {
    throw new InstagramPageUnavailable("unavailable");
  }
  const state = await page.locator("body").evaluate(
    (body) => ({
      text: (body as HTMLElement).innerText.slice(0, 18_000),
      password: !!body.querySelector('form input[type="password"]'),
      modal: Array.from(body.querySelectorAll('[role="dialog"]'))
        .filter((dialog) => dialog.getBoundingClientRect().width > 0)
        .map((dialog) => dialog.textContent ?? "")
        .join("\n"),
    }),
    undefined,
    { timeout: timeLeft(deadline, 500) },
  );
  if (
    /this account is private|이 계정은 비공개|비공개 계정/i.test(state.text)
  ) {
    throw new InstagramPageUnavailable("private");
  }
  if (
    state.password ||
    /log in to (continue|see|view|instagram)|log in or sign up|로그인하면.*볼 수|로그인하여|로그인이 필요/i.test(
      state.modal,
    ) ||
    /challenge required|confirm you.re human|try again later|로그인하여 계속/i.test(
      state.text,
    )
  ) {
    throw new InstagramPageUnavailable("restricted");
  }
  return state.text;
}

async function readProfile(page: Page) {
  const profile = await page.evaluate(() => {
    const header = document.querySelector("main header, header");
    const stat = (suffix: string) => {
      const link = header?.querySelector<HTMLAnchorElement>(
        `a[href$="/${suffix}/"]`,
      );
      return {
        title:
          link?.querySelector("[title]")?.getAttribute("title") ?? link?.title,
        text: link?.innerText,
      };
    };
    return {
      followers: stat("followers"),
      following: stat("following"),
      header: header?.textContent ?? "",
      avatar: header?.querySelector<HTMLImageElement>("img")?.currentSrc,
      description:
        document
          .querySelector('meta[name="description"]')
          ?.getAttribute("content") ?? "",
    };
  });
  const text = `${profile.header}\n${profile.description}`;
  return {
    avatarUrl: instagramImageUrl(profile.avatar),
    followers:
      readUiCount(profile.followers.title) ??
      readLabeledCount(profile.followers.text ?? "", /followers?|팔로워/) ??
      readLabeledCount(text, /followers?|팔로워/),
    following:
      readUiCount(profile.following.title) ??
      readLabeledCount(profile.following.text ?? "", /following|팔로잉/) ??
      readLabeledCount(text, /following|팔로잉/),
    mediaCount: readLabeledCount(text, /posts?|게시물/),
  };
}

export async function verifyDiscoveryAccount(
  context: BrowserContext,
  viewer: string,
) {
  const cookies = await context.cookies(instagram);
  if (!cookies.some(({ name, value }) => name === "sessionid" && value))
    return "needs_login" as const;
  const page = await context.newPage();
  const deadline = Date.now() + 8_000;
  try {
    await openPublicPage(page, instagramProfileUrl(viewer), deadline);
    // An owner-only control proves that this is the signed-in profile.
    // With zero follows, it cannot read private posts as an approved follower.
    const ownership = page
      .locator('a[href="/accounts/edit/"]')
      .or(page.getByRole("button", { name: /^(edit profile|프로필 편집)$/i }))
      .or(page.getByRole("link", { name: /^(edit profile|프로필 편집)$/i }));
    await ownership
      .first()
      .waitFor({
        state: "visible",
        timeout: timeLeft(deadline, 3_000),
      })
      .catch(() => undefined);
    const counts = await readProfile(page);
    for (const control of await ownership.all()) {
      if (await control.isVisible()) {
        return counts.following === 0
          ? ("ready" as const)
          : ("account_not_eligible" as const);
      }
    }
    return "account_not_eligible" as const;
  } catch (error) {
    if (/^https:\/\/www\.instagram\.com\/accounts\/login\b/.test(page.url()))
      return "needs_login" as const;
    throw error;
  } finally {
    await page.close().catch(() => undefined);
  }
}

async function readVisibleMetrics(anchor: Locator, deadline: number) {
  const entries = await anchor.evaluate(
    (node) => {
      const anchor = node as HTMLElement;
      const parent = anchor.parentElement;
      // Some grids place the hover overlay next to the link in the same tile.
      const tile =
        parent &&
        parent.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]').length ===
          1
          ? parent
          : anchor;
      const isVisible = (element: Element) => {
        for (let el: Element | null = element; el; el = el.parentElement) {
          const style = getComputedStyle(el);
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            style.opacity === "0"
          )
            return false;
          if (el === tile) break;
        }
        return element.getBoundingClientRect().width > 0;
      };
      const labels = [
        ...tile.querySelectorAll("[aria-label], [title], svg title"),
      ]
        .filter(isVisible)
        .map((el) => ({
          label:
            el.getAttribute("aria-label") ??
            el.getAttribute("title") ??
            el.textContent ??
            "",
          text: el.parentElement?.innerText?.trim() ?? "",
          adjacentText:
            el.parentElement?.nextElementSibling instanceof HTMLElement &&
            isVisible(el.parentElement.nextElementSibling)
              ? el.parentElement.nextElementSibling.innerText.trim()
              : "",
        }));
      const rows = Array.from(tile.querySelectorAll("ul"))
        .filter(isVisible)
        .map((el) =>
          Array.from(el.children).map((row) =>
            (row as HTMLElement).innerText.trim(),
          ),
        );
      const image = anchor.querySelector<HTMLImageElement>("img");
      return {
        labels,
        rows,
        text: tile.innerText,
        image: image?.currentSrc || image?.src,
      };
    },
    undefined,
    { timeout: timeLeft(deadline, 500) },
  );
  const read = (label: RegExp) => {
    for (const atom of entries.labels) {
      const labeledValue = readLabeledCount(atom.label, label);
      if (labeledValue !== null) return labeledValue;
      if (label.test(atom.label)) {
        const value = readUiCount(atom.text) ?? readUiCount(atom.adjacentText);
        if (value !== null) return value;
      }
    }
    return readLabeledCount(entries.text, label);
  };
  // Instagram's two-item hover list is ordered likes, then comments.
  const pair = entries.rows.find(
    (row) =>
      row.length === 2 && row.every((value) => readUiCount(value) !== null),
  );
  return {
    imageUrl: instagramImageUrl(entries.image),
    likes: read(metricLabels.likes) ?? readUiCount(pair?.[0]),
    comments: read(metricLabels.comments) ?? readUiCount(pair?.[1]),
    views: read(metricLabels.views),
  };
}

async function scanGrid(page: Page) {
  return page.evaluate(
    ({ selector, pattern }) => {
      const pathPattern = new RegExp(pattern, "i");
      const links = [
        ...document.querySelectorAll<HTMLAnchorElement>(selector),
      ].flatMap((anchor) => {
        const media =
          anchor.origin === location.origin &&
          pathPattern.exec(anchor.pathname);
        const rect = anchor.getBoundingClientRect();
        if (
          !media ||
          !rect.width ||
          !rect.height ||
          getComputedStyle(anchor).visibility !== "visible"
        )
          return [];
        const image = anchor.querySelector("img");
        return [
          {
            id: media[2],
            kind: media[1].toLowerCase(),
            href: anchor.getAttribute("href")!,
            visible:
              rect.bottom > 0 &&
              rect.top < innerHeight &&
              rect.right > 0 &&
              rect.left < innerWidth,
            image: image?.currentSrc || image?.src,
          },
        ];
      });
      const height = document.scrollingElement?.scrollHeight ?? 0;
      return {
        links,
        height,
        atBottom: window.scrollY + innerHeight >= height - 2,
      };
    },
    { selector: gridLinks, pattern: mediaPath.source },
  );
}

async function readGrid(
  page: Page,
  url: string,
  isReels: boolean,
  deadline: number,
  stopOnRestriction = false,
) {
  const items = new Map<string, DiscoveryItem>();
  const inspected = new Set<string>();
  let settled = 0;
  let empty = false;
  const emptyNotice = isReels ? noReels : noPosts;
  await page
    .locator(mediaLinks)
    .or(page.getByText(emptyNotice))
    .first()
    .waitFor({ state: "attached", timeout: timeLeft(deadline, 4_000) })
    .catch(() => undefined);

  while (Date.now() < deadline) {
    let text: string;
    try {
      text = await assertPublicPage(page, url, deadline);
    } catch (error) {
      // Stop at an access wall and keep only what was already visible.
      // If the profile turns out to be private, return no content.
      if (
        !items.size ||
        (error instanceof InstagramPageUnavailable &&
          (error.status === "private" ||
            (stopOnRestriction && error.status === "restricted")))
      ) {
        throw error;
      }
      break;
    }
    empty = emptyNotice.test(text);
    const grid = await scanGrid(page);
    for (const link of grid.links) {
      const existing = items.get(link.id);
      const reel = isReels || link.kind === "reel" || existing?.kind === "reel";
      items.set(link.id, {
        id: link.id,
        kind: reel ? "reel" : "post",
        url: `${instagram}/${reel ? "reel" : "p"}/${link.id}/`,
        imageUrl: existing?.imageUrl ?? instagramImageUrl(link.image),
        likes: existing?.likes ?? null,
        comments: existing?.comments ?? null,
        views: existing?.views ?? null,
      });
    }
    for (const link of grid.links) {
      if (Date.now() >= deadline) break;
      if (!link.visible || inspected.has(link.id)) continue;
      const anchor = page
        .locator(`a[href=${JSON.stringify(link.href)}]:visible`)
        .first();
      const before = await readVisibleMetrics(anchor, deadline).catch(
        () => null,
      );
      const after =
        Date.now() < deadline
          ? await anchor.hover({ timeout: timeLeft(deadline, 500) }).then(
              () => readVisibleMetrics(anchor, deadline).catch(() => null),
              () => null,
            )
          : null;
      const item = items.get(link.id)!;
      if (before || after) inspected.add(link.id);
      item.imageUrl = after?.imageUrl ?? before?.imageUrl ?? item.imageUrl;
      item.likes = after?.likes ?? before?.likes ?? item.likes;
      item.comments = after?.comments ?? before?.comments ?? item.comments;
      if (item.kind === "reel")
        item.views = after?.views ?? before?.views ?? item.views;
    }
    if (Date.now() >= deadline || publicLimit.test(text)) break;
    if (settled >= 2 && grid.atBottom) {
      return {
        items: [...items.values()],
        complete: inspected.size === items.size,
        empty,
      };
    }

    await page.evaluate(() =>
      window.scrollBy({
        top: Math.max(1, Math.floor(innerHeight * 0.8)),
        behavior: "instant",
      }),
    );
    if (!grid.atBottom && grid.links.length) {
      settled = 0;
      continue;
    }
    const changed = await page
      .waitForFunction(
        ({ selector, pattern, height, hrefs }) => {
          const pathPattern = new RegExp(pattern, "i");
          if (document.scrollingElement?.scrollHeight !== height) return true;
          const current = [
            ...document.querySelectorAll<HTMLAnchorElement>(selector),
          ]
            .filter((link) => {
              const rect = link.getBoundingClientRect();
              return (
                link.origin === location.origin &&
                pathPattern.test(link.pathname) &&
                rect.width &&
                rect.height &&
                getComputedStyle(link).visibility === "visible"
              );
            })
            .map((link) => link.getAttribute("href"));
          return (
            current.length !== hrefs.length ||
            current.some((href, index) => href !== hrefs[index])
          );
        },
        {
          selector: gridLinks,
          pattern: mediaPath.source,
          height: grid.height,
          hrefs: grid.links.map((link) => link.href),
        },
        { timeout: timeLeft(deadline, gridSettleMs) },
      )
      .then(
        (handle) => handle.dispose().then(() => true),
        () => false,
      );
    settled = changed ? 0 : settled + 1;
  }
  return { items: [...items.values()], complete: false, empty };
}

export async function readPublicInstagramPages(
  context: BrowserContext,
  username: string,
  options?: { stopOnRestriction: boolean },
): Promise<DiscoveryResult> {
  const base = instagramProfileUrl(username);
  const deadline = Date.now() + 18_000;
  const [profilePage, reelsPage] = await Promise.all([
    context.newPage(),
    context.newPage(),
  ]);
  await openPublicPage(profilePage, base, deadline);
  const initial = await readProfile(profilePage);
  const reelsUrl = `${base}reels/`;
  const [profile, reels] = await Promise.allSettled([
    readGrid(profilePage, base, false, deadline, options?.stopOnRestriction),
    openPublicPage(reelsPage, reelsUrl, deadline).then(() =>
      readGrid(reelsPage, reelsUrl, true, deadline, options?.stopOnRestriction),
    ),
  ]);
  if (options?.stopOnRestriction) {
    for (const outcome of [profile, reels]) {
      if (
        outcome.status === "rejected" &&
        outcome.reason instanceof InstagramPageUnavailable &&
        outcome.reason.status === "restricted"
      )
        throw outcome.reason;
    }
  }
  if (
    profile.status === "rejected" &&
    profile.reason instanceof InstagramPageUnavailable &&
    profile.reason.status === "private"
  )
    throw profile.reason;
  const items = profile.status === "fulfilled" ? profile.value.items : [];
  const reelItems = reels.status === "fulfilled" ? reels.value.items : [];
  const refreshed =
    Date.now() < deadline
      ? await readProfile(profilePage).catch(() => null)
      : null;
  const counts = {
    followers: refreshed?.followers ?? initial.followers,
    following: refreshed?.following ?? initial.following,
    mediaCount: refreshed?.mediaCount ?? initial.mediaCount,
    avatarUrl: refreshed?.avatarUrl ?? initial.avatarUrl,
  };
  if (
    !items.length &&
    !reelItems.length &&
    counts.followers === null &&
    counts.following === null &&
    counts.mediaCount === null
  ) {
    if (profile.status === "rejected") throw profile.reason;
    throw new InstagramPageUnavailable("unavailable");
  }
  const merged = new Map(items.map((item) => [item.id, item]));
  for (const reel of reelItems) {
    const existing = merged.get(reel.id);
    merged.set(reel.id, {
      ...reel,
      imageUrl: reel.imageUrl ?? existing?.imageUrl ?? null,
      likes: reel.likes ?? existing?.likes ?? null,
      comments: reel.comments ?? existing?.comments ?? null,
      views: reel.views ?? existing?.views ?? null,
    });
  }
  const reelsAvailable =
    reels.status === "fulfilled" &&
    (reelItems.length > 0 || reels.value.empty || counts.mediaCount === 0);
  const postCountReached =
    counts.mediaCount === null
      ? profile.status === "fulfilled" &&
        profile.value.empty &&
        merged.size === 0
      : merged.size >= counts.mediaCount;
  return {
    source: "browser",
    username,
    ...counts,
    items: [...merged.values()],
    reelsUnavailable: !reelsAvailable,
    coverage:
      profile.status === "fulfilled" &&
      profile.value.complete &&
      reelsAvailable &&
      reels.value.complete &&
      postCountReached
        ? "complete"
        : "partial",
  };
}
