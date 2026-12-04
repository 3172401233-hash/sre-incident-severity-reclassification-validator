#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runValidation } from './validator.js';


function parseArgs(argv) {
  const options = { input: null, out: null, summaryOnly: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--out') {
      options.out = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--out=')) {
      options.out = arg.slice('--out='.length);
    } else if (arg === '--summary') {
      options.summaryOnly = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (!arg.startsWith('-')) {
      options.input = arg;
    }
  }
  return options;
}

function printHelp() {
  process.stdout.write([
    '用法: node src/cli.js [输入文件] [--out 报告文件] [--summary]',
    '',
    '  输入文件默认为 examples/incident-input.json；传入 - 可从 stdin 读取 JSON。',
    '  --out <path>   将完整 JSON 报告写入文件，并在 stdout 打印中文摘要。',
    '  --summary      只打印中文摘要，不输出完整 JSON。',
    '  -h, --help     显示帮助。',
    '',
    '本工具只做离线验证，不会发送任何通知。',
    '',
  ].join('\n'));
}

function printSummary(report, outPath) {
  const summary = report.summary;
  const lines = [
    `✅ 分级变更校验完成：${report.incident.id}${report.incident.title ? `（${report.incident.title}）` : ''}`,
    `等级路径：${summary.severityPath.join(' → ')}（最高 ${summary.highestSeverity}，共 ${summary.stageCount} 个阶段）`,
    `错误等级：${summary.wrongLevelCount} 项（旧系统粘滞等级 + 事件声称等级冲突）`,
    `漏通知：${summary.missedNotificationCount} 条，其中升级阶段 ${summary.missedEscalationNotificationCount} 条；旧系统错位发送 ${summary.staleLegacySendCount} 条`,
    `重复处理：${summary.duplicateUpgradeGroupCount} 组重复升级已合并（${summary.duplicateUpgradeEventCount} 个重复事件），幂等抑制 ${summary.suppressedDuplicateAttemptCount} 次重复投递`,
    `晚到回写：${summary.lateWritebackCount} 条已按事件时间重新归位`,
    `预算影响：正确归因 ${summary.correctBudgetErrorSeconds} 误差秒；旧预算 ${summary.legacyBudgetErrorSeconds} 误差秒；少计 ${summary.budgetUnderreportedSeconds} 误差秒`,
    `恢复顺序（${summary.recoveryPhaseCount} 个阶段）：${report.recovery.order
      .map((item) => `${item.seq}) ${item.id} ${item.type} ${item.at}`)
      .join(' → ')}`,
    `通知模式：dry-run，生成 ${summary.requiredNotificationCount} 条计划 / ${summary.dryRunDeliveryCount} 条投递记录，未发送任何真实通知`,
  ];
  if (outPath) {
    lines.push(`完整报告已写入：${outPath}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

async function readInput(inputArg) {
  if (inputArg === '-') {
    return await new Promise((resolve, reject) => {
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => { data += chunk; });
      process.stdin.on('end', () => resolve(data));
      process.stdin.on('error', reject);
    });
  }
  return await readFile(inputArg, 'utf8');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const inputPath = options.input
    ? path.resolve(options.input)
    : path.join(repoRoot, 'examples', 'incident-input.json');

  try {
    const raw = await readInput(options.input === '-' ? '-' : inputPath);
    const input = JSON.parse(raw);
    const report = runValidation(input);
    report.meta = {
      tool: 'sre-incident-severity-reclassification-validator',
      toolVersion: report.toolVersion,
      node: process.version,
      nodeVerified: 'v24.16.0',
      generatedAt: new Date().toISOString(),
      inputPath: options.input === '-' ? '<stdin>' : inputPath,
      notificationsSent: false,
    };

    if (options.out) {
      const outPath = path.resolve(options.out);
      await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      printSummary(report, outPath);
    } else if (options.summaryOnly) {
      printSummary(report, null);
    } else {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    }
  } catch (error) {
    process.stderr.write(`校验失败：${error.message}\n`);
    process.exitCode = 1;
  }
}

main();
