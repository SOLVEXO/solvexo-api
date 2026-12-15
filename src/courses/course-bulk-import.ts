/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { parseCsv } from '../analytics/utils/csv.util';
import { BulkColumn, BulkImportData, BulkRowFailure } from '../common/bulk-import/bulk-import.util';
import { ingestPrivateFile, assertPublicHttpsUrl } from '../products/remote-file-ingest.util';
import { MAX_LESSONS, MAX_MODULES } from './course.util';

export const COURSE_IMPORT_MAX_ROWS = 300;

export const COURSE_IMPORT_COLUMNS: BulkColumn[] = [
  { key: 'Course', required: true, description: 'Course title. Rows with the same Course belong to one course. A course with this title that already exists is skipped.', example: 'Learn Photography' },
  { key: 'Course Description', description: 'Shown on the course page (read from the first row of the course).', example: 'From camera basics to editing.' },
  { key: 'Sold By Product', description: 'Name of your digital product that sells this course (optional; buyers of it get the course).', example: 'Photography Course' },
  { key: 'Module', required: true, description: 'Module (section) title. Rows with the same Module are grouped in order.', example: 'Getting started' },
  { key: 'Lesson Title', required: true, description: 'Lesson title.', example: 'Welcome' },
  { key: 'Lesson Type', required: true, description: 'text, video or file. (Quizzes are created in the course editor.)', example: 'video' },
  { key: 'Lesson Text', description: 'The lesson text (for a text lesson).', example: 'Welcome to the course.' },
  { key: 'Media URL', description: 'Public https link to the video (mp4) or file (pdf, zip ...) — downloaded now and stored privately (max 100 MB each).', example: 'https://example.com/lesson1.mp4' },
  { key: 'Unlock After Days', description: 'Drip: the lesson opens this many days after the learner joins (0-3650). Blank = open at once.', example: '7' },
];

export interface CourseImportDeps {
  courseModel: any;
  productModel: any;
  create: (storeId: string, body: any) => Promise<any>;
  upload: { uploadPrivateFile: (file: any, folder?: string) => Promise<any> };
}

interface Row { line: number; v: Record<string, string> }

