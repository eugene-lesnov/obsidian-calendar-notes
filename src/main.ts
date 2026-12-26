import {
  Notice,
  Plugin,
  TAbstractFile,
  TFile,
  WorkspaceLeaf,
  getLanguage,
} from "obsidian";

import {
  COMMAND_TOGGLE_CALENDAR_NOTES,
  HOVER_LINK_SOURCE,
  MARKDOWN_EXTENSION,
  RIBBON_ICON,
  VIEW_TYPE_CALENDAR_NOTES,
  createDefaultSettings,
} from "./core/constants";
import { getTodayDateId } from "./core/dateUtils";
import strings, { formatLocalizedString, getLocales, setLocale } from "./core/localization";
import type {
  NewTaskListConfig,
  CalendarNotesSettings,
  TaskList,
  TaskOrder,
} from "./core/types";
import type { ItemKind, Task } from "./data/item";
import { classifyItemFile } from "./data/item";
import type { ItemUpsertResult } from "./data/itemIndex";
import { ItemIndex } from "./data/itemIndex";
import { ItemReconciliationQueue } from "./data/itemReconciliation";
import { findTaskScope, validateTaskLists } from "./data/itemScopes";
import {
  completeRepeatingOccurrence,
  createDatedItem,
  createTask,
  reconcileItemName,
} from "./data/itemMutations";
import type { ReconcileTrigger } from "./data/itemMutations";
import {
  applyExternalTaskCompletion,
  isTaskCompletionTransitioning,
  needsTaskCompletionReconciliation,
  setTaskCompleted,
} from "./data/taskCompletion";
import { initializeManualOrder } from "./data/taskOrdering";
import { CalendarNotesSettingTab } from "./settings";
import { CalendarNotesView } from "./view/CalendarNotesView";
import { TaskListSetupModal } from "./view/TaskListSetupModal";
import { TaskListPickerModal } from "./view/TaskListPickerModal";

const DATE_CHANGE_CHECK_MS = 60000;
const TASK_ORDERS: readonly TaskOrder[] = [
  "title-asc",
  "title-desc",
  "date-asc",
  "date-desc",
  "manual",
];

function isTaskList(value: unknown): value is TaskList {
  if (!value || typeof value !== "object") {
    return false;
  }

  const taskList = value as Partial<TaskList>;
  const completionBehavior = taskList.completionBehavior;

  return typeof taskList.id === "string"
    && typeof taskList.name === "string"
    && (
      taskList.color === undefined
      || taskList.color === null
      || typeof taskList.color === "string"
    )
    && typeof taskList.activeFolder === "string"
    && typeof taskList.newTaskName === "string"
    && typeof taskList.taskTemplate === "string"
    && typeof taskList.order === "string"
    && TASK_ORDERS.includes(taskList.order)
    && Array.isArray(taskList.manualOrder)
    && taskList.manualOrder.every((path) => typeof path === "string")
    && Boolean(completionBehavior)
    && (
      completionBehavior?.type === "keep"
      || (
        completionBehavior?.type === "move"
        && typeof completionBehavior.completedFolder === "string"
      )
    );
}

