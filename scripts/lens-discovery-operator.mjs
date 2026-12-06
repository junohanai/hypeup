import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// This tool is for an authenticated operator on their Mac, never a deployment.
const batch = process.argv[2] === "--batch";
const NAME = batch ? "lens-ig-batch-worker" : "lens-ig-worker";
const SCOPE = ["--scope", "junoai1707", "--project", "hypeupinsta"];
const IMAGE = "vercel-labs/screen-relay/sandbox-desktop:0.1.3";
const VERSION = "1.65.1";
const WORKER = "/vercel/sandbox/lens-worker";
const PROFILE = "/vercel/sandbox/lens-chrome-profile";
const PORT = "8080";
const CDP_PORT = "9222";
const LOGIN_URL = "https://www.instagram.com/accounts/login/";
const CLI = process.env.LENS_SANDBOX_CLI || "sandbox";

function run(
  label,
  file,
  args,
  { timeout = 60_000, allowFailure = false } = {},
) {
  // Some Sandbox commands echo their arguments. Keep all command output
  // private, including output from 'domain', 'copy', and the browser opener.
  const result = spawnSync(file, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: "1" },
  });
  if (result.error?.code === "ENOENT") {
    throw new Error(
      file === CLI
        ? "Vercel Sandbox CLI 4.12 이상이 필요합니다."
        : `${label}에 필요한 프로그램이 없습니다.`,
    );
  }
  if (!allowFailure && result.status !== 0) {
    throw new Error(
      `${label} 실패 (${result.error?.code ?? result.status ?? "중단"}).`,
    );
  }
  return result;
}

function cli(label, action, options = {}) {
  return run(label, CLI, [...action, ...SCOPE], options);
}

function remote(label, args, { seconds = 30, allowFailure = false } = {}) {
  return run(
    label,
    CLI,
    ["exec", ...SCOPE, "--timeout", `${seconds}s`, NAME, "--", ...args],
    { timeout: (seconds + 30) * 1000, allowFailure },
  );
}

function state() {
  const { stdout } = cli("워커 조회", ["list", "--all", "--name-prefix", NAME]);
  return (
    stdout
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .find(([name]) => name === NAME)?.[1]
      ?.toLowerCase() ?? null
  );
}

function setPorts(open) {
  cli(open ? "로그인 화면 열기" : "공개 포트 해제", [
    "config",
    "ports",
    NAME,
    ...(open ? ["-p", PORT] : []),
  ]);
}

function stop() {
  cli("워커 스냅샷 저장", ["stop", NAME], { timeout: 120_000 });
}

const probe = `
  (async () => {
    const browser = await require(process.argv[1]).chromium.launch({
      headless: false, timeout: 15000,
    });
    try {
      const page = await browser.newPage();
      await page.goto("about:blank");
    } finally {
      await browser.close();
    }
  })().catch(() => process.exitCode = 1);
`;

function verify(label, allowFailure = false) {
  return remote(
    label,
    [
      "xvfb-run",
      "-a",
      "node",
      "-e",
      probe,
      `${WORKER}/node_modules/playwright`,
    ],
    {
      seconds: 35,
      allowFailure,
    },
  );
}

