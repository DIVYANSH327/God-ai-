export interface TerminalCapabilities {
  isTTY: boolean;
  useColor: boolean;
  useUnicode: boolean;
}

export interface OutputWriter {
  write: (chunk: string) => void;
  isTTY?: boolean;
}

export const GODX_ASCII_LOGO = [
  '   ██████╗  ██████╗ ██████╗       ██╗  ██╗',
  '  ██╔════╝ ██╔═══██╗██╔══██╗      ╚██╗██╔╝',
  '  ██║  ███╗██║   ██║██║  ██║█████╗ ╚███╔╝ ',
  '  ██║   ██║██║   ██║██║  ██║╚════╝ ██╔██╗ ',
  '  ╚██████╔╝╚██████╔╝██████╔╝      ██╔╝ ██╗',
  '   ╚═════╝  ╚═════╝ ╚═════╝       ╚═╝  ╚═╝',
].join('\n');

export const GODX_ASCII_LOGO_PLAIN = [
  '   ____  ___  ____      __  __',
  '  / ___|/ _ \\|  _ \\     \\ \\/ /',
  ' | |  _| | | | | | |_____\\  / ',
  ' | |_| | |_| | |_| |_____/  \\ ',
  '  \\____|\\___/|____/     /_/\\_\\',
].join('\n');

export function detectTerminalCapabilities(
  stream: OutputWriter = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): TerminalCapabilities {
  const isTTY = Boolean(stream.isTTY) && env.TERM !== 'dumb' && env.CI !== 'true';
  const noColor = Boolean(env.NO_COLOR);
  const forceColor = env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '0';
  const useColor = !noColor && (forceColor || isTTY);

  const isModernWindows =
    platform === 'win32' &&
    Boolean(
      env.WT_SESSION ||
        env.TERM_PROGRAM === 'vscode' ||
        env.ConEmuTask ||
        env.ANSICON ||
        env.TERM === 'xterm-256color'
    );
  const lang = `${env.LC_ALL || ''}${env.LC_CTYPE || ''}${env.LANG || ''}`;
  const isUtf8Posix = platform !== 'win32' && /utf-?8/i.test(lang);
  const useUnicode = env.GOD_CLI_ASCII === '1' ? false : isModernWindows || isUtf8Posix;

  return { isTTY, useColor, useUnicode };
}

export function createStyler(useColor: boolean) {
  const wrap = (code: string, text: string) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
  return {
    bold: (t: string) => wrap('1', t),
    dim: (t: string) => wrap('2', t),
    cyan: (t: string) => wrap('36', t),
    brightCyan: (t: string) => wrap('96', t),
    green: (t: string) => wrap('32', t),
    yellow: (t: string) => wrap('33', t),
    red: (t: string) => wrap('31', t),
    magenta: (t: string) => wrap('35', t),
    white: (t: string) => wrap('97', t),
  };
}

export function formatElapsed(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  if (clamped < 1000) return `${clamped}ms`;
  const seconds = clamped / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return `${mins}m ${String(rem).padStart(2, '0')}s`;
}

/**
 * Renders a strictly measurable progress bar based on actual completed/total steps.
 */
export function renderProgressBar(
  completed: number,
  total: number,
  width = 24,
  useUnicode = true
): string {
  const safeTotal = Math.max(1, total);
  const safeCompleted = Math.min(safeTotal, Math.max(0, completed));
  const ratio = safeCompleted / safeTotal;
  const filled = Math.round(ratio * width);
  const empty = Math.max(0, width - filled);
  const pct = Math.round(ratio * 100);
  const fillChar = useUnicode ? '█' : '#';
  const emptyChar = useUnicode ? '░' : '-';
  return `[${fillChar.repeat(filled)}${emptyChar.repeat(empty)}] ${String(pct).padStart(3, ' ')}% (${safeCompleted}/${safeTotal})`;
}

export function renderBanner(
  caps: TerminalCapabilities,
  subtitle = 'GOD-X INTELLIGENCE SYSTEM'
): string {
  const s = createStyler(caps.useColor);
  const logo = caps.useUnicode ? GODX_ASCII_LOGO : GODX_ASCII_LOGO_PLAIN;
  const divider = caps.useUnicode ? '─'.repeat(54) : '-'.repeat(54);
  return [
    '',
    s.brightCyan(logo),
    '',
    `  ${s.bold(s.white(subtitle))}`,
    `  ${s.dim(divider)}`,
    '',
  ].join('\n');
}

