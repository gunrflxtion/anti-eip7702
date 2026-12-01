// JSON file store for audits. Single file data/audits.json, no DB server.
// Upsert by address (lowercase), keep newest first, cap at 500 entries.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Audit, Eip7702Alert } from './types.js';

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const FILE = path.join(DATA_DIR, 'audits.json');
const MAX_ENTRIES = 500;

export async function loadAudits(): Promise<Audit[]> {
  try {
    const raw = await fs.readFile(FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Audit[]) : [];
  } catch {
    return [];
  }
}

// Writes are serialized through a promise chain: concurrent saves used
// to read-modify-write the same file and silently drop all but one.
let auditWriteQueue: Promise<void> = Promise.resolve();

export async function saveAudit(audit: Audit): Promise<Audit> {
  const task = auditWriteQueue.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const all = await loadAudits();
    const key = audit.address.toLowerCase();
    const idx = all.findIndex((a) => a.address.toLowerCase() === key);
    audit.updatedAt = new Date().toISOString();
    if (idx >= 0) all[idx] = audit;
    else all.unshift(audit);
    const trimmed = all.slice(0, MAX_ENTRIES);
    await fs.writeFile(FILE, JSON.stringify(trimmed, null, 2), 'utf8');
  });
  auditWriteQueue = task.catch(() => {});
  await task;
  return audit;
}

export async function getAudit(address: string): Promise<Audit | null> {
  const all = await loadAudits();
  const key = address.toLowerCase();
  return all.find((a) => a.address.toLowerCase() === key) ?? null;
}

export async function listAudits(limit = 50): Promise<Audit[]> {
  const all = await loadAudits();
  return all.slice(0, limit);
}

const ALERTS_FILE = path.join(DATA_DIR, 'eip7702-alerts.json');
const MAX_ALERTS = 200;

export async function loadEip7702Alerts(): Promise<Eip7702Alert[]> {
  try {
    const raw = await fs.readFile(ALERTS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Eip7702Alert[]) : [];
  } catch {
    return [];
  }
}

let alertWriteQueue: Promise<void> = Promise.resolve();

export async function saveEip7702Alert(alert: Eip7702Alert): Promise<Eip7702Alert> {
  const task = alertWriteQueue.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const all = await loadEip7702Alerts();
    const idx = all.findIndex((a) => a.id === alert.id);
    if (idx >= 0) all[idx] = alert;
    else all.unshift(alert);
    const trimmed = all.slice(0, MAX_ALERTS);
    await fs.writeFile(ALERTS_FILE, JSON.stringify(trimmed, null, 2), 'utf8');
  });
  alertWriteQueue = task.catch(() => {});
  await task;
  return alert;
}

export async function listEip7702Alerts(limit = 50): Promise<Eip7702Alert[]> {
  const all = await loadEip7702Alerts();
  return all.slice(0, limit);
}
