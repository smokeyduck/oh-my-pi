import * as fs from "node:fs";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import type { Subprocess } from "bun";
import { getAgentDir, getProjectDir, MAIN_CONFIG_FILENAMES } from "./dirs";
import { $env, filterChildShellEnv } from "./env";
import { isExecutable } from "./executable";
import { isFullyQualifiedPath } from "./path";
import { $which, $whichAll, WhichCachePolicy } from "./which";

export { isExecutable };
export interface ShellConfig {
	shell: string;
	args: string[];
	env: Record<string, string>;
	prefix: string | undefined;
}

/** Identifies the settings source users should edit when shell resolution fails. */
export interface ShellConfigOptions {
	/** File path or runtime layer that supplied the active shell setting. */
	configSource?: string;
}
/** Auto-resolved shell (no custom path); kept until {@link refreshShellConfigCache}. */
let cachedDefaultShellConfig: ShellConfig | null = null;
/** Config for the most recent custom `shellPath`; never served once the path is cleared. */
let cachedCustomShellConfig: ShellConfig | null = null;
/**
 * The child-shell environment {@link refreshShellConfigCache} last captured. Unset
 * until the first refresh, so spawn environments are built from the live environment.
 */
let capturedChildShellEnv: Record<string, string> | undefined;
/**
 * Project whose dotenv values the spawn environment filters out: the one current
 * when it was first built or captured.
 * That is normally the launch project, whose dotenv files Bun and omp load into
 * `process.env`; a later session in another project must not receive them.
 */
let spawnEnvProjectDir: string | undefined;

/** Build the scoped spawn environment without changing the agent's shell configuration. */
export function buildSpawnEnv(shell: string): Record<string, string> {
	const noCI = $env.PI_BASH_NO_CI || $env.CLAUDE_BASH_NO_CI;
	spawnEnvProjectDir ??= getProjectDir();
	return {
		...(capturedChildShellEnv ?? filterChildShellEnv(Bun.env, spawnEnvProjectDir)),
		SHELL: shell,
		GIT_EDITOR: "true",
		GPG_TTY: "not a tty",
		OMPCODE: "1",
		CLAUDECODE: "1",
		...(noCI ? {} : { CI: "true" }),
	} as Record<string, string>;
}

/**
 * Get shell args for the resolved shell.
 * cmd.exe takes `/c`; PowerShell (powershell.exe / pwsh) takes
 * `-NoLogo -Command`, with `-NoProfile` when PI_BASH_NO_LOGIN /
 * CLAUDE_BASH_NO_LOGIN is set (profile scripts are PowerShell's login-shell
 * analog); POSIX shells take `-c`, with `-l` unless the same env is set.
 *
 * Exported for tests; `env` overrides the process env gate.
 */
export function getShellArgs(shell: string, env: Record<string, string | undefined> = $env): string[] {
	if (isCmdShell(shell)) return ["/c"];
	const noLogin = env.PI_BASH_NO_LOGIN || env.CLAUDE_BASH_NO_LOGIN;
	if (isPowerShell(shell)) {
		return noLogin ? ["-NoLogo", "-NoProfile", "-Command"] : ["-NoLogo", "-Command"];
	}
	return noLogin ? ["-c"] : ["-l", "-c"];
}

/** Whether the shell is Windows cmd.exe (spawn paths must use `/c`, not `-c`). */
export function isCmdShell(shell: string): boolean {
	const basename = shell.replace(/\\/g, "/").split("/").pop()?.toLowerCase();
	return basename === "cmd.exe" || basename === "cmd";
}

/**
 * Whether the shell is Windows PowerShell or PowerShell Core (pwsh). Spawn
 * paths must use `-Command`: passing the POSIX `-l -c` pair makes PowerShell
 * parse `-l` as the command and fail with `The term '-l' is not recognized`.
 */
export function isPowerShell(shell: string): boolean {
	const basename = shell.replace(/\\/g, "/").split("/").pop()?.toLowerCase();
	return basename === "powershell.exe" || basename === "powershell" || basename === "pwsh.exe" || basename === "pwsh";
}

