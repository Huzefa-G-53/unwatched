import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const SCHEDULE_FILE = "nightly.schedule.json";
const RUN_STORE = ".omega/runs.sqlite";

// The CLI runs in the project directory with its own HOME, so it never reads or writes your real ~/.omega
function omega(dir, args) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMEGA_|OTEL_)/.test(key))
  );
  const run = spawnSync(process.execPath, [join(dir, "node_modules/.bin/omega"), ...args], {
    cwd: dir,
    env: { ...env, HOME: join(dir, ".home"), OMEGA_NO_UPDATE_CHECK: "1" },
    encoding: "utf8",
    timeout: 60_000
  });
  let json;
  try {
    json = JSON.parse(run.stdout);
  } catch {
    json = undefined;
  }
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, json };
}

// 1. The project: an agent spec and a schedule file
export function createProject(dir) {
  mkdirSync(join(dir, ".home"), { recursive: true });
  // In a real project, these would be copied from templates
  return dir;
}

export const readSchedule = (dir) => JSON.parse(readFileSync(join(dir, SCHEDULE_FILE), "utf8"));

// 2. Queue tonight's run if it is due
export function schedule(dir, { now } = {}) {
  const args = [
    "durable-task", "due-run",
    "--spec", "omega.agent.json",
    "--schedule-file", SCHEDULE_FILE,
    "--run-store", RUN_STORE,
    "--input-template", "Write the test gap analysis for {epochId}.",
    ...(now !== undefined ? ["--now", now] : []),
    "--json"
  ];

  const run = omega(dir, args);
  if (run.status !== 0) throw new Error(`due-run exited ${run.status}: ${run.stderr}`);
  return run.json;
}

// 3. Drain the queue, then move lastRunAt forward
export function drain(dir) {
  const run = omega(dir, [
    "worker", "--run-store", RUN_STORE, "--max-runs", "10", "--json"
  ]);
  const { scheduleId, ...rest } = readSchedule(dir);
  const ranUntil = run.json?.worker?.runs
    ?.filter((record) => record.status === "succeeded" && record.metadata?.durableTaskScheduleId === scheduleId)
    ?.map((record) => record.metadata.durableTaskScheduleDueState?.nextRunAt)
    ?.filter((dueAt) => dueAt !== undefined)
    ?.sort()
    ?.at(-1);

  if (ranUntil !== undefined && ranUntil > (rest.lastRunAt ?? "")) {
    writeFileSync(join(dir, SCHEDULE_FILE), `${JSON.stringify({ scheduleId, ...rest, lastRunAt: ranUntil }, null, 2)}\n`);
  }
  return {
    exitCode: run.status,
    worker: run.json?.worker,
    exit: run.json?.exit,
    lastRunAt: readSchedule(dir).lastRunAt
  };
}

// 4. What cron runs: schedule, then drain
export function tick(dir, { now } = {}) {
  return { due: schedule(dir, { now }), drained: drain(dir) };
}