function prepare() {
  const initial = state();
  if (initial && initial !== "stopped" && initial !== "running") {
    throw new Error("워커의 현재 작업이 끝난 다음 다시 준비해 주세요.");
  }
  if (initial === "running") {
    verify("이미 실행 중인 워커 점검");
    console.info(
      "기존 워커가 준비되어 있습니다. 실행 중인 세션은 그대로 두었습니다.",
    );
    return;
  }
  if (!initial) {
    cli("워커 만들기", [
      "create",
      "--name",
      NAME,
      "--image",
      IMAGE,
      "--timeout",
      "10m",
      "--vcpus",
      "1",
      "--keep-last-snapshots",
      "1",
    ]);
  }
  console.info("워커에서 브라우저와 화면 구성 요소를 확인합니다.");
  let verified = false;
  try {
    remote(
      "브라우저 준비",
      [
        "bash",
        "-euc",
        `
      umask 077
      target="$1"
      version="$2"
      mkdir -p "$target"
      command -v screen-relay >/dev/null
      if ! command -v xvfb-run >/dev/null || ! command -v xauth >/dev/null; then
        sudo apt-get update -qq
        sudo apt-get install -y -qq xvfb xauth
      fi
      if ! node -e 'process.exit(require(process.argv[1]).version === process.argv[2] ? 0 : 1)' "$target/node_modules/playwright/package.json" "$version" 2>/dev/null; then
        npm install --prefix "$target" --no-audit --no-fund --save-exact "playwright@$version"
      fi
      if ! node -e 'const fs = require("node:fs"); process.exit(fs.existsSync(require(process.argv[1]).chromium.executablePath()) ? 0 : 1)' "$target/node_modules/playwright"; then
        "$target/node_modules/.bin/playwright" install chromium
      fi
    `,
        "lens-prepare",
        WORKER,
        VERSION,
      ],
      { seconds: 300 },
    );
    if (verify("브라우저 첫 점검", true).status !== 0) {
      remote(
        "Chromium 시스템 패키지 준비",
        [`${WORKER}/node_modules/.bin/playwright`, "install-deps", "chromium"],
        { seconds: 240 },
      );
      verify("브라우저 최종 점검");
    }
    verified = true;
  } finally {
    // Stop only the VM this call started, never an existing live worker.
    stop();
    if (!verified)
      console.error("준비 확인을 완료하지 못해 워커를 중지했습니다.");
  }
  console.info("브라우저 점검을 마쳤고 비공개 워커를 저장했습니다.");
}

function relayDomain(stdout) {
  const match = stdout.match(/https:\/\/[a-z\d-]+\.vercel\.run\/?/i);
  if (!match) throw new Error("로그인 화면 주소를 확인하지 못했습니다.");
  return new URL(match[0]);
}

