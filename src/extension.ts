import * as vscode from "vscode";
import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";

const DEFAULT_HOME = "/home/s82rmasu";
const DEFAULT_SUBMIT_DIR = "/home/s82rmasu/LAB-DL-PHYC/";
const COMMAND_TIMEOUT_MS = 15000;

interface PartitionInfo {
  rawName: string;
  cleanName: string;
  avail: string;
  timeLimit: string;
  nodesAIOT: string;
  gresList: string[];
}

interface NodeInfo {
  name: string;
  state: string;
  gres: string;
  cpus: string;
  memoryMb: string;
}

interface JobInfo {
  jobId: string;
  partition: string;
  name: string;
  state: string;
  elapsed: string;
  reason: string;
  workDir: string;
}

type NodeKind =
  | "root-partitions"
  | "root-jobs"
  | "quick-submit"
  | "partition"
  | "node"
  | "job"
  | "info";

class SlurmTreeItem extends vscode.TreeItem {
  constructor(
    public readonly kind: NodeKind,
    label: string,
    collapsibleState: vscode.TreeItemCollapsibleState,
    public readonly partition?: PartitionInfo,
    public readonly job?: JobInfo
  ) {
    super(label, collapsibleState);
  }
}

function runCommand(
  command: string,
  args: string[],
  cwd?: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { cwd, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr?.trim() || error.message;
          reject(new Error(`${command} failed: ${detail}`));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

function formatGpuSummary(gres: string): string {
  const trimmed = gres.trim();
  if (!trimmed || trimmed === "(null)" || trimmed === "N/A") {
    return "0 GPUs";
  }

  let totalGpus = 0;
  for (const part of trimmed.split(",")) {
    const match = part.trim().match(/^gpu:(?:[^:]+:)?(\d+)/i);
    if (match) {
      totalGpus += parseInt(match[1], 10);
    }
  }

  if (totalGpus > 0) {
    return `${totalGpus} GPU${totalGpus === 1 ? "" : "s"}`;
  }
  return trimmed;
}

/**
 * Expands Slurm compressed hostlists such as "bender[01-03,05]" into individual node names.
 * Leaves plain node names untouched.
 */
function expandSlurmHostlist(hostExpr: string): string[] {
  const trimmed = hostExpr.trim();
  const bracketIdx = trimmed.indexOf("[");
  if (bracketIdx === -1 || !trimmed.endsWith("]")) {
    return trimmed ? [trimmed] : [];
  }

  const prefix = trimmed.slice(0, bracketIdx);
  const inner = trimmed.slice(bracketIdx + 1, -1);
  const result: string[] = [];

  for (const token of inner.split(",")) {
    const part = token.trim();
    if (!part) {
      continue;
    }
    const rangeMatch = part.match(/^(\d+)-(\d+)$/);
    if (rangeMatch) {
      const startStr = rangeMatch[1];
      const endStr = rangeMatch[2];
      const start = parseInt(startStr, 10);
      const end = parseInt(endStr, 10);
      const padWidth = startStr.length;
      if (!Number.isNaN(start) && !Number.isNaN(end) && end >= start) {
        for (let i = start; i <= end; i++) {
          result.push(`${prefix}${String(i).padStart(padWidth, "0")}`);
        }
        continue;
      }
    }
    result.push(`${prefix}${part}`);
  }

  return result;
}

function getNodeStateIcon(state: string): vscode.ThemeIcon {
  const normalized = state.trim().toLowerCase().replace(/[^a-z]+$/g, "");
  if (normalized === "idle") {
    return new vscode.ThemeIcon(
      "circle-filled",
      new vscode.ThemeColor("charts.green")
    );
  }
  if (normalized === "mix" || normalized === "mixed") {
    return new vscode.ThemeIcon(
      "circle-filled",
      new vscode.ThemeColor("charts.yellow")
    );
  }
  if (
    normalized === "alloc" ||
    normalized === "allocated" ||
    normalized === "drain" ||
    normalized === "draining" ||
    normalized === "drained" ||
    normalized === "down" ||
    normalized === "fail" ||
    normalized === "failing"
  ) {
    return new vscode.ThemeIcon(
      "circle-filled",
      new vscode.ThemeColor("charts.red")
    );
  }
  return new vscode.ThemeIcon(
    "circle-filled",
    new vscode.ThemeColor("charts.red")
  );
}

function getJobStateIcon(state: string): vscode.ThemeIcon {
  const normalized = state.trim().toUpperCase();
  if (normalized === "RUNNING" || normalized === "R") {
    return new vscode.ThemeIcon(
      "play-circle",
      new vscode.ThemeColor("charts.green")
    );
  }
  if (normalized === "PENDING" || normalized === "PD") {
    return new vscode.ThemeIcon(
      "clock",
      new vscode.ThemeColor("charts.yellow")
    );
  }
  if (normalized === "COMPLETING" || normalized === "CG") {
    return new vscode.ThemeIcon(
      "loading~spin",
      new vscode.ThemeColor("charts.blue")
    );
  }
  return new vscode.ThemeIcon("circle-outline");
}

function parsePartitions(output: string): PartitionInfo[] {
  const byName = new Map<string, PartitionInfo>();

  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const parts = trimmed.split("|");
    if (parts.length < 5) {
      continue;
    }
    const [rawName, avail, timeLimit, nodesAIOT, gres] = parts.map((p) =>
      p.trim()
    );
    const cleanName = rawName.replace(/\*$/, "");
    const existing = byName.get(cleanName);

    if (!existing) {
      byName.set(cleanName, {
        rawName,
        cleanName,
        avail,
        timeLimit,
        nodesAIOT,
        gresList: gres && gres !== "(null)" ? [gres] : [],
      });
    } else if (gres && gres !== "(null)" && !existing.gresList.includes(gres)) {
      existing.gresList.push(gres);
    }
  }

  return Array.from(byName.values());
}

function parseNodes(output: string): NodeInfo[] {
  const nodes: NodeInfo[] = [];

  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const parts = trimmed.split("|");
    if (parts.length < 5) {
      continue;
    }
    const [hostExpr, state, gres, cpus, memoryMb] = parts.map((p) =>
      p.trim()
    );
    for (const nodeName of expandSlurmHostlist(hostExpr)) {
      nodes.push({
        name: nodeName,
        state,
        gres,
        cpus,
        memoryMb,
      });
    }
  }

  return nodes;
}

