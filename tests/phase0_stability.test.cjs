'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');

// Mock Electron modules
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') {
    return {
      app: {
        whenReady: () => new Promise(() => {}),
        on: () => {},
        getPath: () => process.cwd(),
      },
      BrowserWindow: class {
        static getAllWindows() { return []; }
        loadFile() {}
        loadURL() {}
        on() {}
      },
      ipcMain: { handle: async () => {}, removeHandler: () => {}, on: () => {} },
      Notification: class {
        static isSupported() { return true; }
        show() {}
      },
      shell: { openPath: async () => ({}) },
    };
  }
  return origLoad.call(this, request, parent, isMain);
};

const { _internal } = require('../main.cjs');
const { withInstallerLock, cleanStaleInstallerCache, killProcessTree } = _internal;

async function runTests() {
  console.log('\n[Phase 0.4 Tests] Process Tree & Mutex Queue Stability\n');

  // Test 1: withInstallerLock guarantees sequential execution
  {
    console.log('  TEST 1: withInstallerLock sequential mutex ordering');
    const order = [];

    const task1 = withInstallerLock(async (release) => {
      order.push('start-1');
      await new Promise(r => setTimeout(r, 50));
      order.push('end-1');
      release();
    });

    const task2 = withInstallerLock(async (release) => {
      order.push('start-2');
      await new Promise(r => setTimeout(r, 20));
      order.push('end-2');
      release();
    });

    const task3 = withInstallerLock(async (release) => {
      order.push('start-3');
      order.push('end-3');
      release();
    });

    await Promise.all([task1, task2, task3]);

    assert.deepEqual(
      order,
      ['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3'],
      'Tasks must execute strictly sequentially without overlapping'
    );
    console.log('  PASS  withInstallerLock executes tasks strictly one-after-another');
  }

  // Test 2: withInstallerLock continues queue even if an inner task throws
  {
    console.log('  TEST 2: withInstallerLock error resilience');
    const order = [];

    const failingTask = withInstallerLock(() => {
      order.push('failing-task');
      throw new Error('Simulated failure during installer setup');
    });

    const subsequentTask = withInstallerLock((release) => {
      order.push('subsequent-task');
      release();
    });

    await Promise.allSettled([failingTask, subsequentTask]);

    assert.deepEqual(
      order,
      ['failing-task', 'subsequent-task'],
      'Subsequent task must execute even if previous task threw'
    );
    console.log('  PASS  Queue unlocks and proceeds even if a prior task errors');
  }

  // Test 3: cleanStaleInstallerCache safety
  {
    console.log('  TEST 3: cleanStaleInstallerCache handles edge cases safely');
    assert.doesNotThrow(() => cleanStaleInstallerCache(null));
    assert.doesNotThrow(() => cleanStaleInstallerCache(''));
    assert.doesNotThrow(() => cleanStaleInstallerCache('A'));
    assert.doesNotThrow(() => cleanStaleInstallerCache('Google.Chrome'));
    assert.doesNotThrow(() => cleanStaleInstallerCache('NonExistentPackage.123'));
    console.log('  PASS  cleanStaleInstallerCache runs safely with null, empty, or real IDs');
  }

  // Test 4: killProcessTree safety
  {
    console.log('  TEST 4: killProcessTree handles edge cases safely');
    assert.doesNotThrow(() => killProcessTree(null));
    assert.doesNotThrow(() => killProcessTree(undefined));
    assert.doesNotThrow(() => killProcessTree(0));
    assert.doesNotThrow(() => killProcessTree(-1));
    console.log('  PASS  killProcessTree does not throw on invalid or empty PIDs');
  }

  console.log('\n==================================================');
  console.log('  RESULT: All Phase 0.4 stability tests passed!');
  console.log('==================================================\n');
}

runTests().catch(err => {
  console.error('Test suite failed:', err);
  process.exit(1);
});

