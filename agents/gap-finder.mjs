import { tool, agent, runAgent } from "@future-agi/omega-core";
import { glob } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

// Tool: list source files in a directory
export const listSourceFiles = tool({
  name: "list_source_files",
  description: "List all source files (.js, .ts, .jsx, .tsx) in a given directory recursively",
  inputSchema: {
    directory: { type: "string", description: "Root directory to search" }
  },
  execute: async ({ directory }) => {
    const extensions = [".js", ".ts", ".jsx", ".tsx"];
    const entries = await glob("**/*", {
      path: join(directory),
      includeIgnored: false,
      max_paths: 1000
    });

    const sourceFiles = entries
      .filter(
        (entry) =>
          typeof entry === "string" &&
          extensions.some((ext) => entry.endsWith(ext))
      )
      .filter((entry) => !entry.includes("node_modules"));

    return sourceFiles;
  }
});

// Tool: read a source file
export const readSourceFile = tool({
  name: "read_source_file",
  description: "Read the content of a source file",
  inputSchema: {
    filePath: { type: "string", description: "Path to the source file" }
  },
  execute: async ({ filePath }) => {
    const content = await readFile(filePath, "utf8");
    return { content };
  }
});

// Tool: check if a file has tests (looks for test imports/descriptions)
export const checkTestCoverage = tool({
  name: "check_test_coverage",
  description: "Check if a source file has corresponding tests by looking for test function patterns",
  inputSchema: {
    sourceFilePath: { type: "string", description: "Path to the source file" },
    testDirectory: { type: "string", description: "Directory where tests are stored" }
  },
  execute: async ({ sourceFilePath, testDirectory }) => {
    // Read the source file to understand its functions/exports
    const sourceContent = await readFile(sourceFilePath, "utf8");

    // Extract function names (simplified regex for function declarations and exports)
    const functionNames = sourceContent.match(
      /(?:export\s+)?(?:function|const|let)\s+(\w+)\s*\(/g
    ) || [];

    // Look for test file patterns
    const testFilePattern = sourceFilePath
      .replace(/\.[^.]+$/, "")
      .replace(/\.src\/|\.lib\/|\.app\//, "")
      .split("/")
      .pop();

    const hasTestFile = testFilePattern
      ? await glob(`**/${testFilePattern}.test.*`, {
          path: testDirectory,
          includeIgnored: false,
          max_paths: 50
        }).then((files) => files.length > 0)
      : false;

    return {
      functionNames: functionNames.map((f) => f.trim()),
      totalFunctions: functionNames.length,
      hasTestFile,
      testFileCount: hasTestFile ? (await glob(`**/${testFilePattern}.test.*`, {
        path: testDirectory,
        includeIgnored: false,
        max_paths: 50
      })).length : 0
    };
  }
});

// Agent: GapFinder - finds functions without tests
export const gapFinder = agent({
  name: "GapFinder",
  instructions:
    "You are GapFinder, an agent that analyzes a codebase to find functions that don't have tests or have weak tests. Your job is to:\n1. List all source files in the target directory\n2. For each source file, check if it has corresponding test files\n3. Identify functions that lack test coverage\n4. Report the gaps with file paths, function names, and suggested test approaches\n\nAlways be thorough and report exact file paths and function names.",
  model: "openai:gpt-4o-mini",
  tools: [listSourceFiles, readSourceFile, checkTestCoverage]
});

// Run GapFinder to find test gaps
export async function findTestGaps({ directory, testDirectory } = {}) {
  const defaultDir = directory || process.env.TARGET_CODEBASE_PATH || "./target-codebase";
  const defaultTestDir = testDirectory || `${defaultDir}/__tests__`;

  console.log(`GapFinder: Analyzing codebase at ${defaultDir}`);
  console.log(`GapFinder: Checking test directory ${defaultTestDir}`);

  const result = await runAgent(
    gapFinder,
    `Find all functions without tests in the codebase at: ${defaultDir}. Report each function's file path, name, and whether it has a test file. Provide a summary of total functions and gaps found.`,
    {
      providers: [],
      // In a real setup, you'd provide a model provider
      // For now, we'll use the scripted model behavior
    }
  );

  return result;
}

if (process.argv[1] === import.meta.filename) {
  const dir = process.argv[2] || undefined;
  findTestGaps({ directory: dir }).then((result) => {
    console.log("\n=== GAP FINDER RESULTS ===");
    console.log(result.content || JSON.stringify(result, null, 2));
  });
}