function parseJobs(output: string): JobInfo[] {
  const jobs: JobInfo[] = [];

  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const parts = trimmed.split("|");
    if (parts.length < 7) {
      continue;
    }
    const [jobId, partition, name, state, elapsed, reason, workDir] = parts.map(
      (p) => p.trim()
    );
    jobs.push({
      jobId,
      partition,
      name,
      state,
      elapsed,
      reason,
      workDir,
    });
  }

  return jobs;
}

class BonnHpcTreeProvider implements vscode.TreeDataProvider<SlurmTreeItem> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    SlurmTreeItem | undefined | void
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: SlurmTreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: SlurmTreeItem): Promise<SlurmTreeItem[]> {
    if (!element) {
      return this.getRootItems();
    }

    switch (element.kind) {
      case "root-partitions":
        return this.getPartitionItems();
      case "partition":
        return element.partition
          ? this.getNodeItems(element.partition.cleanName)
          : [];
      case "root-jobs":
        return this.getJobItems();
      default:
        return [];
    }
  }

  private getRootItems(): SlurmTreeItem[] {
    const partitionsRoot = new SlurmTreeItem(
      "root-partitions",
      "Partitions & Nodes",
      vscode.TreeItemCollapsibleState.Expanded
    );
    partitionsRoot.id = "root-partitions";
    partitionsRoot.iconPath = new vscode.ThemeIcon("server");

    const jobsRoot = new SlurmTreeItem(
      "root-jobs",
      "My Jobs",
      vscode.TreeItemCollapsibleState.Expanded
    );
    jobsRoot.id = "root-jobs";
    jobsRoot.iconPath = new vscode.ThemeIcon("list-unordered");

    const quickSubmit = new SlurmTreeItem(
      "quick-submit",
      "Quick Submit",
      vscode.TreeItemCollapsibleState.None
    );
    quickSubmit.id = "root-quick-submit";
    quickSubmit.description = "Run sbatch on a .sh script";
    quickSubmit.tooltip =
      "Prompt for a .sh script path and submit it via sbatch";
    quickSubmit.iconPath = new vscode.ThemeIcon("play");
    quickSubmit.command = {
      command: "bonnHpc.quickSubmit",
      title: "Quick Submit",
    };

    return [partitionsRoot, jobsRoot, quickSubmit];
  }

  private async getPartitionItems(): Promise<SlurmTreeItem[]> {
    try {
      const stdout = await runCommand("sinfo", [
        "-h",
        "-o",
        "%P|%a|%l|%F|%G",
      ]);
      const partitions = parsePartitions(stdout);
      if (partitions.length === 0) {
        return [this.createInfoItem("No partitions found", "info")];
      }

      return partitions.map((part) => {
        const gresDisplay =
          part.gresList.length > 0 ? part.gresList.join(", ") : "(null)";
        const item = new SlurmTreeItem(
          "partition",
          `${part.rawName} (${part.avail})`,
          vscode.TreeItemCollapsibleState.Collapsed,
          part
        );
        item.id = `partition:${part.cleanName}`;
        item.description = `Nodes A/I/O/T: ${part.nodesAIOT} | ${gresDisplay}`;
        item.iconPath = new vscode.ThemeIcon("layers");
        item.tooltip = new vscode.MarkdownString(
          [
            `**Partition:** \`${part.rawName}\``,
            `**Status:** ${part.avail}`,
            `**Time Limit:** \`${part.timeLimit}\``,
            `**Nodes (A/I/O/T):** \`${part.nodesAIOT}\``,
            `**Full GPU GRES:** \`${gresDisplay}\``,
          ].join("  \n")
        );
        return item;
      });
    } catch (err) {
      return [
        this.createInfoItem(
          `Error querying partitions: ${
            err instanceof Error ? err.message : String(err)
          }`,
          "error"
        ),
      ];
    }
  }

  private async getNodeItems(
    partitionCleanName: string
  ): Promise<SlurmTreeItem[]> {
    try {
      const stdout = await runCommand("sinfo", [
        "-h",
        "-p",
        partitionCleanName,
        "-o",
        "%N|%t|%G|%c|%m",
      ]);
      const nodes = parseNodes(stdout);
      if (nodes.length === 0) {
        return [this.createInfoItem("No nodes reported", "info")];
      }

      return nodes.map((node, index) => {
        const gpuSummary = formatGpuSummary(node.gres);
        const item = new SlurmTreeItem(
          "node",
          node.name,
          vscode.TreeItemCollapsibleState.None
        );
        item.id = `node:${partitionCleanName}:${node.name}:${index}`;
        item.description = `${node.state} | ${gpuSummary} | ${node.cpus} CPUs`;
        item.iconPath = getNodeStateIcon(node.state);
        item.tooltip = new vscode.MarkdownString(
          [
            `**Node:** \`${node.name}\``,
            `**State:** \`${node.state}\``,
            `**GPUs / GRES:** \`${node.gres || "(null)"}\``,
            `**CPUs:** ${node.cpus}`,
            `**Memory:** ${node.memoryMb} MB`,
          ].join("  \n")
        );
        return item;
      });
    } catch (err) {
      return [
        this.createInfoItem(
          `Error querying nodes: ${
            err instanceof Error ? err.message : String(err)
          }`,
          "error"
        ),
      ];
    }
  }

  private async getJobItems(): Promise<SlurmTreeItem[]> {
    try {
      const stdout = await runCommand("squeue", [
        "--me",
        "-h",
        "-o",
        "%i|%P|%j|%T|%M|%R|%Z",
      ]);
      const jobs = parseJobs(stdout);
      if (jobs.length === 0) {
        return [this.createInfoItem("No active jobs", "info")];
      }

      return jobs.map((job) => {
        const item = new SlurmTreeItem(
          "job",
          `${job.jobId} - ${job.name}`,
          vscode.TreeItemCollapsibleState.None,
          undefined,
          job
        );
        item.id = `job:${job.jobId}`;
        item.description = `${job.state} (${job.elapsed})`;
        item.contextValue = "slurmJob";
        item.iconPath = getJobStateIcon(job.state);
        item.tooltip = new vscode.MarkdownString(
          [
            `**Job ID:** \`${job.jobId}\``,
            `**Name:** \`${job.name}\``,
            `**Partition:** \`${job.partition}\``,
            `**State:** ${job.state} (${job.elapsed})`,
            `**Reason / Nodes:** \`${job.reason || "-"}\``,
            `**Working Directory:** \`${job.workDir || DEFAULT_HOME}\``,
          ].join("  \n")
        );
        return item;
      });
    } catch (err) {
      return [
        this.createInfoItem(
          `Error querying jobs: ${
            err instanceof Error ? err.message : String(err)
          }`,
          "error"
        ),
      ];
    }
  }

  private createInfoItem(
    message: string,
    kind: "info" | "error"
  ): SlurmTreeItem {
    const item = new SlurmTreeItem(
      "info",
      message,
      vscode.TreeItemCollapsibleState.None
    );
    item.iconPath = new vscode.ThemeIcon(
      kind === "error" ? "warning" : "info"
    );
    return item;
  }
}

