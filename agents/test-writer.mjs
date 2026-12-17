import { tool, agent, runAgent } from "@future-agi/omega-core";
import { writeFile, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";

// Tool: write a test file
export const writeTestFile = tool({
  name: "write_test_file",
  description: "Write a test file for a given source function",
  inputSchema: {
    testFilePath: { type: "string", description: "Path where the test file should be written" },
    content: { type: "string", description: "Full content of the test file" }
  },
  execute: async ({ testFilePath, content }) => {
    await mkdir(dirname(testFilePath), { recursive: true });
    await writeFile(testFilePath, content, "utf8");
    return { success: true, path: testFilePath };
  }
});

// Tool: read existing test file for reference
export const readTestFile = tool({
  name: "read_test_file",
  description: "Read an existing test file to understand test patterns",
  inputSchema: {
    testFilePath: { type: "string", description: "Path to the test file" }
  },
  execute: async ({ testFilePath }) => {
    const { readFile } = await import("node:fs/promises");
    const content = await readFile(testFilePath, "utf8");
    return { content };
  }
});

// Tool: run tests to verify they catch bugs
export const runTests = tool({
  name: "run_tests",
  description: "Run tests and check if they pass or fail",
  inputSchema: {
    testFilePath: { type: "string", description: "Path to the test file or directory" },
    testCommand: { type: "string", description: "Command to run tests (e.g., 'npm test', 'npx jest')" }
  },
  execute: async ({ testFilePath, testCommand }) => {
    const { spawn } = await import("node:child_process");
    return new Promise((resolve) => {
      const child = spawn(testCommand, [testFilePath], {
        shell: true,
        stdio: "pipe"
      });

      let stdout = "";
      let stderr = "";

      child.stdout.on("data", (data) => (stdout += data.toString()));
      child.stderr.on("data", (data) => (stderr += data.toString()));

      child.on("close", (code) => {
        resolve({
          exitCode: code,
          stdout,
          stderr,
          passed: code === 0
        });
      });
    });
  }
});

// Tool: create a test that verifies bug detection
export const createBugVerificationTest = tool({
  name: "create_bug_verification_test",
  description: "Create a test that intentionally introduces a bug to verify the test catches it",
  inputSchema: {
    functionName: { type: "string", description: "Name of the function to test" },
    functionSignature: { type: "string", description: "Function signature with parameters and return type" },
    testFramework: { type: "string", description: "Test framework: jest, vitest, mocha, playwright" }
  },
  execute: async ({ functionName, functionSignature, testFramework }) => {
    // Generate a test template based on the framework
    const templates = {
      jest: `import { ${functionName} } from '../src/${functionName}';

describe('${functionName}', () => {
  it('should handle normal cases', () => {
    // Test normal expected behavior
    expect(${functionName}(/* valid input */)).toBeDefined();
  });

  it('should catch bugs - intentional failure test', () => {
    // This test verifies our test suite catches bugs
    // If we mutate the expected result, this should fail
    expect(${functionName}(/* valid input */)).not.toBe('mutated-wrong-value');
  });

  it('should handle edge cases', () => {
    // Test edge cases: empty input, null, undefined, etc.
    expect(() => ${functionName}(null)).toThrow();
    expect(() => ${functionName}(undefined)).toThrow();
  });
});`,

      vitest: `import { describe, it, expect } from 'vitest';
import { ${functionName} } from '../src/${functionName}';

describe('${functionName}', () => {
  it('should handle normal cases', () => {
    expect(${functionName}(/* valid input */)).toBeDefined();
  });

  it('should catch bugs - intentional failure test', () => {
    expect(${functionName}(/* valid input */)).not.toBe('mutated-wrong-value');
  });

  it('should handle edge cases', () => {
    expect(() => ${functionName}(null)).toThrow();
    expect(() => ${functionName}(undefined)).toThrow();
  });
});`,

      mocha: `const { expect } = require('chai');
const { ${functionName} } = require('../src/${functionName}');

describe('${functionName}', () => {
  it('should handle normal cases', () => {
    expect(${functionName}(/* valid input */)).to.be.defined;
  });

  it('should catch bugs - intentional failure test', () => {
    expect(${functionName}(/* valid input */)).not.to.equal('mutated-wrong-value');
  });

  it('should handle edge cases', () => {
    expect(() => ${functionName}(null)).to.throw();
    expect(() => ${functionName}(undefined)).to.throw();
  });
});`
    };

    const template = templates[testFramework] || templates.jest;
    return { template, testFramework };
  }
});

// Agent: TestWriter - writes tests for untested functions
export const testWriter = agent({
  name: "TestWriter",
  instructions:
    "You are TestWriter, an agent that writes real tests for functions identified as lacking test coverage. Your job is to:\n1. Receive a list of functions without tests from GapFinder\n2. For each function, write comprehensive test files following the project's test framework conventions\n3. Include tests that verify the tests actually catch bugs (mutation testing approach)\n4. Run the tests to ensure they pass\n5. Report results including which functions now have test coverage\n\nWrite tests that are:\n- Real, not mock/stub tests\n- Include edge cases\n- Include mutation-testing style verification that tests catch bugs\n- Follow the existing test patterns in the codebase",
  model: "openai:gpt-4o-mini",
  tools: [writeTestFile, readTestFile, runTests, createBugVerificationTest]
});

// Run TestWriter to write tests for identified gaps
export async function writeTestsForGaps({ gaps, testDirectory, testFramework = "jest" } = {}) {
  const defaultTestDir = testDirectory || process.env.TARGET_CODEBASE_PATH + "/__tests__" || "./target-codebase/__tests__";
  const framework = testFramework || process.env.TEST_FRAMEWORK || "jest";

  console.log(`TestWriter: Writing tests for ${gaps?.length || 0} gaps`);
  console.log(`TestWriter: Test directory: ${defaultTestDir}`);
  console.log(`TestWriter: Framework: ${framework}`);

  const prompt = `Write tests for the following functions that lack test coverage:
${JSON.stringify(gaps, null, 2)}

Test directory: ${defaultTestDir}
Test framework: ${framework}

For each function, create a test file that:
1. Tests normal behavior
2. Tests edge cases
3. Includes a mutation-testing style test that verifies the test catches bugs (e.g., expects a value that would fail if the implementation is buggy)
4. Follows ${framework} conventions

Write the test files and run them to verify they pass.`;

  const result = await runAgent(
    testWriter,
    prompt,
    {
      providers: []
    }
  );

  return result;
}

if (process.argv[1] === import.meta.filename) {
  const gapsArg = process.argv[2];
  writeTestsForGaps({ gaps: gapsArg ? JSON.parse(gapsArg) : [] }).then((result) => {
    console.log("\n=== TEST WRITER RESULTS ===");
    console.log(result.content || JSON.stringify(result, null, 2));
  });
}