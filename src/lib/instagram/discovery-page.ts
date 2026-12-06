import {
  errors,
  type BrowserContext,
  type Locator,
  type Page,
  type Request,
} from "playwright-core";
import {
  instagramImageUrl,
  instagramProfileUrl,
  readLabeledCount,
  readLabeledCountSample,
  readUiCount,
  type DiscoveryItem,
  type DiscoveryProgressListener,
  type DiscoveryResult,
} from "./discovery.ts";

type PageStatus = "ok" | "private" | "restricted" | "unavailable";
const instagram = "https://www.instagram.com";
const mediaPath = /^\/(?:[a-z0-9_.]+\/)?(p|reel)\/([\w-]+)\/?$/i;
const gridLinks = "main a[href], article a[href]";
const mediaLinks =
  'main a[href*="/p/"], main a[href*="/reel/"], article a[href*="/p/"], article a[href*="/reel/"]';
const gridSettleMs = 750;
const hoverSettleMs = 280;
const maxTileAttempts = 2;
const reelViewRetryBudgetMs = 360;
const maxReelViewRetries = 2;
const noPosts = /no posts yet|게시물 없음|게시물이 없습니다/i;
const noReels = /no reels yet|아직 릴스가 없|릴스가 없습니다/i;
const publicLimit = /log in to (see|view|load) more|더 보려면 로그인/i;
const metricLabels = {
  likes: /likes?|좋아요/i,
  comments: /comments?|댓글/i,
  views: /(?:plays?|views?)(?:\s+count)?|조회(?:\s*수)?|재생(?:\s*수)?/i,
};
const viewBadgeLabel =
  /^(?:(?:reel\s+)?(?:view|play)\s+count(?:\s+icon)?|views|plays|(?:조회|재생)\s*수(?:\s+아이콘)?)$/i;
const shortViewBadgeLabel = /^(?:view|play|조회|재생)$/i;
const viewCountLabel = new RegExp(
  String.raw`^(?:${metricLabels.views.source})(?:\s*[:：]?\s*\d[\d,.]*(?:\s*[kmb천만억])?)$|^\d[\d,.]*(?:\s*[kmb천만억])?\s*(?:${metricLabels.views.source})$`,
  "i",
);
const followerAmount = String.raw`\d+(?:,\d{3})*(?:\.(\d+))?\s*([kmb천만억])?`;
const followerName = /(?:followers?|팔로워)/i;
const labeledFollowerAmount = new RegExp(
  String.raw`^(?:${followerName.source}\s*[:：]?\s*${followerAmount}(?:명)?|${followerAmount}(?:명)?\s*${followerName.source})$`,
  "i",
);
const bareFollowerAmount = new RegExp(`^${followerAmount}$`, "i");
const followerUnits: Record<string, number> = {
  k: 1_000,
  m: 1_000_000,
  b: 1_000_000_000,
  천: 1_000,
  만: 10_000,
  억: 100_000_000,
};

type FollowerGateOutcome =
  | { outcome: "followers_unverified" }
  | { outcome: "below_follower_minimum"; followers: number };

export class InstagramFollowerGate extends Error {
  constructor(readonly result: FollowerGateOutcome) {
    super(result.outcome);
  }
}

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

class TransientTargetPage extends Error {}
const transientTransport =
  /\bnet::ERR_(?:TIMED_OUT|CONNECTION_TIMED_OUT|CONNECTION_RESET|CONNECTION_CLOSED|NETWORK_CHANGED)\b/;

function retryAfterMs(value: string | undefined) {
  const milliseconds =
    value && /^\d+$/.test(value)
      ? Number(value) * 1_000
      : value
        ? Date.parse(value) - Date.now()
        : undefined;
  return typeof milliseconds === "number" &&
    Number.isFinite(milliseconds) &&
    milliseconds > 0
    ? Math.min(milliseconds, 604_800_000)
    : undefined;
}

function transientProfileFailure(error: unknown) {
  return (
    error instanceof TransientTargetPage ||
    error instanceof errors.TimeoutError ||
    (error instanceof Error &&
      (transientTransport.test(error.message) ||
        /Execution context was destroyed, most likely because of a navigation/.test(
          error.message,
        )))
  );
}