export interface StepOutcome {
  label: string;
  status: 'ok' | 'warn' | 'fail';
  detail?: string;
  durationMs: number;
}

export class StepRunner {
  private readonly totalSteps: number;
  private completedSteps = 0;
  private readonly caps: TerminalCapabilities;
  private readonly writer: OutputWriter;
  private readonly styler: ReturnType<typeof createStyler>;
  private readonly startTimestamp = Date.now();
  private readonly outcomes: StepOutcome[] = [];

  constructor(totalSteps: number, writer: OutputWriter = process.stdout, caps?: TerminalCapabilities) {
    this.totalSteps = Math.max(1, totalSteps);
    this.writer = writer;
    this.caps = caps ?? detectTerminalCapabilities(writer);
    this.styler = createStyler(this.caps.useColor);
  }

  getCompletedSteps(): number {
    return this.completedSteps;
  }

  getTotalSteps(): number {
    return this.totalSteps;
  }

  getElapsedMs(): number {
    return Date.now() - this.startTimestamp;
  }

  getOutcomes(): StepOutcome[] {
    return [...this.outcomes];
  }

  async runStep<T>(
    label: string,
    fn: () => Promise<{ value: T; detail?: string; warn?: boolean }> | { value: T; detail?: string; warn?: boolean }
  ): Promise<T> {
    const stepStart = Date.now();
    const frames = this.caps.useUnicode
      ? ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
      : ['|', '/', '-', '\\'];
    let frameIndex = 0;
    let timer: NodeJS.Timeout | null = null;

    const renderActiveLine = () => {
      const frame = frames[frameIndex % frames.length];
      frameIndex += 1;
      const elapsed = formatElapsed(Date.now() - stepStart);
      const bar = renderProgressBar(
        this.completedSteps,
        this.totalSteps,
        16,
        this.caps.useUnicode
      );
      this.writer.write(
        `\r\x1b[2K  ${this.styler.cyan(`[${frame}]`)} ${label}  ${this.styler.dim(`${bar} · ${elapsed}`)}`
      );
    };

    if (this.caps.isTTY) {
      renderActiveLine();
      timer = setInterval(renderActiveLine, 80);
      timer.unref?.();
    }

    try {
      const result = await fn();
      if (timer) clearInterval(timer);
      this.completedSteps += 1;
      const durationMs = Date.now() - stepStart;
      const status: 'ok' | 'warn' = result.warn ? 'warn' : 'ok';
      this.outcomes.push({ label, status, detail: result.detail, durationMs });

      const badge =
        status === 'warn'
          ? this.styler.yellow(this.caps.useUnicode ? '[!]' : '[WARN]')
          : this.styler.green(this.caps.useUnicode ? '[✓]' : '[OK]');
      const bar = renderProgressBar(
        this.completedSteps,
        this.totalSteps,
        16,
        this.caps.useUnicode
      );
      const detailSuffix = result.detail ? ` ${this.styler.dim(`— ${result.detail}`)}` : '';
      const prefix = this.caps.isTTY ? '\r\x1b[2K' : '';
      this.writer.write(
        `${prefix}  ${badge} ${label}${detailSuffix} ${this.styler.dim(`(${formatElapsed(durationMs)}) ${bar}`)}\n`
      );
      return result.value;
    } catch (err) {
      if (timer) clearInterval(timer);
      const durationMs = Date.now() - stepStart;
      const message = err instanceof Error ? err.message : String(err);
      this.outcomes.push({ label, status: 'fail', detail: message, durationMs });

      const badge = this.styler.red(this.caps.useUnicode ? '[✗]' : '[FAIL]');
      const prefix = this.caps.isTTY ? '\r\x1b[2K' : '';
      this.writer.write(
        `${prefix}  ${badge} ${label} ${this.styler.red(`— ${message}`)} ${this.styler.dim(`(${formatElapsed(durationMs)})`)}\n`
      );
      throw err;
    }
  }
}
