import type { InstallationPlan } from '../serverAdapters/adapterTypes.ts';
import type { InstallationJobRecord } from './installerTypes.ts';

export class InstallationRegistry {
  private readonly plans = new Map<string, InstallationPlan>();
  private readonly jobs = new Map<string, InstallationJobRecord>();
  private readonly activeTargets = new Set<string>();

  public savePlan(plan: InstallationPlan): void {
    this.plans.set(plan.id, plan);
  }

  public getPlan(planId: string): InstallationPlan | null {
    return this.plans.get(planId) ?? null;
  }

  public saveJob(job: InstallationJobRecord): void {
    this.jobs.set(job.id, job);
  }

  public getJob(jobId: string): InstallationJobRecord | null {
    return this.jobs.get(jobId) ?? null;
  }

  public listJobs(targetId?: string): InstallationJobRecord[] {
    const all = Array.from(this.jobs.values());
    const filtered = targetId ? all.filter((j) => j.targetId === targetId) : all;
    return filtered.sort((a, b) => b.startedAtIso.localeCompare(a.startedAtIso));
  }

  public acquireTargetLock(targetId: string): boolean {
    if (this.activeTargets.has(targetId)) {
      return false;
    }
    this.activeTargets.add(targetId);
    return true;
  }

  public releaseTargetLock(targetId: string): void {
    this.activeTargets.delete(targetId);
  }
}
