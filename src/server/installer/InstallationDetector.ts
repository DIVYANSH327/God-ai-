import type {
  InstallationInventory,
  ServerAdapter,
  ServerTarget,
} from '../serverAdapters/adapterTypes.ts';

export class InstallationDetector {
  /**
   * Inspects the target server to determine whether the application is:
   * - not-installed
   * - healthy (working — must NOT be blindly reinstalled!)
   * - degraded (installed, dependencies present, but unhealthy/stopped)
   * - partially-installed (missing files or dependencies)
   * - incompatible-runtime
   * - config-invalid
   */
  public async detect(
    target: ServerTarget,
    adapter: ServerAdapter,
    application = 'god-x'
  ): Promise<InstallationInventory> {
    if (!target.authorized) {
      throw new Error(`Target "${target.id}" is not authorized for installation detection.`);
    }
    return adapter.inspect(target, application);
  }
}
