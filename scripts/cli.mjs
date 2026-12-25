import path from "node:path";

export class UsageError extends Error {}

// 各命令均接受一个可选项目目录，选项可放在目录之前或之后。
export function parseArgs(argv, { switches = [], values = [] } = {}) {
  const flags = new Map();
  let project;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (!flag.startsWith("--")) {
      if (project !== undefined || !flag.trim() || flag.includes("\0")) throw new UsageError(`无效参数：${flag}`);
      project = flag;
      continue;
    }
    if (flags.has(flag)) throw new UsageError(`重复参数：${flag}`);
    if (switches.includes(flag)) {
      flags.set(flag, true);
      continue;
    }
    if (!values.includes(flag)) {
      throw new UsageError(`未知参数：${flag}`);
    }
    const value = argv[++i];
    if (!value?.trim() || value.startsWith("--") || value.includes("\0")) throw new UsageError(`${flag} 缺少参数值`);
    flags.set(flag, value);
  }
  return { projectDir: path.resolve(project ?? "."), flags };
}

export async function runCli(main, usage) {
  try {
    await main();
  } catch (err) {
    console.error(`✗ ${err.message}`);
    if (usage && err instanceof UsageError) {
      console.error(`用法：${usage}`);
      process.exitCode = 2;
    } else if (!process.exitCode) {
      process.exitCode = 1;
    }
  }
}
