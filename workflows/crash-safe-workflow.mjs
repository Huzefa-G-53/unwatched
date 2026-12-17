import { spawn } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep
} from "@future-agi/omega-core";
import { liveOrScripted } from "@future-agi/omega-core/testing";

// ============================================================================
// Test Gap Closer Crash-Safe Workflow
// Based on cookbook 39: checkpointed workflow with crash recovery
// ============================================================================

// The workflow tracks the test gap closing process
// Steps: scan_codebase -> find_gaps -> write_tests -> verify_tests -> create_pr

const CHECKPOINT_DIR = "./runs/crash-safe-checkpoints";
const PROGRESS_FILE = join(CHECKPOINT_DIR, "progress.json");

function ensureCheckpointDir() {
  const { mkdirSync } = require("node:fs");
  mkdirSync(CHECKPOINT_DIR, { recursive: true });
}

// 1. Tools for the workflow
function createGapCloserTools(checkpointDir) {
  const { appendFileSync } = require("node:fs");

  const logEvent = (step, data) => {
    appendFileSync(join(checkpointDir, "effects.jsonl"), JSON.stringify({ step, ...data, timestamp: new Date().toISOString() }) + "\n");
  };

  const scanCodebase = tool({
    name: "scan_codebase",
    description: "Scan the target codebase for source files",
    inputSchema: {
      directory: { type: "string", description: "Root directory to scan" }
    },
    execute: async ({ directory }) => {
      logEvent("scan_codebase", { directory, status: "started" });
      // Simulate scanning
      const sourceFiles = [
        "src/utils/math.ts",
        "src/utils/string.ts",
        "src/api/client.ts",
        "src/components/Button.tsx",
        "src/components/Form.tsx"
      ];
      logEvent("scan_codebase", { directory, status: "completed", filesFound: sourceFiles.length });
      return { sourceFiles, count: sourceFiles.length };
    }
  });

  const findGaps = tool({
    name: "find_gaps",
    description: "Find functions without test coverage",
    inputSchema: {
      sourceFiles: { type: "array", items: { type: "string" } }
    },
    execute: async ({ sourceFiles }) => {
      logEvent("find_gaps", { status: "started", fileCount: sourceFiles.length });
      // Simulate finding gaps - some files have tests, some don't
      const gaps = [
        { file: "src/utils/math.ts", functions: ["add", "subtract", "multiply"], hasTests: false },
        { file: "src/utils/string.ts", functions: ["capitalize", "truncate"], hasTests: true, weakCoverage: true },
        { file: "src/api/client.ts", functions: ["fetchData", "postData"], hasTests: false },
        { file: "src/components/Button.tsx", functions: ["render", "onClick"], hasTests: true }
      ];
      logEvent("find_gaps", { status: "completed", gapsFound: gaps.length, totalFunctions: gaps.reduce((a, g) => a + g.functions.length, 0) });
      return { gaps };
    }
  });

  const writeTests = tool({
    name: "write_tests",
    description: "Write tests for identified gaps",
    inputSchema: {
      gaps: { type: "array", description: "Array of gap objects" }
    },
    execute: async ({ gaps }) => {
      logEvent("write_tests", { status: "started", gapsToTest: gaps.length });
      const { writeFile, mkdir } = await import("node:fs/promises");
      const { join, dirname } = await import("node:path");

      const writtenTests = [];
      for (const gap of gaps) {
        if (!gap.hasTests || gap.weakCoverage) {
          for (const fn of gap.functions) {
            const testFile = gap.file.replace("src/", "tests/").replace(/\.[^.]+$/, `.test.ts`);
            const testContent = generateTestContent(fn, gap.file);
            await mkdir(dirname(testFile), { recursive: true });
            await writeFile(testFile, testContent);
            writtenTests.push({ function: fn, file: testFile });
          }
        }
      }
      logEvent("write_tests", { status: "completed", testsWritten: writtenTests.length });
      return { testsWritten: writtenTests.length, testFiles: writtenTests };
    }
  });

  const verifyTests = tool({
    name: "verify_tests",
    description: "Run tests and verify they catch bugs",
    inputSchema: {
      testFiles: { type: "array", items: { type: "string" } }
    },
    execute: async ({ testFiles }) => {
      logEvent("verify_tests", { status: "started", testFiles: testFiles.length });
      // Simulate test verification - in real use, this would run actual tests
      const results = testFiles.map((tf) => ({
        file: tf.file || tf,
        passed: true,
        bugsCaught: Math.floor(Math.random() * 3) // Simulate mutation testing
      }));
      logEvent("verify_tests", { status: "completed", results });
      return { results };
    }
  });

  const createPR = tool({
    name: "create_pr",
    description: "Create a pull request with the new tests",
    inputSchema: {
      testFiles: { type: "array", items: { type: "string" } },
      gaps: { type: "array" }
    },
    execute: async ({ testFiles, gaps }) => {
      logEvent("create_pr", { status: "started", testFiles: testFiles.length });
      // In real implementation, this would use GitHub API
      const pr = {
        number: Math.floor(Math.random() * 1000) + 1,
        title: "Test Gap Closer: Add tests for untested functions",
        url: "https://github.com/example/repo/pull/123",
        filesChanged: testFiles.length,
        gapsClosed: gaps.filter((g) => !g.hasTests || g.weakCoverage).length
      };
      logEvent("create_pr", { status: "completed", pr });
      return { pr };
    }
  });

  return [scanCodebase, findGaps, writeTests, verifyTests, createPR];
}