const POSIX_SHELL_PATTERN = /(?:^|[\\/])(?:sh|bash|dash|ash|ksh|zsh)(?:\.exe)?$/i;

/** Whether the executable is a known shell whose command language uses POSIX quoting. */
export function isPosixShell(shell: string): boolean {
	return POSIX_SHELL_PATTERN.test(shell);
}

/**
 * Get shell prefix for wrapping commands (profilers, strace, etc.).
 */
function getShellPrefix(): string | undefined {
	return $env.PI_SHELL_PREFIX || $env.CLAUDE_CODE_SHELL_PREFIX;
}

/**
 * Build full shell config from a shell path.
 */
function buildConfig(shell: string): ShellConfig {
	return {
		shell,
		args: getShellArgs(shell),
		env: buildSpawnEnv(shell),
		prefix: getShellPrefix(),
	};
}

const POSIX_SHELL_DIRS = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];

/**
 * Resolve a basic shell (bash or sh) as fallback.
 */
export function resolveBasicShell(): string | undefined {
	for (const name of ["bash", "bash.exe", "sh", "sh.exe"]) {
		const resolved = $which(name);
		if (resolved) return resolved;
	}

	if (process.platform !== "win32") {
		const candidates = ["bash", "sh"];

		for (const name of candidates) {
			for (const dir of POSIX_SHELL_DIRS) {
				const fullPath = path.join(dir, name);
				if (fs.existsSync(fullPath)) return fullPath;
			}
		}
	}

	return undefined;
}

function windowsGitRoots(env: Record<string, string | undefined>): (string | undefined)[] {
	return [
		env.ProgramFiles && path.join(env.ProgramFiles, "Git"),
		env["ProgramFiles(x86)"] && path.join(env["ProgramFiles(x86)"], "Git"),
		env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "Git"),
		env.GIT_INSTALL_ROOT,
		env.SCOOP && path.join(env.SCOOP, "apps", "git", "current"),
		env.USERPROFILE && path.join(env.USERPROFILE, "scoop", "apps", "git", "current"),
	];
}

/**
 * Resolve the external shell to advertise on Windows.
 *
 * A host bash is OPTIONAL: bash tool commands always execute in the embedded
 * bash engine. The resolved binary only serves the spawn-a-shell paths
 * (interactive PTY sessions, ACP client terminals, SHELL env), so this
 * prefers a real Git Bash when one exists and otherwise falls back to
 * cmd.exe — it never fails.
 *
 * Search order:
 * 1. Git for Windows install roots (machine + per-user installers)
 * 2. scoop installs — scoop's git manifest sets GIT_INSTALL_ROOT and shims
 *    sh.exe/git.exe but never bash.exe, so PATH lookup alone misses it
 * 3. bash.exe on PATH (Cygwin, MSYS2, ...), skipping the WSL launcher
 * 4. sh.exe on PATH (Git for Windows' sh.exe is bash; prefer a sibling
 *    bash.exe when present)
 * 5. cmd.exe from ComSpec
 *
 * Exported for tests; `env` overrides Bun.env-based discovery.
 */
export function resolveWindowsShell(env: Record<string, string | undefined> = Bun.env): string {
	for (const root of windowsGitRoots(env)) {
		if (!root) continue;
		const candidate = path.join(root, "bin", "bash.exe");
		if (fs.existsSync(candidate)) return candidate;
	}

	// `System32\bash.exe` (and its WindowsApps alias) launches WSL: a Linux shell that cannot run
	// Windows paths or programs as given.
	const systemRoot = `${(env.SystemRoot || env.windir || "C:\\Windows").toLowerCase()}\\`;
	const bashOnPath = $whichAll("bash.exe").find(candidate => !isWindowsBashLauncher(candidate, systemRoot));
	if (bashOnPath) return bashOnPath;

	const shOnPath = $which("sh.exe");
	if (shOnPath) {
		const siblingBash = path.join(path.dirname(shOnPath), "bash.exe");
		return fs.existsSync(siblingBash) ? siblingBash : shOnPath;
	}

	return env.ComSpec || env.COMSPEC || "C:\\Windows\\System32\\cmd.exe";
}

