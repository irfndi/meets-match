import { describe, it, expect, vi, beforeEach } from "vitest";
import worker, { type Env } from "../index.js";
import { runReengagementJob } from "../jobs/reengagement.js";
import { runDLQHealthCheck } from "../jobs/dlqHealth.js";
import { runBirthdayJob } from "../jobs/birthday.js";
import { runCleanupJob } from "../jobs/cleanup.js";
import { runSubscriptionExpiryJob } from "../jobs/subscriptionExpiry.js";
import { runSubscriptionRemindersJob } from "../jobs/subscriptionReminders.js";
import { runIncompleteProfileReengagementJob } from "../jobs/incompleteProfileReengagement.js";
import { runDailyActiveStatesJob } from "../jobs/dailyActiveStates.js";

vi.mock("../jobs/reengagement.js", () => ({
  runReengagementJob: vi.fn(async () => {}),
}));
vi.mock("../jobs/dlqHealth.js", () => ({
  runDLQHealthCheck: vi.fn(async () => {}),
}));
vi.mock("../jobs/birthday.js", () => ({
  runBirthdayJob: vi.fn(async () => {}),
}));
vi.mock("../jobs/cleanup.js", () => ({
  runCleanupJob: vi.fn(async () => {}),
}));
vi.mock("../jobs/subscriptionExpiry.js", () => ({
  runSubscriptionExpiryJob: vi.fn(async () => {}),
}));
vi.mock("../jobs/subscriptionReminders.js", () => ({
  runSubscriptionRemindersJob: vi.fn(async () => {}),
}));
vi.mock("../jobs/incompleteProfileReengagement.js", () => ({
  runIncompleteProfileReengagementJob: vi.fn(async () => {}),
}));
vi.mock("../jobs/dailyActiveStates.js", () => ({
  runDailyActiveStatesJob: vi.fn(async () => {}),
}));

const jobs = {
  reengagement: vi.mocked(runReengagementJob),
  dlq: vi.mocked(runDLQHealthCheck),
  birthday: vi.mocked(runBirthdayJob),
  cleanup: vi.mocked(runCleanupJob),
  expiry: vi.mocked(runSubscriptionExpiryJob),
  reminders: vi.mocked(runSubscriptionRemindersJob),
  incomplete: vi.mocked(runIncompleteProfileReengagementJob),
  dailyActive: vi.mocked(runDailyActiveStatesJob),
};

interface TestCastInput {}

function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

const env = castForTest<Env>({});
const ctx = castForTest<ExecutionContext>({});

async function fire(cron: string, utcHour = 0): Promise<void> {
  const event = castForTest<ScheduledEvent>({
    cron,
    scheduledTime: Date.UTC(2026, 11, 30, utcHour),
  });
  await worker.scheduled(event, env, ctx);
}

describe("cf-worker scheduled dispatch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("runs the DLQ sweep on the */15 cron", async () => {
    await fire("*/15 * * * *");
    expect(jobs.dlq).toHaveBeenCalledTimes(1);
    expect(jobs.reengagement).not.toHaveBeenCalled();
  });

  it.each([
    [0, "reminders"],
    [8, "dailyActive"],
    [9, "birthday"],
    [10, "reengagement"],
    [11, "cleanup"],
    [12, "incomplete"],
  ] as const)("runs the %s UTC job on the hourly cron", async (hour, job) => {
    await fire("0 * * * *", hour);
    expect(jobs[job]).toHaveBeenCalledTimes(1);
    if (hour === 0) {
      expect(jobs.expiry).toHaveBeenCalledTimes(1);
    }
  });

  it("does nothing on an hourly tick with no scheduled job", async () => {
    await fire("0 * * * *", 3);
    for (const fn of Object.values(jobs)) expect(fn).not.toHaveBeenCalled();
  });

  it("still runs the downgrade sweep when reminders throw", async () => {
    jobs.reminders.mockRejectedValueOnce(new Error("reminder failure"));
    await fire("0 * * * *", 0);
    expect(jobs.expiry).toHaveBeenCalledTimes(1);
  });

  it("ignores unknown crons", async () => {
    await fire("0 8 * * *", 8);
    for (const fn of Object.values(jobs)) expect(fn).not.toHaveBeenCalled();
  });
});