async function openPublicPage(
  page: Page,
  url: string,
  deadline: number,
  targetProfile = false,
): Promise<void> {
  let failedTransport = false;
  let reportTransport = () => {};
  const transportObserved = new Promise<void>((resolve) => {
    reportTransport = resolve;
  });
  const context = page.context();
  const observeNavigationFailure = (request: Request) => {
    if (!request.isNavigationRequest() || request.url() !== url) return;
    try {
      if (
        request.frame() === page.mainFrame() &&
        transientTransport.test(request.failure()?.errorText ?? "")
      ) {
        failedTransport = true;
        reportTransport();
      }
    } catch {
      // Without a usable frame, the failed request cannot be attributed.
    }
  };
  if (targetProfile) context.on("requestfailed", observeNavigationFailure);
  let response;
  try {
    response = await page.goto(url, {
      waitUntil: "commit",
      timeout: timeLeft(deadline, 8_000),
    });
  } catch (error) {
    // Commit can report an interrupted navigation to Chrome's internal
    // error page before the underlying request-failed notification arrives.
    if (
      targetProfile &&
      !failedTransport &&
      error instanceof Error &&
      error.message.includes("chrome-error://chromewebdata/")
    )
      await Promise.race([
        transportObserved,
        page.waitForTimeout(timeLeft(deadline, 125)).catch(() => undefined),
      ]);
    if (failedTransport) throw new TransientTargetPage();
    throw error;
  } finally {
    if (targetProfile) context.off("requestfailed", observeNavigationFailure);
  }
  const status = response?.status();
  const headers = response?.headers();
  if (
    (status !== undefined && [401, 403, 429].includes(status)) ||
    headers?.["cf-mitigated"] === "challenge"
  ) {
    throw new InstagramPageUnavailable(
      "restricted",
      retryAfterMs(headers?.["retry-after"]),
    );
  }
  const retryableStatus =
    targetProfile &&
    status !== undefined &&
    status >= 500 &&
    status < 600 &&
    !retryAfterMs(headers?.["retry-after"]);
  assertPublicLocation(page, url);
  if (!response?.ok() && !retryableStatus)
    throw new InstagramPageUnavailable("unavailable");

  await page.locator("body").waitFor({
    state: "attached",
    timeout: timeLeft(deadline, 3_500),
  });
  if (retryableStatus) {
    const text = await assertPublicPage(page, url, deadline);
    // Some denial pages are delivered as a 5xx. Do not retry those or
    // a response whose operator requested a Retry-After above.
    if (
      /access denied|too many requests|verify (that )?you are human|just a moment/i.test(
        text,
      )
    )
      throw new InstagramPageUnavailable("restricted");
    throw new TransientTargetPage();
  }

  let markerTimeout: Error | undefined;
  try {
    await page
      .locator(
        'header, main a[href*="/p/"], main a[href*="/reel/"], [role="dialog"], form input[name="password"]',
      )
      .first()
      .waitFor({ state: "attached", timeout: timeLeft(deadline, 2_500) });
  } catch (error) {
    if (!(error instanceof errors.TimeoutError)) throw error;
    markerTimeout = error;
  }

  const text = await assertPublicPage(page, url, deadline);
  if (targetProfile && markerTimeout && !text.trim()) throw markerTimeout;
}

function assertPublicLocation(page: Page, url: string) {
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
}

async function assertPublicPage(page: Page, url: string, deadline: number) {
  assertPublicLocation(page, url);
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
    { timeout: timeLeft(deadline, 1_200) },
  );
  assertPublicLocation(page, url);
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

async function openTargetProfile(
  context: BrowserContext,
  url: string,
  deadline: number,
  onProgress?: DiscoveryProgressListener,
) {
  let page = await context.newPage();
  for (let attempt = 0; ; attempt++) {
    try {
      await openPublicPage(page, url, deadline, true);
      const profile = await readProfile(page);
      assertPublicLocation(page, url);
      return { page, profile };
    } catch (error) {
      if (!transientProfileFailure(error) || page.isClosed()) throw error;
      // A document may have appeared during a failed navigation. Check it
      // for an access wall before retrying an otherwise transient error.
      const current = page.url();
      if (current !== "about:blank" && !current.startsWith("chrome-error://")) {
        assertPublicLocation(page, url);
        try {
          await assertPublicPage(
            page,
            url,
            Math.min(deadline, Date.now() + 550),
          );
        } catch (guardError) {
          if (!transientProfileFailure(guardError) || page.isClosed())
            throw guardError;
        }
      }
      if (attempt > 0 || Date.now() + 900 >= deadline)
        throw new InstagramPageUnavailable("unavailable");
      // A failed Chromium navigation can still commit its internal error
      // document after goto rejects. It must not interrupt the retry.
      const failedPage = page;
      page = await context.newPage();
      await failedPage.close().catch(() => undefined);
      if (Date.now() + 900 >= deadline)
        throw new InstagramPageUnavailable("unavailable");
      onProgress?.({ stage: "profile", retrying: true });
    }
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
  const posts = readLabeledCountSample(text, /posts?|게시물/);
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
    mediaCount: posts?.count ?? null,
    totalApproximate: posts?.approximate ?? false,
  };
}