function normalizeSettings(savedSettings: Partial<CalendarNotesSettings>): CalendarNotesSettings {
  const defaults = createDefaultSettings();
  const settings = Object.assign({}, defaults, savedSettings);

  if (!Array.isArray(settings.taskLists) || !settings.taskLists.every(isTaskList)) {
    settings.taskLists = defaults.taskLists;
  } else {
    settings.taskLists = settings.taskLists.map((taskList) => ({
      id: taskList.id,
      name: taskList.name,
      color: typeof taskList.color === "string" && /^#[0-9a-f]{6}$/i.test(taskList.color)
        ? taskList.color
        : null,
      activeFolder: taskList.activeFolder,
      newTaskName: taskList.newTaskName,
      newTaskPosition: taskList.newTaskPosition === "start" ? "start" : "end",
      taskTemplate: taskList.taskTemplate,
      order: taskList.order,
      manualOrder: [...taskList.manualOrder],
      completionBehavior: taskList.completionBehavior.type === "move"
        ? {
            type: "move",
            completedFolder: taskList.completionBehavior.completedFolder,
          }
        : { type: "keep" },
    }));
  }

  if (!Array.isArray(settings.expandedTaskListIds)) {
    settings.expandedTaskListIds = defaults.expandedTaskListIds;
  } else {
    settings.expandedTaskListIds = [...settings.expandedTaskListIds];
  }

  if (typeof settings.taskListsExpanded !== "boolean") {
    settings.taskListsExpanded = defaults.taskListsExpanded;
  }

  if (typeof settings.syncTaskDateWithFilename !== "boolean") {
    settings.syncTaskDateWithFilename = false;
  }

  return settings;
}

export default class CalendarNotesPlugin extends Plugin {
  settings!: CalendarNotesSettings;
  itemIndex!: ItemIndex;
  isMigrating = false;

  private currentDateId = getTodayDateId();
  private readonly reportedReconcileFailures = new Set<string>();
  private readonly pendingRepeatFiles = new Set<TFile>();
  private readonly taskCompletionQueues = new WeakMap<TFile, Promise<void>>();
  private readonly itemReconciliationQueue = new ItemReconciliationQueue(
    () => this.isMigrating,
    (file, trigger, previousDateId) =>
      reconcileItemName(this.app, this.settings, file, trigger, previousDateId),
  );
  private settingsSaveQueue = Promise.resolve();
  private pendingReindexes = 0;
  private taskListSetupPromise: Promise<TaskList | null> | null = null;

  async onload(): Promise<void> {
    setLocale([getLanguage(), ...getLocales()]);

    await this.loadSettings();

    this.itemIndex = new ItemIndex(this.app, () => this.settings);

    this.registerView(VIEW_TYPE_CALENDAR_NOTES, (leaf) => new CalendarNotesView(leaf, this));

    this.registerHoverLinkSource(HOVER_LINK_SOURCE, {
      display: strings.calendarNotesViewTitle,
      defaultMod: true,
    });

    this.addRibbonIcon(RIBBON_ICON, strings.calendarNotesRibbonLabel, () => {
      void this.toggleView();
    });

    this.registerCommands();
    this.addSettingTab(new CalendarNotesSettingTab(this.app, this));

    this.registerInterval(
      window.setInterval(() => this.checkDateChange(), DATE_CHANGE_CHECK_MS),
    );

    this.app.workspace.onLayoutReady(async () => {
      try {
        validateTaskLists(this.settings);
      } catch (error) {
        console.error("Failed to prepare configured folders.", error);
        new Notice(String(error instanceof Error ? error.message : error));
      }

      this.itemIndex.rebuild();
      this.registerVaultEvents();
      if (this.pruneManualOrders()) {
        this.saveManualOrder();
      }
      this.refreshViews();
    });
  }

