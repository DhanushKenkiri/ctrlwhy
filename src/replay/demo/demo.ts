// `ctrlwhy demo`: a small shop with thirteen commits, one of which changed an answer. Made in a temporary folder, so there is
// something to look at and to break before anybody records an app of their own.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { git } from "../../core/git";
import { FOLDER } from "../store";
import RECORDING from "./recording.json";
import { HISTORY, type Step } from "./shop";

const DAY = 86_400_000;

/** What `git fast-import` reads: the whole history in one go instead of two dozen git commands. */
function stream(steps: Step[], recording: Record<string, string>, now: number): string {
  const out: string[] = [];
  const data = (s: string): string => `data ${Buffer.byteLength(s)}\n${s}\n`;
  for (const s of steps) {
    const who = `${s.who} <${s.who.toLowerCase()}@shop.example> ${Math.floor((now - s.days * DAY) / 1000)} +0000`;
    out.push(`commit refs/heads/main\nauthor ${who}\ncommitter ${who}\n${data(s.message)}`);
    const files = s.recorded ? { ...s.files, ...Object.fromEntries(Object.entries(recording).map(([k, v]) => [`${FOLDER}/${k}`, v])) } : s.files;
    for (const [f, text] of Object.entries(files)) out.push(`M 100644 inline ${f}\n${data(text)}`);
  }
  return out.join("") + "done\n";
}

export async function makeDemo(dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctrlwhy-demo-")), steps = HISTORY, recording = RECORDING as Record<string, string>): Promise<string> {
  await git(["init", "-q"], dir);
  await git(["symbolic-ref", "HEAD", "refs/heads/main"], dir);
  await git(["config", "core.autocrlf", "false"], dir);
  await git(["config", "commit.gpgsign", "false"], dir);
  await git(["fast-import", "--quiet", "--done"], dir, stream(steps, recording, Date.now()));
  await git(["reset", "-q", "--hard"], dir);
  return dir;
}