async function readFollowerEvidence(page: Page, deadline: number) {
  return page.locator("body").evaluate(
    (body, labeledAmount) => {
      const header =
        body.querySelector("main header") ?? body.querySelector("header");
      const main = body.querySelector("main");
      const labeled = new RegExp(labeledAmount, "i");
      const evidence = new Set<string>();
      const add = (value: string | null | undefined, bare = false) => {
        const text = value?.replace(/\s+/g, " ").trim();
        if (text && text.length <= 72 && (bare || labeled.test(text)))
          evidence.add(text);
      };
      const visible = (element: HTMLElement) => {
        const rect = element.getBoundingClientRect();
        if (!(
          rect.width &&
          rect.height &&
          rect.bottom > 0 &&
          rect.top < innerHeight
        ))
          return false;
        for (
          let node: HTMLElement | null = element;
          node;
          node = node.parentElement
        ) {
          const style = getComputedStyle(node);
          if (
            style.display === "none" ||
            style.visibility !== "visible" ||
            Number(style.opacity) === 0
          )
            return false;
          if (node === body) break;
        }
        return true;
      };
      const current = location.pathname.replace(/\/$/, "");
      for (const scope of [header, main]) {
        if (!scope) continue;
        for (const node of scope.querySelectorAll<HTMLElement>(
          'a, button, [role="link"], [role="button"], [title], [aria-label]',
        )) {
          if (
            node instanceof HTMLAnchorElement &&
            /^\/(?:[\w.]+\/)?(?:p|reel|reels)\//i.test(node.pathname)
          )
            continue;
          const text = node.innerText;
          const aria = node.getAttribute("aria-label");
          const title = node.getAttribute("title");
          const named = [text, aria, title].some((value) =>
            Boolean(value && labeled.test(value.replace(/\s+/g, " ").trim())),
          );
          const isCountControl =
            (node instanceof HTMLAnchorElement &&
              node.origin === location.origin &&
              node.pathname.replace(/\/$/, "") === `${current}/followers`) ||
            named;
          if (!isCountControl || !visible(node)) continue;
          add(title, true);
          for (const child of node.querySelectorAll<HTMLElement>("[title]"))
            if (visible(child)) add(child.title, true);
          add(aria);
          add(text, isCountControl);
        }
        // Outside a semantic header, only a whole labeled control/attribute
        // qualifies, never combined main text (which can contain creator bios).
        if (scope === header) add((header as HTMLElement).innerText);
        if (evidence.size) break;
      }
      return [...evidence];
    },
    labeledFollowerAmount.source,
    { timeout: timeLeft(deadline, 575) },
  );
}

function followerEvidence(text: string) {
  const amount = text
    .replace(followerName, "")
    .replace(/^\s*[:：]\s*/, "")
    .replace(/명\s*$/, "")
    .trim();
  const match = bareFollowerAmount.exec(amount);
  if (!match) return null;
  const [, decimals, suffix] = match;
  if (!suffix && decimals) return null;
  const count = readUiCount(amount);
  if (count === null) return null;
  return {
    count,
    step: suffix
      ? Math.max(
          1,
          Math.ceil(
            followerUnits[suffix.toLowerCase()] / 10 ** (decimals?.length ?? 0),
          ),
        )
      : 0,
  };
}

async function verifyFollowerMinimum(
  page: Page,
  url: string,
  deadline: number,
  minimum: number,
) {
  const verifyUntil = Math.min(deadline, Date.now() + 1_400);
  while (Date.now() + 35 < verifyUntil) {
    const values = await (async () => {
      await assertPublicPage(page, url, verifyUntil);
      return readFollowerEvidence(page, verifyUntil);
    })().catch((error: unknown) => {
      if (!(error instanceof errors.TimeoutError)) throw error;
      return [];
    });
    assertPublicLocation(page, url);
    const samples = values
      .map(followerEvidence)
      .filter((item) => item !== null);
    const exact = samples.filter(({ step }) => step === 0);
    const evidence = exact.length ? exact : samples;
    // Allow any common rounding direction, up to one displayed unit. If
    // that interval touches both sides (e.g. 5K), only exact data can decide.
    const pass =
      evidence.length &&
      evidence.every(
        ({ count, step }) => count - Math.max(0, step - 1) >= minimum,
      );
    const fail =
      evidence.length &&
      evidence.every(
        ({ count, step }) => count + Math.max(0, step - 1) < minimum,
      );
    if (pass || fail) {
      const { count } = evidence[0];
      if (pass) return count;
      throw new InstagramFollowerGate({
        outcome: "below_follower_minimum",
        followers: count,
      });
    }
    if (Date.now() + 35 < verifyUntil)
      await page.waitForTimeout(timeLeft(verifyUntil, 175));
  }
  throw new InstagramFollowerGate({ outcome: "followers_unverified" });
}

type DiscoveryAccountHealth =
  "ready" | "needs_login" | "restricted" | "account_not_eligible" | "offline";

