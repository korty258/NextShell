import type { AppPreferences } from "../types";

interface PreferenceSaveTarget {
  current: () => AppPreferences;
  publish: (preferences: AppPreferences) => void;
  read: () => Promise<AppPreferences>;
  write: (preferences: AppPreferences) => Promise<AppPreferences>;
  onFailure: (error: unknown) => void;
  onMonitorIntervalChanged: () => Promise<void>;
}

export function createPreferenceSaveQueue(target: PreferenceSaveTarget) {
  let tail = Promise.resolve();
  let loading: Promise<void> | undefined;
  let needsReload = false;
  let confirmed: AppPreferences | undefined;
  const pending: Partial<AppPreferences>[] = [];

  function enqueue(work: () => Promise<void>) {
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  }

  function publish(base: AppPreferences) {
    const desired = Object.assign({}, base, ...pending);
    // Apply pending enables immediately. Only the confirmed snapshot can turn protection off.
    desired.confirm_multiline_paste = base.confirm_multiline_paste ||
      pending.some((patch) => patch.confirm_multiline_paste === true);
    target.publish(desired);
  }

  async function readConfirmed() {
    try {
      const saved = await target.read();
      needsReload = false;
      return saved;
    } catch (error) {
      needsReload = true;
      throw error;
    }
  }

  return {
    load() {
      if (!loading) {
        loading = enqueue(async () => {
          const loaded = await readConfirmed();
          if (pending.length) confirmed = loaded;
          publish(loaded);
        }).finally(() => { loading = undefined; });
      }
      return loading;
    },

    save(patch: Partial<AppPreferences>) {
      if (!pending.length) confirmed = target.current();
      pending.push({ ...patch });
      const write = enqueue(async () => {
        let base = confirmed!;
        let monitorIntervalChanged = false;
        try {
          // Do not write a full defaults snapshot over persisted data after a failed load.
          if (needsReload) base = await readConfirmed();
          const saved = await target.write({ ...base, ...pending[0] });
          monitorIntervalChanged = saved.monitor_interval_ms !== base.monitor_interval_ms;
          base = saved;
        } catch (error) {
          target.onFailure(error);
        } finally {
          pending.shift();
          confirmed = pending.length ? base : undefined;
          publish(base);
        }
        // Keep monitoring restarts out of the persistence queue's critical path.
        if (monitorIntervalChanged) void target.onMonitorIntervalChanged().catch(() => {});
      });
      publish(confirmed!);
      return write;
    },

    monitorInterval() {
      return (confirmed ?? target.current()).monitor_interval_ms;
    },
  };
}