/** Course import: several rows = one course (modules + lessons). Quizzes and bundle/plan gating are not part of it. */
export async function importCoursesCsv(deps: CourseImportDeps, storeId: string, text: string, opts: { dryRun?: boolean } = {}): Promise<{ success: boolean; message: string; data: BulkImportData }> {
  const dryRun = !!opts.dryRun;
  const raw = parseCsv(text.replace(/^﻿/, ''), text.indexOf(';') > -1 && text.indexOf(',') === -1 ? ';' : ',');
  if (!raw.length) throw new BadRequestException('The CSV file has no data rows.');
  if (raw.length > COURSE_IMPORT_MAX_ROWS) throw new BadRequestException(`A single import is capped at ${COURSE_IMPORT_MAX_ROWS} rows — split larger files.`);
  const headerMap = new Map<string, string>();
  for (const h of Object.keys(raw[0])) {
    const c = COURSE_IMPORT_COLUMNS.find((x) => x.key.toLowerCase() === h.trim().toLowerCase());
    if (c) headerMap.set(h, c.key);
  }
  const missing = COURSE_IMPORT_COLUMNS.filter((c) => c.required && ![...headerMap.values()].includes(c.key)).map((c) => c.key);
  if (missing.length) throw new BadRequestException(`The file is missing required column(s): ${missing.join(', ')}. Download the template and use its header row.`);

  const rows: Row[] = [];
  raw.forEach((r, i) => {
    const v: Record<string, string> = {};
    for (const c of COURSE_IMPORT_COLUMNS) v[c.key] = '';
    for (const [h, k] of headerMap) v[k] = String(r[h] ?? '').trim();
    if (Object.values(v).every((x) => x === '')) return;
    if (COURSE_IMPORT_COLUMNS.every((c) => v[c.key] === c.example.trim())) return; // untouched example row
    rows.push({ line: i + 2, v });
  });

  const failed: BulkRowFailure[] = [];
  const skippedRows: { row: number; note: string }[] = [];
  let created = 0;
  const fail = (row: Row, error: string) => failed.push({ row: row.line, error, values: row.v } as BulkRowFailure);

  // group rows by course, keeping file order
  const courses = new Map<string, Row[]>();
  for (const r of rows) {
    const t = r.v['Course'];
    if (!t) { fail(r, 'Course is required'); continue; }
    courses.set(t.toLowerCase(), [...(courses.get(t.toLowerCase()) ?? []), r]);
  }

  for (const list of courses.values()) {
    const title = list[0].v['Course'];
    const errorsBefore = failed.length;
    // A course imports whole or not at all: any bad row fails the whole course (a half course would confuse buyers).
    const exists = await deps.courseModel.findOne({ storeId, title: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).select('_id').lean();
    if (exists) { skippedRows.push({ row: list[0].line, note: `Course "${title}" already exists` }); continue; }

    const modules: any[] = [];
    let productId: string | null = null;
    const soldBy = list[0].v['Sold By Product'];
    if (soldBy) {
      const p = await deps.productModel.findOne({ storeId, isDelete: false, type: 'digital', name: new RegExp(`^${soldBy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).select('_id').lean();
      if (!p) fail(list[0], `Sold By Product "${soldBy}" was not found among your digital products`); else productId = String(p._id);
    }
    for (const r of list) {
      const mt = r.v['Module'] || 'Module 1';
      let mod = modules.find((m) => m.title.toLowerCase() === mt.toLowerCase());
      if (!mod) { mod = { title: mt, lessons: [] }; modules.push(mod); }
      const type = r.v['Lesson Type'].toLowerCase();
      if (!['text', 'video', 'file'].includes(type)) { fail(r, 'Lesson Type must be text, video or file (create quizzes in the course editor)'); continue; }
      if (!r.v['Lesson Title']) { fail(r, 'Lesson Title is required'); continue; }
      const lesson: any = { title: r.v['Lesson Title'], type, dripMode: 'none' };
      if (r.v['Unlock After Days'] !== '') {
        const n = Number(r.v['Unlock After Days']);
        if (!Number.isInteger(n) || n < 0 || n > 3650) { fail(r, 'Unlock After Days must be a whole number between 0 and 3650'); continue; }
        lesson.dripMode = 'days'; lesson.unlockAfterDays = n;
      }
      if (type === 'text') {
        if (!r.v['Lesson Text']) { fail(r, 'A text lesson needs Lesson Text'); continue; }
        lesson.text = r.v['Lesson Text'];
      } else {
        const url = r.v['Media URL'];
        if (!url) { fail(r, `A ${type} lesson needs a Media URL`); continue; }
        try {
          if (dryRun) await assertPublicHttpsUrl(url);
          else {
            const f = await ingestPrivateFile(deps.upload, url);
            if (type === 'video') lesson.videoPublicId = f.url; else lesson.filePublicId = f.url;
          }
        } catch (e: any) { fail(r, `Media URL: ${e?.response?.message ?? e?.message ?? 'could not be used'}`); continue; }
      }
      mod.lessons.push(lesson);
    }
    if (failed.length > errorsBefore) continue; // some row failed: do not create a partial course
    if (modules.length > MAX_MODULES || modules.some((m) => m.lessons.length > MAX_LESSONS)) { fail(list[0], `Too many modules or lessons (max ${MAX_MODULES} modules, ${MAX_LESSONS} lessons each)`); continue; }
    if (!dryRun) {
      try { await deps.create(storeId, { title, description: list[0].v['Course Description'], productId, modules }); }
      catch (e: any) { fail(list[0], e?.response?.message ?? e?.message ?? 'Could not create the course'); continue; }
    }
    created++;
  }

  failed.sort((a, b) => a.row - b.row);
  const data = {
    total: rows.length,
    created,
    updated: 0,
    skipped: skippedRows.length,
    failedCount: failed.length,
    failed: failed.slice(0, 1000),
    skippedRows,
    columns: COURSE_IMPORT_COLUMNS.map((c) => c.key),
    notices: ['Each course is imported whole or not at all. Quizzes are not part of the import — add them in the course editor.'],
  } as BulkImportData;
  return { success: true, message: `${created} course${created === 1 ? '' : 's'} ${dryRun ? 'will be created' : 'created'}, ${skippedRows.length} skipped, ${failed.length} failed.`, data };
}