export async function verifyDiscoveryAccount(
  context: BrowserContext,
  viewer: string,
  onFinalPage?: (page: Page, state: DiscoveryAccountHealth) => Promise<void>,
) {
  const cookies = await context.cookies(instagram);
  if (!cookies.some(({ name, value }) => name === "sessionid" && value))
    return "needs_login" as const;
  const page = await context.newPage();
  const deadline = Date.now() + 8_000;
  let state: DiscoveryAccountHealth = "offline";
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
        state = counts.following === 0 ? "ready" : "account_not_eligible";
        return state;
      }
    }
    state = "account_not_eligible";
    return state;
  } catch (error) {
    if (/^https:\/\/www\.instagram\.com\/accounts\/login\b/.test(page.url())) {
      state = "needs_login";
      return state;
    }
    if (error instanceof InstagramPageUnavailable) {
      state =
        error.status === "restricted" ? "restricted" : "account_not_eligible";
    }
    throw error;
  } finally {
    if (onFinalPage && state !== "offline") {
      await Promise.resolve()
        .then(() => onFinalPage(page, state))
        .catch(() => undefined);
    }
    await page.close().catch(() => undefined);
  }
}

const MAX_PREVIEW_JPEG_BYTES = 262_500; // 350,000 base64 characters.

async function captureDiscoveryBrowserPreview(
  page: Page,
  viewer: string,
): Promise<string | null> {
  const url = page.url();
  const location = new URL(url);
  const path = location.pathname.replace(/\/$/, "");
  if (
    location.origin !== instagram ||
    (path !== `/${viewer}` &&
      !/^\/(?:accounts\/(?:login|onetap|suspended|disabled)|challenge|checkpoint)(?:\/|$)/i.test(
        path,
      )) ||
    [
      ...location.searchParams.keys(),
      ...new URLSearchParams(location.hash.slice(1)).keys(),
    ].some((key) =>
      /^(?:access_token|id_token|refresh_token|sessionid|code|token)$/i.test(
        key,
      ),
    )
  )
    return null;
  const viewport = page.viewportSize();
  if (!viewport || viewport.width < viewport.height) return null;
  const deadline = Date.now() + 4_000;
  const mask = page.locator(
    'input, textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"], iframe, canvas, [aria-label*="QR code" i], img[alt*="QR code" i], img[src*="qrcode" i]',
  );
  for (const quality of [58, 35, 18]) {
    if (Date.now() >= deadline || page.url() !== url || page.isClosed()) break;
    const image = await page.screenshot({
      type: "jpeg",
      quality,
      fullPage: false,
      scale: "css",
      animations: "disabled",
      caret: "hide",
      mask: [mask],
      maskColor: "#171717",
      timeout: timeLeft(deadline, 2_000),
    });
    if (page.url() !== url) break;
    if (image.length <= MAX_PREVIEW_JPEG_BYTES) return image.toString("base64");
  }
  return null;
}

export async function inspectDiscoveryAccount(
  context: BrowserContext,
  viewer: string,
) {
  let image: string | null = null;
  let state: DiscoveryAccountHealth;
  try {
    state = await verifyDiscoveryAccount(context, viewer, async (page) => {
      image = await captureDiscoveryBrowserPreview(page, viewer);
    });
  } catch (error) {
    state =
      error instanceof InstagramPageUnavailable
        ? error.status === "restricted"
          ? "restricted"
          : "account_not_eligible"
        : "offline";
  }
  return { state, outcome: "browser_preview" as const, image };
}

