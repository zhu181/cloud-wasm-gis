import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  MAX_JOBS,
  JOBS_KEY,
  describeAge,
  forgetJob,
  loadJobs,
  rememberJob,
  type StoredJob,
} from "../src/jobs.ts";

// ADR-0015 stores job ids so a reload does not throw away server work. The
// store is deliberately dull: it must never lose a stored job to one bad
// entry, must cap itself, and must not throw when storage is unavailable.

const memoryStorage = (): Storage => {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => void map.delete(key),
    setItem: (key: string, value: string) => void map.set(key, value),
  } as Storage;
};

let storage: Storage;

beforeEach(() => {
  storage = memoryStorage();
  vi.stubGlobal("window", { localStorage: storage });
});

const job = (id: string, minutesAgo = 0): StoredJob => ({
  id,
  title: `job ${id}`,
  submittedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
});

describe("the job store", () => {
  it("is empty when nothing was stored, and survives a corrupt entry", () => {
    expect(loadJobs()).toEqual([]);
    storage.setItem(JOBS_KEY, "[{oops");
    expect(loadJobs()).toEqual([]);
    storage.setItem(JOBS_KEY, JSON.stringify([{ id: 3 }, job("j-1")]));
    expect(loadJobs().map((entry) => entry.id)).toEqual(["j-1"]);
  });

  it("keeps newest first and dedupes by id", () => {
    rememberJob(job("j-1"));
    rememberJob(job("j-2"));
    const again = rememberJob(job("j-1"));
    expect(again.map((entry) => entry.id)).toEqual(["j-1", "j-2"]);
    expect(loadJobs()).toHaveLength(2);
  });

  it("caps itself — a history, not an archive", () => {
    for (let index = 0; index < MAX_JOBS + 3; index += 1) rememberJob(job(`j-${index}`));
    const stored = loadJobs();
    expect(stored).toHaveLength(MAX_JOBS);
    expect(stored[0]!.id).toBe(`j-${MAX_JOBS + 2}`);
  });

  it("forgets one job and leaves the rest", () => {
    rememberJob(job("j-1"));
    rememberJob(job("j-2"));
    expect(forgetJob("j-1").map((entry) => entry.id)).toEqual(["j-2"]);
  });

  it("does not throw when storage refuses the write (private mode)", () => {
    const refusing = memoryStorage();
    refusing.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    vi.stubGlobal("window", { localStorage: refusing });
    expect(() => rememberJob(job("j-1"))).not.toThrow();
    expect(loadJobs()).toEqual([]);
  });
});

describe("describeAge", () => {
  const at = (minutes: number, now: number) =>
    describeAge(new Date(now - minutes * 60_000).toISOString(), now);
  const now = Date.parse("2026-12-10T12:00:00Z");

  it("rounds to the unit a person would say", () => {
    expect(at(0, now)).toBe("just now");
    expect(at(12, now)).toBe("12 min ago");
    expect(at(3 * 60, now)).toBe("3 h ago");
    expect(at(40 * 60, now)).toBe("2026-12-08");
  });

  it("is blank for an unparseable time", () => {
    expect(describeAge("not a date", now)).toBe("");
  });
});
