// routing-floors.mjs — where a local pi run's routing floors come from (#238).
//
// A local run (run-local.mjs, dispatch.mjs --reviewer pi) writes routing floors
// into its private pi config (pi-sandbox.mjs). They come from the first of:
//
//   1. MODELS_CONFIG                         the environment, as the action's input
//   2. the preset's models_config            run-local --preset / BPR_PRESET
//   3. the user file                         $XDG_CONFIG_HOME/blind-peer-review/models.json
//                                            (default ~/.config/blind-peer-review/models.json)
//
// The first that is set wins whole; they are not merged, as in the action.
//
// Never from the repo under review. A branch must not be able to weaken the
// routing of its own review, which is the same rule dispatch.mjs applies to a
// `command`. A repo's .blind-peer-review/models.json is ignored with a warning,
// and a user file that resolves inside the repo is refused.
//
// The user file fails closed: it goes through validateModelsConfig (the
// action's allowlist), and it must be a regular file (a symlink is checked at
// its target) that is not group- or world-writable and is owned by this user
// or root. Anyone else who can write it could weaken the floors. On Windows
// the mode and owner checks are skipped: fstat reports every file as 0666 and
// there is no POSIX uid, so they would refuse every file (ACLs are not read).
//
// A user file that exists but is not in effect (MODELS_CONFIG or a preset
// wins) is warned about, never read: the floors the user sees in it may be
// stricter than the ones applied.

import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

import { overriddenModelIds, validateModelsConfig } from "./models-config.mjs";

export const REPO_FLOORS_FILE = join(".blind-peer-review", "models.json");

/** The user floors file. A relative XDG_CONFIG_HOME is ignored, as the XDG spec says. */
export function userFloorsPath(env = process.env) {
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && isAbsolute(xdg) ? xdg : join(env.HOME || homedir(), ".config");
  return join(base, "blind-peer-review", "models.json");
}

/**
 * Read and check the user floors file. Missing is fine (null). Anything else
 * that is wrong with it throws, with the path in the message.
 * @returns {null | {path: string, target: string, raw: string}}
 */
export function readUserFloors(path, { uid = process.getuid?.(), home, platform = process.platform, allowUnchecked = false } = {}) {
  let link;
  try { link = lstatSync(path); }
  catch (e) {
    if (e.code === "ENOENT") return null;
    throw new Error(`routing floors file ${path} cannot be read (${e.code || e.message})`);
  }
  let target = path;
  if (link.isSymbolicLink()) {
    try { target = realpathSync(path); }
    catch (e) { throw new Error(`routing floors file ${path} is a symlink whose target cannot be read (${e.code || e.message})`); }
  }
  // A FIFO, socket or device must be refused before it is opened: opening a
  // FIFO with no writer blocks, and the run would hang with no output.
  let pre;
  try { pre = lstatSync(target); }
  catch (e) { throw new Error(`routing floors file ${path} cannot be read (${e.code || e.message})`); }
  const what0 = target === path ? path : `${path} (-> ${target})`;
  if (!pre.isFile()) throw new Error(`routing floors file ${what0} is not a regular file`);
  // Check what is actually read: open first, then fstat the open file.
  // O_NONBLOCK as well, so a FIFO swapped in after the lstat cannot block.
  let fd;
  try { fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0)); }
  catch (e) { throw new Error(`routing floors file ${path} cannot be opened (${e.code || e.message})`); }
  let raw;
  try {
    const st = fstatSync(fd);
    const what = target === path ? path : `${path} (-> ${target})`;
    if (!st.isFile()) throw new Error(`routing floors file ${what} is not a regular file`);
    const posix = platform !== "win32";
    // On Windows neither check can be made (fstat reports 0666, there is no
    // uid, and ACLs are not read), so the file is refused unless the user
    // opts in: an unchecked file that someone else can write could weaken
    // the floors. Safe by default.
    if (!posix && !allowUnchecked) {
      throw new Error(`routing floors file ${what}: its write permissions cannot be checked on Windows (ACLs are not read), ` +
        `so it is refused. If only you can write it, set BPR_ALLOW_UNCHECKED_FLOORS_FILE=1 to use it, or set MODELS_CONFIG instead.`);
    }
    if (posix && st.mode & 0o022) {
      throw new Error(`routing floors file ${what} is group- or world-writable (mode ${(st.mode & 0o777).toString(8).padStart(4, "0")}): ` +
        `anyone else who can write it could weaken your routing floors. Run: chmod go-w ${target}`);
    }
    if (posix && uid !== undefined && st.uid !== uid && st.uid !== 0) {
      throw new Error(`routing floors file ${what} is owned by uid ${st.uid}, not by you (uid ${uid}) or root`);
    }
    raw = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  try { validateModelsConfig(raw); }
  catch (e) { throw new Error(`routing floors file ${path}: ${e.message}`); }
  const warnings = platform === "win32"
    ? [`routing floors file ${path}: its write permissions were not checked (Windows; ACLs are not read), ` +
        `used because BPR_ALLOW_UNCHECKED_FLOORS_FILE=1. Make sure only you can write it: anyone who can could weaken your routing floors.`]
    : parentWarnings(path, home);
  return { path, target, raw, warnings };
}