async function readVisibleMetrics(
  anchor: Locator,
  deadline: number,
  allowBareReelViews = false,
) {
  const entries = await anchor.evaluate(
    (node, { metricPatterns, viewBadge, shortViewBadge, viewCount }) => {
      const anchor = node as HTMLElement;
      const tileShell = (maxDepth: number) => {
        // The visible overlay can be a sibling of the anchor or its wrapper.
        let shell = anchor;
        for (let depth = 0; depth < maxDepth; depth++) {
          const parent = shell.parentElement;
          if (
            !parent ||
            parent.matches("main, article, section") ||
            parent.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]')
              .length !== 1
          )
            break;
          shell = parent;
        }
        return shell;
      };
      const tile = tileShell(2);
      // Reel count badges may be positioned alongside a more deeply wrapped
      // link. Only explicit view labels may use this wider, single-tile shell.
      const viewTile = tileShell(4);
      const isPainted = (element: Element) => {
        for (let el: Element | null = element; el; el = el.parentElement) {
          const style = getComputedStyle(el);
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            style.visibility === "collapse" ||
            Number(style.opacity) === 0 ||
            style.contentVisibility === "hidden" ||
            style.clipPath === "inset(50%)"
          )
            return false;
        }
        return true;
      };
      const rectVisible = (rect: DOMRect) =>
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.top < innerHeight &&
        rect.right > 0 &&
        rect.left < innerWidth;
      const isVisible = (element: Element) =>
        isPainted(element) && rectVisible(element.getBoundingClientRect());
      const visibleText = (element: HTMLElement) => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        const chunks: string[] = [];
        for (let text = walker.nextNode(); text; text = walker.nextNode()) {
          const parent = text.parentElement;
          const value = text.textContent?.trim();
          if (!parent || !value || !isPainted(parent)) continue;
          range.selectNodeContents(text);
          if (rectVisible(range.getBoundingClientRect())) chunks.push(value);
        }
        return chunks.join(" ");
      };
      const patterns = metricPatterns.map(
        (pattern) => new RegExp(pattern, "i"),
      );
      const isViewBadge = new RegExp(viewBadge, "i");
      const isShortViewBadge = new RegExp(shortViewBadge, "i");
      const isViewCount = new RegExp(viewCount, "i");
      const atoms = [
        ...viewTile.querySelectorAll("[aria-label], [title], svg title"),
      ].flatMap((e) => {
        // An SVG title has no layout rect of its own. Its rendered icon does.
        const element = e.matches("svg title") ? e.closest("svg") : e;
        const label =
          e.getAttribute("aria-label") ??
          e.getAttribute("title") ??
          e.textContent ??
          "";
        const trimmed = label.trim();
        const metric = patterns.findIndex((pattern) => pattern.test(label));
        return element && metric !== -1 && isVisible(element)
          ? [{ element, label: trimmed, metric }]
          : [];
      });
      const labels = atoms.flatMap(({ element, label, metric }) => {
        const isView = metric === 2;
        const shortView = isView && isShortViewBadge.test(label);
        if (
          isView
            ? shortView
              ? !tile.contains(element) ||
                Boolean(element.closest('button, [role="button"]'))
              : !(isViewBadge.test(label) || isViewCount.test(label))
            : !tile.contains(element)
        )
          return [];
        const shell = isView && !shortView ? viewTile : tile;
        const candidates = new Set<string>();
        const sample = (other: Element | null) => {
          if (
            !(other instanceof HTMLElement) ||
            other === shell ||
            !isVisible(other) ||
            atoms.some(
              (atom) => atom.metric !== metric && other.contains(atom.element),
            )
          )
            return;
          const value = visibleText(other);
          if (value) candidates.add(value);
        };
        if (shortView) {
          // "Play" may be an action, not a count. Only accept an otherwise
          // bare number inside the icon's compact, non-interactive wrapper.
          const pill = element.parentElement;
          if (
            pill &&
            pill !== anchor &&
            !pill.querySelector('a[href], button, [role="button"]')
          )
            sample(pill);
          return [{ label, isView, candidates: [...candidates] }];
        }
        for (
          let node: Element | null = element, depth = 0;
          node && node !== shell && depth < 4;
          node = node.parentElement, depth++
        ) {
          sample(node);
          // A wrapper for another metric is not a sibling count.
          if (
            !atoms.some(
              (atom) =>
                atom.element !== element &&
                node!.contains(atom.element) &&
                atom.metric !== metric,
            )
          ) {
            sample(node.nextElementSibling);
            if (isView) sample(node.previousElementSibling);
          }
        }
        return [{ label, isView, candidates: [...candidates] }];
      });
      const rows = Array.from(tile.querySelectorAll('ul, [role="list"]'))
        .filter(isVisible)
        .map((el) =>
          Array.from(el.children).map((row) =>
            row instanceof HTMLElement && isVisible(row)
              ? visibleText(row)
              : "",
          ),
        );
      const image = anchor.querySelector<HTMLImageElement>("img");
      return {
        labels,
        rows,
        text: visibleText(tile),
        hovered: tile.matches(":hover"),
        image: image?.currentSrc || image?.src,
      };
    },
    {
      metricPatterns: Object.values(metricLabels).map(
        (pattern) => pattern.source,
      ),
      viewBadge: viewBadgeLabel.source,
      shortViewBadge: shortViewBadgeLabel.source,
      viewCount: viewCountLabel.source,
    },
    { timeout: timeLeft(deadline, 500) },
  );
  const read = (label: RegExp) => {
    for (const atom of entries.labels) {
      if (atom.isView) continue;
      const labeledValue = readLabeledCount(atom.label, label);
      if (labeledValue !== null) return labeledValue;
      if (label.test(atom.label)) {
        for (const candidate of atom.candidates) {
          const value = readUiCount(candidate);
          if (value !== null) return value;
        }
      }
    }
    return readLabeledCount(entries.text, label);
  };
  const readView = () => {
    for (const atom of entries.labels) {
      if (!atom.isView) continue;
      const labeledValue = readLabeledCount(atom.label, metricLabels.views);
      if (labeledValue !== null) return labeledValue;
      const visibleValues = new Set(
        atom.candidates.map(readUiCount).filter((value) => value !== null),
      );
      // Do not choose a bare number if several adjacent candidates disagree.
      if (visibleValues.size === 1) return [...visibleValues][0];
    }
    return readLabeledCount(entries.text, metricLabels.views);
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
    views:
      readView() ??
      (allowBareReelViews && !entries.hovered && entries.labels.length === 0
        ? readUiCount(entries.text)
        : null),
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
      const scroll = document.scrollingElement;
      const height = scroll?.scrollHeight ?? 0;
      return {
        links,
        height,
        atBottom:
          (scroll?.scrollTop ?? window.scrollY) + innerHeight >= height - 2,
      };
    },
    { selector: gridLinks, pattern: mediaPath.source },
  );
}