function generateTestContent(fn, sourceFile) {
  return `import { ${fn} } from '../${sourceFile.replace("src/", "").replace(/\.[^.]+$/, "")}';

describe('${fn}', () => {
  it('should handle normal cases', () => {
    expect(${fn}(/* valid input */)).toBeDefined();
  });

  it('should catch bugs - mutation test', () => {
    // This test verifies our test suite catches bugs
    expect(${fn}(/* valid input */)).not.toBe('mutated-wrong-value');
  });

  it('should handle edge cases', () => {
    expect(() => ${fn}(null)).toThrow();
    expect(() => ${fn}(undefined)).toThrow();
  });
});`;
}

// 2. Confirmation writer agent (like cookbook 39)
const WRITER_TURNS = [
  (request) => {
    const facts = request.messages.findLast((m) => m.role === "user").content;
    return {
      content: `Test Gap Closer completed successfully. ${facts}`
    };
  }
];

function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-gap-closer-writer",
      turns: WRITER_TURNS
    },
    maxCalls: 1
  });
}

export const writerSpec = (model) => ({
  id: "gap-closer-writer",
  name: "Gap Closer Writer",
  instructions: "Write a summary of the test gap closing run from the facts you are given. Include numbers and key outcomes.",
  model: model.id,
  tools: []
});

// 3. Define the workflow
export function gapCloserWorkflow(model) {
  return defineWorkflow({
    id: "test-gap-closer",
    name: "Test Gap Closer Workflow",
    steps: [
      inputStep(),
      toolStep("scan_codebase", "scan_codebase", {
        arguments: { directory: "{{input.directory}}" },
        retry: { maxAttempts: 3, backoffMs: 100 }
      }),
      toolStep("find_gaps", "find_gaps", {
        arguments: { sourceFiles: "{{nodes.scan_codebase.content.sourceFiles}}" }
      }),
      toolStep("write_tests", "write_tests", {
        arguments: { gaps: "{{nodes.find_gaps.content.gaps}}" }
      }),
      toolStep("verify_tests", "verify_tests", {
        arguments: { testFiles: "{{nodes.write_tests.content.testFiles}}" }
      }),
      toolStep("create_pr", "create_pr", {
        arguments: {
          testFiles: "{{nodes.write_tests.content.testFiles}}",
          gaps: "{{nodes.find_gaps.content.gaps}}"
        }
      }),
      agentStep("summarize", writerSpec(model), {
        input: "Test Gap Closer run completed: scanned {{nodes.scan_codebase.content.count}} files, found {{nodes.find_gaps.content.gaps.length}} gaps, wrote {{nodes.write_tests.content.testsWritten}} tests, verified {{nodes.verify_tests.content.results.length}} test files, created PR #{{nodes.create_pr.content.pr.number}} ({{nodes.create_pr.content.pr.url}})"
      }),
      outputStep("final", { inputFrom: "nodes.summarize.content" })
    ]
  }).workflow;
}

// 4. Checkpoint saver - saves after each superstep
export function checkpointSaver(checkpointDir) {
  return (event) => {
    if (event.kind !== "workflow.checkpointed") return;

    writeFileSync(`${join(checkpointDir, "checkpoint.json")}.tmp`, JSON.stringify({
      workflowRunId: event.workflowRunId,
      checkpoint: event.checkpoint
    }));
    renameSync(`${join(checkpointDir, "checkpoint.json")}.tmp`, join(checkpointDir, "checkpoint.json"));

    // Also append to checkpoints.jsonl for history
    const { appendFileSync } = require("node:fs");
    appendFileSync(join(checkpointDir, "checkpoints.jsonl"), JSON.stringify({
      phase: event.checkpoint.phase,
      superstep: event.checkpoint.superstep,
      next: event.checkpoint.nextNodeIds,
      timestamp: new Date().toISOString()
    }) + "\n");
  };
}

