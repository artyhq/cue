"use strict";

const { spawn } = require("node:child_process");
const http = require("node:http");
const path = require("node:path");

const DEV_HOST = "127.0.0.1";
const DEV_PORT = 1420;
const DEV_URL = `http://localhost:${DEV_PORT}`;

function probeDevServer() {
  return new Promise((resolve) => {
    const request = http.get(
      {
        host: DEV_HOST,
        port: DEV_PORT,
        path: "/",
        timeout: 1500,
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          const isCueVite =
            response.statusCode === 200 &&
            body.includes("/@vite/client") &&
            body.includes("<title>Cue</title>");
          resolve(isCueVite ? "cue" : "other");
        });
      },
    );

    request.on("timeout", () => {
      request.destroy();
      resolve("other");
    });
    request.on("error", (error) => {
      resolve(error.code === "ECONNREFUSED" ? "free" : "other");
    });
  });
}

function keepAlive() {
  console.log(`Vite already running at ${DEV_URL}, reusing it.`);
  const timer = setInterval(() => {}, 1 << 30);
  const stop = () => {
    clearInterval(timer);
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

function startVite() {
  const viteBin = path.join(__dirname, "..", "node_modules", "vite", "bin", "vite.js");
  const child = spawn(process.execPath, [viteBin, ...process.argv.slice(2)], {
    stdio: "inherit",
    env: process.env,
  });

  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}

probeDevServer().then((state) => {
  if (state === "cue") {
    keepAlive();
    return;
  }

  if (state === "other") {
    console.error(
      `Port ${DEV_PORT} is already in use by another process. Stop that process and retry.`,
    );
    process.exit(1);
  }

  startVite();
});