type VisibleMetrics = Awaited<ReturnType<typeof readVisibleMetrics>>;

function hasMetric(item: DiscoveryItem) {
  return item.likes !== null || item.comments !== null || item.views !== null;
}

function needsMetrics(item: DiscoveryItem, isReels: boolean) {
  return (
    item.likes === null ||
    item.comments === null ||
    (isReels && missingReelViews(item))
  );
}

function missingReelViews(item: DiscoveryItem) {
  return item.kind === "reel" && item.views === null;
}

function hasEngagementWithoutReelViews(item: DiscoveryItem) {
  return (
    missingReelViews(item) && item.likes !== null && item.comments !== null
  );
}

function fillVisibleMetrics(item: DiscoveryItem, metrics: VisibleMetrics) {
  const previous = [item.likes, item.comments, item.views];
  item.imageUrl = metrics.imageUrl ?? item.imageUrl;
  item.likes ??= metrics.likes;
  item.comments ??= metrics.comments;
  if (item.kind === "reel") item.views ??= metrics.views;
  return (
    previous[0] !== item.likes ||
    previous[1] !== item.comments ||
    previous[2] !== item.views
  );
}

async function readTile(
  page: Page,
  anchor: Locator,
  item: DiscoveryItem,
  deadline: number,
  isReels: boolean,
  retry: boolean,
) {
  const sample = async (until: number) => {
    const visible = await readVisibleMetrics(anchor, until, isReels).catch(
      () => null,
    );
    return visible ? fillVisibleMetrics(item, visible) : null;
  };
  await sample(deadline);
  if (!needsMetrics(item, isReels) || Date.now() >= deadline) return;

  if (retry) {
    // The idle Reel badge and the hover engagement overlay can be mutually
    // exclusive. Observe the resting badge before hovering the tile again.
    await page.mouse.move(0, 0).catch(() => undefined);
    if (isReels && missingReelViews(item) && Date.now() < deadline) {
      const restUntil = Math.min(deadline, Date.now() + 75);
      await sample(restUntil);
      if (missingReelViews(item) && Date.now() < restUntil) {
        await page.waitForTimeout(Math.max(0, restUntil - Date.now()));
        if (Date.now() < deadline) await sample(deadline);
      }
      if (!needsMetrics(item, isReels) || Date.now() >= deadline) return;
    }
  }

  // Hover at the actual hit-tested viewport point. Locator.hover can scroll a
  // partially visible tile into place, invalidating the current viewport scan.
  const point = await anchor
    .evaluate(
      (el) => {
        const rect = el.getBoundingClientRect();
        const left = Math.max(0, rect.left);
        const top = Math.max(0, rect.top);
        const right = Math.min(innerWidth, rect.right);
        const bottom = Math.min(innerHeight, rect.bottom);
        if (right <= left || bottom <= top) return null;
        const x = (left + right) / 2;
        const y = (top + bottom) / 2;
        return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
      },
      undefined,
      { timeout: timeLeft(deadline, 300) },
    )
    .catch(() => null);
  if (!point) return;
  const moved = await page.mouse.move(point.x, point.y).then(
    () => true,
    () => false,
  );
  if (!moved) return;

  let until = Math.min(deadline, Date.now() + hoverSettleMs);
  while (Date.now() < deadline) {
    // Read once more at the end of the wait. A CSS transition can paint
    // between the preceding poll and the deadline on the next frame.
    const gainedMetric = await sample(Math.min(deadline, until + 80));
    if (gainedMetric === null) return;
    if (!needsMetrics(item, isReels)) return;
    // Values usually arrive as one overlay. Give a late companion field a
    // short chance without waiting the full budget on a hidden field.
    if (gainedMetric)
      until = Math.min(
        until,
        Date.now() + (isReels && missingReelViews(item) ? 170 : 70),
      );
    const time = until - Date.now();
    if (time <= 0) return;
    await page.waitForTimeout(Math.min(45, time));
  }
}

type GridState = {
  items: Map<string, DiscoveryItem>;
  attempts: Map<string, number>;
};

function gridState(): GridState {
  return { items: new Map(), attempts: new Map() };
}

