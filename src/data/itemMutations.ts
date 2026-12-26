import { App, Notice, TFile, normalizePath, stringifyYaml } from "obsidian";

import { ITEM_MARKER_FIELD } from "../core/constants";
import { getTodayDateId } from "../core/dateUtils";
import strings, { formatLocalizedString } from "../core/localization";
import type {
  CalendarNotesSettings,
  RepeatRule,
  TaskList,
} from "../core/types";
import { getNextRepeatDateId } from "../tasks/repeat";
import type { CalendarNote, Item, ItemKind, Task } from "./item";
import { classifyItemFile, normalizeDateId } from "./item";
import {
  MARKDOWN_SUFFIX,
  ensureFolderOrThrow,
  makeUniquePath,
  sanitizeFileName,
} from "./fileNames";
import { joinPath } from "./folders";
import { getTaskList } from "./itemScopes";
import { buildItemName, buildItemNameFromExistingTitle, parseItemName } from "./itemName";
import { buildDayIdentifier, readTemplateParts } from "./templates";

export type ReconcileTrigger = "frontmatter" | "name";

const RESERVED_FIELDS = [ITEM_MARKER_FIELD, "date", "done", "completed", "repeat"];

type TemplateResult = {
  body: string;
  fields: Record<string, unknown>;
};

const EMPTY_TEMPLATE: TemplateResult = { body: "", fields: {} };

function folderErrorFor(kind: ItemKind): string {
  return kind === "task"
    ? strings.createCalendarTaskFolderError
    : strings.createCalendarNoteFolderError;
}

function templateErrorFor(kind: ItemKind): string {
  return kind === "task"
    ? strings.createCalendarTaskTemplateReadError
    : strings.createCalendarNoteTemplateReadError;
}

function noteNameFor(settings: CalendarNotesSettings): string {
  return sanitizeFileName(settings.newNoteName) || sanitizeFileName(strings.newNoteDefaultTitle);
}

function taskNameFor(taskList: TaskList): string {
  return sanitizeFileName(taskList.newTaskName) || sanitizeFileName(strings.newTaskDefaultTitle);
}

async function readTemplateBody(
  app: App,
  kind: ItemKind,
  configuredPath: string,
): Promise<TemplateResult> {
  const templatePath = configuredPath.trim();

  if (!templatePath) {
    return EMPTY_TEMPLATE;
  }

  const notifyFailure = (): TemplateResult => {
    new Notice(formatLocalizedString(templateErrorFor(kind), { path: templatePath }));

    return EMPTY_TEMPLATE;
  };

  try {
    const parts = await readTemplateParts(app, templatePath);

    return parts ? { body: parts.body, fields: parts.frontmatter } : notifyFailure();
  } catch (error) {
    console.warn("Failed to read Calendar Notes & Tasks item template.", error);

    return notifyFailure();
  }
}

function buildFrontmatter(
  kind: ItemKind,
  settings: CalendarNotesSettings,
  templateFields: Record<string, unknown>,
  dateId?: string,
): Record<string, unknown> {
  const frontmatter = Object.fromEntries(
    Object.entries(templateFields).filter(([key]) => !RESERVED_FIELDS.includes(key)),
  );

  frontmatter[ITEM_MARKER_FIELD] = kind;

  if (dateId) {
    frontmatter.date = buildDayIdentifier(dateId, settings);
  }

  if (kind === "task") {
    frontmatter.done = false;
  }

  return frontmatter;
}

function buildContent(frontmatter: Record<string, unknown>, body: string): string {
  const header = `---\n${stringifyYaml(frontmatter)}---\n`;
  const trimmedBody = body.trim();

  return trimmedBody ? `${header}\n${trimmedBody}\n` : header;
}

export async function createNote(
  app: App,
  settings: CalendarNotesSettings,
  dateId: string,
): Promise<TFile> {
  const folderPath = joinPath(settings.notesFolder);
  await ensureFolderOrThrow(app, folderPath, folderErrorFor("note"));
  const name = buildItemName(settings, dateId, noteNameFor(settings));
  const path = makeUniquePath(app, folderPath, name);
  const template = await readTemplateBody(app, "note", settings.noteTemplate);
  const frontmatter = buildFrontmatter("note", settings, template.fields, dateId);

  return app.vault.create(path, buildContent(frontmatter, template.body));
}

