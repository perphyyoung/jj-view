/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type { ScmSnapshot } from './scm-model';

/**
 * Maps each revision shown by the Changes view to the commit id its rendered content derives
 * from. A revision whose commit id is unchanged cannot produce different bytes, so open diff
 * editors for it must not be reloaded.
 */
export function computeRevisionSignatures(snapshot: ScmSnapshot | undefined): Map<string, string> {
    const signatures = new Map<string, string>();
    const current = snapshot?.currentEntry;
    if (current) {
        // A working-copy diff renders the parent's tree on the left; editing files in @ does not
        // change it, but rewriting the parent does.
        signatures.set('@', current.parents?.[0]?.commit_id ?? '');
    }
    for (const ancestor of snapshot?.ancestors ?? []) {
        signatures.set(ancestor.entry.change_id, ancestor.entry.commit_id);
    }
    return signatures;
}

/** Revisions that are new, rewritten, or no longer present. */
export function diffRevisionSignatures(
    previous: ReadonlyMap<string, string>,
    next: ReadonlyMap<string, string>,
): Set<string> {
    const changed = new Set<string>();
    for (const [revision, signature] of next) {
        if (previous.get(revision) !== signature) {
            changed.add(revision);
        }
    }
    for (const revision of previous.keys()) {
        if (!next.has(revision)) {
            changed.add(revision);
        }
    }
    return changed;
}