async function readGrid(
  page: Page,
  url: string,
  isReels: boolean,
  deadline: number,
  stopOnRestriction = false,
  state = gridState(),
  onItem?: (item: DiscoveryItem) => void,
  resumed = false,
) {
  const { items, attempts } = state;
  let settled = 0;
  let empty = false;
  const emptyNotice = isReels ? noReels : noPosts;
  await page.bringToFront();
  if (!resumed) {
    await page
      .locator(mediaLinks)
      .or(page.getByText(emptyNotice))
      .first()
      .waitFor({ state: "attached", timeout: timeLeft(deadline, 4_000) })
      .catch(() => undefined);
  }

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
      return {
        items: [...items.values()],
        complete: false,
        empty,
        canResume: false,
      };
    }
    empty = emptyNotice.test(text);
    const grid = await scanGrid(page);
    for (const link of grid.links) {
      const existing = items.get(link.id);
      if (existing) continue;
      const reel = isReels || link.kind === "reel";
      const item: DiscoveryItem = {
        id: link.id,
        kind: reel ? "reel" : "post",
        url: `${instagram}/${reel ? "reel" : "p"}/${link.id}/`,
        imageUrl: instagramImageUrl(link.image),
        likes: null,
        comments: null,
        views: null,
      };
      items.set(link.id, item);
      onItem?.(item);
    }
    if (isReels && Date.now() + 75 < deadline) {
      const visibleWithoutViews = grid.links
        .filter((link) => link.visible && missingReelViews(items.get(link.id)!))
        .slice(0, 24);
      if (visibleWithoutViews.length) {
        // Read the resting badges before any hover replaces them. Dispatch
        // the DOM reads together, without moving or scrolling between tiles.
        await page.mouse.move(0, 0).catch(() => undefined);
        const badgeDeadline = Math.min(deadline, Date.now() + 250);
        const views = await Promise.all(
          visibleWithoutViews.map((link) =>
            readVisibleMetrics(
              page
                .locator(`a[href=${JSON.stringify(link.href)}]:visible`)
                .first(),
              badgeDeadline,
              true,
            )
              .then((metrics) => metrics.views)
              .catch(() => null),
          ),
        );
        visibleWithoutViews.forEach((link, index) => {
          const item = items.get(link.id)!;
          if (item.views === null && views[index] !== null) {
            item.views = views[index];
            onItem?.(item);
          }
        });
      }
    }
    // Work through newly visible tiles before retrying partly measured ones.
    const retries: typeof grid.links = [];
    const reelViewRetries: typeof grid.links = [];
    for (const link of grid.links) {
      if (Date.now() >= deadline) break;
      if (!link.visible) continue;
      const item = items.get(link.id)!;
      const count = attempts.get(link.id) ?? 0;
      if (!needsMetrics(item, isReels) || count >= maxTileAttempts) continue;
      if (count) {
        (isReels && hasEngagementWithoutReelViews(item)
          ? reelViewRetries
          : retries
        ).push(link);
        continue;
      }
      attempts.set(link.id, 1);
      const anchor = page
        .locator(`a[href=${JSON.stringify(link.href)}]:visible`)
        .first();
      await readTile(page, anchor, item, deadline, isReels, false);
      onItem?.(item);
      if (isReels && hasEngagementWithoutReelViews(item))
        reelViewRetries.push(link);
    }
    // Try the still-visible Reels before scrolling them away, using only a
    // small share of the remaining grid budget and the same two-attempt cap.
    const now = Date.now();
    const viewRetryDeadline = Math.min(
      deadline,
      now + Math.min(reelViewRetryBudgetMs, Math.floor((deadline - now) / 5)),
    );
    for (const link of reelViewRetries.slice(0, maxReelViewRetries)) {
      if (Date.now() + 65 >= viewRetryDeadline) break;
      const item = items.get(link.id)!;
      if (
        !hasEngagementWithoutReelViews(item) ||
        (attempts.get(link.id) ?? 0) >= maxTileAttempts
      )
        continue;
      attempts.set(link.id, maxTileAttempts);
      const anchor = page
        .locator(`a[href=${JSON.stringify(link.href)}]:visible`)
        .first();
      await readTile(page, anchor, item, viewRetryDeadline, isReels, true);
      onItem?.(item);
    }
    for (const link of retries) {
      if (Date.now() >= deadline) break;
      const item = items.get(link.id)!;
      if (
        !needsMetrics(item, isReels) ||
        (attempts.get(link.id) ?? 0) >= maxTileAttempts
      )
        continue;
      attempts.set(link.id, maxTileAttempts);
      const anchor = page
        .locator(`a[href=${JSON.stringify(link.href)}]:visible`)
        .first();
      await readTile(page, anchor, item, deadline, isReels, true);
      onItem?.(item);
    }
    if (publicLimit.test(text))
      return {
        items: [...items.values()],
        complete: false,
        empty,
        canResume: false,
      };
    if (Date.now() >= deadline) break;
    if (settled >= 2 && grid.atBottom) {
      return {
        items: [...items.values()],
        complete: [...items.values()].every(hasMetric),
        empty,
        canResume: false,
      };
    }

    await page.evaluate(() =>
      window.scrollBy({
        top: Math.max(1, Math.floor(innerHeight * 0.82)),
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
  return {
    items: [...items.values()],
    complete: false,
    empty,
    canResume: true,
  };
}

async function settle<T>(
  run: () => Promise<T>,
): Promise<PromiseSettledResult<T>> {
  try {
    return { status: "fulfilled", value: await run() };
  } catch (reason) {
    return { status: "rejected", reason };
  }
}

function enforceAccess(
  result: PromiseSettledResult<unknown>,
  stopOnRestriction: boolean,
) {
  if (
    result.status === "rejected" &&
    result.reason instanceof InstagramPageUnavailable &&
    (result.reason.status === "private" ||
      (stopOnRestriction && result.reason.status === "restricted"))
  )
    throw result.reason;
}

export async function readPublicInstagramPages(
  context: BrowserContext,
  username: string,
  options?: {
    stopOnRestriction?: boolean;
    onProgress?: DiscoveryProgressListener;
    scanBudgetMs?: number;
    minimumFollowers?: number;
  },
): Promise<DiscoveryResult> {
  const base = instagramProfileUrl(username);
  const deadline = Date.now() + (options?.scanBudgetMs ?? 18_000);
  const stopOnRestriction = options?.stopOnRestriction ?? false;
  const onProgress = options?.onProgress;
  onProgress?.({ stage: "profile" });
  const { page: profilePage, profile: initial } = await openTargetProfile(
    context,
    base,
    deadline,
    onProgress,
  );
  const checkedFollowers =
    options?.minimumFollowers === undefined
      ? null
      : await verifyFollowerMinimum(
          profilePage,
          base,
          deadline,
          options.minimumFollowers,
        );
  const found = new Set<string>();
  const measured = new Set<string>();
  onProgress?.({
    stage: "collecting",
    found: 0,
    measured: 0,
    total: initial.mediaCount,
  });
  const onItem = onProgress
    ? (item: DiscoveryItem) => {
        const changed =
          !found.has(item.id) || (hasMetric(item) && !measured.has(item.id));
        found.add(item.id);
        if (hasMetric(item)) measured.add(item.id);
        if (changed)
          onProgress({
            stage: "collecting",
            found: found.size,
            measured: measured.size,
            total: initial.mediaCount,
          });
      }
    : undefined;

  // One active tab owns mouse input at a time. Save some of the shared
  // deadline for the separate Reels grid so a large Posts grid cannot starve it.
  const profileState = gridState();
  const reservedForReels = Math.min(
    20_000,
    Math.floor(Math.max(0, deadline - Date.now()) * 0.4),
  );
  let profile = await settle(() =>
    readGrid(
      profilePage,
      base,
      false,
      deadline - reservedForReels,
      stopOnRestriction,
      profileState,
      onItem,
    ),
  );
  enforceAccess(profile, stopOnRestriction);
  const reelsUrl = `${base}reels/`;
  const reels = await settle(async () => {
    const reelsPage = await context.newPage();
    await openPublicPage(reelsPage, reelsUrl, deadline);
    return readGrid(
      reelsPage,
      reelsUrl,
      true,
      deadline,
      stopOnRestriction,
      gridState(),
      onItem,
    );
  });
  enforceAccess(reels, stopOnRestriction);
  if (
    Date.now() + 1_000 < deadline &&
    profile.status === "fulfilled" &&
    profile.value.canResume
  ) {
    const continuation = await settle(() =>
      readGrid(
        profilePage,
        base,
        false,
        deadline,
        stopOnRestriction,
        profileState,
        onItem,
        true,
      ),
    );
    enforceAccess(continuation, stopOnRestriction);
    if (continuation.status === "fulfilled") profile = continuation;
  }
  const items = profile.status === "fulfilled" ? profile.value.items : [];
  const reelItems = reels.status === "fulfilled" ? reels.value.items : [];
  const refreshed =
    Date.now() < deadline
      ? await readProfile(profilePage).catch(() => null)
      : null;
  const mediaTotal =
    refreshed && refreshed.mediaCount !== null ? refreshed : initial;
  const counts = {
    followers: checkedFollowers ?? refreshed?.followers ?? initial.followers,
    following: refreshed?.following ?? initial.following,
    mediaCount: mediaTotal.mediaCount,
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
  const profileSample =
    profile.status === "fulfilled"
      ? {
          collected: items.length,
          analyzed: items.filter(({ id }) => {
            const item = merged.get(id);
            return (
              item &&
              [item.likes, item.comments, item.views].some(
                (metric) =>
                  metric !== null &&
                  Number.isSafeInteger(metric) &&
                  metric >= 0,
              )
            );
          }).length,
          totalApproximate: mediaTotal.totalApproximate,
        }
      : undefined;
  onProgress?.({
    stage: "summarizing",
    found: merged.size,
    measured: [...merged.values()].filter(hasMetric).length,
    total: counts.mediaCount,
  });
  return {
    source: "browser",
    username,
    ...counts,
    items: [...merged.values()],
    profileSample,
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
