import { describeAge } from "../jobs.ts";
import type { StoredJob } from "../jobs.ts";

// The Jobs panel — ADR-0015. A job's id outlives the tab; everything that
// could reveal or spend is still memory-only, so re-attaching is a click that
// generates a script (visible in the console) and never a background poll.

interface Props {
  jobs: readonly StoredJob[];
  onResume: (job: StoredJob) => void;
  onForget: (id: string) => void;
}

export function JobPanel({ jobs, onResume, onForget }: Props) {
  if (jobs.length === 0) return null;
  return (
    <section aria-labelledby="jobs-heading" data-testid="job-panel">
      <h2 id="jobs-heading">Jobs</h2>
      <p>
        Submitted from this browser. Re-attaching loads a script that waits on the same job — it
        never submits a new one.
      </p>
      <ul className="job-list">
        {jobs.map((job) => (
          <li key={job.id} data-testid="job-item" data-job-id={job.id} className="job-item">
            <span className="job-title">{job.title}</span>{" "}
            <span className="job-meta">
              <code>{job.id}</code> · {describeAge(job.submittedAt)}
            </span>{" "}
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