/**
 * Warnings for the directories above the user file that anyone can write:
 * anyone who can write one can delete or replace the file, and a missing file
 * means no floors. Only world-writable directories are warned about. A
 * group-writable one is the norm (~/.config is 0775 under umask 002, with a
 * private group of one), and whether a group has other members cannot be
 * checked portably (NSS, LDAP, directory services), so it is not flagged. Walked from the file's directory up to $HOME
 * (inclusive) when the file is under it, else up to its XDG base. Above that
 * (the temp root, /home) is not the user's to fix. A warning, not a failure,
 * because the file itself has passed every check.
 */
export function parentWarnings(path, home = process.env.HOME || homedir()) {
  const homeDir = home ? real(home) : null;
  let dir = real(dirname(path));
  const stop = homeDir && inside(homeDir, dir) ? homeDir : dirname(dir);
  const warnings = [];
  for (let i = 0; i < 64; i++) {
    let st = null;
    try { st = statSync(dir); } catch { /* gone: nothing to warn about */ }
    if (st && st.mode & 0o002) {
      warnings.push(`${dir} is world-writable (mode ${(st.mode & 0o777).toString(8).padStart(4, "0")}): ` +
        `anyone who can write it could delete or replace your routing floors file ${path}. Run: chmod o-w ${dir}`);
    }
    if (dir === stop || dirname(dir) === dir) break;
    dir = dirname(dir);
  }
  return warnings;
}

// Inside `dir` (or `dir` itself). A path component that merely starts with
// ".." (a directory named "..cfg") is inside; only ".." itself leads out.
const inside = (dir, path) => {
  const rel = relative(dir, path);
  return rel === "" || !(rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel));
};
const real = (p) => { try { return realpathSync(p); } catch { return p; } };

/**
 * The floors in effect. Pure apart from reading the user file and checking for
 * a repo file, and the user file is read only when it is the one that applies.
 *
 * @param {object}  opts
 * @param {object}  [opts.env]       MODELS_CONFIG is read from here
 * @param {{name: string, models_config: object}|null} [opts.preset]
 * @param {string}  [opts.repo]      the repo under review: its file is ignored, never read
 * @param {string}  [opts.userPath]  default userFloorsPath(env)
 * @returns {{source: "env"|"preset"|"user"|"none", modelsConfig: string, label: string,
 *            path?: string, warnings: string[]}}
 */
export function resolveFloors({ env = process.env, preset = null, repo = null, userPath = userFloorsPath(env), uid, platform } = {}) {
  const warnings = [];
  if (repo) {
    const repoFile = join(repo, REPO_FLOORS_FILE);
    let present = existsSync(repoFile);
    try { present = present || lstatSync(repoFile).isSymbolicLink(); } catch { /* absent */ }
    if (present) {
      warnings.push(`${repoFile} is ignored: routing floors are never read from the repo under review. ` +
        `Put yours in ${userPath}, or set MODELS_CONFIG.`);
    }
  }
  // Present means anything at the path, even a file that would fail its
  // checks: it is not read, only named.
  const userPresent = () => { try { lstatSync(userPath); return true; } catch { return false; } };
  const unused = (label) => {
    if (userPresent()) {
      warnings.push(`routing floors file ${userPath} is not used: the floors come from ${label}, ` +
        `which wins whole. The floors in that file may be stricter than the ones applied.`);
    }
  };
  if ((env.MODELS_CONFIG || "").trim()) {
    // Checked here, so every caller (dispatch --print-reviewer included) fails
    // on an invalid value instead of reporting that it covers no models.
    try { validateModelsConfig(env.MODELS_CONFIG); }
    catch (e) { throw new Error(`MODELS_CONFIG: ${e.message}`); }
    unused("MODELS_CONFIG");
    return { source: "env", label: "MODELS_CONFIG", modelsConfig: env.MODELS_CONFIG, warnings };
  }
  if (preset?.models_config) {
    const label = `preset '${preset.name}' (presets/${preset.name}.json)`;
    unused(`${label} models_config`);
    return { source: "preset", label, modelsConfig: JSON.stringify(preset.models_config), warnings };
  }
  if (repo && existsSync(userPath) && inside(real(repo), real(userPath))) {
    throw new Error(`routing floors file ${userPath} is inside the repo under review (${repo}): ` +
      `floors are never taken from the repo being reviewed. Move it, or set MODELS_CONFIG.`);
  }
  const user = readUserFloors(userPath, { ...(uid === undefined ? {} : { uid }), ...(platform === undefined ? {} : { platform }),
    home: env.HOME || homedir(), allowUnchecked: env.BPR_ALLOW_UNCHECKED_FLOORS_FILE === "1" });
  if (user) return { source: "user", label: `user file ${userPath}`, path: userPath, modelsConfig: user.raw, warnings: [...warnings, ...user.warnings] };
  return { source: "none", label: "none", modelsConfig: "", warnings };
}

/** One line for the start-up output: where the floors came from and the models they cover. */
export function describeFloors(floors) {
  if (floors.source === "none") {
    return "Routing floors: none (no MODELS_CONFIG, preset models_config or user file); pi's default routing applies";
  }
  let covers = [];
  try { covers = overriddenModelIds(validateModelsConfig(floors.modelsConfig)); } catch { /* reported by the sandbox */ }
  return `Routing floors: ${floors.label} (covers ${covers.length ? covers.join(", ") : "no models"})`;
}
