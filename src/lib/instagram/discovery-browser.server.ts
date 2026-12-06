import {
  chromium,
  type BrowserContext,
  type Locator,
  type Page,
} from "playwright-core";
import { env } from "@/lib/env.server";
import {
  DISCOVERY_LIMIT,
  instagramImageUrl,
  instagramProfileUrl,
  readLabeledCount,
  readUiCount,
  type DiscoveryItem,
  type DiscoveryResult,
} from "./discovery";

type PageStatus = "ok" | "private" | "restricted" | "unavailable";
const instagram = "https://www.instagram.com";
const mediaPath = /^\/(?:[a-z0-9_.]+\/)?(p|reel)\/([\w-]+)\/?$/i;
const metricLabels = {
  likes: /likes?|좋아요/i,
  comments: /comments?|댓글/i,
  views: /plays?|views?|조회수?|재생/i,
};

export class InstagramPageUnavailable extends Error {
  constructor(readonly status: Exclude<PageStatus, "ok">) {
    super(status);
  }
}

async function openPublicPage(page: Page, url: string): Promise<void> {
  const response = await page.goto(url, {
    waitUntil: "domcontentloaded",
    timeout: 8_000,
  });
  if (response && [401, 403, 429].includes(response.status())) {
    throw new InstagramPageUnavailable("restricted");
  }
  if (!response?.ok()) throw new InstagramPageUnavailable("unavailable");
  await page
    .locator(
      'header, main a[href*="/p/"], main a[href*="/reel/"], form input[name="password"]',
    )
    .first()
    .waitFor({ state: "attached", timeout: 2_500 })
    .catch(() => undefined);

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
  const state = await page.locator("body").evaluate((body) => ({
    text: (body as HTMLElement).innerText.slice(0, 18_000),
    password: !!body.querySelector('form input[type="password"]'),
    modal: Array.from(body.querySelectorAll('[role="dialog"]'))
      .filter((dialog) => dialog.getBoundingClientRect().width > 0)
      .map((dialog) => dialog.textContent ?? "")
      .join("\n"),
  }));
  if (
    /this account is private|이 계정은 비공개|비공개 계정/i.test(state.text)
  ) {
    throw new InstagramPageUnavailable("private");
  }
  if (
    state.password ||
    /log in to (continue|see|view)|로그인하면.*볼 수|로그인하여|로그인이 필요/i.test(
      state.modal,
    ) ||
    /challenge required|confirm you.re human|try again later|로그인하여 계속/i.test(
      state.text,
    )
  ) {
    throw new InstagramPageUnavailable("restricted");
  }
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

async function readVisibleMetrics(anchor: Locator) {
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
    { timeout: 500 },
  );
  const read = (label: RegExp) => {
    for (const atom of entries.labels) {
      const labeledValue = readLabeledCount(atom.label, label);
      if (labeledValue !== null) return labeledValue;
      if (label.test(atom.label)) {
        const value = readUiCount(atom.text);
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

async function readGrid(page: Page, isReels: boolean, deadline: number) {
  const items = new Map<string, DiscoveryItem>();
  for (
    let pass = 0;
    pass < 4 && items.size < DISCOVERY_LIMIT && Date.now() < deadline;
    pass++
  ) {
    const hrefs = await page
      .locator("main a[href], article a[href]")
      .evaluateAll((links) =>
        links
          .map((link) => link.getAttribute("href"))
          .filter((href): href is string => href !== null),
      );
    for (const href of new Set(hrefs)) {
      if (items.size >= DISCOVERY_LIMIT || Date.now() >= deadline) break;
      const path = href.startsWith(`${instagram}/`)
        ? href.slice(instagram.length)
        : href;
      const match = mediaPath.exec(path.split(/[?#]/, 1)[0]);
      if (!match || items.has(match[2])) continue;
      const [, kind, id] = match;
      const reel = isReels || kind === "reel";
      const anchor = page.locator(`a[href=${JSON.stringify(href)}]`).first();
      const empty = {
        likes: null,
        comments: null,
        views: null,
        imageUrl: null,
      };
      const before = await readVisibleMetrics(anchor).catch(() => empty);
      const hovered = await anchor.hover({ timeout: 500 }).then(
        () => readVisibleMetrics(anchor).catch(() => empty),
        () => empty,
      );
      items.set(id, {
        id,
        kind: reel ? "reel" : "post",
        url: `${instagram}/${reel ? "reel" : "p"}/${id}/`,
        imageUrl: hovered.imageUrl ?? before.imageUrl,
        likes: hovered.likes ?? before.likes,
        comments: hovered.comments ?? before.comments,
        views: reel ? (hovered.views ?? before.views) : null,
      });
    }
    if (items.size === 0 || pass === 3 || items.size >= DISCOVERY_LIMIT) break;
    const previous = hrefs.length;
    await page.evaluate(() => window.scrollBy(0, window.innerHeight));
    await page
      .waitForFunction(
        (count) =>
          document.querySelectorAll("main a[href], article a[href]").length >
          count,
        previous,
        { timeout: 650 },
      )
      .catch(() => undefined);
  }
  return [...items.values()];
}

export async function readPublicInstagramPages(
  context: BrowserContext,
  username: string,
): Promise<DiscoveryResult> {
  const base = instagramProfileUrl(username);
  const deadline = Date.now() + 18_000;
  const [profilePage, reelsPage] = await Promise.all([
    context.newPage(),
    context.newPage(),
  ]);
  const [profile, reels] = await Promise.allSettled([
    openPublicPage(profilePage, base).then(async () => ({
      ...(await readProfile(profilePage)),
      items: await readGrid(profilePage, false, deadline),
    })),
    openPublicPage(reelsPage, `${base}reels/`).then(() =>
      readGrid(reelsPage, true, deadline),
    ),
  ]);
  if (profile.status === "rejected") throw profile.reason;
  const { items, ...counts } = profile.value;
  const reelItems = reels.status === "fulfilled" ? reels.value : [];
  if (
    !items.length &&
    !reelItems.length &&
    Object.values(counts).every((value) => value === null)
  ) {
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
    });
  }
  return {
    source: "browser",
    username,
    ...counts,
    items: [...merged.values()],
    reelsUnavailable: reels.status === "rejected",
  };
}

export async function discoverThroughBrowser(
  username: string,
): Promise<DiscoveryResult> {
  const endpoint = env("IG_DISCOVERY_BROWSER_CDP_URL");
  const browser = endpoint
    ? await chromium.connectOverCDP(endpoint, { timeout: 5_000 })
    : await chromium.launch({
        timeout: 5_000,
        executablePath: env("IG_DISCOVERY_CHROMIUM_PATH"),
      });
  try {
    const context = await browser.newContext({
      locale: "en-US",
      serviceWorkers: "block",
    });
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (
        url.protocol !== "https:" ||
        !/(^|\.)(instagram\.com|cdninstagram\.com|fbcdn\.net)$/.test(
          url.hostname,
        )
      ) {
        return route.abort();
      }
      return route.continue();
    });
    try {
      return await readPublicInstagramPages(context, username);
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
}