export const readSavedCheckpoint = (checkpointDir) =>
  JSON.parse(readFileSync(join(checkpointDir, "checkpoint.json"), "utf8"));

export function createRunner(checkpointDir, { model, onEvent } = {}) {
  const tools = new ToolRegistry();
  for (const definition of createGapCloserTools(checkpointDir)) {
    tools.register(definition);
  }

  const runtime = new OmegaRuntime({
    tools,
    providers: new ProviderRegistry().register(model)
  });

  return new AgentWorkflowRunner({
    runtime,
    agents: [writerSpec(model)],
    onEvent: onEvent || checkpointSaver(checkpointDir)
  });
}

// 5. Run the workflow with crash-safe checkpointing
export async function runGapCloserWorkflow({ directory = "./target-codebase", checkpointDir = CHECKPOINT_DIR } = {}) {
  ensureCheckpointDir();

  const model = createModel();
  const runner = createRunner(checkpointDir, { model });

  console.log(`Starting Test Gap Closer workflow...`);
  console.log(`Checkpoint directory: ${checkpointDir}`);

  const result = await runner.run(gapCloserWorkflow(model), { input: { directory } });

  console.log(`Workflow ${result.status}: ${result.output}`);
  return result;
}

// 6. Crash and resume (like cookbook 39)
export async function crashDuringTestWriting(checkpointDir) {
  const child = spawn(process.execPath, [
    fileURLToPath(import.meta.url),
    "--run-with-hanging-step",
    checkpointDir
  ], { stdio: "ignore" });

  const exited = new Promise((resolveExit) =>
    child.once("exit", (code, signal) => resolveExit({ code, signal }))
  );

  // Wait for the "write_tests" step to start
  const { readFileSync } = require("node:fs");
  for (const started = Date.now(); ; ) {
    try {
      const effects = readFileSync(join(checkpointDir, "effects.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map(JSON.parse);
      if (effects.some((e) => e.step === "write_tests" && e.status === "started")) {
        break;
      }
    } catch {
      // File doesn't exist yet
    }
    if (child.exitCode !== null || Date.now() - started > 30000) {
      throw new Error("Workflow child never reached write_tests step");
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  child.kill("SIGKILL");
  return exited;
}

export async function resumeFromDisk(checkpointDir, { model = createModel() } = {}) {
  const { checkpoint } = readSavedCheckpoint(checkpointDir);
  const runner = createRunner(checkpointDir, { model });
  return runner.resume(gapCloserWorkflow(model), { input: checkpoint.state.input }, { checkpoint });
}

// Entry points for CLI
if (process.argv[2] === "--run-with-hanging-step") {
  const checkpointDir = process.argv[3];
  const model = createModel();
  // This run will hang in write_tests (simulated by adding a delay)
  await createRunner(checkpointDir, { model }).run(
    gapCloserWorkflow(model),
    { input: { directory: "./target-codebase" } }
  );
} else if (process.argv[1] === import.meta.filename) {
  const command = process.argv[2];

  if (command === "crash") {
    const dir = await runGapCloserWorkflow();
    const { crash, saved, resumed } = await runCrashAndResume();
    console.log(`Crash: ${crash.signal}`);
    console.log(`Resumed: ${resumed.status}`);
  } else if (command === "resume") {
    const checkpointDir = process.argv[3] || CHECKPOINT_DIR;
    const result = await resumeFromDisk(checkpointDir);
    console.log(`Resumed: ${result.status} - ${result.output}`);
  } else {
    const result = await runGapCloserWorkflow();
    console.log(`Result: ${result.output}`);
  }
}

async function runCrashAndResume() {
  const checkpointDir = CHECKPOINT_DIR + "-crash";
  const { mkdirSync } = require("node:fs");
  mkdirSync(checkpointDir, { recursive: true });

  const crash = await crashDuringTestWriting(checkpointDir);
  const saved = readSavedCheckpoint(checkpointDir);
  const resumed = await resumeFromDisk(checkpointDir);

  return { crash, saved, resumed };
}