function relayLink(output, domain) {
  for (const match of output.matchAll(/https:\/\/[^\s"'<>]+/g)) {
    let url;
    try {
      url = new URL(match[0]);
    } catch {
      continue;
    }
    const token = new URLSearchParams(url.hash.slice(1)).get("token");
    if (
      url.origin === domain.origin &&
      url.pathname === "/" &&
      !url.search &&
      token
    ) {
      return url.href;
    }
  }
  throw new Error("로그인 화면의 비공개 링크를 확인하지 못했습니다.");
}

function login() {
  if (process.platform !== "darwin")
    throw new Error("운영자 Mac에서만 로그인 화면을 엽니다.");
  // Check for the right CLI before waking the VM or publishing a port.
  cli("Sandbox CLI 점검", ["domain", "--help"]);
  if (state() !== "stopped") {
    throw new Error("로그인을 열려면 준비된 워커가 중지되어 있어야 합니다.");
  }
  const scratch = mkdtempSync(join(tmpdir(), "lens-worker-relay-"));
  const remoteFile = `${WORKER}/.relay-${randomBytes(16).toString("hex")}`;
  const localFile = join(scratch, "viewer");
  let opened = false;
  let relayStarted = false;
  let woke = false;
  try {
    woke = true;
    remote("브라우저 준비 확인", [
      "test",
      "-x",
      `${WORKER}/node_modules/.bin/playwright`,
    ]);
    setPorts(true);
    const domain = relayDomain(
      cli("로그인 화면 주소 확인", ["domain", NAME, PORT]).stdout,
    );
    remote("인증된 화면 시작", [
      "bash",
      "-euc",
      `
      umask 077
      screen-relay up -d --public "$1" >"$2" 2>&1
    `,
      "lens-relay",
      domain.origin,
      remoteFile,
    ]);
    relayStarted = true;
    cli("비공개 화면 연결", ["copy", `${NAME}:${remoteFile}`, localFile]);
    const link = relayLink(readFileSync(localFile, "utf8"), domain);
    remote("임시 연결 정보 제거", ["rm", "-f", remoteFile]);
    rmSync(localFile, { force: true });
    remote("Instagram 로그인 화면 시작", [
      "bash",
      "-euc",
      `
      umask 077
      mkdir -p "$1/Default"
      chmod 700 "$1"
      if [ ! -e "$1/Default/Preferences" ]; then
        printf "%s\\n" '{"credentials_enable_service":false,"profile":{"password_manager_enabled":false}}' >"$1/Default/Preferences"
      fi
      chrome=$(node -e 'process.stdout.write(require(process.argv[1]).chromium.executablePath())' "$2")
      screen-relay run -- "$chrome" --no-first-run --no-default-browser-check --disable-sync \\
        --no-sandbox --password-store=basic --user-data-dir="$1" --remote-debugging-address=127.0.0.1 \\
        --remote-debugging-port="$3" "$4"
      for attempt in 1 2 3 4 5 6 7 8 9 10; do
        curl --silent --fail --max-time 1 "http://127.0.0.1:$3/json/version" >/dev/null && exit 0
        sleep 1
      done
      exit 1
    `,
      "lens-login",
      PROFILE,
      `${WORKER}/node_modules/playwright`,
      CDP_PORT,
      LOGIN_URL,
    ]);
    // Never return the URL in stdout or stderr.
    run("Mac Chrome에서 로그인 열기", "/usr/bin/open", [
      "-a",
      "Google Chrome",
      link,
    ]);
    opened = true;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    if (woke && !opened) {
      try {
        remote("임시 연결 정보 제거", ["rm", "-f", remoteFile], {
          allowFailure: true,
        });
      } catch {
        // Continue to revoke the route and stop the session.
      }
      if (relayStarted) {
        try {
          remote("로그인 화면 종료", ["screen-relay", "down"]);
        } catch {
          // Port removal still cuts access if the daemon does not stop.
        }
      }
      try {
        setPorts(false);
      } finally {
        stop();
      }
    }
  }
  console.info("Mac Chrome에 Instagram 로그인 화면을 열었습니다.");
}

function seal() {
  const current = state();
  if (!current) throw new Error("저장할 워커가 없습니다.");
  const problems = [];
  const attempt = (action) => {
    try {
      action();
    } catch (error) {
      problems.push(error.message);
    }
  };
  if (current === "running") {
    attempt(() =>
      remote("Chrome 정상 종료", [
        "node",
        "-e",
        `
      const { setTimeout: wait } = require("node:timers/promises");
      const { execFileSync } = require("node:child_process");
      const url = "http://127.0.0.1:" + process.argv[2];
      const flag = "--user-data-dir=" + process.argv[3];
      const chromeRunning = () => execFileSync("ps", ["-eo", "args="], { encoding: "utf8" })
        .split("\\n").some((line) => line.includes("/chrome ") && line.split(/\\s+/).includes(flag));
      const cdpRunning = async () => {
        try { return (await fetch(url + "/json/version", { signal: AbortSignal.timeout(800) })).ok; }
        catch { return false; }
      };
      (async () => {
        if (await cdpRunning()) {
          const browser = await require(process.argv[1]).chromium.connectOverCDP(url, { timeout: 3500 });
          const session = await browser.newBrowserCDPSession();
          await session.send("Browser.close").catch(() => {});
        }
        for (let index = 0; index < 20; index += 1) {
          if (!await cdpRunning() && !chromeRunning()) return;
          await wait(350);
        }
        process.exitCode = 1;
      })().catch(() => process.exitCode = 1);
    `,
        `${WORKER}/node_modules/playwright`,
        CDP_PORT,
        PROFILE,
      ]),
    );
    attempt(() => remote("로그인 화면 종료", ["screen-relay", "down"]));
  }
  attempt(() => setPorts(false));
  if (current !== "stopped") attempt(stop);
  if (problems.length) throw new Error(problems.join(" "));
  console.info("로그인 화면을 닫고 비공개 워커를 저장했습니다.");
}

const actions = { prepare, login, seal };
const verb = process.argv[batch ? 3 : 2];
if (process.argv.length !== (batch ? 4 : 3) || !Object.hasOwn(actions, verb)) {
  console.error(
    "사용법  node scripts/lens-discovery-operator.mjs [--batch] prepare|login|seal",
  );
  process.exitCode = 2;
} else {
  try {
    actions[verb]();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
