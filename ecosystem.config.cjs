const path = require("node:path");

const homeDirectory = process.env.HOME || __dirname;
const nodeBinary = process.env.PLANVISION_NODE_BINARY || process.execPath;
const pythonBinary = process.env.PLANVISION_PYTHON_BINARY || path.join(__dirname, ".venv", "bin", "python");
const logDirectory = path.join(homeDirectory, ".pm2", "logs");

module.exports = {
  apps: [
    {
      name: "planvision-web",
      cwd: __dirname,
      script: "dist/src/runtime/server.js",
      interpreter: nodeBinary,
      exec_mode: "fork",
      instances: 1,
      autorestart: true,
      wait_ready: false,
      kill_timeout: 60 * 1000,
      time: true,
      merge_logs: true,
      out_file: path.join(logDirectory, "planvision-web-out.log"),
      error_file: path.join(logDirectory, "planvision-web-error.log"),
      env_production: {
        NODE_ENV: "production",
        RUN_EMBEDDED_WORKER: "false",
        PYTHON_BINARY: pythonBinary
      }
    },
    {
      name: "planvision-worker",
      cwd: __dirname,
      script: "dist/src/runtime/worker.js",
      interpreter: nodeBinary,
      exec_mode: "fork",
      instances: 1,
      autorestart: true,
      wait_ready: false,
      kill_timeout: 31 * 60 * 1000,
      time: true,
      merge_logs: true,
      out_file: path.join(logDirectory, "planvision-worker-out.log"),
      error_file: path.join(logDirectory, "planvision-worker-error.log"),
      env_production: {
        NODE_ENV: "production",
        PYTHON_BINARY: pythonBinary
      }
    }
  ]
};