export async function createTask(
  app: App,
  settings: CalendarNotesSettings,
  taskList: TaskList,
  dateId?: string,
): Promise<TFile> {
  const folderPath = joinPath(taskList.activeFolder);
  await ensureFolderOrThrow(app, folderPath, folderErrorFor("task"));
  const title = taskNameFor(taskList);
  const name = settings.syncTaskDateWithFilename && dateId
    ? buildItemName(settings, dateId, title)
    : title;
  const path = makeUniquePath(app, folderPath, name);
  const template = await readTemplateBody(app, "task", taskList.taskTemplate);
  const frontmatter = buildFrontmatter("task", settings, template.fields, dateId);

  return app.vault.create(path, buildContent(frontmatter, template.body));
}

export async function createDatedItem(
  app: App,
  settings: CalendarNotesSettings,
  kind: ItemKind,
  dateId: string,
): Promise<TFile> {
  if (kind === "note") {
    return createNote(app, settings, dateId);
  }

  const taskList = settings.taskLists[0];

  if (!taskList) {
    throw new Error(strings.taskListRequiredError);
  }

  return createTask(app, settings, taskList, dateId);
}

export async function setItemDate(
  app: App,
  settings: CalendarNotesSettings,
  item: Item,
  dateId: string,
): Promise<void> {
  await app.fileManager.processFrontMatter(item.file, (frontmatter: Record<string, unknown>) => {
    const storedDateId = normalizeDateId(frontmatter.date, settings);

    if (item.dateId ? storedDateId !== item.dateId : storedDateId !== null) {
      throw new Error(`Item changed before its date could be updated: ${item.file.path}`);
    }

    frontmatter.date = buildDayIdentifier(dateId, settings);
  });
}

export async function unscheduleTask(
  app: App,
  settings: CalendarNotesSettings,
  item: Task,
): Promise<void> {
  await app.fileManager.processFrontMatter(item.file, (frontmatter: Record<string, unknown>) => {
    if (normalizeDateId(frontmatter.date, settings) !== item.dateId) {
      throw new Error(`Task changed before it could be unscheduled: ${item.file.path}`);
    }

    delete frontmatter.date;
    delete frontmatter.repeat;
  });
}

export async function reconcileItemName(
  app: App,
  settings: CalendarNotesSettings,
  file: TFile,
  trigger: ReconcileTrigger,
  previousDateId?: string,
): Promise<void> {
  const currentItem = classifyItemFile(app, file, settings);

  if (!currentItem) {
    return;
  }

  if (currentItem.kind === "note") {
    await reconcileNoteName(app, settings, file, currentItem, trigger);

    return;
  }

  await reconcileTaskName(app, settings, file, currentItem, trigger, previousDateId);
}

async function reconcileNoteName(
  app: App,
  settings: CalendarNotesSettings,
  file: TFile,
  item: CalendarNote,
  trigger: ReconcileTrigger,
): Promise<void> {
  const parsed = parseItemName(file.basename, settings);

  if (!parsed.dateId || parsed.dateId === item.dateId) {
    return;
  }

  if (trigger === "name") {
    await setItemDate(app, settings, item, parsed.dateId);

    return;
  }

  await renameItemFile(app, settings, file, item.dateId, parsed.title);
}

async function reconcileTaskName(
  app: App,
  settings: CalendarNotesSettings,
  file: TFile,
  item: Task,
  trigger: ReconcileTrigger,
  previousDateId?: string,
): Promise<void> {
  if (!settings.syncTaskDateWithFilename) {
    return;
  }

  const parsed = parseItemName(file.basename, settings);

  if (trigger === "name" && parsed.dateId && parsed.dateId !== item.dateId) {
    await setItemDate(app, settings, item, parsed.dateId);

    return;
  }

  if (item.dateId) {
    await renameItemFile(app, settings, file, item.dateId, parsed.title);

    return;
  }

  if (trigger === "frontmatter" && previousDateId && parsed.dateId === previousDateId) {
    await renameItemFile(app, settings, file, null, parsed.title);
  }
}

