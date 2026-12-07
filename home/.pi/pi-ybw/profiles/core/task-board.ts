/**
 * Shared task board for pi-orchestrator, inspired by Claude Code Agent Teams:
 * tasks have explicit status, optional file ownership, and dependency ids that
 * automatically unblock downstream work when prerequisites complete.
 *
 * State is persisted as custom entries on the coordinator's session branch so
 * `-c` and `/resume` keep the task board intact.
 */

export const TASK_ENTRY_TYPE = "pi-orchestrator:tasks";

export type TaskStatus = "pending" | "in_progress" | "completed" | "failed";
export type EffectiveTaskStatus = TaskStatus | "blocked";

export interface TaskItem {
  id: string;
  title: string;
  status: TaskStatus;
  dependsOn: string[];
  owner?: string;
  files?: string[];
  note?: string;
  createdAt: number;
  updatedAt: number;
}

export interface CreateTaskInput {
  id?: string;
  title: string;
  dependsOn?: string[];
  owner?: string;
  files?: string[];
  note?: string;
}

export interface UpdateTaskInput {
  status?: TaskStatus;
  owner?: string;
  files?: string[];
  note?: string;
}

const VALID_STATUS = new Set<string>(["pending", "in_progress", "completed", "failed"]);

function isTaskItem(value: unknown): value is TaskItem {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return typeof item.id === "string" && item.id.length > 0
    && typeof item.title === "string" && item.title.length > 0
    && typeof item.status === "string" && VALID_STATUS.has(item.status)
    && Array.isArray(item.dependsOn) && item.dependsOn.every((dep) => typeof dep === "string");
}

export class TaskBoard {
  private readonly tasks = new Map<string, TaskItem>();
  private nextId = 1;

  create(input: CreateTaskInput, now = Date.now()): TaskItem {
    const title = input.title.trim();
    if (!title) throw new Error("Task title must not be empty.");
    const id = input.id?.trim() || `T${this.nextId++}`;
    if (this.tasks.has(id)) throw new Error(`Task "${id}" already exists.`);
    const match = /^T(\d+)$/.exec(id);
    if (match) this.nextId = Math.max(this.nextId, Number(match[1]) + 1);
    const dependsOn = [...new Set((input.dependsOn ?? []).map((dep) => dep.trim()).filter(Boolean))];
    if (dependsOn.includes(id)) throw new Error(`Task "${id}" cannot depend on itself.`);
    const files = input.files?.map((f) => f.trim()).filter(Boolean);
    const item: TaskItem = {
      id,
      title,
      status: "pending",
      dependsOn,
      ...(input.owner?.trim() ? { owner: input.owner.trim() } : {}),
      ...(files?.length ? { files } : {}),
      ...(input.note?.trim() ? { note: input.note.trim() } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.tasks.set(id, item);
    return item;
  }

  update(id: string, patch: UpdateTaskInput, now = Date.now()): { item: TaskItem; unblocked: TaskItem[] } {
    const item = this.tasks.get(id.trim());
    if (!item) throw new Error(`Unknown task "${id}".`);
    const wasBlocked = new Set(this.list().filter((task) => this.effectiveStatus(task) === "blocked").map((task) => task.id));
    if (patch.status) item.status = patch.status;
    if (patch.owner !== undefined) {
      const owner = patch.owner.trim();
      if (owner) item.owner = owner;
      else delete item.owner;
    }
    if (patch.files !== undefined) {
      const files = patch.files.map((f) => f.trim()).filter(Boolean);
      if (files.length) item.files = files;
      else delete item.files;
    }
    if (patch.note !== undefined) {
      const note = patch.note.trim();
      if (note) item.note = note;
      else delete item.note;
    }
    item.updatedAt = now;
    const unblocked = this.list().filter((task) => wasBlocked.has(task.id) && this.effectiveStatus(task) === "pending");
    return { item, unblocked };
  }

  get(id: string): TaskItem | undefined {
    return this.tasks.get(id.trim());
  }

  list(): TaskItem[] {
    return [...this.tasks.values()];
  }

  effectiveStatus(task: TaskItem): EffectiveTaskStatus {
    if (task.status !== "pending" || task.dependsOn.length === 0) return task.status;
    for (const depId of task.dependsOn) {
      const dep = this.tasks.get(depId);
      if (!dep || dep.status !== "completed") return "blocked";
    }
    return "pending";
  }

  /** Prerequisite task ids that are not yet completed. */
  unmetDependencies(task: TaskItem): string[] {
    return task.dependsOn.filter((depId) => {
      const dep = this.tasks.get(depId);
      return !dep || dep.status !== "completed";
    });
  }

  /** Tasks ready to be delegated right now (pending with all dependencies completed). */
  ready(): TaskItem[] {
    return this.list().filter((task) => this.effectiveStatus(task) === "pending");
  }

  snapshot(): TaskItem[] {
    return this.list().map((task) => ({ ...task, dependsOn: [...task.dependsOn], ...(task.files ? { files: [...task.files] } : {}) }));
  }

  rehydrate(branch: readonly unknown[]): void {
    this.tasks.clear();
    this.nextId = 1;
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const entry = branch[index] as { type?: string; customType?: string; data?: { tasks?: unknown } };
      if (entry?.type !== "custom" || entry.customType !== TASK_ENTRY_TYPE) continue;
      if (!Array.isArray(entry.data?.tasks)) continue;
      for (const candidate of entry.data.tasks) {
        if (!isTaskItem(candidate)) continue;
        this.tasks.set(candidate.id, { ...candidate, dependsOn: [...candidate.dependsOn], ...(candidate.files ? { files: [...candidate.files] } : {}) });
        const match = /^T(\d+)$/.exec(candidate.id);
        if (match) this.nextId = Math.max(this.nextId, Number(match[1]) + 1);
      }
      return;
    }
  }

  format(): string {
    const items = this.list();
    if (items.length === 0) return "No tasks on the board.";
    const icons: Record<EffectiveTaskStatus, string> = {
      pending: "○",
      blocked: "◌",
      in_progress: "◐",
      completed: "✓",
      failed: "✗",
    };
    return items.map((task) => {
      const status = this.effectiveStatus(task);
      const parts = [`${icons[status]} [${task.id}] ${task.title} (${status})`];
      if (task.owner) parts.push(`owner: ${task.owner}`);
      if (task.dependsOn.length) parts.push(`depends: ${task.dependsOn.join(", ")}`);
      if (task.files?.length) parts.push(`files: ${task.files.join(", ")}`);
      if (task.note) parts.push(`— ${task.note}`);
      return parts.join(" · ");
    }).join("\n");
  }

  /** Clean single-line-per-task summary for the interactive `/tasks` command. */
  formatClean(): string {
    const items = this.list();
    if (items.length === 0) return "No tasks on the board.";
    return items.map((task) => {
      const status = this.effectiveStatus(task);
      switch (status) {
        case "completed":
          return `✓ ${task.id}  ${task.title}  done`;
        case "in_progress":
          return `● ${task.id}  ${task.title}  running`;
        case "failed":
          return `✗ ${task.id}  ${task.title}  failed`;
        case "blocked": {
          const waiting = this.unmetDependencies(task);
          const deps = waiting.length > 0 ? waiting : task.dependsOn;
          return `○ ${task.id}  ${task.title}  waiting on ${deps.join(", ")}`;
        }
        case "pending":
          return `○ ${task.id}  ${task.title}  ready`;
      }
    }).join("\n");
  }
}
