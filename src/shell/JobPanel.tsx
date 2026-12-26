import { describeAge } from "../jobs.ts";
import type { StoredJob } from "../jobs.ts";
import type { JobStatus } from "../jobsPolling.ts";

// The Jobs panel — ADR-0015, updated by #80. A job's id outlives the tab;
// everything that could reveal or spend is still memory-only. #80 adds the
// one thing the panel used to lack: a polled status, within CDSE's limits
// (src/jobsPolling.ts owns the rate limit and the backoff). Re-attaching is
// still a click that generates a script — the panel never submits, fetches
// results, or spends anything but the status poll.

interface Props {
  jobs: readonly StoredJob[];
  /** Status observed this session, by job id. Memory-only by design: the
   *  stored entry stays `{ id, title, submittedAt }` (ADR-0015) — the server
   *  owns status, so a reload starts with nothing and asks again. */
  statuses: ReadonlyMap<string, JobStatus>;
  /** `null` when no token was pasted this session and the optional backend
   *  gave none either: the panel then says what #80 requires, in its own
   *  state instead of pretending to poll. */
  tokenState: "present" | "absent" | "expired";
  /** CDSE credits when the balance call reported them; `null` when unknown. */
  credits: number | null;
  onResume: (job: StoredJob) => void;
  onForget: (id: string) => void;
}

const STATUS_LABEL: Record<JobStatus, string> = {
  queued: "queued",
  running: "running",
  finished: "finished",
  error: "failed",
  canceled: "canceled",
};

export function JobPanel({ jobs, statuses, tokenState, credits, onResume, onForget }: Props) {
  if (jobs.length === 0) return null;
  return (
    <section aria-labelledby="jobs-heading" data-testid="job-panel">
      <h2 id="jobs-heading">Jobs</h2>
      <p>
        Submitted from this browser. Re-attaching loads a script that waits on the same job — it
        never submits a new one.
      </p>
      {tokenState !== "present" && (
        <p data-testid="jobs-token-state">
          {tokenState === "expired"
            ? "The access token expired — paste a fresh one to keep watching these jobs."
            : "CDSE Jobs need a token or the optional backend."}
        </p>
      )}
      {credits !== null && tokenState === "present" && (
        <p data-testid="job-credits">CDSE credits: {credits.toLocaleString()}</p>
      )}
      <ul className="job-list">
        {jobs.map((job) => (
          <li key={job.id} data-testid="job-item" data-job-id={job.id} className="job-item">
            <span className="job-title">{job.title}</span>{" "}
            <span className="job-meta">
              <code>{job.id}</code> · {describeAge(job.submittedAt)}
            </span>{" "}
            {statuses.has(job.id) && (
              <span data-testid="job-status" data-status={statuses.get(job.id)}>
                {STATUS_LABEL[statuses.get(job.id) as JobStatus]}
              </span>
            )}{" "}
            <button type="button" data-testid="job-resume" onClick={() => onResume(job)}>
              Load script
            </button>{" "}
            <button
              type="button"
              data-testid="job-forget"
              onClick={() => onForget(job.id)}
              title="Forget this id (the job keeps running on the server)"
            >
              Forget
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
