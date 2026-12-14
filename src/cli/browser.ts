import { spawn } from 'node:child_process';

export interface BrowserOpenCommand {
  command: string;
  args: string[];
}

export interface BrowserOpenResult {
  opened: boolean;
  skippedReason?: string;
  command?: string;
  args?: string[];
  error?: string;
}

const ALLOWED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Validates that a browser launch URL is a clean local HTTP/HTTPS dashboard URL
 * with zero shell metacharacters or unsafe schemes (e.g., file:, javascript:, data:).
 */
export function validateSafeLocalBrowserUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\t"'`$&|;<>\\]/.test(trimmed)) {
    throw new Error(`Refusing to open unsafe browser URL: "${rawUrl}"`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid browser URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported browser URL protocol "${parsed.protocol}". Expected http: or https:.`);
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOCAL_HOSTS.has(hostname)) {
    throw new Error(
      `Refusing to auto-open non-loopback host "${hostname}". Automatic browser launch is restricted to loopback addresses.`
    );
  }

  return parsed.toString().replace(/\/$/, '');
}

/**
 * Builds the OS-native default browser launch command without invoking a shell interpolator.
 */
export function buildBrowserOpenCommand(
  rawUrl: string,
  platform: NodeJS.Platform = process.platform
): BrowserOpenCommand {
  const safeUrl = validateSafeLocalBrowserUrl(rawUrl);

  if (platform === 'win32') {
    // `cmd.exe /c start "" <url>` launches the Windows 10/11 default browser safely
    // without shell string interpolation (empty "" title prevents URL being parsed as title).
    return {
      command: 'cmd.exe',
      args: ['/c', 'start', '', safeUrl],
    };
  }

  if (platform === 'darwin') {
    return {
      command: 'open',
      args: [safeUrl],
    };
  }

  return {
    command: 'xdg-open',
    args: [safeUrl],
  };
}

export interface OpenBrowserOptions {
  noBrowser?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  spawnFn?: typeof spawn;
}

/**
 * Launches the GOD-X local dashboard in the default system browser.
 * Never throws if a headless host lacks a desktop browser; returns an honest result.
 */
export async function openDashboardInBrowser(
  rawUrl: string,
  options?: OpenBrowserOptions
): Promise<BrowserOpenResult> {
  const env = options?.env ?? process.env;
  if (options?.noBrowser || env.GOD_NO_BROWSER === '1' || env.GOD_NO_BROWSER === 'true') {
    return {
      opened: false,
      skippedReason: 'Disabled via --no-browser or GOD_NO_BROWSER',
    };
  }

  const platform = options?.platform ?? process.platform;
  const spec = buildBrowserOpenCommand(rawUrl, platform);
  const runner = options?.spawnFn ?? spawn;

  return new Promise<BrowserOpenResult>((resolve) => {
    try {
      const child = runner(spec.command, spec.args, {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: true,
      });

      let settled = false;
      const done = (result: BrowserOpenResult) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      child.once('error', (err) => {
        done({
          opened: false,
          command: spec.command,
          args: spec.args,
          error: err.message,
        });
      });

      // Give spawn a brief tick to surface immediate ENOENT errors (e.g. headless Linux without xdg-open)
      const timer = setTimeout(() => {
        child.unref?.();
        done({
          opened: true,
          command: spec.command,
          args: spec.args,
        });
      }, 120);
      timer.unref?.();
    } catch (err) {
      resolve({
        opened: false,
        command: spec.command,
        args: spec.args,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