async function openJobLog(item?: SlurmTreeItem): Promise<void> {
  const job = item?.job;
  if (!job) {
    return;
  }

  const baseDir =
    job.workDir && job.workDir !== "(null)" && job.workDir !== "N/A"
      ? job.workDir
      : DEFAULT_HOME;
  const logPath = path.posix.join(baseDir, `slurm-${job.jobId}.out`);

  try {
    await fs.promises.access(logPath, fs.constants.R_OK);
  } catch {
    vscode.window.showInformationMessage(
      `SLURM log file does not exist yet: ${logPath}`
    );
    return;
  }

  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(logPath));
  await vscode.window.showTextDocument(doc, { preview: false });
}

async function cancelJob(
  treeProvider: BonnHpcTreeProvider,
  item?: SlurmTreeItem
): Promise<void> {
  const job = item?.job;
  if (!job) {
    return;
  }

  const choice = await vscode.window.showWarningMessage(
    `Cancel SLURM job ${job.jobId}?`,
    { modal: true },
    "Cancel Job"
  );
  if (choice !== "Cancel Job") {
    return;
  }

  try {
    await runCommand("scancel", [job.jobId]);
    vscode.window.showInformationMessage(`Cancelled SLURM job ${job.jobId}.`);
    treeProvider.refresh();
  } catch (err) {
    vscode.window.showErrorMessage(
      `Failed to cancel job ${job.jobId}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

async function quickSubmit(treeProvider: BonnHpcTreeProvider): Promise<void> {
  const scriptInput = await vscode.window.showInputBox({
    title: "Quick Submit SLURM Job",
    prompt: "Enter the path to a .sh script to submit with sbatch",
    value: DEFAULT_SUBMIT_DIR,
    valueSelection: [DEFAULT_SUBMIT_DIR.length, DEFAULT_SUBMIT_DIR.length],
    validateInput: (value) => {
      const trimmed = value.trim();
      if (!trimmed || trimmed.endsWith("/")) {
        return "Please enter a full path to a .sh script.";
      }
      return undefined;
    },
  });

  if (!scriptInput) {
    return;
  }

  const scriptPath = scriptInput.trim();
  const scriptDir = path.posix.dirname(scriptPath);

  try {
    const stdout = await runCommand("sbatch", [scriptPath], scriptDir);
    const resultMsg = stdout.trim() || `Submitted ${scriptPath}`;
    vscode.window.showInformationMessage(resultMsg);
    treeProvider.refresh();
  } catch (err) {
    vscode.window.showErrorMessage(
      `sbatch failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const treeProvider = new BonnHpcTreeProvider();

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("bonnHpcTree", treeProvider),
    vscode.commands.registerCommand("bonnHpc.refresh", () => {
      treeProvider.refresh();
    }),
    vscode.commands.registerCommand("bonnHpc.openLog", (item?: SlurmTreeItem) =>
      openJobLog(item)
    ),
    vscode.commands.registerCommand(
      "bonnHpc.cancelJob",
      (item?: SlurmTreeItem) => cancelJob(treeProvider, item)
    ),
    vscode.commands.registerCommand("bonnHpc.quickSubmit", () =>
      quickSubmit(treeProvider)
    )
  );
}

export function deactivate(): void {
  // No background timers or persistent resources to clean up.
}