function isWindowsBashLauncher(candidate: string, lowerSystemRoot: string): boolean {
	const lower = candidate.toLowerCase();
	return lower.startsWith(lowerSystemRoot) || lower.includes("\\microsoft\\windowsapps\\");
}

export interface TerminalShellProfile {
	id: "bash" | "git-bash" | "zsh" | "fish" | "sh" | "powershell" | "pwsh" | "cmd";
	path: string;
}

/** Discover currently executable user-terminal choices, independently of agent shell settings. */
export async function discoverTerminalShells(
	env: Record<string, string | undefined> = Bun.env,
): Promise<TerminalShellProfile[]> {
	const windows = process.platform === "win32";
	const systemRoot = windows ? path.normalize(env.SystemRoot || env.windir || "C:\\Windows") : undefined;
	const lowerSystemRoot = systemRoot ? `${systemRoot.toLowerCase().replace(/\\+$/, "")}\\` : undefined;
	const profiles: TerminalShellProfile[] = [];
	const seen = new Set<string>();
	function add(id: TerminalShellProfile["id"], candidate: string | null | undefined): void {
		if (!candidate || !isFullyQualifiedPath(candidate) || !isExecutable(candidate)) return;
		let canonical: string;
		try {
			canonical = fs.realpathSync(candidate);
		} catch {
			return;
		}
		if (
			lowerSystemRoot &&
			(id === "bash" || id === "git-bash" || id === "sh") &&
			(isWindowsBashLauncher(path.normalize(candidate), lowerSystemRoot) ||
				isWindowsBashLauncher(canonical, lowerSystemRoot))
		) {
			return;
		}
		const key = windows ? canonical.toLowerCase() : canonical;
		if (seen.has(key)) return;
		seen.add(key);
		// Keep the invocation path: a symlink's basename can affect shell startup.
		profiles.push({ id, path: candidate });
	}

	if (systemRoot) {
		const searchPath =
			env.PATH?.split(path.delimiter).filter(dir => isFullyQualifiedPath(dir)).join(path.delimiter) ?? "";
		const onPath = (name: string) => $whichAll(`${name}.exe`, { PATH: searchPath });
		for (const root of windowsGitRoots(env)) {
			if (root) add("git-bash", path.join(root, "bin", "bash.exe"));
		}
		for (const id of ["bash", "sh"] as const) {
			for (const candidate of onPath(id)) {
				// The Git for Windows wrappers and the binaries in usr/bin represent one profile.
				const dir = path.dirname(candidate);
				const parent = path.dirname(dir);
				const root = path.basename(parent).toLowerCase() === "usr" ? path.dirname(parent) : parent;
				const gitBash = path.join(root, "bin", "bash.exe");
				if (isExecutable(path.join(root, "cmd", "git.exe")) && isExecutable(gitBash)) add("git-bash", gitBash);
				else add(id, candidate);
			}
		}
		for (const id of ["pwsh", "powershell", "cmd"] as const) {
			for (const candidate of onPath(id)) add(id, candidate);
		}
		for (const programFiles of [env.ProgramFiles, env["ProgramFiles(x86)"]]) {
			if (programFiles) add("pwsh", path.join(programFiles, "PowerShell", "7", "pwsh.exe"));
		}
		add("powershell", path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
		const comSpec = env.ComSpec || env.COMSPEC;
		if (comSpec && path.basename(comSpec).toLowerCase() === "cmd.exe") add("cmd", comSpec);
		add("cmd", path.join(systemRoot, "System32", "cmd.exe"));
	} else {
		const shellIds = ["bash", "zsh", "fish", "sh", "pwsh"] as const;
		const registered = await Bun.file("/etc/shells").text().catch(() => "");
		const candidates = [env.SHELL, ...registered.split("\n").map(line => line.trim())];
		for (const candidate of candidates) {
			if (!candidate || candidate.startsWith("#")) continue;
			const id = shellIds.find(name => name === path.basename(candidate));
			if (id) add(id, candidate);
		}
		for (const id of shellIds) {
			add(id, $which(id, { PATH: env.PATH ?? "", cache: WhichCachePolicy.Bypass, requireAbsolutePaths: true }));
			for (const dir of POSIX_SHELL_DIRS) add(id, path.join(dir, id));
		}
	}
	return profiles;
}

/**
 * Get shell configuration based on platform.
 * Resolution order:
 * 1. User-specified shellPath from the active settings source
 * 2. On Windows: Git Bash / bash / sh discovery, then cmd.exe (see
 *    {@link resolveWindowsShell}) — never fails
 * 3. On Unix: $SHELL if bash/zsh, then fallback paths
 * 4. Fallback: sh
 *
 * Custom and auto-resolved configs are cached separately, so clearing
 * `shellPath` mid-process immediately falls back to the platform default.
 */
export function getShellConfig(customShellPath?: string, options: ShellConfigOptions = {}): ShellConfig {
	const configSource = options.configSource ?? path.join(getAgentDir(), MAIN_CONFIG_FILENAMES[0]);
	// 1. Check user-specified shell path. Validated even on the cached path so a
	// broken shellPath surfaces its guidance error instead of being masked by an
	// earlier successful resolution in the same process.
	if (customShellPath) {
		if (!fs.existsSync(customShellPath)) {
			throw new Error(`Custom shell path not found: ${customShellPath}\nPlease update shellPath in ${configSource}`);
		}
		if (cachedCustomShellConfig?.shell !== customShellPath) {
			cachedCustomShellConfig = buildConfig(customShellPath);
		}
		return cachedCustomShellConfig;
	}
	cachedDefaultShellConfig ??= buildConfig(resolveDefaultShell());
	return cachedDefaultShellConfig;
}

/**
 * Capture the current process environment for child shells and drop both cached
 * shell configs, so the next {@link getShellConfig} builds the spawn environment
 * from that capture. Call right after code that changed `process.env` in a way
 * child shells must see, such as extension session lifecycle handlers exporting
 * session-scoped variables; later writes reach child shells only at the next call.
 */
export function refreshShellConfigCache(): void {
	spawnEnvProjectDir ??= getProjectDir();
	capturedChildShellEnv = filterChildShellEnv(Bun.env, spawnEnvProjectDir);
	cachedDefaultShellConfig = null;
	cachedCustomShellConfig = null;
}

/**
 * Test-only: forget the capture and both cached shell configs, so the next
 * {@link getShellConfig} builds from the live environment again. Production code
 * MUST NOT call this; the capture's lifecycle is owned by {@link refreshShellConfigCache}.
 */
export function __resetShellConfigCacheForTests(): void {
	capturedChildShellEnv = undefined;
	spawnEnvProjectDir = undefined;
	cachedDefaultShellConfig = null;
	cachedCustomShellConfig = null;
}

/** Platform shell discovery used when no custom `shellPath` is configured. */
function resolveDefaultShell(): string {
	if (process.platform === "win32") {
		return resolveWindowsShell();
	}

	// Unix: prefer user's shell from $SHELL if it's bash/zsh and executable
	const userShell = Bun.env.SHELL;
	const isValidShell = userShell && (userShell.includes("bash") || userShell.includes("zsh"));
	if (isValidShell && isExecutable(userShell)) {
		return userShell;
	}

	// 4. Fallback: use basic shell
	return resolveBasicShell() ?? "sh";
}

/**
 * Check if a process is running.
 */
export function isPidRunning(pid: number | Subprocess): boolean {
	if (typeof pid !== "number") {
		if (pid.killed) return false;
		if (pid.exitCode !== null) return false;
		return true;
	}

	return Process.fromPid(pid)?.status() === ProcessStatus.Running;
}

export async function onProcessExit(proc: Subprocess | number, abortSignal?: AbortSignal): Promise<boolean> {
	if (typeof proc !== "number") {
		return proc.exited.then(
			() => true,
			() => true,
		);
	}

	return (await Process.fromPid(proc)?.waitForExit({ signal: abortSignal })) ?? true;
}