  private registerCommands(): void {
    this.addCommand({
      id: COMMAND_TOGGLE_CALENDAR_NOTES,
      name: strings.toggleCalendarNotesCommandLabel,
      callback: () => {
        void this.toggleView();
      },
    });

    this.addCommand({
      id: "create-note-today",
      name: strings.createNoteTodayCommandLabel,
      callback: () => {
        void this.createItemForToday("note");
      },
    });

    this.addCommand({
      id: "create-task-today",
      name: strings.createTaskTodayCommandLabel,
      callback: () => {
        void this.createItemForToday("task");
      },
    });

    this.addCommand({
      id: "reopen-current-task",
      name: strings.reopenCurrentTaskCommandLabel,
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        const item = file ? classifyItemFile(this.app, file, this.settings) : null;
        const available = item?.kind === "task" && item.done;

        if (available && !checking) {
          void setTaskCompleted(this.app, this.settings, item, false).catch((error) => {
            new Notice(String(error instanceof Error ? error.message : error));
          });
        }

        return available;
      },
    });
  }

  private async createItemForToday(kind: ItemKind): Promise<void> {
    try {
      if (kind === "task") {
        const taskList = await this.selectTaskList(strings.setupAndCreateTaskLabel);

        if (!taskList) {
          return;
        }

        const file = await createTask(this.app, this.settings, taskList, getTodayDateId());
        await this.app.workspace.getLeaf(false).openFile(file);
        return;
      }

      const file = await createDatedItem(this.app, this.settings, kind, getTodayDateId());

      await this.app.workspace.getLeaf(false).openFile(file);
    } catch (error) {
      new Notice(String(error instanceof Error ? error.message : error));
    }
  }

  private checkDateChange(): void {
    const todayDateId = getTodayDateId();

    if (todayDateId === this.currentDateId) {
      return;
    }

    this.currentDateId = todayDateId;
    this.forEachView((view) => view.scheduleRender());
  }

  private registerVaultEvents(): void {
    const { metadataCache, vault } = this.app;

    this.registerEvent(
      vault.on("create", (file: TAbstractFile) => {
        const result = this.handleFileEvent(file, () => this.itemIndex.upsert(file));

        this.applyItemIndexChange(result.changed);
        this.syncManualOrder(result);
      }),
    );

    this.registerEvent(
      vault.on("delete", (file: TAbstractFile) => {
        const result = this.handleFileEvent(file, () => this.itemIndex.remove(file.path));

        this.applyItemIndexChange(result.changed);
        this.syncManualOrder(result);
      }),
    );

    this.registerEvent(
      vault.on("rename", (file: TAbstractFile, oldPath: string) => {
        const result = this.handleFileEvent(file, () => this.itemIndex.rename(file, oldPath));

        this.applyItemIndexChange(result.changed);
        this.syncManualOrder(result, oldPath);
        this.reconcile(file, "name");
      }),
    );

    this.registerEvent(
      metadataCache.on("changed", (file: TAbstractFile) => {
        const result = this.handleFileEvent(file, () => this.itemIndex.upsert(file));

        this.applyItemIndexChange(result.changed);
        this.syncManualOrder(result);
        const previousDateId = result.previous?.kind === "task"
          ? result.previous.dateId
          : undefined;

        this.reconcile(file, "frontmatter", previousDateId);
      }),
    );

    this.registerEvent(
      metadataCache.on("resolved", () => {
        if (this.pruneManualOrders()) {
          this.saveManualOrder();
        }
      }),
    );
  }

  private handleFileEvent(
    file: TAbstractFile,
    action: () => ItemUpsertResult,
  ): ItemUpsertResult {
    if (!(file instanceof TFile)) {
      return { changed: false, previous: null, current: null };
    }

    const result = action();

    const { previous, current } = result;

    if (current?.kind === "task") {
      const pluginTransition = isTaskCompletionTransitioning(current.file);
      const completionChanged = previous?.kind === "task" && previous.done !== current.done;
      const synchronizeExternal = !pluginTransition
        && (
          completionChanged
          || (!this.isMigrating && needsTaskCompletionReconciliation(this.settings, current))
        );
      const advanceRepeat = completionChanged && current.done && Boolean(current.repeat);

      if (this.isMigrating && advanceRepeat) {
        this.pendingRepeatFiles.add(file);
      } else if (synchronizeExternal || advanceRepeat) {
        this.enqueueTaskCompletionUpdate(current, synchronizeExternal, advanceRepeat);
      }
    }

    return result;
  }

  private syncManualOrder(
    result: ItemUpsertResult,
    previousPath = result.previous?.file.path ?? null,
  ): void {
    const { previous, current } = result;
    let changed = false;

    if (previous?.kind === "task" && previousPath) {
      const previousList = this.settings.taskLists.find((list) => list.id === previous.taskListId);
      const previousIndex = previousList?.manualOrder.indexOf(previousPath) ?? -1;

      if (previousList && previousIndex >= 0) {
        if (
          current?.kind === "task"
          && current.taskListId === previous.taskListId
          && current.taskLocation === "active"
          && !current.done
        ) {
          if (previousPath !== current.file.path) {
            if (previousList.manualOrder.includes(current.file.path)) {
              previousList.manualOrder.splice(previousIndex, 1);
            } else {
              previousList.manualOrder[previousIndex] = current.file.path;
            }
            changed = true;
          }
        } else {
          previousList.manualOrder.splice(previousIndex, 1);
          changed = true;
        }
      }
    }

    if (current?.kind === "task" && current.taskLocation === "active" && !current.done) {
      const currentList = this.settings.taskLists.find((list) => list.id === current.taskListId);
      const tracksManualOrder = currentList
        && (currentList.order === "manual" || currentList.manualOrder.length > 0);

      if (tracksManualOrder && !currentList.manualOrder.includes(current.file.path)) {
        const existingTask = previous?.kind === "task"
          && previous.taskListId === current.taskListId
          && previous.taskLocation === "active"
          && !previous.done;
        const tasks = this.itemIndex.getActiveTasks(currentList.id);
        currentList.manualOrder = initializeManualOrder(
          currentList,
          existingTask ? tasks : tasks.filter((task) => task.file.path !== current.file.path),
        );

        if (!existingTask) {
          if (currentList.newTaskPosition === "start") {
            currentList.manualOrder.unshift(current.file.path);
          } else {
            currentList.manualOrder.push(current.file.path);
          }
        }
        changed = true;
      }
    }

    if (changed) {
      this.saveManualOrder();
    }
  }

  private pruneManualOrders(settings = this.settings): boolean {
    if (
      !this.app.workspace.layoutReady
      || (settings === this.settings && this.pendingReindexes > 0)
    ) {
      return false;
    }

    let changed = false;

    for (const taskList of settings.taskLists) {
      const seen = new Set<string>();
      const manualOrder = taskList.manualOrder.filter((path) => {
        if (seen.has(path)) {
          return false;
        }

        seen.add(path);
        const file = this.app.vault.getAbstractFileByPath(path);

        if (!(file instanceof TFile) || file.extension !== MARKDOWN_EXTENSION) {
          return false;
        }

        if (!this.app.metadataCache.getFileCache(file)) {
          const scope = findTaskScope(file, settings);

          return scope?.taskList.id === taskList.id && scope.location === "active";
        }

        const item = classifyItemFile(this.app, file, settings);

        return item?.kind === "task"
          && item.taskListId === taskList.id
          && item.taskLocation === "active"
          && !item.done;
      });

      if (manualOrder.length !== taskList.manualOrder.length) {
        taskList.manualOrder = manualOrder;
        changed = true;
      }
    }

    return changed;
  }

  private syncSavedManualOrders(savedSettings: CalendarNotesSettings): void {
    if (!this.pruneManualOrders()) {
      return;
    }

    const changed = this.settings.taskLists.some((taskList) => {
      const savedOrder = savedSettings.taskLists.find((saved) => saved.id === taskList.id)?.manualOrder;

      return savedOrder?.length !== taskList.manualOrder.length
        || taskList.manualOrder.some((path, index) => path !== savedOrder[index]);
    });

    if (changed) {
      this.saveManualOrder();
    }
  }

  private saveManualOrder(): void {
    void this.saveSettings().catch((error) => {
      console.error("Failed to update manual task order.", error);
      new Notice(String(error instanceof Error ? error.message : error));
    });
  }

  private enqueueTaskCompletionUpdate(
    current: Task,
    synchronizeExternal: boolean,
    advanceRepeat: boolean,
  ): void {
    const queue = this.taskCompletionQueues.get(current.file) ?? Promise.resolve();
    const next = queue
      .then(async () => {
        let latest = classifyItemFile(this.app, current.file, this.settings);

        if (latest?.kind !== "task") {
          return;
        }

        if (synchronizeExternal) {
          await applyExternalTaskCompletion(this.app, this.settings, latest);
        }

        if (advanceRepeat) {
          latest = classifyItemFile(this.app, current.file, this.settings);

          if (latest?.kind === "task" && latest.done && latest.repeat) {
            await this.advanceRepeatingTask(latest);
          }
        }
      })
      .catch((error) => {
        console.error("Failed to apply task status change.", error);
        new Notice(String(error instanceof Error ? error.message : error));
      });

    this.taskCompletionQueues.set(current.file, next);
  }

  private reconcile(
    file: TAbstractFile,
    trigger: ReconcileTrigger,
    previousDateId?: string,
  ): void {
    if (this.isMigrating || !(file instanceof TFile)) {
      return;
    }

    const path = file.path;

    void this.itemReconciliationQueue.enqueue(file, trigger, previousDateId)
      .then(() => this.reportedReconcileFailures.delete(path))
      .catch((error) => {
        console.error("Failed to synchronize Calendar Notes & Tasks item name and date.", error);
        this.notifyReconcileFailure(path);
      });
  }

  private notifyReconcileFailure(path: string): void {
    if (this.reportedReconcileFailures.has(path)) {
      return;
    }

    this.reportedReconcileFailures.add(path);
    new Notice(formatLocalizedString(strings.reconcileError, { path }));
  }

  private async advanceRepeatingTask(item: Task): Promise<void> {
    try {
      await completeRepeatingOccurrence(this.app, this.settings, item);
    } catch (error) {
      console.error("Failed to move the repeating task to its next date.", error);
      new Notice(strings.repeatAdvanceError);
    }
  }

  async finishMigration(): Promise<void> {
    this.isMigrating = false;

    const pendingFiles = Array.from(this.pendingRepeatFiles);
    this.pendingRepeatFiles.clear();

    for (const file of pendingFiles) {
      const item = classifyItemFile(this.app, file, this.settings);

      if (item?.kind === "task" && item.done && item.repeat) {
        await this.advanceRepeatingTask(item);
      }
    }
  }

  private applyItemIndexChange(changed: boolean): void {
    if (!changed) {
      return;
    }

    this.forEachView((view) => view.scheduleRender());
  }

  async loadSettings(): Promise<void> {
    const savedSettings = ((await this.loadData()) ?? {}) as Partial<CalendarNotesSettings>;

    this.settings = normalizeSettings(savedSettings);
  }

  async saveSettings(): Promise<void> {
    const settings = normalizeSettings(this.settings);
    this.pruneManualOrders(settings);

    await this.enqueueSettingsSave(async () => {
      await this.saveData(settings);
      this.syncSavedManualOrders(settings);
      this.refreshViews();
    });
  }

  async saveSettingsAndReindex(): Promise<void> {
    const settings = normalizeSettings(this.settings);
    validateTaskLists(settings);
    this.pruneManualOrders(settings);
    this.pendingReindexes += 1;

    await this.enqueueSettingsSave(async () => {
      try {
        await this.saveData(settings);
      } finally {
        this.pendingReindexes -= 1;
      }
      this.syncSavedManualOrders(settings);
      this.itemIndex.rebuild();
      this.refreshViews();
    });
  }

  promptTaskListSetup(submitLabel = strings.addTaskListLabel): Promise<TaskList | null> {
    if (this.taskListSetupPromise) {
      return this.taskListSetupPromise;
    }

    this.taskListSetupPromise = new Promise<TaskList | null>((resolve) => {
      new TaskListSetupModal(
        this.app,
        this.newTaskListDefaults(),
        submitLabel,
        (config) => this.createTaskList(config),
        resolve,
      ).open();
    }).finally(() => {
      this.taskListSetupPromise = null;
    });

    return this.taskListSetupPromise;
  }

  async selectTaskList(setupSubmitLabel = strings.addTaskListLabel): Promise<TaskList | null> {
    if (this.settings.taskLists.length === 0) {
      return this.promptTaskListSetup(setupSubmitLabel);
    }

    if (this.settings.taskLists.length === 1) {
      return this.settings.taskLists[0];
    }

    return new Promise<TaskList | null>((resolve) => {
      new TaskListPickerModal(this.app, this.settings.taskLists, resolve).open();
    });
  }

  private newTaskListDefaults(): NewTaskListConfig {
    const configuredNames = new Set(this.settings.taskLists.map((taskList) =>
      taskList.name.trim().toLocaleLowerCase()));
    let index = Math.max(2, this.settings.taskLists.length + 1);
    let name = this.settings.taskLists.length === 0
      ? strings.tasksSectionLabel
      : formatLocalizedString(strings.newTaskListName, { index: String(index) });

    while (configuredNames.has(name.toLocaleLowerCase())) {
      index += 1;
      name = formatLocalizedString(strings.newTaskListName, { index: String(index) });
    }

    return {
      name,
      color: null,
      activeFolder: "",
      newTaskName: strings.newTaskDefaultTitle,
      newTaskPosition: "start",
      taskTemplate: "",
      order: "title-asc",
      completionBehavior: { type: "keep" },
    };
  }

  private async createTaskList(config: NewTaskListConfig): Promise<TaskList> {
    const taskList: TaskList = {
      id: crypto.randomUUID(),
      ...config,
      manualOrder: [],
    };
    const candidate = {
      ...this.settings,
      taskLists: [...this.settings.taskLists, taskList],
      expandedTaskListIds: [...this.settings.expandedTaskListIds, taskList.id],
    };
    validateTaskLists(candidate);
    this.settings.taskLists.push(taskList);
    this.settings.expandedTaskListIds.push(taskList.id);

    try {
      await this.saveSettingsAndReindex();
      return taskList;
    } catch (error) {
      this.settings.taskLists = this.settings.taskLists.filter((current) => current.id !== taskList.id);
      this.settings.expandedTaskListIds = this.settings.expandedTaskListIds.filter(
        (id) => id !== taskList.id,
      );
      throw error;
    }
  }

  private enqueueSettingsSave(action: () => Promise<void>): Promise<void> {
    const result = this.settingsSaveQueue.then(action);
    this.settingsSaveQueue = result.catch(() => undefined);

    return result;
  }

  async toggleView(): Promise<void> {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_CALENDAR_NOTES);

    if (leaves.length === 0) {
      await this.activateView();
      return;
    }

    const visible = leaves.find((leaf) => leaf.view.containerEl.isShown());

    if (visible) {
      leaves.forEach((leaf) => leaf.detach());
      return;
    }

    await this.app.workspace.revealLeaf(leaves[0]);
  }

  async activateView(): Promise<void> {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(VIEW_TYPE_CALENDAR_NOTES);

    if (existing.length > 0) {
      await workspace.revealLeaf(existing[0]);
      return;
    }

    const leaf: WorkspaceLeaf | null = workspace.getRightLeaf(false);

    if (!leaf) {
      return;
    }

    await leaf.setViewState({ type: VIEW_TYPE_CALENDAR_NOTES, active: true });
    await workspace.revealLeaf(leaf);
  }

  private refreshViews(): void {
    this.forEachView((view) => view.render());
  }

  private forEachView(callback: (view: CalendarNotesView) => void): void {
    this.app.workspace.getLeavesOfType(VIEW_TYPE_CALENDAR_NOTES).forEach((leaf) => {
      if (leaf.view instanceof CalendarNotesView) {
        callback(leaf.view);
      }
    });
  }
}