async function renameItemFile(
  app: App,
  settings: CalendarNotesSettings,
  file: TFile,
  dateId: string | null,
  title: string,
): Promise<void> {
  const folderPath = file.parent?.path ?? "";
  const nextName = dateId ? buildItemNameFromExistingTitle(settings, dateId, title) : title;
  const targetPath = normalizePath(joinPath(folderPath, `${nextName}${MARKDOWN_SUFFIX}`));

  if (targetPath === file.path) {
    return;
  }

  const path = app.vault.getAbstractFileByPath(targetPath)
    ? makeUniquePath(app, folderPath, nextName)
    : targetPath;

  await app.fileManager.renameFile(file, path);
}

export async function setTaskRepeat(
  app: App,
  settings: CalendarNotesSettings,
  item: Task,
  rule: RepeatRule | null,
  initialDateId?: string,
): Promise<void> {
  const dateId = item.dateId ?? initialDateId;

  if (rule && !dateId) {
    throw new Error(strings.repeatRequiresDateError);
  }

  await app.fileManager.processFrontMatter(item.file, (frontmatter: Record<string, unknown>) => {
    if (normalizeDateId(frontmatter.date, settings) !== (item.dateId ?? null)) {
      throw new Error(`Task changed before its repeat rule could be updated: ${item.file.path}`);
    }

    if (rule) {
      if (!item.dateId && initialDateId) {
        frontmatter.date = buildDayIdentifier(initialDateId, settings);
      }

      frontmatter.repeat = rule.frequency;
    } else {
      delete frontmatter.repeat;
    }
  });
}

async function createOccurrence(
  app: App,
  settings: CalendarNotesSettings,
  taskList: TaskList,
  path: string,
  dateId: string,
  rule: RepeatRule,
): Promise<void> {
  const template = await readTemplateBody(app, "task", taskList.taskTemplate);
  const frontmatter = buildFrontmatter("task", settings, template.fields, dateId);
  frontmatter.repeat = rule.frequency;
  await app.vault.create(path, buildContent(frontmatter, template.body));
}

export async function completeRepeatingOccurrence(
  app: App,
  settings: CalendarNotesSettings,
  item: Task,
): Promise<void> {
  if (!item.repeat || !item.dateId) {
    return;
  }

  const storedDateId = normalizeDateId(
    app.metadataCache.getFileCache(item.file)?.frontmatter?.date,
    settings,
  );

  if (storedDateId !== item.dateId) {
    return;
  }

  const taskList = getTaskList(settings, item.taskListId);

  if (!taskList) {
    throw new Error(strings.taskListRequiredError);
  }

  const nextDateId = getNextRepeatDateId(item.dateId, item.repeat, getTodayDateId());
  const folderPath = joinPath(taskList.activeFolder);
  await ensureFolderOrThrow(app, folderPath, strings.createCalendarTaskFolderError);
  const title = parseItemName(item.file.basename, settings).title;
  const nextName = buildItemNameFromExistingTitle(settings, nextDateId, title);
  const targetPath = normalizePath(joinPath(folderPath, `${nextName}${MARKDOWN_SUFFIX}`));
  const existing = app.vault.getAbstractFileByPath(targetPath);

  if (existing) {
    const existingItem = existing instanceof TFile
      ? classifyItemFile(app, existing, settings)
      : null;
    const isExpectedOccurrence = existingItem?.kind === "task"
      && !existingItem.done
      && existingItem.taskLocation === "active"
      && existingItem.taskListId === item.taskListId
      && existingItem.dateId === nextDateId
      && existingItem.repeat?.frequency === item.repeat.frequency;

    if (!isExpectedOccurrence) {
      throw new Error(formatLocalizedString(strings.repeatOccurrenceConflictError, {
        path: targetPath,
      }));
    }
  } else {
    await createOccurrence(app, settings, taskList, targetPath, nextDateId, item.repeat);
  }

  await app.fileManager.processFrontMatter(item.file, (frontmatter: Record<string, unknown>) => {
    const storedRepeat = typeof frontmatter.repeat === "string"
      ? frontmatter.repeat.trim().toLowerCase()
      : null;

    if (
      normalizeDateId(frontmatter.date, settings) !== item.dateId
      || frontmatter.done !== true
      || storedRepeat !== item.repeat?.frequency
    ) {
      throw new Error(`Task changed before its repeat could be advanced: ${item.file.path}`);
    }

    delete frontmatter.repeat;
  });
}
