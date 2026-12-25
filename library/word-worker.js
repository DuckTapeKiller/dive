"use strict";

// Fills the word index in a thread of its own. See completeWordIndex().

const { parentPort, workerData } = require("worker_threads");
const { fillWordIndex } = require("./store");

fillWordIndex(workerData.config, {
  onProgress: (progress) => parentPort.postMessage(progress),
}).catch((error) => {
  // Thrown outside the promise so that it reaches the thread that started this.
  setImmediate(() => {
    throw error;
  });
});
