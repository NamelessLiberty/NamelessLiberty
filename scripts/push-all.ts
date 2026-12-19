import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

interface RootConfig {
  apps?: Record<string, boolean | { enabled: boolean }>;
}

const ROOT_DIR = resolve(import.meta.dir, "..");
const CONFIG_PATH = resolve(ROOT_DIR, "namelessliberty.json");

function gitOut(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    ok: proc.exitCode === 0,
    out: proc.stdout.toString().trim(),
    err: proc.stderr.toString().trim(),
  };
}

function gitInherit(cwd: string, args: string[]): number {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "inherit",
    stderr: "inherit",
    stdin: "inherit",
  });
  return proc.exitCode;
}

async function main() {
  if (!existsSync(CONFIG_PATH)) {
    console.error("Missing namelessliberty.json");
    process.exit(1);
  }

  const config = JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) as RootConfig;
  const submodules = Object.keys(config.apps ?? {}).filter((name) =>
    existsSync(resolve(ROOT_DIR, name, ".git"))
  );

  const pending: { name: string; dir: string; dirty: boolean; ahead: number }[] = [];

  for (const name of submodules) {
    const dir = resolve(ROOT_DIR, name);
    const status = gitOut(dir, ["status", "--porcelain"]);
    const aheadRes = gitOut(dir, ["rev-list", "@{u}..HEAD", "--count"]);
    const dirty = status.out.length > 0;
    const ahead = aheadRes.ok ? Number(aheadRes.out) || 0 : 0;
    if (dirty || ahead > 0) {
      pending.push({ name, dir, dirty, ahead });
    }
  }

  if (pending.length === 0) {
    console.log("All submodules are clean and up to date with their remotes.");
  } else {
    console.log("\nSubmodules with changes or unpushed commits:");
    for (const item of pending) {
      const tags = [
        item.dirty ? "uncommitted changes" : null,
        item.ahead > 0 ? `${item.ahead} unpushed` : null,
      ]
        .filter(Boolean)
        .join(", ");
      console.log(`  - ${item.name} (${tags})`);
    }

    const selection = prompt(
      "\nSubmodules to push (all / comma-separated / none):",
      "all"
    )?.trim();

    if (selection && selection.toLowerCase() !== "none") {
      const chosen =
        selection.toLowerCase() === "all"
          ? pending
          : pending.filter((p) =>
              selection
                .split(",")
                .map((s) => s.trim().toLowerCase())
                .includes(p.name.toLowerCase())
            );

      if (chosen.length > 0) {
        const hasDirty = chosen.some((c) => c.dirty);
        let commitMsg = "chore: update app";
        if (hasDirty) {
          const msgInput = prompt("Commit message for dirty submodules:", commitMsg)?.trim();
          if (msgInput) commitMsg = msgInput;
        }

        const confirm = prompt(
          `Commit & push ${chosen.map((c) => c.name).join(", ")}? (y/N):`,
          "y"
        )?.trim();

        if (confirm?.toLowerCase() === "y") {
          for (const item of chosen) {
            console.log(`\n=== ${item.name} ===`);
            if (item.dirty) {
              if (gitInherit(item.dir, ["add", "-A"]) !== 0) process.exit(1);
              const diffCheck = gitOut(item.dir, ["diff", "--cached", "--quiet"]);
              if (!diffCheck.ok) {
                if (gitInherit(item.dir, ["commit", "-m", commitMsg]) !== 0) process.exit(1);
              }
            }
            if (gitInherit(item.dir, ["push"]) !== 0) {
              console.error(`Failed to push ${item.name}`);
              process.exit(1);
            }
          }
        }
      }
    }
  }

  const rootStatus = gitOut(ROOT_DIR, ["status", "--porcelain"]);
  const rootAheadRes = gitOut(ROOT_DIR, ["rev-list", "@{u}..HEAD", "--count"]);
  const rootAhead = rootAheadRes.ok ? Number(rootAheadRes.out) || 0 : 0;

  if (rootStatus.out.length > 0 || rootAhead > 0) {
    const confirmRoot = prompt(
      "\nRoot repo (NamelessLiberty) has updated pointers/changes. Commit & push root? (y/N):",
      "y"
    )?.trim();

    if (confirmRoot?.toLowerCase() === "y") {
      if (rootStatus.out.length > 0) {
        const rootMsg =
          prompt("Root commit message:", "chore: update submodule pointers")?.trim() ||
          "chore: update submodule pointers";
        if (gitInherit(ROOT_DIR, ["add", "."]) !== 0) process.exit(1);
        const diffCheck = gitOut(ROOT_DIR, ["diff", "--cached", "--quiet"]);
        if (!diffCheck.ok) {
          if (gitInherit(ROOT_DIR, ["commit", "-m", rootMsg]) !== 0) process.exit(1);
        }
      }
      if (gitInherit(ROOT_DIR, ["push"]) !== 0) process.exit(1);
    }
  } else {
    console.log("\nRoot repo (NamelessLiberty) is clean and up to date.");
  }

  console.log("\nDone!");
}

await main();
