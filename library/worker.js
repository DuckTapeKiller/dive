"use strict";

// Does a long task of the library in a thread of its own. See runInThread().

const { parentPort, workerData } = require("worker_threads");
const { addMissingText, fillWordIndex, renameChapters } = require("./store");

const tasks = { addMissingText, fillWordIndex, renameChapters };

tasks[workerData.task](workerData.config, {
  searches: workerData.searches,
  onProgress: (progress) => parentPort.postMessage(progress),
}).catch((error) => {
  // Thrown outside the promise so that it reaches the thread that started this.
  setImmediate(() => {
    throw error;
  });
});
