export interface NormalizedFileChange {
  path: string;
  kind: string;
  movePath?: string;
}

export function normalizeFileChanges(raw: unknown): NormalizedFileChange[] {
  if (!Array.isArray(raw)) return [];
  const changes: NormalizedFileChange[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const path = typeof rec.path === 'string' ? rec.path.trim() : '';
    if (!path) continue;
    const { kind, movePath } = normalizeFileChangeKind(rec.kind, rec.move_path ?? rec.movePath);
    changes.push({
      path,
      kind,
      ...(movePath ? { movePath } : {}),
    });
  }
  return changes;
}

export function normalizeFileChangeKind(
  rawKind: unknown,
  rawMovePath?: unknown,
): { kind: string; movePath?: string } {
  const directMovePath = nonEmptyString(rawMovePath);
  if (typeof rawKind === 'string') {
    return {
      kind: rawKind.toLowerCase(),
      ...(directMovePath ? { movePath: directMovePath } : {}),
    };
  }
  if (rawKind && typeof rawKind === 'object') {
    const obj = rawKind as Record<string, unknown>;
    const type = typeof obj.type === 'string' ? obj.type.toLowerCase() : 'update';
    const nestedMovePath = nonEmptyString(obj.move_path ?? obj.movePath) ?? directMovePath;
    return {
      kind: type,
      ...(nestedMovePath ? { movePath: nestedMovePath } : {}),
    };
  }
  return {
    kind: 'update',
    ...(directMovePath ? { movePath: directMovePath } : {}),
  };
}

export function buildFileChangeToolInput(changes: readonly NormalizedFileChange[]): {
  changes: Array<{ path: string; kind: string; move_path?: string }>;
} {
  return {
    changes: changes.map((c) => ({
      path: c.path,
      kind: c.kind,
      ...(c.movePath ? { move_path: c.movePath } : {}),
    })),
  };
}

export function extractWrittenFilesFromChanges(changes: readonly NormalizedFileChange[]): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  for (const change of changes) {
    if (change.kind === 'delete') continue;
    const target = change.movePath ?? change.path;
    if (!target || seen.has(target)) continue;
    seen.add(target);
    files.push(target);
  }
  return files;
}

export function formatFileChangeOutput(
  changes: readonly NormalizedFileChange[],
  status?: string,
): string {
  const lines = changes.map((change) =>
    change.movePath
      ? `${change.kind}: ${change.path} -> ${change.movePath}`
      : `${change.kind}: ${change.path}`,
  );
  if (lines.length === 0) return status ? `status: ${status}` : '';
  return lines.join('\n');
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
